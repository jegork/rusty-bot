import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { z } from "zod";
import { parseDiff } from "../../diff/parser.js";
import { filterFiles } from "../../diff/filter.js";
import {
  applyModelConstraints,
  getModelDisplayName,
  resolveModelConfig,
  resolveModelSettings,
} from "../../agent/model.js";
import { resolveModelConcurrency } from "../../agent/request-budget.js";
import { ToolCache, type CodeSource } from "../../agent/tool-cache.js";
import { headShaIncremental, runPrReview, type ReviewPlatform } from "../../review-pipeline.js";
import { generatePRDescription } from "../generate.js";
import { buildDescriptionSystemPrompt } from "../prompt.js";
import { resolveDescriptionBudget } from "../budget.js";
import { createDescriptionToolFactories } from "../investigate.js";
import type { FilePatch, GitProvider, PRMetadata, TicketInfo } from "../../types.js";
import { BASELINE_SHA, type HistoricalCase, type SyntheticCase } from "./cases.js";
import {
  assignBlind,
  labelOf,
  planSamples,
  type BlindKey,
  type PipelineSample,
  type PlannedSample,
  type RoleUsage,
} from "./score.js";
import {
  writeRunArtifacts,
  type ArmResult,
  type BlindCase,
  type CaseRunStatus,
  type PairRecord,
  type RunMetadata,
} from "./report.js";

const run = promisify(execFile);

/**
 * git that reads nothing from the host: hooks export GIT_DIR and friends, and user or system
 * config, attributes and ignores change what diff prints, so all of them are left out
 */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.attributesFile",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_CONFIG_KEY_2: "core.hooksPath",
    GIT_CONFIG_VALUE_2: "/dev/null",
  };
}

/** a read-only git command against `repo`; history is read from objects, never a checkout */
export async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repo, ...args], {
    env: isolatedGitEnv(),
    maxBuffer: 256 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

async function verifyCommit(repo: string, sha: string): Promise<void> {
  if (!FULL_SHA.test(sha)) throw new Error(`not a full sha: ${sha}`);
  const resolved = (
    await git(repo, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`])
  ).trim();
  if (resolved !== sha) throw new Error(`commit ${sha} is not in this repository`);
}

/** the change between a commit and its parent, as the platforms show it */
export async function readCommitDiff(repo: string, parent: string, sha: string): Promise<string> {
  await verifyCommit(repo, parent);
  await verifyCommit(repo, sha);
  return git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", parent, sha]);
}

/** a regular file at exactly this path in a commit, or null; never a link, tree or submodule */
export async function readBlobAt(repo: string, sha: string, path: string): Promise<string | null> {
  if (path === "" || path.startsWith("/") || path.split("/").some((s) => s === ".." || s === "")) {
    return null;
  }
  const entry = (await git(repo, ["ls-tree", sha, "--", path])).trim();
  const match = /^(100644|100755) blob [0-9a-f]+\t(.*)$/.exec(entry);
  if (match?.[2] !== path) return null;
  return git(repo, ["cat-file", "blob", `${sha}:${path}`]);
}

const MAX_GREP_RESULTS = 20;

export async function grepAt(
  repo: string,
  sha: string,
  query: string,
): Promise<{ file: string; line: number; content: string }[]> {
  let out: string;
  try {
    out = await git(repo, ["grep", "-n", "-I", "-F", "--no-color", "-e", query, sha, "--"]);
  } catch (err) {
    // git grep exits 1 when nothing matches
    if ((err as { code?: unknown }).code === 1) return [];
    throw err;
  }
  const prefix = `${sha}:`;
  return out
    .split("\n")
    .filter((l) => l.startsWith(prefix))
    .slice(0, MAX_GREP_RESULTS)
    .flatMap((l) => {
      const m = /^([^:]+):(\d+):(.*)$/.exec(l.slice(prefix.length));
      return m ? [{ file: m[1], line: Number(m[2]), content: m[3] }] : [];
    });
}

/** the PR head as exact blobs read from pinned git objects */
export function gitObjectSource(repo: string, sha: string): CodeSource {
  return {
    scope: "pr-head",
    approximate: false,
    searchCode: (query) => grepAt(repo, sha, query),
    getFileContent: (path) => readBlobAt(repo, sha, path),
    readBlob: (path) => readBlobAt(repo, sha, path),
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** one case's frozen input; both arms read the same object and get their own copies of it */
export interface ReplaySnapshot {
  caseId: string;
  headSha: string;
  metadata: PRMetadata;
  patches: FilePatch[];
  /** changed files the default ignore patterns or the binary filter removed */
  filteredOut: number;
  tickets: TicketInfo[];
  maxLength?: number;
}

function snapshotMetadata(
  id: string,
  title: string,
  description: string,
  headSha: string,
): PRMetadata {
  return {
    id,
    title,
    description,
    author: "author",
    sourceBranch: `eval/${id}`,
    targetBranch: "main",
    url: `https://example.invalid/eval/${id}`,
    headSha,
  };
}

function freezeSnapshot(
  caseId: string,
  raw: string,
  metadata: PRMetadata,
  tickets: TicketInfo[],
  maxLength?: number,
): ReplaySnapshot {
  const all = parseDiff(raw);
  const patches = filterFiles(all);
  return deepFreeze({
    caseId,
    headSha: metadata.headSha ?? "",
    metadata,
    patches,
    filteredOut: all.length - patches.length,
    tickets,
    ...(maxLength !== undefined && { maxLength }),
  });
}

/** the original metadata with no generated body, and no tickets: none of these commits had one */
export async function buildHistoricalSnapshot(
  repo: string,
  c: HistoricalCase,
): Promise<ReplaySnapshot> {
  const raw = await readCommitDiff(repo, c.parent, c.sha);
  return freezeSnapshot(c.id, raw, snapshotMetadata(c.id, c.title, "", c.sha), []);
}

export function buildSyntheticSnapshot(c: SyntheticCase): ReplaySnapshot {
  const sha = createHash("sha1").update(c.id).digest("hex");
  return freezeSnapshot(
    c.id,
    c.diff,
    snapshotMetadata(c.id, c.title, c.description, sha),
    c.tickets,
    c.maxLength,
  );
}

/** what a run records about model traffic: counts and token totals, never prompts or answers */
export class UsageMeter {
  readonly byRole: Record<string, RoleUsage> = {};
  inFlight = 0;
  peak = 0;
  toolCalls = 0;
  timeouts = 0;

  middleware(role: string): LanguageModelMiddleware {
    return {
      specificationVersion: "v3",
      wrapGenerate: async ({ doGenerate, params }) => {
        this.inFlight++;
        this.peak = Math.max(this.peak, this.inFlight);
        try {
          const result = await doGenerate();
          const usage = (this.byRole[role] ??= { calls: 0, inputTokens: 0, outputTokens: 0 });
          usage.calls++;
          usage.inputTokens += result.usage.inputTokens.total ?? 0;
          usage.outputTokens += result.usage.outputTokens.total ?? 0;
          this.toolCalls += result.content.filter((c) => c.type === "tool-call").length;
          return result;
        } catch (err) {
          if (params.abortSignal?.aborted) this.timeouts++;
          throw err;
        } finally {
          this.inFlight--;
        }
      },
    };
  }
}

const meterStorage = new AsyncLocalStorage<UsageMeter>();

export function withMeter<T>(meter: UsageMeter, fn: () => T): T {
  return meterStorage.run(meter, fn);
}

type WrappableModel = Parameters<typeof wrapLanguageModel>[0]["model"];

/** the model wrapped with the active meter under `role`, or as is outside a metered run */
export function meteredModel(model: WrappableModel, role: string): WrappableModel {
  const meter = meterStorage.getStore();
  return meter ? wrapLanguageModel({ model, middleware: meter.middleware(role) }) : model;
}

const MAX_REASON_CHARS = 120;

/** an error's name and its first line, bounded; a prompt or answer never rides along */
export function failureReason(err: unknown): string {
  const name = err instanceof Error && /^[A-Za-z_]{1,60}$/.test(err.name) ? err.name : "Error";
  const first = err instanceof Error ? (err.message.split("\n")[0] ?? "") : "";
  return `${name}: ${first}`.slice(0, MAX_REASON_CHARS);
}

export function diagramEmitted(markdown: string): boolean {
  return /^## How it works$/m.test(markdown) || markdown.includes("```mermaid");
}

const ArmOutputSchema = z.object({
  markdown: z.string().min(1),
  tokenCount: z.number().int().nonnegative(),
  partial: z.boolean().optional(),
});

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** an arm's raw answer as a record; anything malformed stays a failure */
async function armResult(
  draft: () => Promise<unknown>,
  usage: () => RoleUsage | null,
): Promise<ArmResult> {
  const startedAt = performance.now();
  try {
    const parsed = ArmOutputSchema.safeParse(await draft());
    const durationMs = Math.round(performance.now() - startedAt);
    if (!parsed.success) return { status: "failed", reason: "malformed result", durationMs };
    return {
      status: "ok",
      markdown: parsed.data.markdown,
      partial: parsed.data.partial ?? false,
      diagramEmitted: diagramEmitted(parsed.data.markdown),
      durationMs,
      totalTokens: parsed.data.tokenCount,
      usage: usage(),
    };
  } catch (err) {
    return {
      status: "failed",
      reason: failureReason(err),
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
}

export interface CandidateArmOptions {
  /** the repository whose objects back the writer's read-only lookups; none for synthetic cases */
  repo?: string;
}

/** the candidate through its real entry point, with the production budget and read-only lookups */
export function runCandidateArm(
  snapshot: ReplaySnapshot,
  options: CandidateArmOptions = {},
): Promise<ArmResult> {
  const budget = resolveDescriptionBudget(snapshot.patches);
  const meter = new UsageMeter();
  const investigation = options.repo
    ? (() => {
        const cache = new ToolCache(gitObjectSource(options.repo, snapshot.headSha));
        return {
          approximate: false,
          getFileContent: async (path: string) => (await cache.getFileContent(path)).content,
          tools: createDescriptionToolFactories(
            { toolCache: cache, gitHistory: undefined },
            { requiredReviewDone: () => true, ignorePatterns: [] },
          ),
        };
      })()
    : undefined;
  return armResult(
    () =>
      withMeter(meter, () =>
        generatePRDescription(clone(snapshot.patches), clone(snapshot.metadata), undefined, {
          stamp: { revision: snapshot.headSha, headSha: snapshot.headSha },
          maxSteps: budget.maxSteps,
          tickets: clone(snapshot.tickets),
          filteredOut: snapshot.filteredOut,
          diagramFormat: "mermaid",
          abortSignal: AbortSignal.timeout(budget.timeoutMs),
          ...(investigation && { investigation }),
          ...(snapshot.maxLength !== undefined && { maxLength: snapshot.maxLength }),
        }),
      ),
    () => (Object.hasOwn(meter.byRole, "optional") ? meter.byRole.optional : null),
  );
}

/** the published entry point of the baseline release, loaded from its own build */
export interface BaselineModule {
  generatePRDescription(
    patches: FilePatch[],
    metadata: PRMetadata,
    existingDescription?: string,
  ): Promise<unknown>;
  systemPrompt: string;
}

export function runBaselineArm(
  baseline: BaselineModule,
  snapshot: ReplaySnapshot,
): Promise<ArmResult> {
  return armResult(
    () => baseline.generatePRDescription(clone(snapshot.patches), clone(snapshot.metadata)),
    () => null,
  );
}

const BASELINE_GENERATE = join("packages", "core", "dist", "description", "generate.js");
const BASELINE_PROMPT = join("packages", "core", "dist", "description", "prompt.js");

/**
 * the baseline worktree must sit at exactly the baseline release with its tracked files untouched
 * and its own build present; checked before anything from it is imported
 */
export async function verifyBaselineCheckout(
  basePath: string,
  expected = BASELINE_SHA,
): Promise<void> {
  if (!isAbsolute(basePath)) throw new Error("EVAL_BASE must be an absolute path");
  const head = (await git(basePath, ["rev-parse", "--verify", "HEAD"])).trim();
  if (head !== expected) throw new Error(`EVAL_BASE is at ${head}, expected ${expected}`);
  const dirty = (await git(basePath, ["status", "--porcelain", "--untracked-files=no"])).trim();
  if (dirty !== "") throw new Error("EVAL_BASE has modified tracked files");
  for (const file of [BASELINE_GENERATE, BASELINE_PROMPT]) {
    await access(join(basePath, file)).catch(() => {
      throw new Error(`EVAL_BASE has no build output at ${file}; build it in that worktree`);
    });
  }
}

export type ModuleImporter = (url: string) => Promise<unknown>;

const BaselineGenerateSchema = z.object({ generatePRDescription: z.function() }).loose();
const BaselinePromptSchema = z.object({ buildDescriptionSystemPrompt: z.function() }).loose();

export async function loadBaseline(
  basePath: string,
  importer: ModuleImporter = (url) => import(url),
): Promise<BaselineModule> {
  await verifyBaselineCheckout(basePath);
  const generate = BaselineGenerateSchema.parse(
    await importer(pathToFileURL(join(basePath, BASELINE_GENERATE)).href),
  );
  const prompt = BaselinePromptSchema.parse(
    await importer(pathToFileURL(join(basePath, BASELINE_PROMPT)).href),
  );
  return {
    generatePRDescription:
      generate.generatePRDescription as BaselineModule["generatePRDescription"],
    systemPrompt: String((prompt.buildDescriptionSystemPrompt as () => unknown)()),
  };
}

export function promptHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export interface CapturedWrite {
  method: string;
  /** the time since the provider was made, so a run can tell when its summary went out */
  atMs: number;
  /** the written text's length; the text itself stays in memory only for the description */
  chars: number;
}

/**
 * a provider over one frozen snapshot: reads come from the snapshot and pinned git objects, every
 * write is kept in memory, and the two calls that act on people outside the PR are refused
 */
export function createCaptureProvider(snapshot: ReplaySnapshot, repo?: string) {
  const startedAt = performance.now();
  const writes: CapturedWrite[] = [];
  let description = snapshot.metadata.description;
  const capture = (method: string, text = "") => {
    writes.push({ method, atMs: Math.round(performance.now() - startedAt), chars: text.length });
    return Promise.resolve();
  };
  const provider: GitProvider = {
    getDiff: () => Promise.resolve(clone(snapshot.patches)),
    getPRMetadata: () => Promise.resolve({ ...clone(snapshot.metadata), description }),
    getFileContent: (path) =>
      repo ? readBlobAt(repo, snapshot.headSha, path) : Promise.resolve(null),
    searchCode: (query) => (repo ? grepAt(repo, snapshot.headSha, query) : Promise.resolve([])),
    readDescriptionSnapshot: () => Promise.resolve({ description, headSha: snapshot.headSha }),
    postSummaryComment: (markdown) => capture("postSummaryComment", markdown),
    postInlineComments: (findings) => capture("postInlineComments", JSON.stringify(findings)),
    deleteExistingBotComments: () => capture("deleteExistingBotComments"),
    updatePRDescription: (text) => {
      description = text;
      return capture("updatePRDescription", text);
    },
    updatePRTitle: (title) => capture("updatePRTitle", title),
    getLastReviewedSha: () => Promise.resolve(null),
    getDiffSinceSha: () => Promise.resolve(null),
    getPriorReviewContext: () => Promise.resolve(null),
    getLabels: () => Promise.resolve([]),
    postStandaloneComment: (markdown) => capture("postStandaloneComment", markdown),
    closeStandaloneComments: () => capture("closeStandaloneComments"),
    addRequiredReviewers: () => Promise.reject(new Error("the evaluation never adds reviewers")),
  };
  return { provider: Object.freeze(provider), writes, written: () => description };
}

export function samplePlatform(provider: GitProvider, writer: boolean): ReviewPlatform {
  return {
    label: "PR",
    provider,
    config: { style: "balanced", focusAreas: [], ignorePatterns: [] },
    failOnCritical: false,
    incrementalReview: false,
    renameTitleToConventional: false,
    generateDescription: writer,
    descriptionDiagramFormat: "mermaid",
    // the same review token budget the CI entry points use
    maxTokens: 60_000,
    workspacePath: undefined,
    fetchAuthHeader: undefined,
    incremental: headShaIncremental(provider),
    ticketSource: "github",
    getLinkedTicketIds: () => Promise.resolve([]),
    buildTicketProviders: () => new Map(),
  };
}

/** one full review with cold caches: a new provider, meter and run every time */
export async function runPipelineSample(
  snapshot: ReplaySnapshot,
  planned: PlannedSample,
  options: { repo?: string; runReview?: (platform: ReviewPlatform) => Promise<number> } = {},
): Promise<PipelineSample> {
  const meter = new UsageMeter();
  const { provider, writes } = createCaptureProvider(snapshot, options.repo);
  const startedAt = performance.now();
  let failure: string | undefined;
  try {
    await withMeter(meter, () =>
      (options.runReview ?? runPrReview)(samplePlatform(provider, planned.writer === "on")),
    );
  } catch (err) {
    failure = failureReason(err);
  }
  const summary = writes.find((w) => w.method === "postSummaryComment");
  return {
    ...planned,
    status: failure === undefined && summary ? "ok" : "failed",
    ...(failure !== undefined ? { failure } : !summary && { failure: "no summary was posted" }),
    summaryMs: summary?.atMs ?? null,
    totalMs: Math.round(performance.now() - startedAt),
    usage: meter.byRole,
    toolCalls: meter.toolCalls,
    timeouts: meter.timeouts,
    peakRequests: meter.peak,
    descriptionWritten: writes.some((w) => w.method === "updatePRDescription"),
  };
}

/** a model call's worst case: the writer's diff budget, tool results, system prompt and answer */
export const DESCRIPTION_CALL_CEILING_TOKENS = 60_000;
export const SAMPLE_REPEATS = 3;

/** the most a run could spend: every arm and sample at its ceiling */
export function worstCaseTokens(
  snapshots: readonly ReplaySnapshot[],
  reviewRunTokens: number,
): number {
  return snapshots.reduce((total, s) => {
    const steps = resolveDescriptionBudget(s.patches).maxSteps;
    const pair = DESCRIPTION_CALL_CEILING_TOKENS * (1 + steps);
    const samples =
      SAMPLE_REPEATS * (2 * reviewRunTokens + steps * DESCRIPTION_CALL_CEILING_TOKENS);
    return total + pair + samples;
  }, 0);
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/** refuses a dispatch whose worst case no longer fits; a run stops rather than thinning its set */
export class TokenLedger {
  private used = 0;
  constructor(private readonly max: number) {}
  get spent(): number {
    return this.used;
  }
  assertFits(worstCase: number, what: string): void {
    if (this.used + worstCase > this.max) {
      throw new BudgetExceededError(
        `${what} could use ${worstCase} tokens, but only ${this.max - this.used} of ${this.max} remain`,
      );
    }
  }
  record(tokens: number): void {
    this.used += tokens;
  }
}

export interface LiveApproval {
  model: string;
  maxTokens: number;
  reviewRunTokens: number;
  base: string;
  out: string;
  seed: string;
}

function positiveInt(raw: string | undefined, name: string): number {
  const value = raw?.trim() ?? "";
  if (!/^\d+$/.test(value) || Number(value) <= 0)
    throw new Error(`${name} must be a positive integer`);
  return Number(value);
}

/**
 * a live run needs a human to have named the model, confirmed the inputs are sanitized and set a
 * numeric token bound; every missing piece stops it before any model is called
 */
export function readLiveApproval(env: NodeJS.ProcessEnv, resolvedModel: string): LiveApproval {
  if (env.EVAL_APPROVED_MODEL !== resolvedModel) {
    throw new Error(`EVAL_APPROVED_MODEL must name the resolved model ${resolvedModel}`);
  }
  if (env.EVAL_INPUTS_SANITIZED !== "yes") {
    throw new Error("EVAL_INPUTS_SANITIZED=yes confirms a human reviewed the inputs for secrets");
  }
  const base = env.EVAL_BASE?.trim() ?? "";
  const out = env.EVAL_OUT?.trim() ?? "";
  if (base === "") throw new Error("EVAL_BASE must name the baseline worktree");
  if (out === "") throw new Error("EVAL_OUT must name the private output directory");
  return {
    model: resolvedModel,
    maxTokens: positiveInt(env.EVAL_MAX_TOKENS, "EVAL_MAX_TOKENS"),
    reviewRunTokens: positiveInt(env.EVAL_REVIEW_RUN_TOKENS, "EVAL_REVIEW_RUN_TOKENS"),
    base,
    out,
    seed: env.EVAL_SEED?.trim() ?? new Date().toISOString(),
  };
}

/** the settings both arms and every sample share; the model's display name holds no credential */
export function sharedSettings(): { model: string; settings: Record<string, unknown> } {
  const config = resolveModelConfig();
  return {
    model: getModelDisplayName(config),
    settings: {
      description: applyModelConstraints(config, resolveModelSettings("description")),
      review: applyModelConstraints(config, resolveModelSettings("review")),
      concurrency: resolveModelConcurrency(),
      descriptionMaxStepsCap: process.env.RUSTY_DESCRIPTION_MAX_STEPS ?? null,
    },
  };
}

function blindCase(c: HistoricalCase, pair: PairRecord, key: BlindKey): BlindCase {
  const side = (arm: "baseline" | "candidate") => {
    const r = pair[arm];
    return r.status === "ok"
      ? { failed: false, diagramEmitted: r.diagramEmitted, markdown: r.markdown }
      : { failed: true, diagramEmitted: false, markdown: null };
  };
  const a = labelOf(key, c.id, "baseline") === "A" ? "baseline" : "candidate";
  return {
    caseId: c.id,
    title: c.title,
    reviewerQuestion: c.reviewerQuestion,
    requiredFacts: c.facts.map((f) => f.claim),
    prohibitedClaims: c.prohibitedClaims,
    diagramUseful: c.diagramUseful,
    A: side(a),
    B: side(a === "baseline" ? "candidate" : "baseline"),
  };
}

export interface EvaluationDeps {
  /** the candidate checkout, whose git objects hold every case's history */
  repo: string;
  baseline: BaselineModule;
  cases: readonly HistoricalCase[];
  approval: LiveApproval;
  out: string;
  runReview?: (platform: ReviewPlatform) => Promise<number>;
}

export interface EvaluationSummary {
  pairs: number;
  samples: number;
  failedDrafts: number;
  failedSamples: number;
  tokensSpent: number;
}

/**
 * the whole acceptance exercise: every snapshot is read and the worst case checked before the first
 * model call, then the paired drafts, then the writer off and on samples. every outcome, failures
 * included, is written to the private directory with a blank sheet for the rater
 */
export async function runEvaluation(deps: EvaluationDeps): Promise<EvaluationSummary> {
  const { repo, baseline, cases, approval, out } = deps;
  const snapshots = await Promise.all(cases.map((c) => buildHistoricalSnapshot(repo, c)));
  const worst = worstCaseTokens(snapshots, approval.reviewRunTokens);
  const ledger = new TokenLedger(approval.maxTokens);
  ledger.assertFits(worst, `the full set of ${cases.length} cases`);

  const shared = sharedSettings();
  const key = assignBlind(
    cases.map((c) => c.id),
    approval.seed,
  );
  const pairs: PairRecord[] = [];
  const statuses: CaseRunStatus[] = [];
  for (const [i, c] of cases.entries()) {
    const snapshot = snapshots[i];
    const steps = resolveDescriptionBudget(snapshot.patches).maxSteps;
    ledger.assertFits(DESCRIPTION_CALL_CEILING_TOKENS * (1 + steps), `the drafts for ${c.id}`);
    const base = await runBaselineArm(baseline, snapshot);
    const candidate = await runCandidateArm(snapshot, { repo });
    for (const r of [base, candidate]) if (r.status === "ok") ledger.record(r.totalTokens);
    pairs.push({ caseId: c.id, baseline: base, candidate });
    const failed = [base, candidate].flatMap((r) => (r.status === "failed" ? [r.reason] : []));
    statuses.push(
      failed.length === 0
        ? { caseId: c.id, status: "drafted" }
        : {
            caseId: c.id,
            status: "failed",
            reason: failed.join("; "),
          },
    );
  }

  const samples: PipelineSample[] = [];
  for (const planned of planSamples(
    cases.map((c) => c.id),
    SAMPLE_REPEATS,
  )) {
    const snapshot = snapshots[cases.findIndex((c) => c.id === planned.caseId)];
    const steps = resolveDescriptionBudget(snapshot.patches).maxSteps;
    const writerTokens = planned.writer === "on" ? steps * DESCRIPTION_CALL_CEILING_TOKENS : 0;
    ledger.assertFits(approval.reviewRunTokens + writerTokens, `sample ${planned.order}`);
    const sample = await runPipelineSample(snapshot, planned, {
      repo,
      ...(deps.runReview && { runReview: deps.runReview }),
    });
    for (const u of Object.values(sample.usage)) ledger.record(u.inputTokens + u.outputTokens);
    samples.push(sample);
  }

  const metadata: RunMetadata = {
    mode: "live",
    createdAt: new Date().toISOString(),
    candidateRevision: (await git(repo, ["rev-parse", "HEAD"])).trim(),
    baselineRevision: BASELINE_SHA,
    model: shared.model,
    settings: shared.settings,
    promptHashes: {
      baseline: promptHash(baseline.systemPrompt),
      candidate: promptHash(buildDescriptionSystemPrompt()),
    },
    seed: approval.seed,
    maxTokens: approval.maxTokens,
    expected: { cases: cases.length, samples: cases.length * SAMPLE_REPEATS * 2 },
    cases: statuses,
  };
  await writeRunArtifacts(out, {
    run: metadata,
    key,
    pairs,
    samples,
    outputs: cases.map((c, i) => blindCase(c, pairs[i], key)),
  });
  return {
    pairs: pairs.length,
    samples: samples.length,
    failedDrafts: pairs.reduce(
      (n, p) => n + [p.baseline, p.candidate].filter((r) => r.status === "failed").length,
      0,
    ),
    failedSamples: samples.filter((s) => s.status === "failed").length,
    tokensSpent: ledger.spent,
  };
}
