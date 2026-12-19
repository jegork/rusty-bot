import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASELINE_SHA,
  CaseClassSchema,
  HISTORICAL_CASES,
  SYNTHETIC_CASES,
  SyntheticKindSchema,
  parseManifest,
  type HistoricalCase,
} from "../description/evaluation/cases.js";
import {
  ADOPTION_RULE,
  armOf,
  assignBlind,
  decide,
  labelOf,
  nearestRank,
  normalizedScore,
  pairedDeltas,
  planSamples,
  priceTokens,
  ratingProblems,
  revealRatings,
  summarizeLatency,
  summarizeQuality,
  type BlindCaseFacts,
  type OutputRating,
  type PipelineSample,
  type RatingsSheet,
  type RevealedCase,
} from "../description/evaluation/score.js";
import {
  ARTIFACTS,
  escapeMarkdown,
  evaluateRun,
  renderReport,
  resolveEvalOut,
  writeRunArtifacts,
  type ReportInput,
  type RunMetadata,
} from "../description/evaluation/report.js";
import { git } from "../description/evaluation/replay.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "desc-eval-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function rating(overrides: Partial<OutputRating> = {}): OutputRating {
  return {
    accuracy: 2,
    usefulness: 2,
    concision: 2,
    diagram: null,
    requiredFactsMissed: 0,
    unsupportedSafetyClaims: 0,
    invalidDiagram: false,
    ...overrides,
  };
}

function sample(overrides: Partial<PipelineSample>): PipelineSample {
  return {
    caseId: "c1",
    repeat: 0,
    writer: "off",
    order: 0,
    status: "ok",
    summaryMs: 1000,
    totalMs: 1200,
    usage: {},
    toolCalls: 0,
    timeouts: 0,
    peakRequests: 1,
    descriptionWritten: false,
    ...overrides,
  };
}

function manifestCopy(): HistoricalCase[] {
  return structuredClone(HISTORICAL_CASES) as HistoricalCase[];
}

describe("comparison manifest", () => {
  it("holds twelve distinct cases covering every change class", () => {
    expect(HISTORICAL_CASES).toHaveLength(12);
    expect(new Set(HISTORICAL_CASES.map((c) => c.sha)).size).toBe(12);
    for (const cls of CaseClassSchema.options) {
      expect(HISTORICAL_CASES.some((c) => c.class === cls)).toBe(true);
    }
    for (const required of ["0d7746c", "0e2f797", "9429835", "42bd9a9", "327f249", "78a81b3"]) {
      expect(HISTORICAL_CASES.some((c) => c.sha.startsWith(required))).toBe(true);
    }
  });

  it("rejects a duplicate sha", () => {
    const cases = manifestCopy();
    cases[1].sha = cases[0].sha;
    expect(() => parseManifest(cases)).toThrow(/duplicate sha/);
  });

  it("rejects a fact without evidence and a short sha", () => {
    const missing = manifestCopy();
    missing[0].facts[0].evidence = [];
    expect(() => parseManifest(missing)).toThrow(/a fact needs evidence/);
    const short = manifestCopy();
    short[0].sha = "0d7746c";
    expect(() => parseManifest(short)).toThrow(/full 40-character sha/);
  });

  it("rejects a set that leaves a change class out", () => {
    const cases = manifestCopy().map((c) =>
      c.class === "docs-only" ? { ...c, class: "small-fix" as const } : c,
    );
    expect(() => parseManifest(cases)).toThrow(/no case of class docs-only/);
  });

  it("names no secret values", () => {
    const text = JSON.stringify([HISTORICAL_CASES, SYNTHETIC_CASES]);
    expect(text).not.toMatch(
      /gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN|xox[bp]-/,
    );
  });

  it("keeps synthetic edge cases apart from the historical set, one per kind", () => {
    const historical = new Set(HISTORICAL_CASES.map((c) => c.id));
    expect(SYNTHETIC_CASES.every((c) => !historical.has(c.id))).toBe(true);
    expect(new Set(SYNTHETIC_CASES.map((c) => c.kind))).toEqual(
      new Set(SyntheticKindSchema.options),
    );
  });

  // history is read from git objects only; a shallow clone holds none of these commits
  it("backs every case with its own first parent and every fact with the cited line", async () => {
    const shallow = (await git(REPO, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
    if (shallow) {
      expect(shallow).toBe(true);
      return;
    }
    for (const c of HISTORICAL_CASES) {
      await expect(
        git(REPO, ["merge-base", "--is-ancestor", c.sha, BASELINE_SHA]),
        `${c.id} must be reachable from the baseline`,
      ).resolves.toBe("");
      expect(c.sha).not.toBe(BASELINE_SHA);
      const parents = (await git(REPO, ["rev-list", "--parents", "-n", "1", c.sha]))
        .trim()
        .split(" ");
      expect(parents[1], `${c.id} first parent`).toBe(c.parent);
      for (const fact of c.facts) {
        for (const e of fact.evidence) {
          const rev = e.side === "after" ? c.sha : c.parent;
          const lines = (await git(REPO, ["cat-file", "blob", `${rev}:${e.path}`])).split("\n");
          expect(lines[e.line - 1], `${c.id} ${e.path}:${e.line} (${e.side})`).toContain(
            e.contains,
          );
        }
      }
    }
  });
});

describe("blind assignment", () => {
  it("round-trips the mapping from a recorded seed", () => {
    const ids = HISTORICAL_CASES.map((c) => c.id);
    const key = assignBlind(ids, "seed-1");
    expect(assignBlind(ids, "seed-1")).toEqual(key);
    for (const id of ids) {
      expect(armOf(key, id, labelOf(key, id, "baseline"))).toBe("baseline");
      expect(armOf(key, id, labelOf(key, id, "candidate"))).toBe("candidate");
      expect(armOf(key, id, "A")).not.toBe(armOf(key, id, "B"));
    }
    // both orders occur over twelve cases, and a case keeps its order however the list is sorted
    expect(new Set(key.entries.map((e) => e.A)).size).toBe(2);
    expect(
      assignBlind([...ids].reverse(), "seed-1").entries.find((e) => e.caseId === ids[0]),
    ).toEqual(key.entries[0]);
    expect(assignBlind(ids, "seed-2")).not.toEqual(key);
  });

  it("refuses an empty seed and duplicate case ids", () => {
    expect(() => assignBlind(["a"], " ")).toThrow(/seed/);
    expect(() => assignBlind(["a", "a"], "s")).toThrow(/distinct/);
  });

  it("reveals ratings by arm only through the key", () => {
    const key = assignBlind(["c1"], "s");
    const candidateLabel = labelOf(key, "c1", "candidate");
    const baselineLabel = labelOf(key, "c1", "baseline");
    const sheet: RatingsSheet = {
      cases: [
        {
          caseId: "c1",
          A: null,
          B: null,
          [candidateLabel]: rating({ accuracy: 2 }),
          [baselineLabel]: rating({ accuracy: 1 }),
        },
      ],
    };
    const [revealed] = revealRatings(key, sheet);
    expect(revealed.candidate?.accuracy).toBe(2);
    expect(revealed.baseline?.accuracy).toBe(1);
    expect(revealed.outcome).toBe("candidate-wins");
  });
});

describe("rating sheet", () => {
  const facts = (overrides: Partial<BlindCaseFacts> = {}): BlindCaseFacts[] => [
    {
      caseId: "c1",
      diagramUseful: false,
      A: { failed: false, diagramEmitted: false },
      B: { failed: false, diagramEmitted: false },
      ...overrides,
    },
  ];

  it("accepts a complete sheet and names every gap in an incomplete one", () => {
    expect(
      ratingProblems(facts(), { cases: [{ caseId: "c1", A: rating(), B: rating() }] }),
    ).toEqual([]);
    expect(ratingProblems(facts(), { cases: [{ caseId: "c1", A: rating(), B: null }] })).toEqual([
      "c1 B: unscored",
    ]);
    expect(ratingProblems(facts(), { cases: [] })).toEqual(["c1: unscored"]);
    expect(
      ratingProblems(facts(), {
        cases: [
          { caseId: "c1", A: rating(), B: rating() },
          { caseId: "zz", A: null, B: null },
        ],
      }),
    ).toEqual(["zz: not in this run"]);
  });

  it("keeps a failed output unrated", () => {
    const failed = facts({ B: { failed: true, diagramEmitted: false } });
    expect(ratingProblems(failed, { cases: [{ caseId: "c1", A: rating(), B: null }] })).toEqual([]);
    expect(ratingProblems(failed, { cases: [{ caseId: "c1", A: rating(), B: rating() }] })).toEqual(
      ["c1 B: a failed output cannot be rated"],
    );
  });

  it("omits the diagram score unless the case needs one or a distracting diagram was drawn", () => {
    expect(
      ratingProblems(facts(), {
        cases: [{ caseId: "c1", A: rating({ diagram: 2 }), B: rating() }],
      }),
    ).toEqual(["c1 A: omit the diagram score when none is needed or drawn"]);
    const distracting = facts({ A: { failed: false, diagramEmitted: true } });
    expect(
      ratingProblems(distracting, { cases: [{ caseId: "c1", A: rating(), B: rating() }] }),
    ).toEqual(["c1 A: an unneeded diagram scores 0"]);
    expect(
      ratingProblems(distracting, {
        cases: [{ caseId: "c1", A: rating({ diagram: 0 }), B: rating() }],
      }),
    ).toEqual([]);
    expect(
      ratingProblems(facts({ diagramUseful: true }), {
        cases: [{ caseId: "c1", A: rating(), B: rating({ diagram: 1 }) }],
      }),
    ).toEqual(["c1 A: this case needs a diagram score"]);
  });

  it("normalizes over the criteria that apply", () => {
    expect(normalizedScore(rating())).toBe(1);
    expect(normalizedScore(rating({ accuracy: 1, diagram: null }))).toBeCloseTo(5 / 6);
    expect(normalizedScore(rating({ diagram: 0 }))).toBeCloseTo(6 / 8);
  });
});

describe("quality summary", () => {
  it("reports ties and keeps every failure", () => {
    const cases: RevealedCase[] = [
      { caseId: "a", baseline: rating(), candidate: rating(), outcome: "tie" },
      {
        caseId: "b",
        baseline: rating({ accuracy: 1 }),
        candidate: rating(),
        outcome: "candidate-wins",
      },
      { caseId: "c", baseline: rating(), candidate: null, outcome: "candidate-failed" },
      { caseId: "d", baseline: null, candidate: rating(), outcome: "baseline-failed" },
      { caseId: "e", baseline: null, candidate: null, outcome: "both-failed" },
    ];
    const q = summarizeQuality(cases);
    expect(q).toMatchObject({
      cases: 5,
      wins: 2,
      losses: 1,
      ties: 1,
      candidateFailures: 2,
      baselineFailures: 2,
      meanAccuracy: { baseline: 1.5, candidate: 2, pairedCases: 2 },
    });
  });

  it("tracks missed facts, unsupported safety claims and invalid diagrams apart", () => {
    const q = summarizeQuality([
      {
        caseId: "a",
        baseline: rating({ requiredFactsMissed: 2 }),
        candidate: rating({ unsupportedSafetyClaims: 1, invalidDiagram: true, diagram: 0 }),
        outcome: "baseline-wins",
      },
    ]);
    expect(q.baseline).toEqual({
      requiredFactsMissed: 2,
      unsupportedSafetyClaims: 0,
      invalidDiagrams: 0,
    });
    expect(q.candidate).toEqual({
      requiredFactsMissed: 0,
      unsupportedSafetyClaims: 1,
      invalidDiagrams: 1,
    });
  });
});

describe("latency", () => {
  it("takes nearest-rank percentiles", () => {
    const values = [35, 20, 15, 50, 40];
    expect(nearestRank(values, 5)).toBe(15);
    expect(nearestRank(values, 30)).toBe(20);
    expect(nearestRank(values, 40)).toBe(20);
    expect(nearestRank(values, 50)).toBe(35);
    expect(nearestRank(values, 95)).toBe(50);
    expect(nearestRank(values, 100)).toBe(50);
    expect(nearestRank([7], 95)).toBe(7);
    expect(nearestRank([], 50)).toBeNull();
    expect(() => nearestRank(values, 0)).toThrow(RangeError);
    expect(() => nearestRank(values, 101)).toThrow(RangeError);
  });

  it("plans 72 samples with the order alternating by case and repeat", () => {
    const ids = HISTORICAL_CASES.map((c) => c.id);
    const plan = planSamples(ids, 3);
    expect(plan).toHaveLength(72);
    expect(plan.map((p) => p.order)).toEqual([...plan.keys()]);
    for (const id of ids) {
      for (const repeat of [0, 1, 2]) {
        const pair = plan.filter((p) => p.caseId === id && p.repeat === repeat);
        expect(pair.map((p) => p.writer).sort()).toEqual(["off", "on"]);
      }
    }
    const firstOf = (id: string, repeat: number) =>
      plan.find((p) => p.caseId === id && p.repeat === repeat)?.writer;
    expect(firstOf(ids[0], 0)).toBe("off");
    expect(firstOf(ids[1], 0)).toBe("on");
    expect(firstOf(ids[0], 1)).toBe("on");
  });

  it("pairs runs by case and repeat and counts the ones it cannot pair", () => {
    const samples = [
      sample({ writer: "off", summaryMs: 1000 }),
      sample({ writer: "on", summaryMs: 1080 }),
      sample({ repeat: 1, writer: "off", summaryMs: 900 }),
      sample({ repeat: 1, writer: "on", status: "failed", summaryMs: null }),
    ];
    expect(pairedDeltas(samples)).toEqual({
      deltas: [{ caseId: "c1", repeat: 0, deltaMs: 80 }],
      unpaired: 1,
    });
    const l = summarizeLatency(samples);
    expect(l.reviewFailuresIntroduced).toBe(1);
    expect(l.failures).toEqual({ off: 0, on: 1 });
    expect(l.pairedDeltaP95).toBe(80);
  });

  it("sums model usage by role", () => {
    const l = summarizeLatency([
      sample({
        writer: "on",
        usage: {
          review: { calls: 2, inputTokens: 100, outputTokens: 10 },
          optional: { calls: 1, inputTokens: 50, outputTokens: 5 },
        },
        peakRequests: 3,
      }),
      sample({
        writer: "on",
        repeat: 1,
        usage: { review: { calls: 1, inputTokens: 1, outputTokens: 1 } },
      }),
    ]);
    expect(l.usage.on).toEqual({
      review: { calls: 3, inputTokens: 101, outputTokens: 11 },
      optional: { calls: 1, inputTokens: 50, outputTokens: 5 },
    });
    expect(l.peakRequests).toBe(3);
  });
});

describe("cost", () => {
  const card = {
    version: "2026-12",
    currency: "USD" as const,
    models: { "m-1": { inputPerMillionTokens: 3, outputPerMillionTokens: 15 } },
  };

  it("reports tokens with an unknown price when there is no card or the model is not on it", () => {
    const tokens = { inputTokens: 1_000_000, outputTokens: 100_000 };
    expect(priceTokens("m-1", tokens, undefined)).toEqual({
      status: "unknown",
      reason: "no rate card",
      ...tokens,
    });
    expect(priceTokens("other", tokens, card)).toMatchObject({ status: "unknown" });
    expect(priceTokens("constructor", tokens, card)).toMatchObject({ status: "unknown" });
    expect(priceTokens("m-1", tokens, card)).toEqual({
      status: "priced",
      usd: 4.5,
      rateCardVersion: "2026-12",
      ...tokens,
    });
  });
});

function fullQuality(wins: number) {
  return summarizeQuality(
    Array.from({ length: 12 }, (_, i) => ({
      caseId: `c${i}`,
      baseline: rating({ accuracy: 1 }),
      candidate: i < wins ? rating() : rating({ accuracy: 1 }),
      outcome: i < wins ? ("candidate-wins" as const) : ("tie" as const),
    })),
  );
}

function fullLatency(onDelay: number) {
  const samples: PipelineSample[] = [];
  for (let i = 0; i < 12; i++) {
    for (let repeat = 0; repeat < 3; repeat++) {
      samples.push(sample({ caseId: `c${i}`, repeat, writer: "off", summaryMs: 1000 }));
      samples.push(sample({ caseId: `c${i}`, repeat, writer: "on", summaryMs: 1000 + onDelay }));
    }
  }
  return summarizeLatency(samples);
}

describe("verdict", () => {
  const expected = { cases: 12, samples: 72 };

  it("adopts only when every rule holds", () => {
    expect(decide(expected, fullQuality(8), fullLatency(100))).toMatchObject({
      status: "complete",
      decision: "adopt",
      reasons: [],
    });
  });

  it("revises on too few wins or too much delay", () => {
    const fewWins = decide(expected, fullQuality(ADOPTION_RULE.minWins - 1), fullLatency(0));
    expect(fewWins).toMatchObject({ status: "complete", decision: "revise" });
    const slow = decide(expected, fullQuality(12), fullLatency(101));
    expect(slow).toMatchObject({ status: "complete", decision: "revise" });
    expect(slow.status === "complete" && slow.reasons[0]).toMatch(/p95 paired summary delay 101/);
  });

  it("revises on any failed draft", () => {
    const q = fullQuality(12);
    const withFailure = { ...q, candidateFailures: 1 };
    expect(decide(expected, withFailure, fullLatency(0))).toMatchObject({ decision: "revise" });
  });

  it("calls missing samples or ratings broken, not negative", () => {
    expect(decide(expected, null, fullLatency(0))).toEqual({
      status: "broken",
      problems: ["the ratings are incomplete"],
    });
    const short = decide({ cases: 12, samples: 73 }, fullQuality(12), fullLatency(0));
    expect(short).toMatchObject({ status: "broken" });
  });
});

describe("report", () => {
  it("escapes markdown so model text renders as itself", () => {
    expect(escapeMarkdown("<img src=x> [a](b) **c** | d\n# e")).toBe(
      "&lt;img src=x&gt; \\[a\\]\\(b\\) \\*\\*c\\*\\* \\| d \\# e",
    );
  });

  it("keeps the output directory outside the checkout and absolute", async () => {
    await expect(resolveEvalOut(undefined, REPO)).rejects.toThrow(/EVAL_OUT must name/);
    await expect(resolveEvalOut("relative/out", REPO)).rejects.toThrow(/absolute/);
    await expect(resolveEvalOut(join(REPO, "packages"), REPO)).rejects.toThrow(/outside/);
    const dir = await tempDir();
    const out = await resolveEvalOut(join(dir, "out"), REPO);
    expect((await stat(out)).mode & 0o777).toBe(0o700);
  });

  function runMetadata(caseIds: string[]): RunMetadata {
    return {
      mode: "offline",
      createdAt: "2026-12-19T00:00:00.000Z",
      candidateRevision: "c".repeat(40),
      baselineRevision: BASELINE_SHA,
      model: "m-1",
      settings: {},
      promptHashes: { baseline: "b", candidate: "c" },
      seed: "s",
      maxTokens: null,
      expected: { cases: caseIds.length, samples: caseIds.length * 6 },
      cases: caseIds.map((caseId) => ({ caseId, status: "drafted" })),
    };
  }

  it("writes records once and refuses to overwrite them", async () => {
    const out = await resolveEvalOut(join(await tempDir(), "out"), REPO);
    const artifacts = {
      run: runMetadata(["c1"]),
      key: assignBlind(["c1"], "s"),
      pairs: [],
      samples: [],
      outputs: [],
    };
    await writeRunArtifacts(out, artifacts);
    expect(JSON.parse(await readFile(join(out, ARTIFACTS.ratings), "utf8"))).toEqual({ cases: [] });
    expect((await stat(join(out, ARTIFACTS.key))).mode & 0o777).toBe(0o600);
    await expect(writeRunArtifacts(out, artifacts)).rejects.toThrow(/EEXIST/);
  });

  it("renders a broken run with its problems and model text escaped", () => {
    const run = runMetadata(["c<1>"]);
    const input: ReportInput = {
      run,
      key: assignBlind(["c<1>"], "s"),
      pairs: [],
      samples: [],
      facts: [],
      ratings: null,
      problems: [],
    };
    const result = evaluateRun(input);
    expect(result.verdict.status).toBe("broken");
    const md = renderReport(run, result);
    expect(md).toContain("## Verdict: broken evaluation");
    expect(md).toContain("c&lt;1&gt;: no paired drafts");
    expect(md).not.toContain("<1>");
    expect(md).toContain("price unknown");
  });
});
