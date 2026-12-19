import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { HISTORICAL_CASES, type HistoricalCase } from "./cases.js";
import {
  BlindKeySchema,
  FailureLabelSchema,
  PipelineSampleSchema,
  RatingsSheetSchema,
  RateCardSchema,
  RoleUsageSchema,
  SeedSchema,
  assignBlind,
  decide,
  labelOf,
  normalizedScore,
  planSamples,
  priceTokens,
  ratingProblems,
  revealRatings,
  summarizeLatency,
  summarizeQuality,
  type BlindCaseFacts,
  type BlindKey,
  type CostEstimate,
  type PipelineSample,
  type RateCard,
  type RatingsSheet,
  type RevealedCase,
  type Verdict,
} from "./score.js";

export const SAMPLE_REPEATS = 3;
const FullSha = z.string().regex(/^[0-9a-f]{40}$/);
const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const PromptHash = z.string().regex(/^[0-9a-f]{16}$/);
const DispatchRoleSchema = z.enum(["baseline", "candidate", "review", "optional"]);

/** one arm's draft for one case; a failure keeps only a bounded label and is never dropped */
export const ArmResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      markdown: z.string().min(1),
      partial: z.boolean(),
      diagramEmitted: z.boolean(),
      durationMs: Count,
      totalTokens: Count,
      /** null when the arm reports only a total */
      usage: RoleUsageSchema.nullable(),
    })
    .strict(),
  z.object({ status: z.literal("failed"), reason: FailureLabelSchema, durationMs: Count }).strict(),
]);
export type ArmResult = z.infer<typeof ArmResultSchema>;

export const PairRecordSchema = z
  .object({ caseId: z.string().min(1), baseline: ArmResultSchema, candidate: ArmResultSchema })
  .strict();
export type PairRecord = z.infer<typeof PairRecordSchema>;

export const CaseRunStatusSchema = z
  .object({
    caseId: z.string().min(1),
    /** drafted by both arms, or the bounded labels of the drafts that failed */
    status: z.enum(["drafted", "failed"]),
    failures: z.array(FailureLabelSchema),
  })
  .strict();
export type CaseRunStatus = z.infer<typeof CaseRunStatusSchema>;

/** model traffic as the transport saw it, per role; never a prompt or an answer */
export const TransportUsageSchema = z
  .object({
    attempts: Count,
    inputTokens: Count,
    outputTokens: Count,
    /** attempts whose billed usage is unknown, so their whole reservation was kept */
    unknownAttempts: Count,
    retainedTokens: Count,
    /** requests refused, denied by a budget or billed past their bound */
    refusals: Count,
  })
  .strict();
export type TransportUsage = z.infer<typeof TransportUsageSchema>;

/** what a reader needs to reproduce the run; never a credential, prompt, answer or error text */
export const RunMetadataSchema = z
  .object({
    mode: z.enum(["offline", "live"]),
    createdAt: z.string().min(1),
    candidateRevision: FullSha,
    baselineRevision: FullSha,
    model: z.string().min(1),
    settings: z.record(z.string(), z.unknown()),
    /** hashes of the system prompt and tool names actually sent, counted per role */
    promptVariants: z.partialRecord(DispatchRoleSchema, z.record(PromptHash, Count)),
    transport: z.partialRecord(DispatchRoleSchema, TransportUsageSchema),
    /** refusals no arm or sample could be charged with; any is a harness fault */
    unscopedRefusals: Count,
    seed: SeedSchema,
    budget: z.record(z.string(), Count),
    tokensCommitted: Count,
    /** true when dispatch stopped before the plan was done; such a run decides nothing */
    stoppedEarly: z.boolean(),
    plannedCaseIds: z.array(z.string().min(1)),
    repeats: z.literal(SAMPLE_REPEATS),
    /** what the metadata holds per case, in place of invented history */
    provenance: z.record(z.string(), z.string()),
    cases: z.array(CaseRunStatusSchema),
  })
  .strict();
export type RunMetadata = z.infer<typeof RunMetadataSchema>;

const BlindSideSchema = z
  .object({ failed: z.boolean(), diagramEmitted: z.boolean(), markdown: z.string().nullable() })
  .strict();

/** what the rater sees for one case: the question, the ground truth, and two unnamed outputs */
export const BlindCaseSchema = z
  .object({
    caseId: z.string().min(1),
    title: z.string(),
    reviewerQuestion: z.string(),
    requiredFacts: z.array(z.string()),
    prohibitedClaims: z.array(z.string()),
    diagramUseful: z.boolean(),
    A: BlindSideSchema,
    B: BlindSideSchema,
  })
  .strict();
export type BlindCase = z.infer<typeof BlindCaseSchema>;
const BlindOutputsSchema = z.object({ cases: z.array(BlindCaseSchema) }).strict();

export const PRIVATE_DIR = "private";
export const BLIND_DIR = "blind";
export const ARTIFACTS = {
  run: join(PRIVATE_DIR, "run.json"),
  key: join(PRIVATE_DIR, "key.json"),
  pairs: join(PRIVATE_DIR, "pairs.json"),
  samples: join(PRIVATE_DIR, "samples.json"),
  outputs: join(BLIND_DIR, "outputs.json"),
  ratings: join(BLIND_DIR, "ratings.json"),
  report: "report.md",
  verdict: "verdict.json",
} as const;

// the ownership header a draft starts with, legacy or v2; it would name the arm to a rater
const LEADING_HEADER =
  /^(?:<!-- rusty-bot-description:v\d+ [^\n]*? -->\n|<!-- rusty-bot-description -->[ \t]*(?:\r?\n)?)/;

/** the text a rater sees: the draft without its leading header, the rest byte for byte */
export function blindCopy(markdown: string): string {
  return markdown.replace(LEADING_HEADER, "");
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * a fresh private directory for one run, made before anything is spent: an absolute path outside
 * the checkout that does not exist yet. mkdir without recursion fails on any existing entry,
 * a symlink included, so a reused or redirected location is refused rather than written through
 */
export async function reserveEvalOut(
  raw: string | undefined,
  checkoutRoot: string,
): Promise<string> {
  const value = raw?.trim() ?? "";
  if (value === "") throw new Error("EVAL_OUT must name the private output directory");
  if (!isAbsolute(value)) throw new Error("EVAL_OUT must be an absolute path");
  const name = basename(value);
  if (name === "" || name === "." || name === "..")
    throw new Error("EVAL_OUT must name a directory");
  const parent = await realpath(dirname(value)).catch(() => {
    throw new Error("EVAL_OUT's parent directory must exist");
  });
  const out = join(parent, name);
  if (isInside(await realpath(checkoutRoot), out)) {
    throw new Error("EVAL_OUT must be outside the checkout");
  }
  try {
    await mkdir(out, { mode: 0o700 });
  } catch (err) {
    if ((err as { code?: unknown }).code === "EEXIST") {
      throw new Error("EVAL_OUT already exists; every run needs a fresh directory");
    }
    throw err;
  }
  await mkdir(join(out, PRIVATE_DIR), { mode: 0o700 });
  await mkdir(join(out, BLIND_DIR), { mode: 0o700 });
  return out;
}

async function assertRealDirectory(path: string, what: string): Promise<void> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`${what} must be an existing directory, not a link`);
}

/** an earlier run's directory, for reporting only: it must exist and must not be redirected */
export async function openEvalOut(raw: string | undefined, checkoutRoot: string): Promise<string> {
  const value = raw?.trim() ?? "";
  if (value === "" || !isAbsolute(value)) throw new Error("EVAL_OUT must be an absolute path");
  await assertRealDirectory(value, "EVAL_OUT");
  const out = await realpath(value);
  if (isInside(await realpath(checkoutRoot), out)) {
    throw new Error("EVAL_OUT must be outside the checkout");
  }
  await assertRealDirectory(join(out, PRIVATE_DIR), "EVAL_OUT/private");
  await assertRealDirectory(join(out, BLIND_DIR), "EVAL_OUT/blind");
  return out;
}

// records are write-once so nothing overwrites a run's results or a rater's work; an exclusive
// create also refuses an existing link rather than following it
async function writeJson(out: string, file: string, value: unknown): Promise<void> {
  await writeFile(join(out, file), JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
}

/**
 * the report and verdict are derived and may be redone after the sheet is fixed. each is written
 * to a fresh private file and renamed into place, so a rerun replaces it whole and a link put in
 * its place is refused, never written through
 */
async function writeDerived(out: string, file: string, text: string): Promise<void> {
  const target = join(out, file);
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isFile()) {
    throw new Error(`${file} is a link or not a regular file; refusing to write through it`);
  }
  const fresh = join(out, `.${file}.${randomBytes(8).toString("hex")}.tmp`);
  await writeFile(fresh, text, { flag: "wx", mode: 0o600 });
  await rename(fresh, target);
}

export interface RunArtifacts {
  run: RunMetadata;
  key: BlindKey;
  pairs: PairRecord[];
  samples: PipelineSample[];
  outputs: BlindCase[];
}

/** a blank sheet: every label is null until a person rates it; a failed output stays null */
export function ratingsTemplate(outputs: readonly BlindCase[]): RatingsSheet {
  return { cases: outputs.map((c) => ({ caseId: c.caseId, A: null, B: null })) };
}

/** writes into a directory reserveEvalOut made for this run */
export async function writeRunArtifacts(out: string, artifacts: RunArtifacts): Promise<void> {
  await writeJson(out, ARTIFACTS.run, artifacts.run);
  await writeJson(out, ARTIFACTS.key, artifacts.key);
  await writeJson(out, ARTIFACTS.pairs, artifacts.pairs);
  await writeJson(out, ARTIFACTS.samples, artifacts.samples);
  await writeJson(out, ARTIFACTS.outputs, { cases: artifacts.outputs });
  await writeJson(out, ARTIFACTS.ratings, ratingsTemplate(artifacts.outputs));
}

/** the rater's view of one case, built only from the manifest and the drafts' blind copies */
export function blindCase(c: HistoricalCase, pair: PairRecord, key: BlindKey): BlindCase {
  const side = (arm: "baseline" | "candidate") => {
    const r = pair[arm];
    return r.status === "ok"
      ? { failed: false, diagramEmitted: r.diagramEmitted, markdown: blindCopy(r.markdown) }
      : { failed: true, diagramEmitted: false, markdown: null };
  };
  const aArm = labelOf(key, c.id, "baseline") === "A" ? "baseline" : "candidate";
  return {
    caseId: c.id,
    title: c.title,
    reviewerQuestion: c.reviewerQuestion,
    requiredFacts: c.facts.map((f) => f.claim),
    prohibitedClaims: c.prohibitedClaims,
    diagramUseful: c.diagramUseful,
    A: side(aArm),
    B: side(aArm === "baseline" ? "candidate" : "baseline"),
  };
}

const CHARS_TO_ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/** text that renders as itself in static markdown: no html, links, emphasis, tables or headings */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/[&<>]/g, (c) => CHARS_TO_ENTITY[c] ?? c)
    .replace(/[\\`*_{}[\]()#+\-.!|~]/g, (c) => `\\${c}`);
}

/** records that passed every check; aggregation only ever sees these */
export interface ValidRun {
  run: RunMetadata;
  key: BlindKey;
  pairs: PairRecord[];
  samples: PipelineSample[];
  outputs: BlindCase[];
  ratings: RatingsSheet;
  facts: BlindCaseFacts[];
}

export type RunCheck = { ok: true; run: ValidRun } | { ok: false; problems: string[] };

// an issue's code and path only: never a value or key from the file, and never which arm, so a
// broken report cannot unblind the sheet
function schemaProblems(file: string, error: z.ZodError): string[] {
  return error.issues.slice(0, 3).map((i) => {
    const path = i.path
      .map((s) =>
        typeof s === "number"
          ? String(s)
          : s === "baseline" || s === "candidate"
            ? "arm"
            : typeof s === "string" && /^[a-zA-Z]{1,40}$/.test(s)
              ? s
              : "?",
      )
      .join(".");
    return `${file}: invalid record at ${path || "top level"} (${i.code})`;
  });
}

function keyOf(s: { caseId: string; repeat: number; writer: string; order: number }): string {
  return `${s.caseId}|${s.repeat}|${s.writer}|${s.order}`;
}

/**
 * every check the records must pass before anything is revealed: schemas, the exact planned cases
 * in order, the blind key recomputed from its seed, one pair per case, exactly the planned samples
 * and the blind sheet agreeing with the private records. problems never name an arm
 */
export function checkRun(
  raw: Record<keyof typeof ARTIFACTS, unknown>,
  cases: readonly HistoricalCase[],
): RunCheck {
  const problems: string[] = [];
  const parse = <T>(file: string, schema: z.ZodType<T>, value: unknown): T | null => {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    problems.push(...schemaProblems(file, parsed.error));
    return null;
  };
  const run = parse(ARTIFACTS.run, RunMetadataSchema, raw.run);
  const key = parse(ARTIFACTS.key, BlindKeySchema, raw.key);
  const pairs = parse(ARTIFACTS.pairs, z.array(PairRecordSchema), raw.pairs);
  const samples = parse(ARTIFACTS.samples, z.array(PipelineSampleSchema), raw.samples);
  const outputs = parse(ARTIFACTS.outputs, BlindOutputsSchema, raw.outputs);
  const ratings = parse(ARTIFACTS.ratings, RatingsSheetSchema, raw.ratings);
  if (!run || !key || !pairs || !samples || !outputs || !ratings) return { ok: false, problems };

  const ids = cases.map((c) => c.id);
  if (!isDeepStrictEqual(run.plannedCaseIds, ids)) {
    problems.push("the run's planned cases are not the manifest's cases in order");
  }
  if (run.stoppedEarly) problems.push("the run stopped before its plan was done");
  if (run.unscopedRefusals > 0) {
    problems.push(`${run.unscopedRefusals} requests were refused outside any dispatch scope`);
  }
  let expectedKey: BlindKey | null;
  try {
    expectedKey = assignBlind(ids, run.seed);
  } catch {
    expectedKey = null;
  }
  // only a key that covers every planned case is used to rebuild the blind sheet below
  const keyMatches =
    expectedKey !== null &&
    key.seed === run.seed &&
    isDeepStrictEqual(key.entries, expectedKey.entries);
  if (!keyMatches) problems.push("the blind key does not match the assignment its seed gives");

  const pairCount = new Map<string, number>();
  for (const p of pairs) pairCount.set(p.caseId, (pairCount.get(p.caseId) ?? 0) + 1);
  for (const id of ids) {
    const n = pairCount.get(id) ?? 0;
    if (n !== 1) problems.push(`${id}: expected one pair of drafts, found ${n}`);
  }
  for (const id of pairCount.keys())
    if (!ids.includes(id)) problems.push(`${id}: drafts for an unplanned case`);

  const planned = new Set(planSamples(ids, SAMPLE_REPEATS).map(keyOf));
  const seen = new Set<string>();
  for (const s of samples) {
    const k = keyOf(s);
    if (!planned.has(k)) problems.push(`sample ${s.order}: not in the plan`);
    else if (seen.has(k)) problems.push(`sample ${s.order}: recorded more than once`);
    seen.add(k);
    if (s.description.expected !== (s.writer === "on")) {
      problems.push(`sample ${s.order}: the writer expectation does not match its setting`);
    }
    const succeeded =
      s.review.exitCode === 0 && s.review.summaryPosted && s.review.failure === undefined;
    if ((s.review.status === "ok") !== succeeded) {
      problems.push(`sample ${s.order}: the review status does not match its outcome`);
    }
    if (s.review.summaryPosted !== (s.summaryMs !== null)) {
      problems.push(
        `sample ${s.order}: the summary time does not match whether a summary was posted`,
      );
    }
  }
  const missing = [...planned].filter((k) => !seen.has(k)).length;
  if (missing > 0) problems.push(`${missing} planned samples are missing`);

  const statusCount = new Map<string, number>();
  for (const st of run.cases) statusCount.set(st.caseId, (statusCount.get(st.caseId) ?? 0) + 1);
  const outputById = new Map<string, BlindCase[]>();
  for (const o of outputs.cases) outputById.set(o.caseId, [...(outputById.get(o.caseId) ?? []), o]);
  for (const c of cases) {
    const pair = pairs.find((p) => p.caseId === c.id);
    const status = run.cases.find((st) => st.caseId === c.id);
    if (statusCount.get(c.id) !== 1 || !status) {
      problems.push(`${c.id}: expected one status`);
    } else if (pair) {
      const failures = [pair.baseline, pair.candidate].flatMap((r) =>
        r.status === "failed" ? [r.reason] : [],
      );
      const expected = failures.length === 0 ? "drafted" : "failed";
      if (
        status.status !== expected ||
        !isDeepStrictEqual([...status.failures].sort(), [...failures].sort())
      ) {
        problems.push(`${c.id}: the status does not match the drafts`);
      }
    }
    const blind = outputById.get(c.id) ?? [];
    if (blind.length !== 1) {
      problems.push(`${c.id}: expected one blind case, found ${blind.length}`);
    } else if (pair && keyMatches && !isDeepStrictEqual(blind[0], blindCase(c, pair, key))) {
      problems.push(`${c.id}: the blind sheet does not match the private records`);
    }
  }
  for (const id of outputById.keys())
    if (!ids.includes(id)) problems.push(`${id}: blind case for an unplanned case`);

  const facts: BlindCaseFacts[] = outputs.cases.map((o) => ({
    caseId: o.caseId,
    diagramUseful: o.diagramUseful,
    A: { failed: o.A.failed, diagramEmitted: o.A.diagramEmitted },
    B: { failed: o.B.failed, diagramEmitted: o.B.diagramEmitted },
  }));
  if (problems.length === 0) problems.push(...ratingProblems(facts, ratings));
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, run: { run, key, pairs, samples, outputs: outputs.cases, ratings, facts } };
}

export interface CostLine {
  role: string;
  estimate: CostEstimate;
}

export type ReportResult =
  | { verdict: Extract<Verdict, { status: "broken" }>; revealed: null; costs: null }
  | { verdict: Verdict; revealed: RevealedCase[]; costs: CostLine[] };

/** the cost per role as the transport counted it; unknown billed usage leaves the price unknown */
export function costLines(run: RunMetadata, rateCard?: RateCard): CostLine[] {
  return Object.entries(run.transport).map(([role, u]): CostLine => {
    const estimate: CostEstimate =
      u.unknownAttempts > 0
        ? {
            status: "unknown",
            reason: `${u.unknownAttempts} attempts with unknown billed usage; ${u.retainedTokens} tokens kept reserved`,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
          }
        : priceTokens(run.model, u, rateCard);
    return { role, estimate };
  });
}

/** the verdict from validated records; anything that fails a check is broken and reveals nothing */
export function evaluateRun(check: RunCheck, rateCard?: RateCard): ReportResult {
  if (!check.ok) {
    return { verdict: { status: "broken", problems: check.problems }, revealed: null, costs: null };
  }
  const { run, key, samples, ratings } = check.run;
  const revealed = revealRatings(key, ratings);
  const verdict = decide(summarizeQuality(revealed), summarizeLatency(samples));
  // a harness fault found while deciding is as broken as a bad record: nothing is revealed
  if (verdict.status === "broken") return { verdict, revealed: null, costs: null };
  return { verdict, revealed, costs: costLines(run, rateCard) };
}

function cell(value: string | number | null): string {
  return value === null ? "n/a" : escapeMarkdown(String(value));
}

function costCell(e: CostEstimate): string {
  const tokens = `${e.inputTokens} in, ${e.outputTokens} out`;
  return e.status === "priced"
    ? `${tokens}; USD ${e.usd.toFixed(4)} (rate card ${escapeMarkdown(e.rateCardVersion)})`
    : `${tokens}; price unknown (${escapeMarkdown(e.reason)})`;
}

/**
 * a broken run's report names its problems and nothing else: no seed, mapping, per-arm figures or
 * scores, so a rater can still finish the sheet blind
 */
export function renderReport(
  run: RunMetadata | null,
  result: ReportResult,
  key: BlindKey | null,
): string {
  const lines: string[] = ["# Description evaluation", ""];
  if (run) {
    lines.push(
      `- Candidate revision: ${cell(run.candidateRevision)}`,
      `- Baseline revision: ${cell(run.baselineRevision)}`,
      `- Model: ${cell(run.model)}`,
      `- Planned: ${run.plannedCaseIds.length} cases, ${run.plannedCaseIds.length * SAMPLE_REPEATS * 2} pipeline samples`,
      "",
    );
  }
  const { verdict } = result;
  if (verdict.status === "broken" || result.revealed === null || !run || !key) {
    lines.push("## Verdict: broken evaluation", "", "No decision can be drawn from this run.", "");
    if (verdict.status === "broken")
      for (const p of verdict.problems) lines.push(`- ${escapeMarkdown(p)}`);
    return lines.join("\n") + "\n";
  }
  lines.push(`- Blind seed: ${cell(run.seed)}`, `- Tokens committed: ${run.tokensCommitted}`, "");
  lines.push(`## Verdict: ${verdict.decision}`, "");
  if (verdict.reasons.length === 0) lines.push("Every adoption rule holds.");
  for (const r of verdict.reasons) lines.push(`- ${escapeMarkdown(r)}`);
  const q = verdict.quality;
  const l = verdict.latency;
  lines.push(
    "",
    "## Quality",
    "",
    "| Measure | Baseline | Candidate |",
    "| --- | --- | --- |",
    `| Wins, losses, ties | n/a | ${q.wins}, ${q.losses}, ${q.ties} |`,
    `| Failed drafts | ${q.baselineFailures} | ${q.candidateFailures} |`,
    `| Mean accuracy (0 to 2, ${q.meanAccuracy.pairedCases} paired cases) | ${cell(q.meanAccuracy.baseline?.toFixed(2) ?? null)} | ${cell(q.meanAccuracy.candidate?.toFixed(2) ?? null)} |`,
    `| Required facts missed | ${q.baseline.requiredFactsMissed} | ${q.candidate.requiredFactsMissed} |`,
    `| Unsupported safety claims | ${q.baseline.unsupportedSafetyClaims} | ${q.candidate.unsupportedSafetyClaims} |`,
    `| Invalid diagrams | ${q.baseline.invalidDiagrams} | ${q.candidate.invalidDiagrams} |`,
    "",
    "## Latency",
    "",
    `Pairs: ${l.pairs.usable} usable, ${l.pairs["introduced-failure"]} with a failure introduced by the writer, ${l.pairs["control-failed"]} lost to a failed control, ${l.pairs["writer-missing"]} with no description written, ${l.pairs.truncated} cut short by the spend gate.`,
    "",
    "| Measure | Writer off | Writer on |",
    "| --- | --- | --- |",
    `| Summary p50 (ms) | ${cell(l.summaryP50.off)} | ${cell(l.summaryP50.on)} |`,
    `| Summary p95 (ms) | ${cell(l.summaryP95.off)} | ${cell(l.summaryP95.on)} |`,
    `| Total p95 (ms) | ${cell(l.totalP95.off)} | ${cell(l.totalP95.on)} |`,
    `| Timeouts | ${l.timeouts.off} | ${l.timeouts.on} |`,
    `| Tool calls | ${l.toolCalls.off} | ${l.toolCalls.on} |`,
    "",
    `Paired summary delay over usable pairs: p50 ${cell(l.pairedDeltaP50)} ms, p95 ${cell(l.pairedDeltaP95)} ms. Peak concurrent requests: ${l.peakRequests}.`,
    "",
    "## Cost",
    "",
    "| Role | Usage and price |",
    "| --- | --- |",
  );
  for (const c of result.costs)
    lines.push(`| ${escapeMarkdown(c.role)} | ${costCell(c.estimate)} |`);
  lines.push(
    "",
    "## Cases",
    "",
    "| Case | Candidate label | Outcome | Baseline | Candidate |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const r of result.revealed) {
    const score = (o: RevealedCase["baseline"]) => (o ? normalizedScore(o).toFixed(2) : null);
    lines.push(
      `| ${cell(r.caseId)} | ${labelOf(key, r.caseId, "candidate")} | ${cell(r.outcome)} | ${cell(score(r.baseline))} | ${cell(score(r.candidate))} |`,
    );
  }
  return lines.join("\n") + "\n";
}

async function readRaw(
  out: string,
): Promise<{ raw: Record<keyof typeof ARTIFACTS, unknown>; unreadable: string[] }> {
  const unreadable: string[] = [];
  const raw = {} as Record<keyof typeof ARTIFACTS, unknown>;
  for (const name of ["run", "key", "pairs", "samples", "outputs", "ratings"] as const) {
    try {
      raw[name] = JSON.parse(await readFile(join(out, ARTIFACTS[name]), "utf8")) as unknown;
    } catch {
      unreadable.push(`${ARTIFACTS[name]}: missing or not JSON`);
    }
  }
  return { raw, unreadable };
}

export interface ReportOptions {
  /** the manifest the run was planned from; the historical set unless a test supplies its own */
  cases?: readonly HistoricalCase[];
  rateCardPath?: string;
}

/**
 * the report step after a human rated the blind sheet, reading an existing run's directory only:
 * validate everything, reveal only a complete run, and write report.md and verdict.json either way
 */
export async function reportEvaluation(out: string, options: ReportOptions = {}): Promise<Verdict> {
  const cases = options.cases ?? HISTORICAL_CASES;
  const rateCard = options.rateCardPath
    ? RateCardSchema.parse(JSON.parse(await readFile(options.rateCardPath, "utf8")) as unknown)
    : undefined;
  const { raw, unreadable } = await readRaw(out);
  const check: RunCheck =
    unreadable.length > 0 ? { ok: false, problems: unreadable } : checkRun(raw, cases);
  const result = evaluateRun(check, rateCard);
  const valid = check.ok && result.revealed !== null ? check.run : null;
  const meta = RunMetadataSchema.safeParse(raw.run);
  const run = meta.success ? meta.data : null;
  const header = run && {
    candidateRevision: run.candidateRevision,
    baselineRevision: run.baselineRevision,
    model: run.model,
    plannedCases: run.plannedCaseIds.length,
  };
  const verdict = valid
    ? {
        ...header,
        seed: valid.run.seed,
        tokensCommitted: valid.run.tokensCommitted,
        verdict: result.verdict,
        costs: result.costs,
      }
    : { ...header, verdict: result.verdict };
  await writeDerived(out, ARTIFACTS.verdict, JSON.stringify(verdict, null, 2) + "\n");
  await writeDerived(out, ARTIFACTS.report, renderReport(run, result, valid ? valid.key : null));
  return result.verdict;
}
