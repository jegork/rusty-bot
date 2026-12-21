import type { FilePatch } from "../types.js";

export function countTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

type LineKind = "heading" | "marker" | "content";

export interface PrintedLine {
  text: string;
  /** the hunk the line belongs to, -1 for the file heading */
  hunk: number;
  kind: LineKind;
}

// the same pieces as split("\n"), one at a time so a reader can stop early on a huge hunk
function* splitLines(content: string): Generator<string> {
  let start = 0;
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", start)) {
    yield content.slice(start, at);
    start = at + 1;
  }
  yield content.slice(start);
}

/** one patch as the model reads it, line by line: the only formatter for every view of a diff */
export function* printPatch(patch: FilePatch, label?: HunkLabel): Generator<PrintedLine> {
  yield { text: `## ${patch.path}`, hunk: -1, kind: "heading" };

  for (const [index, hunk] of patch.hunks.entries()) {
    // the label rides on the hunk's first marker so it is budgeted like any other line
    const tag = label?.(patch, index);
    const marker = (name: string, first: boolean): PrintedLine => ({
      text: first && tag ? `${name} [${tag}]` : name,
      hunk: index,
      kind: "marker",
    });
    const content = (text: string): PrintedLine => ({ text, hunk: index, kind: "content" });

    // context, additions, and sibling signatures collect into the new-side block;
    // removals collect into the old-side block. context lines are NOT duplicated
    // across blocks — the model can read context once from the new-hunk block and
    // still understand removals from the old-hunk block via line numbers.
    let hasNew = false;
    let hasOld = false;
    let newLine = hunk.newStart;
    for (const line of splitLines(hunk.content)) {
      if (line.startsWith("-")) {
        hasOld = true;
        continue;
      }
      // no-newline marker, not a line of either side
      if (line.startsWith("\\")) continue;
      if (!hasNew) yield marker("__new hunk__", true);
      hasNew = true;
      // a sibling signature annotation from tree-sitter scope expansion carries no line number:
      // it's a hint about the surrounding scope, not historical state
      yield content(line.startsWith("~") ? line : `${newLine++} ${line}`);
    }
    if (!hasOld) continue;

    yield marker("__old hunk__", !hasNew);
    let oldLine = hunk.oldStart;
    for (const line of splitLines(hunk.content)) {
      if (line.startsWith("-")) yield content(`${oldLine++} ${line}`);
      else if (!/^[+\\~]/.test(line)) oldLine++;
    }
  }
}

/** a label for a hunk's first marker, such as an evidence id; undefined leaves it bare */
export type HunkLabel = (patch: FilePatch, hunkIndex: number) => string | undefined;

/** a patch the labelled view did not show whole, with how many of its printed lines it did show */
export interface UnseenPatch {
  patch: FilePatch;
  from: number;
}

/** what the labelled view adds: the hunks it showed and the patches it did not finish */
export interface LabelledCompression extends DetailedCompression {
  emittedHunks: EmittedHunk[];
  unseen: UnseenPatch[];
}

/** a hunk whose marker and at least one of its lines made it into the compressed diff */
export interface EmittedHunk {
  patch: FilePatch;
  hunkIndex: number;
}

export interface DetailedCompression {
  compressed: string;
  /** files left out of the compressed diff entirely */
  skippedFiles: string[];
  /** files whose diff was cut short to fit the budget */
  clippedPaths: string[];
  /** estimated tokens of the compressed diff, see countTokens */
  usedTokens: number;
}

export function compressDiff(
  patches: FilePatch[],
  maxTokens: number,
): { compressed: string; skippedFiles: string[] } {
  const { compressed, skippedFiles } = compressDiffDetailed(patches, maxTokens);
  return { compressed, skippedFiles };
}

export function compressDiffDetailed(patches: FilePatch[], maxTokens: number): DetailedCompression {
  const { emittedHunks: _emitted, unseen: _unseen, ...detailed } = compress(patches, maxTokens);
  return detailed;
}

/**
 * compressDiffDetailed with a label on each hunk's first marker, counted in the budget, plus the
 * hunks actually shown. a heading or marker cut off before any of its lines is not a shown hunk
 */
export function compressDiffLabelled(
  patches: FilePatch[],
  maxTokens: number,
  label: HunkLabel,
): LabelledCompression {
  return compress(patches, maxTokens, label);
}

// countTokens is a ceiling over characters, so a labelled diff is measured in characters
const CHARS_PER_TOKEN = 4;
// the blank line that joins a file to the one before it
const SEPARATOR_CHARS = "\n\n".length;

interface Formatted {
  patch: FilePatch;
  text: string;
  tokens: number;
  /** labelled view only: the printed lines with their hunk and kind */
  lines?: { texts: string[]; hunks: number[]; kinds: LineKind[] };
  /** how many printed lines are shown: all of them, a prefix, or none */
  shown?: number;
}

function compress(patches: FilePatch[], maxTokens: number, label?: HunkLabel): LabelledCompression {
  if (patches.length === 0) {
    return {
      compressed: "",
      skippedFiles: [],
      clippedPaths: [],
      usedTokens: 0,
      emittedHunks: [],
      unseen: [],
    };
  }

  const formatted: Formatted[] = patches.map((patch) => {
    if (!label) {
      const texts: string[] = [];
      for (const line of printPatch(patch)) texts.push(line.text);
      const text = texts.join("\n");
      return { patch, text, tokens: countTokens(text) };
    }
    const lines = { texts: [] as string[], hunks: [] as number[], kinds: [] as LineKind[] };
    for (const { text, hunk, kind } of printPatch(patch, label)) {
      lines.texts.push(text);
      lines.hunks.push(hunk);
      lines.kinds.push(kind);
    }
    const text = lines.texts.join("\n");
    return { patch, text, tokens: countTokens(text), lines };
  });

  // selection favors the largest files, but emission keeps the caller's order so
  // per-pass shuffles survive into the rendered diff
  const bySize = [...formatted].sort((a, b) => b.tokens - a.tokens);

  const skippedFiles: string[] = [];
  const clippedPaths: string[] = [];
  // the plain view keeps its per-file and per-line token estimates; the labelled view charges the
  // characters it prints, separators between files included, and rounds the total once
  const labelled = label !== undefined;
  let remaining = labelled ? maxTokens * CHARS_PER_TOKEN : maxTokens;
  let usedChars = 0;
  let selected = 0;

  for (const f of bySize) {
    const separator = labelled && selected > 0 ? SEPARATOR_CHARS : 0;
    const wholeCost = labelled ? separator + f.text.length : f.tokens;
    if (wholeCost <= remaining) {
      f.shown = Infinity;
      remaining -= wholeCost;
      usedChars += wholeCost;
      selected++;
    } else if (remaining > 0) {
      // try to include partial hunks; the plain view splits the printed text exactly as it always
      // has, so a path containing a newline is clipped line by line as before
      const pieces = f.lines ? f.lines.texts : f.text.split("\n");
      const costs: number[] = [];
      let used = separator;

      for (const piece of pieces) {
        const cost = labelled
          ? piece.length + (costs.length > 0 ? 1 : 0)
          : countTokens(piece + "\n");
        if (used + cost > remaining) break;
        costs.push(cost);
        used += cost;
      }
      // a labelled marker is printed only together with a line of its hunk
      if (f.lines) {
        while (costs.length > 0 && f.lines.kinds[costs.length - 1] === "marker") {
          used -= costs.pop() ?? 0;
        }
      }

      if (costs.length > 1) {
        f.shown = costs.length;
        remaining -= used;
        usedChars += used;
        selected++;
        clippedPaths.push(f.patch.path);
      } else {
        skippedFiles.push(f.patch.path);
      }
    } else {
      skippedFiles.push(f.patch.path);
    }
  }

  const included: string[] = [];
  const emittedHunks: EmittedHunk[] = [];
  for (const f of formatted) {
    if (f.shown === undefined) continue;
    if (f.shown === Infinity) {
      included.push(f.text);
    } else {
      const pieces = f.lines ? f.lines.texts : f.text.split("\n");
      included.push(pieces.slice(0, f.shown).join("\n"));
    }
    if (!f.lines) continue;
    // lines come in hunk order, so the shown hunks are found in one pass without sorting
    const end = Math.min(f.shown, f.lines.texts.length);
    let last = -1;
    for (let i = 0; i < end; i++) {
      const hunk = f.lines.hunks[i];
      if (f.lines.kinds[i] === "content" && hunk !== last) {
        emittedHunks.push({ patch: f.patch, hunkIndex: hunk });
        last = hunk;
      }
    }
  }

  return {
    compressed: included.join("\n\n"),
    skippedFiles,
    clippedPaths,
    usedTokens: labelled ? Math.ceil(usedChars / CHARS_PER_TOKEN) : maxTokens - remaining,
    emittedHunks,
    unseen: formatted
      .filter((f) => f.shown !== Infinity)
      .map((f) => ({ patch: f.patch, from: f.shown ?? 0 })),
  };
}
