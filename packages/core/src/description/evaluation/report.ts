import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import {
  BlindKeySchema,
  RatingsSheetSchema,
  RateCardSchema,
  decide,
  priceTokens,
  ratingProblems,
  revealRatings,
  summarizeLatency,
  summarizeQuality,
  normalizedScore,
  type BlindCaseFacts,
  type BlindKey,
  type CostEstimate,
  type PipelineSample,
  type RateCard,
  type RatingsSheet,
  type RevealedCase,
  type RoleUsage,
  type Verdict,
} from "./score.js";

/** one arm's draft for one case; a failure keeps its bounded reason and is never dropped */
export type ArmResult =
  | {
      status: "ok";
      markdown: string;
      partial: boolean;
      diagramEmitted: boolean;
      durationMs: number;
      totalTokens: number;
      /** null when the arm reports only a total, as the baseline does */
      usage: RoleUsage | null;
    }
  | { status: "failed"; reason: string; durationMs: number };

export interface PairRecord {
  caseId: string;
  baseline: ArmResult;
  candidate: ArmResult;
}

export interface CaseRunStatus {
  caseId: string;
  /** drafted by both arms, or why a draft or the case's input could not be used */
  status: "drafted" | "failed" | "skipped";
  reason?: string;
}

/** what a reader needs to reproduce the run; never a credential, prompt or model answer */
export interface RunMetadata {
  mode: "offline" | "live";
  createdAt: string;
  candidateRevision: string;
  baselineRevision: string;
  model: string;
  settings: Record<string, unknown>;
  promptHashes: { baseline: string; candidate: string };
  seed: string;
  maxTokens: number | null;
  expected: { cases: number; samples: number };
  cases: CaseRunStatus[];
}

/** what the rater sees for one case: the question, the ground truth, and two unnamed outputs */
export interface BlindCase {
  caseId: string;
  title: string;
  reviewerQuestion: string;
  requiredFacts: string[];
  prohibitedClaims: string[];
  diagramUseful: boolean;
  A: { failed: boolean; diagramEmitted: boolean; markdown: string | null };
  B: { failed: boolean; diagramEmitted: boolean; markdown: string | null };
}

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

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * the private output directory: an absolute path outside the checkout, created owner-only. model
 * answers and ratings must never land where a commit could pick them up
 */
export async function resolveEvalOut(
  raw: string | undefined,
  checkoutRoot: string,
): Promise<string> {
  const value = raw?.trim() ?? "";
  if (value === "") throw new Error("EVAL_OUT must name the private output directory");
  if (!isAbsolute(value)) throw new Error("EVAL_OUT must be an absolute path");
  await mkdir(value, { recursive: true, mode: 0o700 });
  const out = await realpath(value);
  if (isInside(await realpath(checkoutRoot), out)) {
    throw new Error("EVAL_OUT must be outside the checkout");
  }
  return out;
}

// records are write-once so a second run never overwrites the first run's results or a rater's
// work; the report and verdict are derived from them and may be redone after the sheet is fixed
async function writeJson(
  out: string,
  file: string,
  value: unknown,
  flag: "wx" | "w" = "wx",
): Promise<void> {
  await mkdir(join(out, file, ".."), { recursive: true, mode: 0o700 });
  await writeFile(join(out, file), JSON.stringify(value, null, 2) + "\n", { flag, mode: 0o600 });
}

async function readJson(out: string, file: string): Promise<unknown> {
  return JSON.parse(await readFile(join(out, file), "utf8")) as unknown;
}

export interface RunArtifacts {
  run: RunMetadata;
  key: BlindKey;
  pairs: PairRecord[];
  samples: PipelineSample[];
  outputs: BlindCase[];
}

/** a blank sheet: every label is null, and a failed output stays null */
export function ratingsTemplate(outputs: readonly BlindCase[]): RatingsSheet {
  return { cases: outputs.map((c) => ({ caseId: c.caseId, A: null, B: null })) };
}

export async function writeRunArtifacts(out: string, artifacts: RunArtifacts): Promise<void> {
  await writeJson(out, ARTIFACTS.run, artifacts.run);
  await writeJson(out, ARTIFACTS.key, artifacts.key);
  await writeJson(out, ARTIFACTS.pairs, artifacts.pairs);
  await writeJson(out, ARTIFACTS.samples, artifacts.samples);
  await writeJson(out, ARTIFACTS.outputs, { cases: artifacts.outputs });
  await writeJson(out, ARTIFACTS.ratings, ratingsTemplate(artifacts.outputs));
}

const CHARS_TO_ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/** text that renders as itself in static markdown: no html, links, emphasis, tables or headings */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/[&<>]/g, (c) => CHARS_TO_ENTITY[c] ?? c)
    .replace(/[\\`*_{}[\]()#+\-.!|~]/g, (c) => `\\${c}`);
}

const BlindCaseSchema = z
  .object({
    caseId: z.string(),
    diagramUseful: z.boolean(),
    A: z.object({ failed: z.boolean(), diagramEmitted: z.boolean() }).loose(),
    B: z.object({ failed: z.boolean(), diagramEmitted: z.boolean() }).loose(),
  })
  .loose();

export interface ReportInput {
  run: RunMetadata;
  key: BlindKey;
  pairs: PairRecord[];
  samples: PipelineSample[];
  facts: BlindCaseFacts[];
  ratings: RatingsSheet | null;
  /** problems found while reading the artifacts */
  problems: string[];
}

/** reads a finished run back; a missing or malformed artifact is a problem, never a guess */
export async function readRunArtifacts(out: string): Promise<ReportInput> {
  const problems: string[] = [];
  const read = async <T>(file: string, parse: (v: unknown) => T): Promise<T | null> => {
    try {
      return parse(await readJson(out, file));
    } catch (err) {
      problems.push(`${file}: ${err instanceof Error ? err.message.split("\n")[0] : "unreadable"}`);
      return null;
    }
  };
  const run = await read(ARTIFACTS.run, (v) => v as RunMetadata);
  const key = await read(ARTIFACTS.key, (v) => BlindKeySchema.parse(v));
  const pairs = await read(ARTIFACTS.pairs, (v) => z.array(z.unknown()).parse(v) as PairRecord[]);
  const samples = await read(
    ARTIFACTS.samples,
    (v) => z.array(z.unknown()).parse(v) as PipelineSample[],
  );
  const outputs = await read(ARTIFACTS.outputs, (v) =>
    z.object({ cases: z.array(BlindCaseSchema) }).parse(v),
  );
  const ratings = await read(ARTIFACTS.ratings, (v) => RatingsSheetSchema.parse(v));
  if (!run || !key)
    throw new Error(`the run's private records are unusable: ${problems.join("; ")}`);
  return {
    run,
    key,
    pairs: pairs ?? [],
    samples: samples ?? [],
    facts: (outputs?.cases ?? []).map((c) => ({
      caseId: c.caseId,
      diagramUseful: c.diagramUseful,
      A: { failed: c.A.failed, diagramEmitted: c.A.diagramEmitted },
      B: { failed: c.B.failed, diagramEmitted: c.B.diagramEmitted },
    })),
    ratings,
    problems,
  };
}

export interface CostLine {
  component: string;
  estimate: CostEstimate;
}

export interface ReportResult {
  verdict: Verdict;
  revealed: RevealedCase[] | null;
  costs: CostLine[];
}

function sumUsage(usages: (RoleUsage | null | undefined)[]): {
  inputTokens: number;
  outputTokens: number;
} {
  return usages.reduce<{ inputTokens: number; outputTokens: number }>(
    (n, u) => ({
      inputTokens: n.inputTokens + (u?.inputTokens ?? 0),
      outputTokens: n.outputTokens + (u?.outputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}

/** the verdict from a run's records and the rater's sheet, with the key revealed only if complete */
export function evaluateRun(input: ReportInput, rateCard?: RateCard): ReportResult {
  const problems = [...input.problems];
  const expectedIds = input.run.cases.map((c) => c.caseId);
  for (const id of expectedIds) {
    if (!input.pairs.some((p) => p.caseId === id)) problems.push(`${id}: no paired drafts`);
    if (!input.facts.some((f) => f.caseId === id)) problems.push(`${id}: no blind outputs`);
  }
  const ratingIssues = input.ratings ? ratingProblems(input.facts, input.ratings) : [];
  problems.push(...ratingIssues);
  const complete = input.ratings !== null && ratingIssues.length === 0;
  const revealed = complete && input.ratings ? revealRatings(input.key, input.ratings) : null;
  const quality = revealed ? summarizeQuality(revealed) : null;
  const latency = summarizeLatency(input.samples);
  const verdict = decide(input.run.expected, quality, latency, problems);

  const ok = (arm: "baseline" | "candidate") =>
    input.pairs.map((p) => p[arm]).filter((a) => a.status === "ok");
  const baselineTotal = ok("baseline").reduce((n, a) => n + a.totalTokens, 0);
  const costs: CostLine[] = [
    {
      component: "baseline drafts",
      // the baseline reports one total, so its split and therefore its price are unknown
      estimate: {
        status: "unknown",
        reason: `no input and output split; ${baselineTotal} tokens in total`,
        inputTokens: 0,
        outputTokens: 0,
      },
    },
    {
      component: "candidate drafts",
      estimate: priceTokens(
        input.run.model,
        sumUsage(ok("candidate").map((a) => a.usage)),
        rateCard,
      ),
    },
    {
      component: "pipeline samples",
      estimate: priceTokens(
        input.run.model,
        sumUsage(input.samples.flatMap((s) => Object.values(s.usage))),
        rateCard,
      ),
    },
  ];
  return { verdict, revealed, costs };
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

export function renderReport(run: RunMetadata, result: ReportResult): string {
  const { verdict, revealed, costs } = result;
  const lines: string[] = ["# Description evaluation", ""];
  lines.push(
    `- Candidate revision: ${cell(run.candidateRevision)}`,
    `- Baseline revision: ${cell(run.baselineRevision)}`,
    `- Model: ${cell(run.model)}`,
    `- Prompt hashes: baseline ${cell(run.promptHashes.baseline)}, candidate ${cell(run.promptHashes.candidate)}`,
    `- Blind seed: ${cell(run.seed)}`,
    `- Sample size: ${run.expected.cases} cases, ${run.expected.samples} pipeline samples`,
    "",
  );
  if (verdict.status === "broken") {
    lines.push("## Verdict: broken evaluation", "", "No decision can be drawn from this run.", "");
    for (const p of verdict.problems) lines.push(`- ${escapeMarkdown(p)}`);
    lines.push("");
  } else {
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
      "| Measure | Writer off | Writer on |",
      "| --- | --- | --- |",
      `| Summary p50 (ms) | ${cell(l.summaryP50.off)} | ${cell(l.summaryP50.on)} |`,
      `| Summary p95 (ms) | ${cell(l.summaryP95.off)} | ${cell(l.summaryP95.on)} |`,
      `| Total p95 (ms) | ${cell(l.totalP95.off)} | ${cell(l.totalP95.on)} |`,
      `| Failures | ${l.failures.off} | ${l.failures.on} |`,
      `| Timeouts | ${l.timeouts.off} | ${l.timeouts.on} |`,
      `| Tool calls | ${l.toolCalls.off} | ${l.toolCalls.on} |`,
      "",
      `Paired summary delay: p50 ${cell(l.pairedDeltaP50)} ms, p95 ${cell(l.pairedDeltaP95)} ms over ${l.samples} samples, ${l.unpaired} unpaired. Peak concurrent requests: ${l.peakRequests}.`,
      "",
    );
  }
  lines.push("## Cost", "", "| Component | Usage and price |", "| --- | --- |");
  for (const c of costs) lines.push(`| ${escapeMarkdown(c.component)} | ${costCell(c.estimate)} |`);
  lines.push(
    "",
    "## Cases",
    "",
    "| Case | Status | Outcome | Baseline | Candidate |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const c of run.cases) {
    const r = revealed?.find((x) => x.caseId === c.caseId);
    const score = (o: RevealedCase["baseline"] | undefined) =>
      o ? normalizedScore(o).toFixed(2) : null;
    lines.push(
      `| ${cell(c.caseId)} | ${cell(c.reason ? `${c.status}: ${c.reason}` : c.status)} | ${cell(r?.outcome ?? null)} | ${cell(score(r?.baseline))} | ${cell(score(r?.candidate))} |`,
    );
  }
  return lines.join("\n") + "\n";
}

/** the revealed report and verdict; written only after the sheet and records have been read */
export async function writeReport(
  out: string,
  run: RunMetadata,
  result: ReportResult,
): Promise<void> {
  await writeJson(
    out,
    ARTIFACTS.verdict,
    {
      candidateRevision: run.candidateRevision,
      baselineRevision: run.baselineRevision,
      model: run.model,
      sampleSize: run.expected,
      verdict: result.verdict,
      costs: result.costs,
    },
    "w",
  );
  await writeFile(join(out, ARTIFACTS.report), renderReport(run, result), { mode: 0o600 });
}

/**
 * the report step after a human rated the blind sheet: validate, reveal, write report.md and
 * verdict.json. a broken evaluation still gets both files, saying why no decision was drawn
 */
export async function reportEvaluation(out: string, rateCardPath?: string): Promise<Verdict> {
  const input = await readRunArtifacts(out);
  const rateCard = rateCardPath
    ? RateCardSchema.parse(JSON.parse(await readFile(rateCardPath, "utf8")) as unknown)
    : undefined;
  const result = evaluateRun(input, rateCard);
  await writeReport(out, input.run, result);
  return result.verdict;
}
