import { describe, expect, it } from "vitest";
import {
  compressDiff,
  compressDiffDetailed,
  compressDiffLabelled,
  countTokens,
} from "../diff/compress.js";
import type { FilePatch } from "../types.js";

/**
 * Token-decrease benchmark for `compressDiff`. Asserts that the post-refactor
 * implementation (which emits context lines exactly once) is at least 30% cheaper
 * than the pre-refactor dual-emit shape on a context-heavy fixture.
 *
 * Why a percentage instead of an absolute cap: countTokens uses a rough
 * Math.ceil(length/4) heuristic, which is volatile under small format tweaks
 * (block markers, blank lines). What we actually care about is the relative
 * win — context lines must not appear twice anymore.
 */

function makeContextHeavyHunk(contextLines: number, addLines: number, removeLines: number) {
  const lines: string[] = [];
  for (let i = 0; i < contextLines; i++) {
    lines.push(` const x${i} = ${i};`);
  }
  for (let i = 0; i < addLines; i++) {
    lines.push(`+const newConst${i} = ${i};`);
  }
  for (let i = 0; i < removeLines; i++) {
    lines.push(`-const goneConst${i} = ${i};`);
  }
  return lines.join("\n");
}

function makeFixture(): FilePatch[] {
  // representative shape: 4 files, mostly context (the worst case for the old shape)
  return [
    {
      path: "src/a.ts",
      additions: 5,
      deletions: 0,
      isBinary: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 100,
          newStart: 1,
          newLines: 105,
          content: makeContextHeavyHunk(100, 5, 0),
        },
      ],
    },
    {
      path: "src/b.ts",
      additions: 3,
      deletions: 2,
      isBinary: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 80,
          newStart: 1,
          newLines: 81,
          content: makeContextHeavyHunk(80, 3, 2),
        },
      ],
    },
    {
      path: "src/c.ts",
      additions: 0,
      deletions: 4,
      isBinary: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 60,
          newStart: 1,
          newLines: 56,
          content: makeContextHeavyHunk(60, 0, 4),
        },
      ],
    },
    {
      path: "src/d.ts",
      additions: 10,
      deletions: 10,
      isBinary: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 40,
          newStart: 1,
          newLines: 40,
          content: makeContextHeavyHunk(40, 10, 10),
        },
      ],
    },
  ];
}

/** simulate the pre-refactor dual-emit shape so the benchmark is self-contained. */
function legacyCompressedSize(patches: FilePatch[]): number {
  const parts: string[] = [];
  for (const patch of patches) {
    parts.push(`## ${patch.path}`);
    for (const hunk of patch.hunks) {
      const lines = hunk.content.split("\n");
      const oldLines: string[] = [];
      const newLines: string[] = [];
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      for (const line of lines) {
        if (line.startsWith("-")) {
          oldLines.push(`${oldLine} ${line}`);
          oldLine++;
        } else if (line.startsWith("+")) {
          newLines.push(`${newLine} ${line}`);
          newLine++;
        } else if (line.startsWith("\\")) {
          continue;
        } else if (line.startsWith("~")) {
          oldLines.push(line);
          newLines.push(line);
        } else {
          oldLines.push(`${oldLine} ${line}`);
          newLines.push(`${newLine} ${line}`);
          oldLine++;
          newLine++;
        }
      }
      if (oldLines.length > 0) {
        parts.push("__old hunk__");
        parts.push(...oldLines);
      }
      if (newLines.length > 0) {
        parts.push("__new hunk__");
        parts.push(...newLines);
      }
    }
  }
  return countTokens(parts.join("\n"));
}

describe("compressDiff token-decrease benchmark", () => {
  it("emits at least 30% fewer tokens than the pre-refactor dual-emit shape on a context-heavy fixture", () => {
    const patches = makeFixture();
    const newTokens = countTokens(compressDiff(patches, Infinity).compressed);
    const oldTokens = legacyCompressedSize(patches);

    expect(newTokens).toBeLessThan(oldTokens);

    const ratio = newTokens / oldTokens;
    expect(ratio).toBeLessThan(0.7);
  });

  it("does not duplicate context lines in the output", () => {
    const patches = makeFixture();
    const { compressed } = compressDiff(patches, Infinity);
    // pick a context line we know exists exactly once per file in the fixture
    const occurrences = compressed.split("\n").filter((l) => l.endsWith(" const x42 = 42;"));
    // x42 appears in three files (a, b, c — d only has 40 context lines so no x42)
    expect(occurrences).toHaveLength(3);
  });
});

function simplePatch(path: string, addLines: number): FilePatch {
  const content = Array.from({ length: addLines }, (_, i) => `+line ${path} ${i}`).join("\n");
  return {
    path,
    additions: addLines,
    deletions: 0,
    isBinary: false,
    hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: addLines, content }],
  };
}

describe("compressDiff emission order", () => {
  const small = simplePatch("small.ts", 2);
  const medium = simplePatch("medium.ts", 10);
  const large = simplePatch("large.ts", 30);

  it("emits files in caller order when under budget", () => {
    const a = compressDiff([small, medium, large], Infinity).compressed;
    const b = compressDiff([large, small, medium], Infinity).compressed;
    expect(a).not.toBe(b);
    expect(a.indexOf("## small.ts")).toBeLessThan(a.indexOf("## medium.ts"));
    expect(a.indexOf("## medium.ts")).toBeLessThan(a.indexOf("## large.ts"));
    expect(b.indexOf("## large.ts")).toBeLessThan(b.indexOf("## small.ts"));
  });

  it("selects largest files first when over budget but emits in caller order", () => {
    const largeTokens = countTokens(compressDiff([large], Infinity).compressed);
    const { compressed, skippedFiles } = compressDiff([small, medium, large], largeTokens);
    expect(compressed).toContain("## large.ts");
    expect(compressed).not.toContain("## small.ts");
    expect(compressed).not.toContain("## medium.ts");
    expect(skippedFiles.sort()).toEqual(["medium.ts", "small.ts"]);

    const smallTokens = countTokens(compressDiff([small], Infinity).compressed);
    const both = compressDiff([small, large], largeTokens + smallTokens + 2);
    expect(both.skippedFiles).toEqual([]);
    expect(both.compressed.indexOf("## small.ts")).toBeLessThan(
      both.compressed.indexOf("## large.ts"),
    );
  });

  it("emits a clipped partial file at its caller position", () => {
    const largeTokens = countTokens(compressDiff([large], Infinity).compressed);
    const { compressed, skippedFiles } = compressDiff([small, large], largeTokens + 9);
    expect(skippedFiles).toEqual([]);
    expect(compressed).not.toContain("small.ts 1");
    expect(compressed.indexOf("## small.ts")).toBeLessThan(compressed.indexOf("## large.ts"));
  });

  it("keeps compressDiff's return shape for existing consumers", () => {
    const result = compressDiff([small, large], Infinity);
    expect(Object.keys(result).sort()).toEqual(["compressed", "skippedFiles"]);
  });

  it("reports clipped files separately from skipped ones in the detailed view", () => {
    const largeTokens = countTokens(compressDiff([large], Infinity).compressed);
    const detailed = compressDiffDetailed([small, large], largeTokens + 9);
    expect(detailed.skippedFiles).toEqual([]);
    expect(detailed.clippedPaths).toEqual(["small.ts"]);
    expect(detailed.compressed).toBe(compressDiff([small, large], largeTokens + 9).compressed);
    expect(detailed.usedTokens).toBeLessThanOrEqual(largeTokens + 9);

    const none = compressDiffDetailed([small, medium, large], largeTokens);
    expect(none.clippedPaths).toEqual([]);
    expect(none.skippedFiles.sort()).toEqual(["medium.ts", "small.ts"]);
    expect(compressDiffDetailed([], 10)).toEqual({
      compressed: "",
      skippedFiles: [],
      clippedPaths: [],
      usedTokens: 0,
    });
  });
});

function hunks(path: string, list: [number, number, number, number, string][]): FilePatch {
  return {
    path,
    additions: 0,
    deletions: 0,
    isBinary: false,
    hunks: list.map(([oldStart, oldLines, newStart, newLines, content]) => ({
      oldStart,
      oldLines,
      newStart,
      newLines,
      content,
    })),
  };
}

describe("compressDiffLabelled", () => {
  const mixed = hunks("src/a.ts", [
    [1, 1, 1, 2, " keep\n-old\n+new\n+more"],
    [20, 2, 21, 0, "-gone\n-also"],
    [30, 0, 30, 0, "\\ No newline at end of file"],
    [40, 0, 40, 1, "+tail"],
  ]);
  const label = (_p: FilePatch, i: number) => `H${i + 1}`;

  it("leaves the unlabelled output exactly as before", () => {
    const expected = [
      "## src/a.ts",
      "__new hunk__",
      "1  keep",
      "2 +new",
      "3 +more",
      "__old hunk__",
      "2 -old",
      "__old hunk__",
      "20 -gone",
      "21 -also",
      "__new hunk__",
      "40 +tail",
    ].join("\n");
    expect(compressDiffDetailed([mixed], 10_000).compressed).toBe(expected);
    expect(compressDiff([mixed], 10_000).compressed).toBe(expected);
  });

  it("labels the first marker of each emitted hunk and reports which hunks it emitted", () => {
    const result = compressDiffLabelled([mixed], 10_000, label);
    expect(result.compressed.split("\n").filter((l) => l.startsWith("__"))).toEqual([
      "__new hunk__ [H1]",
      "__old hunk__",
      "__old hunk__ [H2]",
      "__new hunk__ [H4]",
    ]);
    // a hunk with nothing but a no-newline note prints nothing, so it is not evidence
    expect(result.emittedHunks.map((h) => h.hunkIndex)).toEqual([0, 1, 3]);
    expect(result.emittedHunks.every((h) => h.patch === mixed)).toBe(true);
  });

  it("counts labels against the budget at every size", () => {
    const big = hunks(
      "src/big.ts",
      Array.from({ length: 6 }, (_, i): [number, number, number, number, string] => [
        i * 10 + 1,
        0,
        i * 10 + 1,
        3,
        `+a${i}\n+b${i}\n+c${i}`,
      ]),
    );
    for (let budget = 1; budget <= 80; budget++) {
      const result = compressDiffLabelled([big, mixed], budget, label);
      expect(result.usedTokens).toBeLessThanOrEqual(budget);
      expect(countTokens(result.compressed)).toBeLessThanOrEqual(budget);
    }
  });

  it("never prints a labelled marker whose first line does not fit", () => {
    const two = hunks("src/two.ts", [
      [1, 0, 1, 4, "+one\n+two\n+three\n+four"],
      [50, 0, 50, 2, "+late\n+later"],
    ]);
    let sawFirstOnly = false;
    for (let budget = 1; budget <= 40; budget++) {
      const result = compressDiffLabelled([two], budget, label);
      const last = result.compressed.split("\n").at(-1) ?? "";
      expect(last.startsWith("__")).toBe(false);
      expect(last.startsWith("## ")).toBe(false);
      if (result.compressed.includes("[H1]") && !result.compressed.includes("[H2]")) {
        expect(result.emittedHunks.map((h) => h.hunkIndex)).toEqual([0]);
        sawFirstOnly = true;
      }
      if (!result.compressed.includes("[H1]")) expect(result.emittedHunks).toEqual([]);
    }
    expect(sawFirstOnly).toBe(true);
  });

  it("charges the characters actually printed, separators between files included", () => {
    const a = hunks("a", [[1, 0, 1, 1, "+ab"]]);
    const b = hunks("b", [[1, 0, 1, 1, "+ab"]]);
    const one = "## a\n__new hunk__ [H1]\n1 +ab";
    expect(countTokens(one)).toBe(7);
    const single = compressDiffLabelled([a], 7, label);
    expect(single.compressed).toBe(one);
    expect(single.usedTokens).toBe(7);
    expect(single.emittedHunks).toEqual([{ patch: a, hunkIndex: 0 }]);

    const both = compressDiffLabelled([a, b], 15, label);
    expect(countTokens(both.compressed)).toBe(15);
    expect(both.emittedHunks.map((h) => h.patch)).toEqual([a, b]);
    expect(both.usedTokens).toBe(15);

    const tight = compressDiffLabelled([a, b], 14, label);
    expect(tight.emittedHunks).toHaveLength(1);
    expect(countTokens(tight.compressed)).toBeLessThanOrEqual(14);
  });

  it.each([
    ["one small file", () => [hunks("a", [[1, 0, 1, 1, "+ab"]])]],
    [
      "two small files",
      () => [hunks("a", [[1, 0, 1, 1, "+ab"]]), hunks("b", [[1, 0, 1, 1, "+ab"]])],
    ],
    [
      "three two-line files",
      () => ["a", "b", "c"].map((p) => hunks(p, [[1, 0, 1, 2, `+${p}1\n+${p}2`]])),
    ],
    ["a long single line", () => [hunks("long.ts", [[1, 0, 1, 1, `+${"x".repeat(97)}`]])]],
    [
      "mixed hunks",
      () => [
        hunks("src/a.ts", [
          [1, 1, 1, 2, " keep\n-old\n+new\n+more"],
          [20, 2, 21, 0, "-gone\n-also"],
          [40, 0, 40, 1, "+tail"],
        ]),
        hunks("src/b.ts", [[5, 0, 5, 3, "+x\n+y\n+z"]]),
      ],
    ],
  ])("fits %s exactly at the independent token count of its full output", (_name, make) => {
    const files = make();
    const full = compressDiffLabelled(files, Infinity, label);
    const fullIds = full.compressed.match(/\[[^\]]+\]/g) ?? [];
    // counted straight from the printed text, not from the compressor's own accounting
    const exact = countTokens(full.compressed);
    const at = compressDiffLabelled(files, exact, label);
    expect(at.compressed).toBe(full.compressed);
    expect(at.usedTokens).toBe(exact);
    expect(at.emittedHunks).toEqual(full.emittedHunks);
    expect(fullIds).toHaveLength(full.emittedHunks.length);
    for (let budget = 0; budget < exact; budget++) {
      const cut = compressDiffLabelled(files, budget, label);
      expect(cut.compressed).not.toBe(full.compressed);
      expect(countTokens(cut.compressed)).toBeLessThanOrEqual(budget);
      expect(cut.usedTokens).toBe(countTokens(cut.compressed));
      // no bare id: every printed label belongs to a hunk with a shown line
      const ids = cut.compressed.match(/\[[^\]]+\]/g) ?? [];
      expect(ids).toHaveLength(cut.emittedHunks.length);
      for (const block of cut.compressed.split("\n\n").filter(Boolean)) {
        expect(block.split("\n").at(-1)?.startsWith("__")).toBe(false);
      }
    }
  });

  it("keeps legacy clipping of a newline-containing path line by line", () => {
    const odd = hunks("odd\nname.ts", [
      [1, 0, 1, 8, Array.from({ length: 8 }, (_, i) => `+line ${i}`).join("\n")],
    ]);
    const lines = compressDiffDetailed([odd], Infinity).compressed.split("\n");
    expect(lines.slice(0, 2)).toEqual(["## odd", "name.ts"]);
    for (let budget = 1; budget <= 30; budget++) {
      // the rule before labels existed: the longest prefix of lines whose per-line cost fits
      const kept: string[] = [];
      let used = 0;
      for (const line of lines) {
        const cost = countTokens(line + "\n");
        if (used + cost > budget) break;
        kept.push(line);
        used += cost;
      }
      const full = countTokens(lines.join("\n")) <= budget;
      const expected = full ? lines.join("\n") : kept.length > 1 ? kept.join("\n") : "";
      expect(compressDiffDetailed([odd], budget).compressed).toBe(expected);
    }
  });

  it("follows the patch, not the text, for a path containing a newline", () => {
    const odd = hunks("odd\n## fake.ts", [[1, 0, 1, 1, "+x"]]);
    const result = compressDiffLabelled([odd, mixed], 10_000, (p, i) =>
      p === odd ? "ODD" : `H${i + 1}`,
    );
    expect(result.compressed).toContain("__new hunk__ [ODD]");
    expect(result.emittedHunks.filter((h) => h.patch === odd).map((h) => h.hunkIndex)).toEqual([0]);
  });

  it("matches the unlabelled selection when no label is given", () => {
    const result = compressDiffLabelled([mixed], 10_000, () => undefined);
    expect(result.compressed).toBe(compressDiffDetailed([mixed], 10_000).compressed);
  });
});
