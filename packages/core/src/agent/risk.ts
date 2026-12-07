import type { ReviewResult, RiskAssessment, RiskLevel } from "../types.js";
import type { RiskAxes } from "./schema.js";

export const RISK_LEVELS: readonly RiskLevel[] = ["low", "medium", "high"];

const SCOPE_RANK: Record<RiskAxes["scope"], number> = {
  one_user: 0,
  one_feature: 1,
  everyone: 2,
};
const DETECTABILITY_RANK: Record<RiskAxes["detectability"], number> = {
  immediate: 0,
  monitored: 1,
  silent: 2,
};
const REVERSIBILITY_RANK: Record<RiskAxes["reversibility"], number> = {
  redeploy: 0,
  rerun: 1,
  repair: 2,
};

type AxisCondition = { [K in keyof RiskAxes]?: RiskAxes[K] | RiskAxes[K][] };

/**
 * One line of a level policy. `any`: at least one listed axis has a listed
 * value. `all`: every listed axis has a listed value. `anyReason`: at least one
 * reason tag is listed (case-insensitive). The keys present must all hold; a
 * rule with none of them is the catch-all. An axis may list one value or an
 * array, meaning any of those values.
 */
export interface RiskRule {
  level: RiskLevel;
  any?: AxisCondition;
  all?: AxisCondition;
  anyReason?: string[];
}

export type RiskAnswers = RiskAxes & { reasons?: readonly string[] };

const AXES = ["scope", "detectability", "reversibility"] as const;

// the bot's own policy, used when the repo sets no `risk.rules`: any axis at
// its worst makes the change high, all three at their best make it low
export const DEFAULT_RISK_RULES: readonly RiskRule[] = [
  { level: "high", any: { scope: "everyone", detectability: "silent", reversibility: "repair" } },
  {
    level: "low",
    all: { scope: "one_user", detectability: "immediate", reversibility: "redeploy" },
  },
  { level: "medium" },
];

export function isCatchAllRule(rule: RiskRule): boolean {
  return rule.any === undefined && rule.all === undefined && rule.anyReason === undefined;
}

function normalizeReason(reason: string): string {
  return reason.trim().toLowerCase();
}

function axisHolds(condition: AxisCondition, axis: (typeof AXES)[number], answers: RiskAxes) {
  const expected = condition[axis];
  if (expected === undefined) return undefined;
  return (Array.isArray(expected) ? expected : [expected]).some((v) => v === answers[axis]);
}

function ruleMatches(rule: RiskRule, answers: RiskAnswers): boolean {
  const { any, all, anyReason } = rule;
  if (any && !AXES.some((axis) => axisHolds(any, axis, answers) === true)) return false;
  if (all && !AXES.every((axis) => axisHolds(all, axis, answers) !== false)) return false;
  if (anyReason) {
    const listed = new Set(anyReason.map(normalizeReason));
    if (!(answers.reasons ?? []).some((r) => listed.has(normalizeReason(r)))) return false;
  }
  return true;
}

// the level lives in code, not in the model: the first rule that matches the
// answers sets it. repo rules are validated to end in a catch-all
export function deriveRiskLevel(
  answers: RiskAnswers,
  rules: readonly RiskRule[] = DEFAULT_RISK_RULES,
): RiskLevel {
  const rule = rules.find((r) => ruleMatches(r, answers));
  if (!rule) throw new Error("no risk rule matched; the last rule must be a catch-all");
  return rule.level;
}

export function compareRiskLevels(a: RiskLevel, b: RiskLevel): number {
  return RISK_LEVELS.indexOf(a) - RISK_LEVELS.indexOf(b);
}

/** the higher of two levels, ignoring a missing one */
export function maxRiskLevel(
  a: RiskLevel | null | undefined,
  b: RiskLevel | null | undefined,
): RiskLevel | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return compareRiskLevels(a, b) >= 0 ? a : b;
}

function worstOf<K extends string>(rank: Record<K, number>, values: K[]): K {
  return values.reduce((worst, v) => (rank[v] > rank[worst] ? v : worst));
}

// consensus passes, diff chunks and an incremental re-review each answer the
// three questions for what they saw; the PR as a whole is as risky as its
// riskiest part. the level is evaluated once, on the merged answers, so a
// stored level from an older rule set never leaks through
export function mergeRiskAssessments(
  results: ReviewResult[],
  rules: readonly RiskRule[] = DEFAULT_RISK_RULES,
): RiskAssessment | undefined {
  const assessments = results.flatMap((r) => (r.riskAssessment ? [r.riskAssessment] : []));
  if (assessments.length === 0) return undefined;

  const axes: RiskAxes = {
    scope: worstOf(
      SCOPE_RANK,
      assessments.map((a) => a.scope),
    ),
    detectability: worstOf(
      DETECTABILITY_RANK,
      assessments.map((a) => a.detectability),
    ),
    reversibility: worstOf(
      REVERSIBILITY_RANK,
      assessments.map((a) => a.reversibility),
    ),
  };

  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const reason of assessments.flatMap((a) => a.reasons)) {
    const key = normalizeReason(reason);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    reasons.push(reason.trim());
  }

  const level = deriveRiskLevel({ ...axes, reasons }, rules);

  // the justification that argued for the merged level explains it best
  const representative = assessments.find((a) => a.level === level) ?? assessments[0];

  return { ...axes, level, reasons, justification: representative.justification };
}

export type RiskLabelResult =
  | { status: "ok"; level: RiskLevel }
  | { status: "missing" }
  | { status: "ambiguous"; levels: RiskLevel[] };

/** read the author's risk level from PR labels such as `risk:high` */
export function readRiskLabel(labels: string[], prefix: string): RiskLabelResult {
  const normalizedPrefix = prefix.toLowerCase();
  const levels: RiskLevel[] = [];
  for (const label of labels) {
    const normalized = label.trim().toLowerCase();
    if (!normalized.startsWith(normalizedPrefix)) continue;
    const value = normalized.slice(normalizedPrefix.length).trim();
    const level = RISK_LEVELS.find((l) => l === value);
    if (level && !levels.includes(level)) levels.push(level);
  }
  if (levels.length === 0) return { status: "missing" };
  if (levels.length > 1) return { status: "ambiguous", levels };
  return { status: "ok", level: levels[0] };
}
