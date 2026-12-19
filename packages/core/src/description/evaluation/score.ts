import { createHash } from "node:crypto";
import { z } from "zod";

export type Arm = "baseline" | "candidate";
export type BlindLabel = "A" | "B";
export const BLIND_LABELS: readonly BlindLabel[] = ["A", "B"];

export interface BlindKeyEntry {
  caseId: string;
  A: Arm;
  B: Arm;
}

/** which arm each label hides, per case; private until every rating is in */
export interface BlindKey {
  seed: string;
  entries: BlindKeyEntry[];
}

export const BlindKeySchema = z
  .object({
    seed: z.string().min(1),
    entries: z.array(
      z
        .object({
          caseId: z.string().min(1),
          A: z.enum(["baseline", "candidate"]),
          B: z.enum(["baseline", "candidate"]),
        })
        .strict()
        .refine((e) => e.A !== e.B, "a case must hide both arms"),
    ),
  })
  .strict();

/**
 * the order of a case's pair from the recorded seed alone: a hash per case rather than one shuffle
 * over the list, so adding, removing or reordering cases leaves every other case's order unchanged
 */
export function assignBlind(caseIds: readonly string[], seed: string): BlindKey {
  if (seed.trim() === "") throw new Error("a blind assignment needs a recorded seed");
  if (new Set(caseIds).size !== caseIds.length) throw new Error("case ids must be distinct");
  return {
    seed,
    entries: caseIds.map((caseId) => {
      const byte = createHash("sha256").update(`${seed}\0${caseId}`).digest()[0];
      return byte % 2 === 0
        ? { caseId, A: "baseline", B: "candidate" }
        : { caseId, A: "candidate", B: "baseline" };
    }),
  };
}

export function armOf(key: BlindKey, caseId: string, label: BlindLabel): Arm {
  const entry = key.entries.find((e) => e.caseId === caseId);
  if (!entry) throw new Error(`no blind key for case ${caseId}`);
  return entry[label];
}

export function labelOf(key: BlindKey, caseId: string, arm: Arm): BlindLabel {
  return armOf(key, caseId, "A") === arm ? "A" : "B";
}

const Score = z.number().int().min(0).max(2);

/** one reviewer's rating of one output: 0 wrong or distracting, 1 incomplete, 2 correct and useful */
export const OutputRatingSchema = z
  .object({
    accuracy: Score,
    usefulness: Score,
    concision: Score,
    /** null when the case needs no diagram and none was emitted */
    diagram: Score.nullable(),
    requiredFactsMissed: z.number().int().min(0),
    unsupportedSafetyClaims: z.number().int().min(0),
    invalidDiagram: z.boolean(),
  })
  .strict();
export type OutputRating = z.infer<typeof OutputRatingSchema>;

/** a label is null only when its output failed and there is nothing to rate */
export const CaseRatingSchema = z
  .object({
    caseId: z.string().min(1),
    A: OutputRatingSchema.nullable(),
    B: OutputRatingSchema.nullable(),
    notes: z.string().optional(),
  })
  .strict();
export type CaseRating = z.infer<typeof CaseRatingSchema>;

export const RatingsSheetSchema = z.object({ cases: z.array(CaseRatingSchema) }).strict();
export type RatingsSheet = z.infer<typeof RatingsSheetSchema>;

/** what the rater may know about an output: whether it exists and whether it drew a diagram */
export interface BlindOutputFacts {
  failed: boolean;
  diagramEmitted: boolean;
}

export interface BlindCaseFacts {
  caseId: string;
  diagramUseful: boolean;
  A: BlindOutputFacts;
  B: BlindOutputFacts;
}

/** every problem that keeps a ratings sheet from being complete; empty when it is */
export function ratingProblems(facts: readonly BlindCaseFacts[], sheet: RatingsSheet): string[] {
  const problems: string[] = [];
  const byCase = new Map<string, CaseRating>();
  for (const rating of sheet.cases) {
    if (byCase.has(rating.caseId)) problems.push(`${rating.caseId}: rated more than once`);
    byCase.set(rating.caseId, rating);
  }
  const known = new Set(facts.map((f) => f.caseId));
  for (const id of byCase.keys()) if (!known.has(id)) problems.push(`${id}: not in this run`);
  for (const f of facts) {
    const rating = byCase.get(f.caseId);
    if (!rating) {
      problems.push(`${f.caseId}: unscored`);
      continue;
    }
    for (const label of BLIND_LABELS) {
      const out = f[label];
      const r = rating[label];
      if (out.failed) {
        if (r !== null) problems.push(`${f.caseId} ${label}: a failed output cannot be rated`);
        continue;
      }
      if (r === null) {
        problems.push(`${f.caseId} ${label}: unscored`);
        continue;
      }
      if (f.diagramUseful && r.diagram === null) {
        problems.push(`${f.caseId} ${label}: this case needs a diagram score`);
      }
      if (!f.diagramUseful && !out.diagramEmitted && r.diagram !== null) {
        problems.push(`${f.caseId} ${label}: omit the diagram score when none is needed or drawn`);
      }
      // an unneeded diagram is a distraction by definition
      if (!f.diagramUseful && out.diagramEmitted && r.diagram !== 0) {
        problems.push(`${f.caseId} ${label}: an unneeded diagram scores 0`);
      }
      if (!out.diagramEmitted && r.invalidDiagram) {
        problems.push(`${f.caseId} ${label}: no diagram was drawn to be invalid`);
      }
    }
  }
  return problems;
}

/** the rating as a share of what it could reach, 0 to 1 */
export function normalizedScore(r: OutputRating): number {
  const earned = r.accuracy + r.usefulness + r.concision + (r.diagram ?? 0);
  const possible = 6 + (r.diagram === null ? 0 : 2);
  return earned / possible;
}

export type CaseOutcome =
  | "candidate-wins"
  | "baseline-wins"
  | "tie"
  | "candidate-failed"
  | "baseline-failed"
  | "both-failed";

export interface RevealedCase {
  caseId: string;
  baseline: OutputRating | null;
  candidate: OutputRating | null;
  outcome: CaseOutcome;
}

/** ratings by arm; call only on a complete sheet */
export function revealRatings(key: BlindKey, sheet: RatingsSheet): RevealedCase[] {
  return sheet.cases.map((rating) => {
    const baseline = rating[labelOf(key, rating.caseId, "baseline")];
    const candidate = rating[labelOf(key, rating.caseId, "candidate")];
    return { caseId: rating.caseId, baseline, candidate, outcome: compare(baseline, candidate) };
  });
}

function compare(baseline: OutputRating | null, candidate: OutputRating | null): CaseOutcome {
  if (!baseline && !candidate) return "both-failed";
  if (!candidate) return "candidate-failed";
  if (!baseline) return "baseline-failed";
  const delta = normalizedScore(candidate) - normalizedScore(baseline);
  // scores are small fractions; a difference below this is the same score
  if (Math.abs(delta) < 1e-9) return "tie";
  return delta > 0 ? "candidate-wins" : "baseline-wins";
}

export interface QualitySummary {
  cases: number;
  wins: number;
  losses: number;
  ties: number;
  candidateFailures: number;
  baselineFailures: number;
  /** mean accuracy over cases where both arms were rated, so a failure cannot move it */
  meanAccuracy: { baseline: number | null; candidate: number | null; pairedCases: number };
  candidate: {
    requiredFactsMissed: number;
    unsupportedSafetyClaims: number;
    invalidDiagrams: number;
  };
  baseline: {
    requiredFactsMissed: number;
    unsupportedSafetyClaims: number;
    invalidDiagrams: number;
  };
}

function tally(ratings: (OutputRating | null)[]) {
  const rated = ratings.filter((r): r is OutputRating => r !== null);
  return {
    requiredFactsMissed: rated.reduce((n, r) => n + r.requiredFactsMissed, 0),
    unsupportedSafetyClaims: rated.reduce((n, r) => n + r.unsupportedSafetyClaims, 0),
    invalidDiagrams: rated.filter((r) => r.invalidDiagram).length,
  };
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

export function summarizeQuality(cases: readonly RevealedCase[]): QualitySummary {
  const paired = cases.filter((c) => c.baseline && c.candidate);
  const count = (o: CaseOutcome) => cases.filter((c) => c.outcome === o).length;
  return {
    cases: cases.length,
    // a draft the baseline failed to produce is a case the candidate won
    wins: count("candidate-wins") + count("baseline-failed"),
    losses: count("baseline-wins") + count("candidate-failed"),
    ties: count("tie"),
    candidateFailures: count("candidate-failed") + count("both-failed"),
    baselineFailures: count("baseline-failed") + count("both-failed"),
    meanAccuracy: {
      baseline: mean(paired.map((c) => c.baseline?.accuracy ?? 0)),
      candidate: mean(paired.map((c) => c.candidate?.accuracy ?? 0)),
      pairedCases: paired.length,
    },
    candidate: tally(cases.map((c) => c.candidate)),
    baseline: tally(cases.map((c) => c.baseline)),
  };
}

export type WriterSetting = "off" | "on";

export interface PlannedSample {
  caseId: string;
  repeat: number;
  writer: WriterSetting;
  /** position in the whole run, so order effects can be read back */
  order: number;
}

/**
 * every case runs writer off and on `repeats` times; which goes first alternates by case and
 * repeat, so a warm-up or a provider slowdown lands on both settings alike
 */
export function planSamples(caseIds: readonly string[], repeats = 3): PlannedSample[] {
  const planned: PlannedSample[] = [];
  for (let repeat = 0; repeat < repeats; repeat++) {
    caseIds.forEach((caseId, i) => {
      const order: WriterSetting[] = (i + repeat) % 2 === 0 ? ["off", "on"] : ["on", "off"];
      for (const writer of order) planned.push({ caseId, repeat, writer, order: planned.length });
    });
  }
  return planned;
}

export interface RoleUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface PipelineSample {
  caseId: string;
  repeat: number;
  writer: WriterSetting;
  order: number;
  status: "ok" | "failed";
  /** a bounded reason, never a prompt or a model answer */
  failure?: string;
  /** from the start of the run to the summary comment; null when none was posted */
  summaryMs: number | null;
  totalMs: number;
  /** keyed by request priority: review, or optional for the title and description writers */
  usage: Record<string, RoleUsage>;
  toolCalls: number;
  timeouts: number;
  peakRequests: number;
  descriptionWritten: boolean;
}

/** nearest-rank percentile: the smallest value with at least p% of the values at or below it */
export function nearestRank(values: readonly number[], p: number): number | null {
  if (!(p > 0 && p <= 100)) throw new RangeError("a percentile is above 0 and at most 100");
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

export interface PairedDelta {
  caseId: string;
  repeat: number;
  /** writer on minus writer off, to the summary */
  deltaMs: number;
}

/** only pairs where both runs posted a summary; any other pair is counted, not guessed */
export function pairedDeltas(samples: readonly PipelineSample[]): {
  deltas: PairedDelta[];
  unpaired: number;
} {
  const key = (s: { caseId: string; repeat: number }) => `${s.caseId}\0${s.repeat}`;
  const groups = new Map<string, { off?: PipelineSample; on?: PipelineSample }>();
  for (const s of samples) {
    const g = groups.get(key(s)) ?? {};
    g[s.writer] = s;
    groups.set(key(s), g);
  }
  const deltas: PairedDelta[] = [];
  let unpaired = 0;
  for (const { off, on } of groups.values()) {
    if (
      off?.status !== "ok" ||
      on?.status !== "ok" ||
      off.summaryMs === null ||
      on.summaryMs === null
    ) {
      unpaired++;
      continue;
    }
    deltas.push({ caseId: on.caseId, repeat: on.repeat, deltaMs: on.summaryMs - off.summaryMs });
  }
  return { deltas, unpaired };
}

export interface LatencySummary {
  samples: number;
  failures: { off: number; on: number };
  /** a pair whose writer-on run failed while its writer-off run did not */
  reviewFailuresIntroduced: number;
  summaryP50: { off: number | null; on: number | null };
  summaryP95: { off: number | null; on: number | null };
  totalP95: { off: number | null; on: number | null };
  pairedDeltaP50: number | null;
  pairedDeltaP95: number | null;
  unpaired: number;
  peakRequests: number;
  timeouts: { off: number; on: number };
  toolCalls: { off: number; on: number };
  usage: { off: Record<string, RoleUsage>; on: Record<string, RoleUsage> };
}

function addUsage(into: Record<string, RoleUsage>, from: Record<string, RoleUsage>): void {
  for (const [role, u] of Object.entries(from)) {
    const total = (into[role] ??= { calls: 0, inputTokens: 0, outputTokens: 0 });
    total.calls += u.calls;
    total.inputTokens += u.inputTokens;
    total.outputTokens += u.outputTokens;
  }
}

export function summarizeLatency(samples: readonly PipelineSample[]): LatencySummary {
  const of = (writer: WriterSetting) => samples.filter((s) => s.writer === writer);
  const okSummary = (writer: WriterSetting) =>
    of(writer)
      .filter((s) => s.status === "ok" && s.summaryMs !== null)
      .map((s) => s.summaryMs ?? 0);
  const okTotal = (writer: WriterSetting) =>
    of(writer)
      .filter((s) => s.status === "ok")
      .map((s) => s.totalMs);
  const { deltas, unpaired } = pairedDeltas(samples);
  const introduced = samples.filter(
    (on) =>
      on.writer === "on" &&
      on.status === "failed" &&
      samples.some(
        (off) =>
          off.writer === "off" &&
          off.caseId === on.caseId &&
          off.repeat === on.repeat &&
          off.status === "ok",
      ),
  ).length;
  const usage = { off: {}, on: {} };
  for (const s of samples) addUsage(usage[s.writer], s.usage);
  const sum = (writer: WriterSetting, pick: (s: PipelineSample) => number) =>
    of(writer).reduce((n, s) => n + pick(s), 0);
  return {
    samples: samples.length,
    failures: {
      off: of("off").filter((s) => s.status === "failed").length,
      on: of("on").filter((s) => s.status === "failed").length,
    },
    reviewFailuresIntroduced: introduced,
    summaryP50: { off: nearestRank(okSummary("off"), 50), on: nearestRank(okSummary("on"), 50) },
    summaryP95: { off: nearestRank(okSummary("off"), 95), on: nearestRank(okSummary("on"), 95) },
    totalP95: { off: nearestRank(okTotal("off"), 95), on: nearestRank(okTotal("on"), 95) },
    pairedDeltaP50: nearestRank(
      deltas.map((d) => d.deltaMs),
      50,
    ),
    pairedDeltaP95: nearestRank(
      deltas.map((d) => d.deltaMs),
      95,
    ),
    unpaired,
    peakRequests: samples.reduce((n, s) => Math.max(n, s.peakRequests), 0),
    timeouts: { off: sum("off", (s) => s.timeouts), on: sum("on", (s) => s.timeouts) },
    toolCalls: { off: sum("off", (s) => s.toolCalls), on: sum("on", (s) => s.toolCalls) },
    usage,
  };
}

/** an operator's prices, versioned so a report can say which card it used */
export const RateCardSchema = z
  .object({
    version: z.string().min(1),
    currency: z.literal("USD"),
    models: z.record(
      z.string().min(1),
      z
        .object({
          inputPerMillionTokens: z.number().nonnegative(),
          outputPerMillionTokens: z.number().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
export type RateCard = z.infer<typeof RateCardSchema>;

export type CostEstimate =
  | {
      status: "priced";
      usd: number;
      rateCardVersion: string;
      inputTokens: number;
      outputTokens: number;
    }
  | { status: "unknown"; reason: string; inputTokens: number; outputTokens: number };

/** tokens always; dollars only from an operator's rate card that lists the model */
export function priceTokens(
  model: string,
  tokens: { inputTokens: number; outputTokens: number },
  card: RateCard | undefined,
): CostEstimate {
  const { inputTokens, outputTokens } = tokens;
  if (!card) return { status: "unknown", reason: "no rate card", inputTokens, outputTokens };
  // an own key only, so a model named like an object builtin is never priced
  const rate = Object.hasOwn(card.models, model) ? card.models[model] : undefined;
  if (!rate) {
    return { status: "unknown", reason: "model not on the rate card", inputTokens, outputTokens };
  }
  const usd =
    (inputTokens * rate.inputPerMillionTokens + outputTokens * rate.outputPerMillionTokens) / 1e6;
  return { status: "priced", usd, rateCardVersion: card.version, inputTokens, outputTokens };
}

export const ADOPTION_RULE = {
  minWins: 8,
  maxUnsupportedSafetyClaims: 0,
  maxInvalidDiagrams: 0,
  maxReviewFailuresIntroduced: 0,
  /** the p95 paired delay to the summary, as a share of the writer-off p95 */
  maxP95DelayShare: 0.1,
} as const;

export interface EvaluationExpectation {
  cases: number;
  samples: number;
}

export type Verdict =
  | {
      status: "complete";
      decision: "adopt" | "revise";
      /** every rule that was not met; empty when adopting */
      reasons: string[];
      quality: QualitySummary;
      latency: LatencySummary;
    }
  | {
      status: "broken";
      /** why no decision can be drawn: missing records or ratings, not a bad result */
      problems: string[];
    };

/**
 * adopt only when every rule holds; any failed draft or failed rule is a revise. an evaluation
 * with missing pairs, samples or ratings is broken rather than negative, so a gap never reads as
 * a verdict either way
 */
export function decide(
  expected: EvaluationExpectation,
  quality: QualitySummary | null,
  latency: LatencySummary,
  problems: readonly string[] = [],
): Verdict {
  const broken = [...problems];
  if (!quality) broken.push("the ratings are incomplete");
  else if (quality.cases !== expected.cases) {
    broken.push(`expected ${expected.cases} rated cases, found ${quality.cases}`);
  }
  if (latency.samples !== expected.samples) {
    broken.push(`expected ${expected.samples} pipeline samples, found ${latency.samples}`);
  }
  if (broken.length > 0 || !quality) return { status: "broken", problems: broken };

  const reasons: string[] = [];
  if (quality.wins < ADOPTION_RULE.minWins) {
    reasons.push(`won ${quality.wins} of ${quality.cases}, needs ${ADOPTION_RULE.minWins}`);
  }
  if (quality.candidateFailures > 0) {
    reasons.push(`${quality.candidateFailures} candidate drafts failed`);
  }
  // a failed baseline draft leaves that case without a comparison, so it blocks adoption too
  if (quality.baselineFailures > 0) {
    reasons.push(`${quality.baselineFailures} baseline drafts failed`);
  }
  if (quality.candidate.unsupportedSafetyClaims > ADOPTION_RULE.maxUnsupportedSafetyClaims) {
    reasons.push(`${quality.candidate.unsupportedSafetyClaims} unsupported safety claims`);
  }
  const { baseline, candidate } = quality.meanAccuracy;
  if (baseline === null || candidate === null) {
    reasons.push("no case had both arms rated, so accuracy cannot be compared");
  } else if (candidate < baseline) {
    reasons.push(`mean accuracy fell from ${baseline.toFixed(2)} to ${candidate.toFixed(2)}`);
  }
  if (quality.candidate.invalidDiagrams > ADOPTION_RULE.maxInvalidDiagrams) {
    reasons.push(`${quality.candidate.invalidDiagrams} broken diagrams emitted`);
  }
  if (latency.failures.on > 0 || latency.failures.off > 0) {
    reasons.push(
      `${latency.failures.off + latency.failures.on} pipeline samples failed (${latency.failures.on} with the writer on)`,
    );
  }
  if (latency.reviewFailuresIntroduced > ADOPTION_RULE.maxReviewFailuresIntroduced) {
    reasons.push(`${latency.reviewFailuresIntroduced} review failures introduced by the writer`);
  }
  if (latency.unpaired > 0) reasons.push(`${latency.unpaired} sample pairs have no summary delay`);
  const offP95 = latency.summaryP95.off;
  const deltaP95 = latency.pairedDeltaP95;
  if (offP95 === null || deltaP95 === null) {
    reasons.push("no paired summary delay could be measured");
  } else if (deltaP95 > offP95 * ADOPTION_RULE.maxP95DelayShare) {
    reasons.push(
      `p95 paired summary delay ${deltaP95} ms exceeds ${ADOPTION_RULE.maxP95DelayShare * 100}% of the writer-off p95 ${offP95} ms`,
    );
  }
  return {
    status: "complete",
    decision: reasons.length === 0 ? "adopt" : "revise",
    reasons,
    quality,
    latency,
  };
}
