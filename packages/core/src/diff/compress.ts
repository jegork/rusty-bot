import type { FilePatch } from "../types.js";

export function countTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** a printed line and the hunk it belongs to; -1 for the file heading */
interface FormattedLine {
  text: string;
  hunk: number;
  kind: "heading" | "marker" | "content";
}

function formatLines(patch: FilePatch, label?: HunkLabel): FormattedLine[] {
  const out: FormattedLine[] = [{ text: `## ${patch.path}`, hunk: -1, kind: "heading" }];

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
      out.push({
        text: first && tag ? `${marker} [${tag}]` : marker,
        hunk: index,
        kind: "marker",
      });
      first = false;
      for (const text of body) out.push({ text, hunk: index, kind: "content" });
    };
    block("__new hunk__", newSideLines);
    block("__old hunk__", oldRemovedLines);
  });

  return out;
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

function compress(
  patches: FilePatch[],
  maxTokens: number,
  label?: HunkLabel,
): DetailedCompression & { emittedHunks: EmittedHunk[] } {
  if (patches.length === 0) {
    return { compressed: "", skippedFiles: [], clippedPaths: [], usedTokens: 0, emittedHunks: [] };
  }

  const formatted = patches.map((p) => {
    const lines = formatLines(p, label);
    return {
      patch: p,
      lines,
      text: lines.map((l) => l.text).join("\n"),
      tokens: 0,
      emitted: undefined as FormattedLine[] | undefined,
    };
  });

  for (const f of formatted) {
    f.tokens = countTokens(f.text);
  }

  // selection favors the largest files, but emission keeps the caller's order so
  // per-pass shuffles survive into the rendered diff
  const bySize = [...formatted].sort((a, b) => b.tokens - a.tokens);

  const skippedFiles: string[] = [];
  const clippedPaths: string[] = [];
  let remaining = maxTokens;

  for (const f of bySize) {
    if (f.tokens <= remaining) {
      f.emitted = f.lines;
      remaining -= f.tokens;
    } else if (remaining > 0) {
      // try to include partial hunks
      const clipped: FormattedLine[] = [];
      let usedTokens = 0;

      for (const line of f.lines) {
        const lineTokens = countTokens(line.text + "\n");
        if (usedTokens + lineTokens > remaining) break;
        clipped.push(line);
        usedTokens += lineTokens;
      }

      if (clipped.length > 1) {
        f.emitted = clipped;
        remaining -= usedTokens;
        clippedPaths.push(f.patch.path);
      } else {
        skippedFiles.push(f.patch.path);
      }
    } else {
      skippedFiles.push(f.patch.path);
    }
  }

  const included = formatted.flatMap((f) =>
    f.emitted === undefined ? [] : [f.emitted.map((l) => l.text).join("\n")],
  );
  const emittedHunks = formatted.flatMap((f) => {
    const shown = new Set((f.emitted ?? []).filter((l) => l.kind === "content").map((l) => l.hunk));
    return [...shown].sort((a, b) => a - b).map((hunkIndex) => ({ patch: f.patch, hunkIndex }));
  });

  return {
    compressed: included.join("\n\n"),
    skippedFiles,
    clippedPaths,
    usedTokens: maxTokens - remaining,
    emittedHunks,
  };
}
