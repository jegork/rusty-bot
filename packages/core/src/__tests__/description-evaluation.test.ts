import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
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
  classifyPair,
  decide,
  labelOf,
  nearestRank,
  normalizedScore,
  planSamples,
  priceTokens,
  ratingProblems,
  revealRatings,
  summarizeLatency,
  summarizeQuality,
  type BlindCaseFacts,
  type OutputRating,
  type PipelineSample,
  type PlannedSample,
  type RatingsSheet,
  type RevealedCase,
} from "../description/evaluation/score.js";
import {
  ARTIFACTS,
  blindCase,
  blindCopy,
  checkRun,
  escapeMarkdown,
  evaluateRun,
  openEvalOut,
  renderReport,
  reportEvaluation,
  reserveEvalOut,
  writeRunArtifacts,
  type PairRecord,
  type RunMetadata,
} from "../description/evaluation/report.js";
import { caseEvidenceProblems, git } from "../description/evaluation/replay.js";
import { stampDescription } from "../description/ownership.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHALLOW = (await git(REPO, ["rev-parse", "--is-shallow-repository"])).trim() === "true";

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

/** a writer-off or writer-on run whose review and writer both did what the setting asks */
function sample(
  overrides: Partial<PipelineSample> & { writer?: "off" | "on" } = {},
): PipelineSample {
  const writer = overrides.writer ?? "off";
  return {
    caseId: "c1",
    repeat: 0,
    writer,
    order: 0,
    review: { status: "ok", exitCode: 0, summaryPosted: true },
    description: { expected: writer === "on", written: writer === "on" },
    summaryMs: 1000,
    totalMs: 1200,
    usage: {},
    toolCalls: 0,
    timeouts: 0,
    peakRequests: 1,
    refusals: 0,
    ...overrides,
  };
}

const FAILED_REVIEW = {
  status: "failed" as const,
  exitCode: null,
  summaryPosted: false,
  failure: "Error",
};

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

  // history is read from git objects only. a shallow clone, as CI checks out, holds none of these
  // commits, so there the check is skipped by name rather than passed; every local run and every
  // live run (runEvaluation checks the same evidence first) validates it in full
  it.skipIf(SHALLOW)(
    "backs every case with its own first parent and every fact with the cited line",
    async () => {
      const problems = (
        await Promise.all(HISTORICAL_CASES.map((c) => caseEvidenceProblems(REPO, c)))
      ).flat();
      expect(problems).toEqual([]);
    },
  );

  it.skipIf(SHALLOW)("finds a cited line that does not hold", async () => {
    const [c] = manifestCopy();
    c.facts[0].evidence[0].contains = "this text is in no file of the history";
    expect(await caseEvidenceProblems(REPO, c)).toEqual([
      expect.stringMatching(/does not show the cited text/),
    ]);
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

  it("classifies a pair by what the control and the writer actually did", () => {
    const off = sample();
    const on = sample({ writer: "on" });
    expect(classifyPair(off, on)).toBe("usable");
    // a successful summary is not enough: the writer-on run must have written its description
    expect(
      classifyPair(off, sample({ writer: "on", description: { expected: true, written: false } })),
    ).toBe("writer-missing");
    expect(classifyPair(sample({ description: { expected: false, written: true } }), on)).toBe(
      "unexpected-write",
    );
    expect(classifyPair(sample({ review: FAILED_REVIEW }), on)).toBe("control-failed");
    expect(
      classifyPair(
        sample({ review: FAILED_REVIEW }),
        sample({ writer: "on", review: FAILED_REVIEW }),
      ),
    ).toBe("control-failed");
    expect(classifyPair(off, sample({ writer: "on", review: FAILED_REVIEW }))).toBe(
      "introduced-failure",
    );
    // a refused or overrun request was cut short, even when the pipeline caught it and posted
    expect(classifyPair(off, sample({ writer: "on", refusals: 1 }))).toBe("truncated");
    expect(classifyPair(sample({ refusals: 2 }), on)).toBe("truncated");
  });

  it("measures delay over usable pairs only and counts the rest by kind", () => {
    const samples = [
      sample({ summaryMs: 1000 }),
      sample({ writer: "on", summaryMs: 1080 }),
      sample({ repeat: 1, summaryMs: 900 }),
      sample({ repeat: 1, writer: "on", review: FAILED_REVIEW, summaryMs: null }),
      sample({ repeat: 2, review: FAILED_REVIEW, summaryMs: null }),
      sample({ repeat: 2, writer: "on", summaryMs: 5000 }),
      sample({ repeat: 3, summaryMs: 100 }),
      sample({
        repeat: 3,
        writer: "on",
        summaryMs: 9000,
        description: { expected: true, written: false },
      }),
    ];
    const l = summarizeLatency(samples);
    expect(l.pairs).toEqual({
      usable: 1,
      "introduced-failure": 1,
      "control-failed": 1,
      "writer-missing": 1,
      "unexpected-write": 0,
      truncated: 0,
    });
    expect(l.pairedDeltaP95).toBe(80);
    expect(l.summaryP95).toEqual({ off: 1000, on: 1080 });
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
      sample({ usage: { review: { calls: 1, inputTokens: 1, outputTokens: 1 } } }),
    ]);
    expect(l.usage.on).toEqual({
      review: { calls: 2, inputTokens: 100, outputTokens: 10 },
      optional: { calls: 1, inputTokens: 50, outputTokens: 5 },
    });
    expect(l.usage.off).toEqual({ review: { calls: 1, inputTokens: 1, outputTokens: 1 } });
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

function fullSamples(onDelay: number): PipelineSample[] {
  return planSamples(
    Array.from({ length: 12 }, (_, i) => `c${i}`),
    3,
  ).map((p) => sample({ ...p, summaryMs: p.writer === "on" ? 1000 + onDelay : 1000 }));
}

describe("verdict", () => {
  it("adopts only when every rule holds", () => {
    expect(decide(fullQuality(8), summarizeLatency(fullSamples(100)))).toMatchObject({
      status: "complete",
      decision: "adopt",
      reasons: [],
    });
  });

  it("revises on too few wins or too much delay", () => {
    const fewWins = decide(
      fullQuality(ADOPTION_RULE.minWins - 1),
      summarizeLatency(fullSamples(0)),
    );
    expect(fewWins).toMatchObject({ status: "complete", decision: "revise" });
    const slow = decide(fullQuality(12), summarizeLatency(fullSamples(101)));
    expect(slow).toMatchObject({ status: "complete", decision: "revise" });
    expect(slow.status === "complete" && slow.reasons[0]).toMatch(/p95 paired summary delay 101/);
  });

  it("revises on any failed draft", () => {
    const withFailure = { ...fullQuality(12), candidateFailures: 1 };
    expect(decide(withFailure, summarizeLatency(fullSamples(0)))).toMatchObject({
      decision: "revise",
    });
  });

  it("never adopts when every summary posted but no writer-on run wrote a description", () => {
    const samples = fullSamples(0).map((s) => ({
      ...s,
      description: { ...s.description, written: false },
    }));
    const verdict = decide(fullQuality(12), summarizeLatency(samples));
    expect(verdict).toMatchObject({ status: "complete", decision: "revise" });
    expect(verdict.status === "complete" && verdict.reasons).toEqual([
      "36 writer-on runs wrote no description",
      "no usable pair measured a summary delay",
    ]);
  });

  it("never counts truncated work toward adoption", () => {
    const samples = fullSamples(0);
    samples[1] = { ...samples[1], refusals: 1 };
    const verdict = decide(fullQuality(12), summarizeLatency(samples));
    expect(verdict).toMatchObject({ status: "complete", decision: "revise" });
    expect(verdict.status === "complete" && verdict.reasons).toEqual([
      "1 pairs had a request refused or cut short by the spend gate",
    ]);
    expect(verdict.status === "complete" && verdict.latency.pairs.usable).toBe(35);
  });

  it("names a failed control apart from a failure the writer introduced", () => {
    const samples = fullSamples(0);
    samples[0] = { ...samples[0], review: FAILED_REVIEW };
    samples[2] = { ...samples[2], review: FAILED_REVIEW };
    const verdict = decide(fullQuality(12), summarizeLatency(samples));
    expect(verdict.status === "complete" && verdict.reasons).toEqual([
      "1 review failures introduced with the writer on",
      "1 comparisons lost to a failed writer-off review, not attributed to the writer",
    ]);
  });

  it("calls a writer-off run that wrote a description a broken harness, not a result", () => {
    const samples = fullSamples(0).map((s) =>
      s.writer === "off" ? { ...s, description: { ...s.description, written: true } } : s,
    );
    expect(decide(fullQuality(12), summarizeLatency(samples))).toMatchObject({ status: "broken" });
  });
});

const CASES = HISTORICAL_CASES.slice(0, 2);
const SEED = "fixed-seed";
const STAMP = { revision: "a".repeat(40), headSha: "a".repeat(40) };

function okArm(body: string, legacy = false) {
  return {
    status: "ok" as const,
    markdown: legacy
      ? `<!-- rusty-bot-description -->\n${body}`
      : stampDescription(STAMP, false, body),
    partial: false,
    diagramEmitted: false,
    durationMs: 5,
    totalTokens: 10,
    usage: null,
  };
}

function runMetadata(overrides: Partial<RunMetadata> = {}): RunMetadata {
  return {
    mode: "offline",
    createdAt: "2026-12-19T00:00:00.000Z",
    candidateRevision: "c".repeat(40),
    baselineRevision: "d".repeat(40),
    model: "m-1",
    settings: {},
    promptVariants: { candidate: { "0123456789abcdef": 2 } },
    transport: {
      baseline: {
        attempts: 2,
        inputTokens: 100,
        outputTokens: 10,
        unknownAttempts: 0,
        retainedTokens: 0,
        refusals: 0,
      },
    },
    unscopedRefusals: 0,
    seed: SEED,
    budget: { maxTokens: 1000 },
    tokensCommitted: 110,
    stoppedEarly: false,
    plannedCaseIds: CASES.map((c) => c.id),
    repeats: 3,
    provenance: { title: "the commit subject" },
    cases: CASES.map((c) => ({ caseId: c.id, status: "drafted" as const, failures: [] })),
    ...overrides,
  };
}

/** every record of a complete two-case run, as JSON values a report would read */
function records() {
  const key = assignBlind(
    CASES.map((c) => c.id),
    SEED,
  );
  const pairs: PairRecord[] = CASES.map((c) => ({
    caseId: c.id,
    baseline: okArm(`baseline body for ${c.id}`, true),
    candidate: okArm(`candidate body for ${c.id}`),
  }));
  const outputs = CASES.map((c, i) => blindCase(c, pairs[i], key));
  const samples = planSamples(
    CASES.map((c) => c.id),
    3,
  ).map((p: PlannedSample) => sample({ ...p }));
  const ratings: RatingsSheet = {
    cases: CASES.map((c) => ({
      caseId: c.id,
      A: null,
      B: null,
      [labelOf(key, c.id, "candidate")]: rating({ diagram: c.diagramUseful ? 2 : null }),
      [labelOf(key, c.id, "baseline")]: rating({
        accuracy: 1,
        diagram: c.diagramUseful ? 2 : null,
      }),
    })),
  };
  return structuredClone({
    run: runMetadata(),
    key,
    pairs,
    samples,
    outputs: { cases: outputs },
    ratings,
  }) as Record<
    "run" | "key" | "pairs" | "samples" | "outputs" | "ratings",
    // the tests tamper with them as plain JSON
    any
  >;
}

function check(raw: ReturnType<typeof records>) {
  return checkRun({ ...raw, report: undefined, verdict: undefined }, CASES);
}

function problemsOf(raw: ReturnType<typeof records>): string[] {
  const result = check(raw);
  return result.ok ? [] : result.problems;
}

describe("run records", () => {
  it("accepts a complete, consistent run", () => {
    expect(problemsOf(records())).toEqual([]);
  });

  it("strips the legacy and the v2 transport markers from the rater's copy only", () => {
    const raw = records();
    const blind = JSON.stringify(raw.outputs);
    expect(blind).not.toContain("rusty-bot-description");
    expect(JSON.stringify(raw.pairs)).toContain("rusty-bot-description:v2");
    expect(JSON.stringify(raw.pairs)).toContain("<!-- rusty-bot-description -->");
    expect(blindCopy("<!-- rusty-bot-description -->\r\nbody")).toBe("body");
    expect(blindCopy(stampDescription(STAMP, true, "body"))).toBe("body");
  });

  it("strips only the leading header and keeps the rest byte for byte", () => {
    const quoted =
      "\n## Summary  \n\n> <!-- rusty-bot-description -->\n`<!-- rusty-bot-description:v2 rev=x -->`\n\n";
    expect(blindCopy(stampDescription(STAMP, false, quoted))).toBe(quoted);
    expect(blindCopy(`<!-- rusty-bot-description -->\n${quoted}`)).toBe(quoted);
    // a marker anywhere but the start is the body's own text
    expect(blindCopy(`text\n<!-- rusty-bot-description -->\n`)).toBe(
      "text\n<!-- rusty-bot-description -->\n",
    );
  });

  it("rejects a duplicated pair standing in for a missing one", () => {
    const raw = records();
    raw.pairs[1] = structuredClone(raw.pairs[0]);
    expect(problemsOf(raw)).toEqual(
      expect.arrayContaining([
        `${CASES[0].id}: expected one pair of drafts, found 2`,
        `${CASES[1].id}: expected one pair of drafts, found 0`,
      ]),
    );
  });

  it("rejects a duplicated sample standing in for a missing one", () => {
    const raw = records();
    raw.samples[5] = structuredClone(raw.samples[4]);
    expect(problemsOf(raw)).toEqual(
      expect.arrayContaining([
        "sample 4: recorded more than once",
        "1 planned samples are missing",
      ]),
    );
  });

  it("rejects a missing writer-on sample and a sample moved to another order", () => {
    const missing = records();
    missing.samples = missing.samples.filter((s: PipelineSample) => s.order !== 1);
    expect(problemsOf(missing)).toContain("1 planned samples are missing");
    const moved = records();
    moved.samples[2].order = 99;
    expect(problemsOf(moved)).toContain("sample 99: not in the plan");
  });

  it("gives a broken verdict for malformed usage instead of throwing", () => {
    const raw = records();
    raw.samples[0].usage = { review: { calls: "many", inputTokens: -1 } };
    const result = evaluateRun(check(raw));
    expect(result.verdict.status).toBe("broken");
    expect(result.revealed).toBeNull();
  });

  it("rejects a review status that its outcome contradicts and a mismatched writer expectation", () => {
    const status = records();
    status.samples[0].review = { status: "ok", exitCode: 1, summaryPosted: true };
    expect(problemsOf(status)).toContain("sample 0: the review status does not match its outcome");
    const expectation = records();
    expectation.samples[0].description.expected = true;
    expect(problemsOf(expectation)).toContain(
      "sample 0: the writer expectation does not match its setting",
    );
  });

  it("checks the blind sheet and the statuses against the private records", () => {
    const blind = records();
    blind.outputs.cases[0].A.markdown = "a draft nobody wrote";
    expect(problemsOf(blind)).toContain(
      `${CASES[0].id}: the blind sheet does not match the private records`,
    );
    const failed = records();
    failed.outputs.cases[0].B = { failed: true, diagramEmitted: false, markdown: null };
    expect(problemsOf(failed)).toContain(
      `${CASES[0].id}: the blind sheet does not match the private records`,
    );
    const status = records();
    status.run.cases[0] = { caseId: CASES[0].id, status: "failed", failures: ["Error"] };
    expect(problemsOf(status)).toContain(`${CASES[0].id}: the status does not match the drafts`);
  });

  it("rejects other planned cases, a key that its seed does not give, and an early stop", () => {
    const order = records();
    order.run.plannedCaseIds.reverse();
    expect(problemsOf(order)).toContain(
      "the run's planned cases are not the manifest's cases in order",
    );
    const key = records();
    key.key.entries[0] = {
      ...key.key.entries[0],
      A: key.key.entries[0].B,
      B: key.key.entries[0].A,
    };
    expect(problemsOf(key)).toContain("the blind key does not match the assignment its seed gives");
    const stopped = records();
    stopped.run.stoppedEarly = true;
    expect(problemsOf(stopped)).toContain("the run stopped before its plan was done");
  });

  it("names neither an arm nor a recorded value when a record is malformed", () => {
    const raw = records();
    raw.pairs[0].baseline = {
      status: "failed",
      reason: "Error: upstream SECRET-TEXT",
      durationMs: 1,
    };
    const problems = problemsOf(raw);
    expect(problems.join("\n")).toMatch(/pairs\.json: invalid record at 0\.arm/);
    expect(problems.join("\n")).not.toMatch(/baseline|candidate|SECRET-TEXT/);
  });

  it("rejects a summary time that contradicts whether a summary was posted", () => {
    const missing = records();
    missing.samples[0].summaryMs = null;
    expect(problemsOf(missing)).toContain(
      "sample 0: the summary time does not match whether a summary was posted",
    );
    const phantom = records();
    phantom.samples[1].review = { ...FAILED_REVIEW, summaryPosted: false };
    phantom.samples[1].summaryMs = 10;
    expect(problemsOf(phantom)).toContain(
      "sample 1: the summary time does not match whether a summary was posted",
    );
  });

  it("calls a whitespace seed or a key missing a case broken instead of throwing", () => {
    for (const seed of [" ", "two words", "tab\tseed", ""]) {
      const raw = records();
      raw.run.seed = seed;
      raw.key.seed = seed;
      expect(() => check(raw), JSON.stringify(seed)).not.toThrow();
      expect(check(raw).ok, JSON.stringify(seed)).toBe(false);
    }
    const short = records();
    short.key.entries = short.key.entries.slice(1);
    expect(() => check(short)).not.toThrow();
    expect(problemsOf(short)).toContain(
      "the blind key does not match the assignment its seed gives",
    );
  });

  it("calls a request refused outside any dispatch scope broken", () => {
    const raw = records();
    raw.run.unscopedRefusals = 1;
    expect(problemsOf(raw)).toContain("1 requests were refused outside any dispatch scope");
  });

  it("reveals nothing when deciding finds the harness wrote with the writer off", () => {
    const raw = records();
    raw.samples[0].description.written = true;
    const result = evaluateRun(check(raw));
    expect(result).toMatchObject({ verdict: { status: "broken" }, revealed: null, costs: null });
  });

  it("reveals nothing from an incomplete sheet", () => {
    const raw = records();
    raw.ratings.cases[0].A = null;
    const result = evaluateRun(check(raw));
    expect(result).toMatchObject({ verdict: { status: "broken" }, revealed: null, costs: null });
  });
});

describe("report", () => {
  it("escapes markdown so model text renders as itself", () => {
    expect(escapeMarkdown("<img src=x> [a](b) **c** | d\n# e")).toBe(
      "&lt;img src=x&gt; \\[a\\]\\(b\\) \\*\\*c\\*\\* \\| d \\# e",
    );
  });

  it("renders a broken run with its problems and no seed, mapping, scores or costs", () => {
    const raw = records();
    raw.ratings.cases[0].A = null;
    const result = evaluateRun(check(raw));
    const md = renderReport(raw.run as RunMetadata, result, null);
    expect(md).toContain("## Verdict: broken evaluation");
    expect(md).toMatch(/unscored/);
    expect(md).not.toContain(SEED);
    for (const hidden of [
      "Blind seed",
      "Tokens committed",
      "## Quality",
      "## Cost",
      "Candidate label",
    ]) {
      expect(md).not.toContain(hidden);
    }
  });

  it("renders a complete run with the seed, labels and an unknown price without a card", () => {
    const raw = records();
    const result = evaluateRun(check(raw));
    expect(result.verdict).toMatchObject({ status: "complete", decision: "revise" });
    const md = renderReport(raw.run as RunMetadata, result, raw.key);
    expect(md).toContain(`Blind seed: ${escapeMarkdown(SEED)}`);
    expect(md).toContain("price unknown");
    expect(md).toContain("Candidate label");
  });

  it("keeps a price unknown while any attempt's billed usage is unknown", () => {
    const raw = records();
    raw.run.transport.baseline.unknownAttempts = 1;
    raw.run.transport.baseline.retainedTokens = 500;
    const card = {
      version: "v",
      currency: "USD" as const,
      models: { "m-1": { inputPerMillionTokens: 1, outputPerMillionTokens: 1 } },
    };
    const result = evaluateRun(check(raw), card);
    expect(result.costs?.[0]).toMatchObject({ role: "baseline", estimate: { status: "unknown" } });
  });
});

describe("output directory", () => {
  it("reserves a fresh private directory outside the checkout", async () => {
    await expect(reserveEvalOut(undefined, REPO)).rejects.toThrow(/EVAL_OUT must name/);
    await expect(reserveEvalOut("relative/out", REPO)).rejects.toThrow(/absolute/);
    await expect(reserveEvalOut(join(REPO, "packages", "fresh-out"), REPO)).rejects.toThrow(
      /outside/,
    );
    await expect(reserveEvalOut(join(await tempDir(), "no", "parent"), REPO)).rejects.toThrow(
      /parent directory must exist/,
    );
    const out = await reserveEvalOut(join(await tempDir(), "out"), REPO);
    expect((await stat(out)).mode & 0o777).toBe(0o700);
    expect((await stat(join(out, "private"))).isDirectory()).toBe(true);
    expect((await stat(join(out, "blind"))).isDirectory()).toBe(true);
  });

  it("refuses an existing, reused or linked location without writing through it", async () => {
    const dir = await tempDir();
    const existing = join(dir, "existing");
    await mkdir(existing);
    await expect(reserveEvalOut(existing, REPO)).rejects.toThrow(/already exists/);
    const out = await reserveEvalOut(join(dir, "used"), REPO);
    await expect(reserveEvalOut(out, REPO)).rejects.toThrow(/already exists/);
    const target = join(dir, "target");
    await mkdir(target);
    await symlink(target, join(dir, "link"));
    await expect(reserveEvalOut(join(dir, "link"), REPO)).rejects.toThrow(/already exists/);
    await symlink(join(dir, "nowhere"), join(dir, "dangling"));
    await expect(reserveEvalOut(join(dir, "dangling"), REPO)).rejects.toThrow(/already exists/);
    await expect(lstat(join(dir, "nowhere"))).rejects.toThrow(/ENOENT/);
    await expect(lstat(join(target, "private"))).rejects.toThrow(/ENOENT/);
  });

  it("opens an earlier run for reporting only when it is a real directory", async () => {
    const dir = await tempDir();
    const out = await reserveEvalOut(join(dir, "out"), REPO);
    await expect(openEvalOut(out, REPO)).resolves.toBe(out);
    await symlink(out, join(dir, "link"));
    await expect(openEvalOut(join(dir, "link"), REPO)).rejects.toThrow(/not a link/);
    await mkdir(join(dir, "bare"));
    await expect(openEvalOut(join(dir, "bare"), REPO)).rejects.toThrow(/private/);
  });

  it("writes records once and refuses to overwrite them", async () => {
    const out = await reserveEvalOut(join(await tempDir(), "out"), REPO);
    const raw = records();
    const artifacts = {
      run: raw.run,
      key: raw.key,
      pairs: raw.pairs,
      samples: raw.samples,
      outputs: raw.outputs.cases,
    };
    await writeRunArtifacts(out, artifacts);
    expect(JSON.parse(await readFile(join(out, ARTIFACTS.ratings), "utf8"))).toEqual({
      cases: CASES.map((c) => ({ caseId: c.id, A: null, B: null })),
    });
    expect((await stat(join(out, ARTIFACTS.key))).mode & 0o777).toBe(0o600);
    await expect(writeRunArtifacts(out, artifacts)).rejects.toThrow(/EEXIST/);
  });

  /** a reserved directory holding a two-case run's records, as the report step reads them */
  async function runDir(raw = records()): Promise<string> {
    const out = await reserveEvalOut(join(await tempDir(), "out"), REPO);
    await writeRunArtifacts(out, {
      run: raw.run,
      key: raw.key,
      pairs: raw.pairs,
      samples: raw.samples,
      outputs: raw.outputs.cases,
    });
    await writeFile(join(out, ARTIFACTS.ratings), JSON.stringify(raw.ratings));
    return out;
  }

  async function expectNothingRevealed(out: string) {
    for (const file of [ARTIFACTS.report, ARTIFACTS.verdict]) {
      const text = await readFile(join(out, file), "utf8");
      expect(text, file).toContain("broken");
      expect(text, file).not.toMatch(/fixed\\?-seed|"seed"|Blind seed|Candidate label|"entries"/);
    }
  }

  it("reports tampered seeds, keys and summary times as broken without revealing them", async () => {
    const tampers: ((raw: ReturnType<typeof records>) => void)[] = [
      (raw) => {
        raw.run.seed = "fixed seed";
        raw.key.seed = "fixed seed";
      },
      (raw) => {
        raw.key.entries = raw.key.entries.slice(1);
      },
      (raw) => {
        raw.samples[0].summaryMs = null;
      },
    ];
    for (const tamper of tampers) {
      const raw = records();
      tamper(raw);
      const out = await runDir(raw);
      await expect(reportEvaluation(out, { cases: CASES })).resolves.toMatchObject({
        status: "broken",
      });
      await expectNothingRevealed(out);
    }
  });

  it("reruns a report in place and never writes through a linked report or verdict", async () => {
    const out = await runDir();
    await expect(reportEvaluation(out, { cases: CASES })).resolves.toMatchObject({
      status: "complete",
    });
    await expect(reportEvaluation(out, { cases: CASES })).resolves.toMatchObject({
      status: "complete",
    });
    expect((await stat(join(out, ARTIFACTS.report))).mode & 0o777).toBe(0o600);
    expect((await stat(join(out, ARTIFACTS.verdict))).mode & 0o777).toBe(0o600);

    for (const file of [ARTIFACTS.report, ARTIFACTS.verdict]) {
      const elsewhere = await tempDir();
      const sentinel = join(elsewhere, "sentinel.txt");
      await writeFile(sentinel, "SENTINEL-OUTSIDE");
      const linked = await runDir();
      await symlink(sentinel, join(linked, file));
      await expect(reportEvaluation(linked, { cases: CASES })).rejects.toThrow(/link/);
      expect(await readFile(sentinel, "utf8")).toBe("SENTINEL-OUTSIDE");
      expect(await readlink(join(linked, file))).toBe(sentinel);
    }
  });
});
