import { tool, type Tool } from "ai";
import { z } from "zod";
import { printPatch, type UnseenPatch } from "../diff/compress.js";
import type { FilePatch } from "../types.js";
import type { DescriptionEvidenceMap } from "./investigate.js";
import { isTestPath } from "./prompt.js";

/** the diff text one answer may hold, small enough that several answers fit the shared output limit */
export const MAX_UNSEEN_DIFF_CHARS = 10_000;
export const MAX_UNSEEN_DIFF_FILES = 10;
// what naming one file in an answer costs besides its path and its lines
const ENTRY_CHARS = 120;

const NOT_HELD =
  "not a file whose diff was cut short or left out of the prompt under exactly this name";
const NO_ROOM = "not read: this answer is full, ask again in another round";
const LINE_CUT = "a line too long to return whole was cut short";
const PAST_END = "nothing at or after this line";

interface UnseenFile {
  patch: FilePatch;
  /** the prompt showed some of the diff */
  begun: boolean;
  /** first printed line still to read; the heading only repeats the path, so it is never one */
  start: number;
  /** printed lines in the whole patch, known once a read reached its end */
  end?: number;
  /** the ranges of printed lines the model was handed back whole */
  delivered: { from: number; to: number }[];
}

export interface UnseenDiffAnswer {
  files: {
    path: string;
    diff: string;
    /** where the next read of this file starts, or null when nothing is left after this part */
    nextFrom: number | null;
    note?: string;
  }[];
}

interface Receipt {
  file: UnseenFile;
  from: number;
  to: number;
  end?: number;
  hunks: Set<number>;
}

function firstGap(file: UnseenFile): number {
  let next = file.start;
  for (const { from, to } of [...file.delivered].sort((a, b) => a.from - b.from)) {
    if (from > next) break;
    next = Math.max(next, to);
  }
  return next;
}

/**
 * the changes the prompt had no room for, read from the patches the run already holds: no path
 * reaches a provider or a checkout, and one it does not hold gets the same answer whether it is
 * hidden, misspelled or already shown. a file counts as read only once every line the prompt left
 * out was in an answer confirmed as delivered whole
 */
export class UnseenDiffs {
  private readonly files: UnseenFile[];
  private readonly byPath = new Map<string, UnseenFile>();
  // keyed by the answer itself, so only an answer this reader built can clear anything
  private readonly receipts = new WeakMap<object, Receipt[]>();

  constructor(
    unseen: UnseenPatch[],
    private readonly evidence: DescriptionEvidenceMap,
  ) {
    this.files = unseen.map(({ patch, from }) => ({
      patch,
      begun: from > 0,
      start: Math.max(1, from),
      delivered: [],
    }));
    for (const f of this.files) {
      if (!this.byPath.has(f.patch.path)) this.byPath.set(f.patch.path, f);
    }
  }

  get size(): number {
    return this.files.length;
  }

  read(requests: { path: string; from?: number }[]): UnseenDiffAnswer {
    const answer: UnseenDiffAnswer = { files: [] };
    const receipts: Receipt[] = [];
    let room = MAX_UNSEEN_DIFF_CHARS;
    for (const { path, from } of requests.slice(0, MAX_UNSEEN_DIFF_FILES)) {
      const file = this.byPath.get(path);
      if (!file) {
        answer.files.push({ path: path.slice(0, 200), diff: "", nextFrom: null, note: NOT_HELD });
        continue;
      }
      const wanted =
        from !== undefined && Number.isFinite(from) ? Math.floor(from) : firstGap(file);
      room -= path.length + ENTRY_CHARS;
      const part = this.readPart(file, Math.max(wanted, file.start), room);
      room -= part.entry.diff.length;
      answer.files.push(part.entry);
      if (part.receipt) receipts.push(part.receipt);
    }
    this.receipts.set(answer, receipts);
    return answer;
  }

  // lines are produced one at a time and the walk stops at the limit, so a huge patch costs no
  // more memory than the part handed back
  private readPart(
    file: UnseenFile,
    from: number,
    room: number,
  ): { entry: UnseenDiffAnswer["files"][number]; receipt?: Receipt } {
    const { patch } = file;
    const out: string[] = [];
    const hunks = new Set<number>();
    let used = 0;
    let index = 0;
    let marker: { text: string; hunk: number; index: number } | undefined;
    let printedMarker = -1;
    const stop = (part: {
      nextFrom: number | null;
      readTo: number;
      note?: string;
      end?: number;
    }) => ({
      entry: {
        path: patch.path,
        diff: out.join("\n"),
        nextFrom: part.nextFrom,
        ...(part.note && { note: part.note }),
      },
      ...(hunks.size > 0 && {
        receipt: { file, from, to: part.readTo, hunks, ...(part.end && { end: part.end }) },
      }),
    });
    for (const line of printPatch(patch, this.evidence.hunkLabel)) {
      const at = index++;
      if (line.kind === "marker") marker = { text: line.text, hunk: line.hunk, index: at };
      if (line.kind !== "content" || at < from) continue;
      const lead: string[] = [];
      if (marker && marker.index !== printedMarker) {
        lead.push(
          marker.index >= from
            ? marker.text
            : `${marker.text.replace(/ \[.*$/, "")} [${this.evidence.hunkLabel(patch, line.hunk)}] (continued)`,
        );
      }
      const leadCost = lead.reduce((n, l) => n + l.length + 1, 0);
      const cost = leadCost + line.text.length + 1;
      if (used + cost > room) {
        // a line no answer could hold is shown cut and passed over, so the file stays unread
        const fresh = MAX_UNSEEN_DIFF_CHARS - patch.path.length - ENTRY_CHARS;
        if (cost > fresh && room - used > MAX_UNSEEN_DIFF_CHARS / 2) {
          out.push(...lead, line.text.slice(0, room - used - leadCost - 2) + "…");
          return stop({ nextFrom: at + 1, readTo: at, note: LINE_CUT });
        }
        // a marker not yet printed belongs with the line it introduces
        const next = marker && lead.length > 0 && marker.index >= from ? marker.index : at;
        return stop({ nextFrom: next, readTo: next, ...(out.length === 0 && { note: NO_ROOM }) });
      }
      out.push(...lead, line.text);
      if (marker) printedMarker = marker.index;
      used += cost;
      hunks.add(line.hunk);
    }
    return stop({
      nextFrom: null,
      readTo: index,
      end: index,
      ...(out.length === 0 && { note: PAST_END }),
    });
  }

  /** records an answer the model was handed whole; anything else changes nothing */
  confirm(answer: unknown): void {
    if (typeof answer !== "object" || answer === null) return;
    for (const { file, from, to, end, hunks } of this.receipts.get(answer) ?? []) {
      file.delivered.push({ from, to });
      if (end !== undefined) file.end = end;
      this.evidence.addLookupHunks(
        [...hunks].map((hunkIndex) => ({ patch: file.patch, hunkIndex })),
        isTestPath(file.patch.path) ? "test-hunk" : "hunk",
      );
    }
  }

  /** files still not fully read: some lines were seen (clipped) or none were (omitted) */
  remaining(): { clipped: number; omitted: number } {
    let clipped = 0;
    let omitted = 0;
    for (const f of this.files) {
      if (f.end !== undefined && firstGap(f) >= f.end) continue;
      if (f.begun || f.delivered.length > 0) clipped++;
      else omitted++;
    }
    return { clipped, omitted };
  }

  /** forgets every answer: a request that never carried them read nothing */
  reset(): void {
    for (const f of this.files) f.delivered = [];
  }

  tool(): Tool {
    return tool({
      description:
        "Read the diff of changed files marked [diff clipped] or [diff omitted] in the changed " +
        "paths, exactly as this PR changes them. Each file continues where the prompt stopped. " +
        `Name up to ${MAX_UNSEEN_DIFF_FILES} files per call; an answer holds about ` +
        `${MAX_UNSEEN_DIFF_CHARS} characters. When nextFrom is a number the file has more: ask ` +
        "again with from set to it. Hunks carry evidence ids such as [H7] that you can cite.",
      inputSchema: z.object({
        files: z.array(
          z.object({
            path: z.string().describe("path exactly as listed in the changed paths"),
            from: z.number().optional().describe("nextFrom of an earlier answer for this path"),
          }),
        ),
      }),
      execute: ({ files }) => Promise.resolve(this.read(files)),
    });
  }
}
