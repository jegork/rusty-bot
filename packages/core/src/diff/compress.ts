import type { FilePatch } from "../types.js";

export function countTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

type LineKind = "heading" | "marker" | "content";
type LineSink = (text: string, hunk: number, kind: LineKind) => void;

// one formatter for both views: ordinary calls collect only the strings, labelled calls also
// learn which hunk each printed line belongs to
function formatPatch(patch: FilePatch, sink: LineSink, label?: HunkLabel): void {
  sink(`## ${patch.path}`, -1, "heading");

  patch.hunks.forEach((hunk, index) => {
    const lines = hunk.content.split("\n");
    // context, additions, and sibling signatures collect into the new-side block;
    // removals collect into the old-side block. context lines are NOT duplicated
    // across blocks — the model can read context once from the new-hunk block and
    // still understand removals from the old-hunk block via line numbers.
    const oldRemovedLines: string[] = [];
    const newSideLines: string[] = [];
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;

    for (const line of lines) {
      if (line.startsWith("-")) {
        oldRemovedLines.push(`${oldLine} ${line}`);
        oldLine++;
      } else if (line.startsWith("+")) {
        newSideLines.push(`${newLine} ${line}`);
        newLine++;
      } else if (line.startsWith("\\")) {
        // no-newline marker, keep in whichever section was last
        continue;
      } else if (line.startsWith("~")) {
        // sibling signature annotation from tree-sitter scope expansion. emit without
        // line number, do not advance counters. only needed in the new-side block —
        // it's a hint about the surrounding scope, not historical state.
        newSideLines.push(line);
      } else {
        // unchanged context: advance both counters but emit only on the new side.
        newSideLines.push(`${newLine} ${line}`);
        oldLine++;
        newLine++;
      }
    }

    // the label rides on the hunk's first marker so it is budgeted like any other line
    const tag = label?.(patch, index);
    let first = true;
    const block = (marker: string, body: string[]) => {
      if (body.length === 0) return;
      sink(first && tag ? `${marker} [${tag}]` : marker, index, "marker");
      first = false;
      for (const text of body) sink(text, index, "content");
    };
    block("__new hunk__", newSideLines);
    block("__old hunk__", oldRemovedLines);
  });
}

/** a label for a hunk's first marker, such as an evidence id; undefined leaves it bare */
export type HunkLabel = (patch: FilePatch, hunkIndex: number) => string | undefined;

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
  const { emittedHunks: _emitted, ...detailed } = compress(patches, maxTokens);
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
): DetailedCompression & { emittedHunks: EmittedHunk[] } {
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

function compress(
  patches: FilePatch[],
  maxTokens: number,
  label?: HunkLabel,
): DetailedCompression & { emittedHunks: EmittedHunk[] } {
  if (patches.length === 0) {
    return { compressed: "", skippedFiles: [], clippedPaths: [], usedTokens: 0, emittedHunks: [] };
  }

  const formatted: Formatted[] = patches.map((patch) => {
    if (!label) {
      const texts: string[] = [];
      formatPatch(patch, (t) => texts.push(t));
      const text = texts.join("\n");
      return { patch, text, tokens: countTokens(text) };
    }
    const lines = { texts: [] as string[], hunks: [] as number[], kinds: [] as LineKind[] };
    formatPatch(
      patch,
      (t, h, k) => {
        lines.texts.push(t);
        lines.hunks.push(h);
        lines.kinds.push(k);
      },
      label,
    );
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
  };
}
