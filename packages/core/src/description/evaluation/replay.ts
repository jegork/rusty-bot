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
  type ModelConfig,
} from "../../agent/model.js";
import { resolveModelConcurrency } from "../../agent/request-budget.js";
import { ToolCache, type CodeSource } from "../../agent/tool-cache.js";
import { headShaIncremental, runPrReview, type ReviewPlatform } from "../../review-pipeline.js";
import { generatePRDescription } from "../generate.js";
import { resolveDescriptionBudget } from "../budget.js";
import { createDescriptionToolFactories } from "../investigate.js";
import type {
  DirectoryEntry,
  FilePatch,
  GitProvider,
  PRMetadata,
  TicketInfo,
} from "../../types.js";
import { BASELINE_SHA, type HistoricalCase, type SyntheticCase } from "./cases.js";
import {
  SeedSchema,
  assignBlind,
  planSamples,
  type PipelineSample,
  type PlannedSample,
  type RoleUsage,
} from "./score.js";
import {
  SAMPLE_REPEATS,
  blindCase,
  writeRunArtifacts,
  type ArmResult,
  type CaseRunStatus,
  type PairRecord,
  type RunMetadata,
  type TransportUsage,
} from "./report.js";

const run = promisify(execFile);

/**
 * git that reads nothing from the host: hooks export GIT_DIR and friends, and user or system
 * config, attributes and ignores change what diff prints, so all of them are left out. pathspecs
 * are literal so a path is only ever itself, and no transport is allowed, so a partial clone fails
 * on a missing object instead of fetching it. the empty GIT_ALLOW_PROTOCOL is what holds against a
 * repository's own config: a protocol.<name>.allow there overrides the protocol.allow set here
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
    GIT_LITERAL_PATHSPECS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.attributesFile",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_CONFIG_KEY_2: "core.hooksPath",
    GIT_CONFIG_VALUE_2: "/dev/null",
    GIT_CONFIG_KEY_3: "protocol.allow",
    GIT_CONFIG_VALUE_3: "never",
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

export async function hasCommit(repo: string, sha: string): Promise<boolean> {
  if (!FULL_SHA.test(sha)) return false;
  try {
    return (
      (await git(repo, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`])).trim() === sha
    );
  } catch {
    return false;
  }
}

async function verifyCommit(repo: string, sha: string): Promise<void> {
  if (!(await hasCommit(repo, sha))) throw new Error(`commit ${sha} is not in this repository`);
}

/** the change between a commit and its parent, as the platforms show it */
export async function readCommitDiff(repo: string, parent: string, sha: string): Promise<string> {
  await verifyCommit(repo, parent);
  await verifyCommit(repo, sha);
  return git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", parent, sha]);
}

/** a repo path that can only name itself: no leading slash, empty, dot or dot-dot segments */
function isExactPath(path: string): boolean {
  return (
    path !== "" &&
    !path.startsWith("/") &&
    !/[\0\n]/.test(path) &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}

interface TreeEntry {
  mode: string;
  type: string;
  path: string;
}

// ls-tree -z prints `<mode> <type> <oid>\t<path>\0`; a path is taken as is, never unquoted
function parseTree(out: string): TreeEntry[] {
  return out
    .split("\0")
    .filter((r) => r !== "")
    .flatMap((r) => {
      const m = /^(\d{6}) (\w+) [0-9a-f]+\t([\s\S]*)$/.exec(r);
      return m ? [{ mode: m[1], type: m[2], path: m[3] }] : [];
    });
}

/** a regular file at exactly this path in a commit, or null; never a link, tree or submodule */
export async function readBlobAt(repo: string, sha: string, path: string): Promise<string | null> {
  if (!isExactPath(path)) return null;
  const entries = parseTree(await git(repo, ["ls-tree", "-z", sha, "--", path]));
  const entry = entries.find((e) => e.path === path);
  if (entries.length !== 1 || entry?.type !== "blob") return null;
  if (entry.mode !== "100644" && entry.mode !== "100755") return null;
  return git(repo, ["cat-file", "blob", `${sha}:${path}`]);
}

/** the entries directly inside a directory of a commit, or null when it is not a directory */
export async function listDirectoryAt(
  repo: string,
  sha: string,
  path: string,
): Promise<DirectoryEntry[] | null> {
  if (!isExactPath(path)) return null;
  const self = parseTree(await git(repo, ["ls-tree", "-z", sha, "--", path]));
  if (self.length !== 1 || self[0].path !== path || self[0].type !== "tree") return null;
  const prefix = `${path}/`;
  return parseTree(await git(repo, ["ls-tree", "-z", sha, "--", prefix])).flatMap<DirectoryEntry>(
    (e) => {
      if (!e.path.startsWith(prefix)) return [];
      const name = e.path.slice(prefix.length);
      if (e.type === "tree") return [{ name, type: "dir" as const }];
      return e.type === "blob" && (e.mode === "100644" || e.mode === "100755")
        ? [{ name, type: "file" as const }]
        : [];
    },
  );
}

const MAX_GREP_RESULTS = 20;

const partialClones = new Map<string, Promise<boolean>>();

/** whether objects may be missing locally; git grep skips a missing blob instead of failing */
function isPartialClone(repo: string): Promise<boolean> {
  let known = partialClones.get(repo);
  if (!known) {
    known = git(repo, [
      "config",
      "--get-regexp",
      "^(extensions\\.partialclone|remote\\..*\\.promisor)$",
    ]).then(
      (v) => v.trim() !== "",
      () => false,
    );
    partialClones.set(repo, known);
  }
  return known;
}

/** fixed-string search in one commit; output is NUL-delimited so a path is read exactly */
export async function grepAt(
  repo: string,
  sha: string,
  query: string,
): Promise<{ file: string; line: number; content: string }[]> {
  if (query === "" || /[\0\n]/.test(query)) return [];
  if (await isPartialClone(repo)) {
    throw new Error("a partial clone can be missing objects; replay needs a full clone");
  }
  let out: string;
  try {
    out = await git(repo, ["grep", "-z", "-n", "-I", "-F", "--no-color", "-e", query, sha, "--"]);
  } catch (err) {
    // git grep exits 1 when nothing matches
    if ((err as { code?: unknown }).code === 1) return [];
    throw err;
  }
  // each hit is `<sha>:<path>\0<line>\0<content>\n`; the path is read up to its NUL, so a colon or
  // a line feed in a name cannot shift the fields
  const prefix = `${sha}:`;
  const results: { file: string; line: number; content: string }[] = [];
  let pos = 0;
  while (pos < out.length && results.length < MAX_GREP_RESULTS) {
    if (!out.startsWith(prefix, pos)) break;
    const pathEnd = out.indexOf("\0", pos + prefix.length);
    const lineEnd = pathEnd === -1 ? -1 : out.indexOf("\0", pathEnd + 1);
    const contentEnd = lineEnd === -1 ? -1 : out.indexOf("\n", lineEnd + 1);
    if (contentEnd === -1) break;
    const line = Number(out.slice(pathEnd + 1, lineEnd));
    if (Number.isSafeInteger(line)) {
      results.push({
        file: out.slice(pos + prefix.length, pathEnd),
        line,
        content: out.slice(lineEnd + 1, contentEnd),
      });
    }
    pos = contentEnd + 1;
  }
  return results;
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

/** every way a case's ground truth can be missing or wrong; empty when it all checks out */
export async function caseEvidenceProblems(repo: string, c: HistoricalCase): Promise<string[]> {
  if (!(await hasCommit(repo, c.sha)) || !(await hasCommit(repo, c.parent))) {
    return [`${c.id}: the commit or its parent is not in this repository`];
  }
  const problems: string[] = [];
  if (c.sha === BASELINE_SHA) problems.push(`${c.id}: is the baseline itself`);
  try {
    await git(repo, ["merge-base", "--is-ancestor", c.sha, BASELINE_SHA]);
  } catch {
    problems.push(`${c.id}: not reachable from the baseline`);
  }
  const parents = (await git(repo, ["rev-list", "--parents", "-n", "1", c.sha])).trim().split(" ");
  if (parents[1] !== c.parent)
    problems.push(`${c.id}: the recorded parent is not the first parent`);
  for (const fact of c.facts) {
    for (const e of fact.evidence) {
      const content = await readBlobAt(repo, e.side === "after" ? c.sha : c.parent, e.path);
      const line = content?.split("\n")[e.line - 1];
      if (!line?.includes(e.contains)) {
        problems.push(`${c.id}: ${e.path}:${e.line} (${e.side}) does not show the cited text`);
      }
    }
  }
  return problems;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/**
 * where each metadata field came from. the PR's own body, author and branches are not in git, so
 * they are marked unknown rather than made up
 */
export const METADATA_PROVENANCE = {
  title: "the commit subject, control characters removed",
  description: "unknown: not recorded in git; left empty",
  author: "unknown",
  branches: "unknown: the target is read at the case's first parent, the source at the commit",
} as const;
export const UNKNOWN = "unknown";

/** one case's frozen input; both arms read the same object and get their own copies of it */
export interface ReplaySnapshot {
  caseId: string;
  headSha: string;
  /** the target branch's state: the first parent */
  baseSha: string;
  metadata: PRMetadata;
  patches: FilePatch[];
  /** changed files the default ignore patterns or the binary filter removed */
  filteredOut: number;
  tickets: TicketInfo[];
  maxLength?: number;
}

export function sanitizeSubject(subject: string): string {
  return subject
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function snapshotMetadata(id: string, title: string, headSha: string): PRMetadata {
  return {
    id,
    title,
    description: "",
    author: UNKNOWN,
    sourceBranch: UNKNOWN,
    targetBranch: UNKNOWN,
    url: "",
    headSha,
  };
}

function freezeSnapshot(
  fields: Omit<ReplaySnapshot, "patches" | "filteredOut">,
  raw: string,
): ReplaySnapshot {
  const all = parseDiff(raw);
  const patches = filterFiles(all);
  return deepFreeze({ ...fields, patches, filteredOut: all.length - patches.length });
}

/** the commit's own subject, no generated body, and no tickets: none of these commits had one */
export async function buildHistoricalSnapshot(
  repo: string,
  c: HistoricalCase,
): Promise<ReplaySnapshot> {
  const raw = await readCommitDiff(repo, c.parent, c.sha);
  const subject = sanitizeSubject(await git(repo, ["log", "-1", "--format=%s", c.sha]));
  return freezeSnapshot(
    {
      caseId: c.id,
      headSha: c.sha,
      baseSha: c.parent,
      metadata: snapshotMetadata(c.id, subject, c.sha),
      tickets: [],
    },
    raw,
  );
}

export function buildSyntheticSnapshot(c: SyntheticCase): ReplaySnapshot {
  const sha = createHash("sha1").update(c.id).digest("hex");
  return freezeSnapshot(
    {
      caseId: c.id,
      headSha: sha,
      baseSha: sha,
      metadata: { ...snapshotMetadata(c.id, c.title, sha), description: c.description },
      tickets: c.tickets,
      ...(c.maxLength !== undefined && { maxLength: c.maxLength }),
    },
    c.diff,
  );
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/** a dispatch the gate would not let through: no context, an unapproved route or a shape it cannot bound */
export class RefusedDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedDispatchError";
  }
}

function safeAdd(...values: number[]): number {
  let total = 0;
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v < 0)
      throw new RangeError("token counts are safe non-negative integers");
    total += v;
    if (!Number.isSafeInteger(total))
      throw new RangeError("token arithmetic left the safe integer range");
  }
  return total;
}

function safeMul(a: number, b: number): number {
  const product = a * b;
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(product)) {
    throw new RangeError("token arithmetic left the safe integer range");
  }
  return product;
}

export interface Reservation {
  readonly tokens: number;
  settled: boolean;
}

/**
 * a hard token bound: every attempt reserves its worst case before it is sent, and a reservation
 * is released down to the billed usage only when the provider reports it; otherwise it is kept
 */
export class TokenLedger {
  private committed = 0;
  private outstanding = 0;
  constructor(readonly max: number) {
    if (!Number.isSafeInteger(max) || max <= 0)
      throw new RangeError("a token bound is a safe positive integer");
  }
  get spent(): number {
    return this.committed;
  }
  get remaining(): number {
    return this.max - this.committed - this.outstanding;
  }
  assertFits(tokens: number, what: string): void {
    if (safeAdd(this.committed, this.outstanding, tokens) > this.max) {
      throw new BudgetExceededError(
        `${what} could use ${tokens} tokens; ${this.remaining} of ${this.max} remain`,
      );
    }
  }
  reserve(tokens: number, what: string): Reservation {
    this.assertFits(tokens, what);
    this.outstanding += tokens;
    return { tokens, settled: false };
  }
  /** billed usage when known; null keeps the whole reservation */
  settle(r: Reservation, billed: number | null): void {
    if (r.settled) return;
    r.settled = true;
    this.outstanding -= r.tokens;
    this.committed = safeAdd(this.committed, billed ?? r.tokens);
  }
}

export type DispatchRole = "baseline" | "candidate" | "review" | "optional";

/** one arm's or one sample's dispatch scope: its attempt caps, sub-budget and kill switch */
export class DispatchContext {
  readonly controller = new AbortController();
  closed = false;
  readonly attemptsLeft: Partial<Record<DispatchRole, number>>;
  readonly usage: Partial<Record<DispatchRole, TransportUsage>> = {};
  /**
   * requests refused, denied by a budget, billed past their bound or sent without an answer coming
   * back; any one truncates the work
   */
  refusals = 0;
  constructor(
    readonly kind: "baseline" | "candidate" | "sample",
    attempts: Partial<Record<DispatchRole, number>>,
    /** a sample's own review budget; review attempts are bounded by tokens, not by count */
    readonly reviewLedger?: TokenLedger,
  ) {
    this.attemptsLeft = { ...attempts };
  }
  close(): void {
    this.closed = true;
    this.controller.abort(new RefusedDispatchError("the dispatch scope has closed"));
  }
}

const contextStorage = new AsyncLocalStorage<DispatchContext>();
const roleStorage = new AsyncLocalStorage<string>();

/** runs `fn` in a dispatch scope and closes it after, so a late request from it is refused */
export async function withDispatchContext<T>(
  ctx: DispatchContext,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await contextStorage.run(ctx, fn);
  } finally {
    ctx.close();
  }
}

/** what a run records about model traffic in process: counts and totals, never prompts or answers */
export class UsageMeter {
  readonly byRole: Record<string, RoleUsage> = {};
  inFlight = 0;
  peak = 0;
  toolCalls = 0;
  timeouts = 0;

  middleware(role: string): LanguageModelMiddleware {
    return {
      specificationVersion: "v3",
      // the gate refuses streams anyway; refusing here keeps an in-process model honest too
      wrapStream: () =>
        Promise.reject(new RefusedDispatchError("streaming is not bounded by the evaluation")),
      wrapGenerate: async ({ doGenerate, params }) => {
        this.inFlight++;
        this.peak = Math.max(this.peak, this.inFlight);
        try {
          // the transport reads the role to charge the right budget
          const result = await roleStorage.run(role, doGenerate);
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

/** where the approved model's requests may go, and the model id they must name */
export interface ApprovedTransport {
  model: string;
  provider: "anthropic" | "openai" | "openrouter" | "requesty";
  origin: string;
  modelId: string;
}

const SUPPORTED_ROUTES: Record<Exclude<ApprovedTransport["provider"], "openai">, string> = {
  anthropic: "https://api.anthropic.com",
  openrouter: "https://openrouter.ai",
  requesty: "https://router.requesty.ai",
};

/**
 * the transport of an approved model, or a refusal: only router models whose sdk sends plain JSON
 * through the global fetch, with a body shape the gate can bound. azure, ollama, google and custom
 * base urls use other transports or shapes and are refused before anything is sent. so is direct
 * openai: its Responses sdk stores items and refers back to them after the first round, which the
 * gate would refuse only once that round was paid for
 */
export function approvedTransport(model: string): ApprovedTransport {
  const slash = model.indexOf("/");
  const provider = model.slice(0, slash) as keyof typeof SUPPORTED_ROUTES;
  const modelId = model.slice(slash + 1);
  if (model.startsWith("openai/")) {
    throw new RefusedDispatchError(
      "direct openai/ models use the Responses API with stored items, which the gate cannot bound; use openrouter/openai/ or requesty/openai/",
    );
  }
  if (
    slash <= 0 ||
    modelId === "" ||
    !Object.hasOwn(SUPPORTED_ROUTES, provider) ||
    model.includes(":")
  ) {
    throw new RefusedDispatchError(
      "the approved model must be an anthropic/, openrouter/ or requesty/ model without an effort suffix",
    );
  }
  return { model, provider, origin: SUPPORTED_ROUTES[provider], modelId };
}

/** every resolved model must be the approved one on a bounded route; called before any dispatch */
export function assertGatedModel(config: ModelConfig, approved: string): void {
  if (config.type !== "router" || getModelDisplayName(config) !== approved) {
    throw new RefusedDispatchError("a stage resolved a model other than the approved one");
  }
  approvedTransport(approved);
}

// per-role overrides and route changes; any that would send a request elsewhere stops the run
const MODEL_OVERRIDES = [
  "RUSTY_LLM_STRUCTURING_MODEL",
  "RUSTY_LLM_TRIAGE_MODEL",
  "RUSTY_JUDGE_MODEL",
  "RUSTY_REVIEW_MODELS",
] as const;
const ROUTE_OVERRIDES = [
  "RUSTY_LLM_BASE_URL",
  "RUSTY_OLLAMA_BASE_URL",
  "RUSTY_AZURE_ANTHROPIC_BASE_URL",
] as const;

/** the environment pins every stage to the approved model on its plain route */
export function assertPinnedEnvironment(env: NodeJS.ProcessEnv, approved: string): void {
  if ((env.RUSTY_LLM_MODEL ?? "").trim() !== approved) {
    throw new RefusedDispatchError("RUSTY_LLM_MODEL must be the approved model");
  }
  for (const key of MODEL_OVERRIDES) {
    const value = env[key]?.trim() ?? "";
    if (value !== "" && value.split(",").some((m) => m.trim() !== approved)) {
      throw new RefusedDispatchError(`${key} names a model other than the approved one`);
    }
  }
  for (const key of ROUTE_OVERRIDES) {
    if ((env[key]?.trim() ?? "") !== "")
      throw new RefusedDispatchError(`${key} changes the route; unset it`);
  }
  if (env.RUSTY_CODEGRAPH === "true")
    throw new RefusedDispatchError("RUSTY_CODEGRAPH must be off for replay");
}

export interface GateLimits {
  /** the most any attempt may generate; a request asking for more, or for no limit, is clamped */
  outputCapTokens: number;
  /** the largest description request body; larger ones are refused rather than sent */
  maxDescriptionRequestBytes: number;
  /** tokens added to a body's byte length for the provider's message framing */
  framingTokens: number;
  /** a request that has not answered in this long is aborted and its reservation kept */
  attemptTimeoutMs: number;
}

export const DEFAULT_GATE_LIMITS: GateLimits = {
  outputCapTokens: 8_192,
  maxDescriptionRequestBytes: 400_000,
  framingTokens: 2_048,
  attemptTimeoutMs: 600_000,
};

/** an attempt's worst case: every body byte a token, plus framing and the output cap */
export function attemptBound(limits: GateLimits, bodyBytes: number): number {
  return safeAdd(bodyBytes, limits.framingTokens, limits.outputCapTokens);
}

type BodyShape = "messages" | "responses" | "chat";

function bodyShape(provider: ApprovedTransport["provider"], pathname: string): BodyShape | null {
  if (provider === "anthropic") return pathname === "/v1/messages" ? "messages" : null;
  if (provider === "openai" && pathname === "/v1/responses") return "responses";
  if (pathname.endsWith("/chat/completions")) return "chat";
  return null;
}

const OUTPUT_FIELD: Record<BodyShape, readonly string[]> = {
  messages: ["max_tokens"],
  responses: ["max_output_tokens"],
  chat: ["max_completion_tokens", "max_tokens"],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  const r = asRecord(value);
  if (!r) return "";
  return typeof r.text === "string" ? r.text : textOf(r.content);
}

/**
 * the static parts actually sent, whatever the shape: the system text, every tool definition and
 * the native output schema. user and assistant messages carry the case's own data and are left out;
 * only a hash of this is ever kept
 */
function promptVariant(shape: BodyShape, body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : [];
  const system = [
    textOf(body.system),
    textOf(body.instructions),
    ...messages
      .map(asRecord)
      .filter((m) => m?.role === "system" || m?.role === "developer")
      .map((m) => textOf(m?.content)),
  ].join("\n");
  const tools = (Array.isArray(body.tools) ? body.tools : []).map(canonical).sort();
  const text = asRecord(body.text);
  const output =
    body.response_format ??
    text?.format ??
    asRecord(body.output_config)?.format ??
    body.output_format ??
    null;
  return canonical({ shape, system, tools, output, toolChoice: body.tool_choice ?? null });
}

function billedTokens(
  shape: BodyShape,
  payload: unknown,
): { input: number; output: number } | null {
  const usage = asRecord(asRecord(payload)?.usage);
  if (!usage) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  if (shape === "chat") {
    const input = n(usage.prompt_tokens);
    const output = n(usage.completion_tokens);
    return input === null || output === null ? null : { input, output };
  }
  const input = n(usage.input_tokens);
  const output = n(usage.output_tokens);
  if (input === null || output === null) return null;
  // anthropic reports cached prompt tokens apart from the rest; all of them are billed
  const cached =
    shape === "messages"
      ? (n(usage.cache_creation_input_tokens) ?? 0) + (n(usage.cache_read_input_tokens) ?? 0)
      : 0;
  return { input: input + cached, output };
}

function emptyUsage(): TransportUsage {
  return {
    attempts: 0,
    inputTokens: 0,
    outputTokens: 0,
    unknownAttempts: 0,
    retainedTokens: 0,
    refusals: 0,
  };
}

// fields that make the provider add state, tools, models or completions the body does not show,
// so the attempt's worst case cannot be read from what is sent
const EXPANDING_FIELDS: Record<BodyShape, readonly string[]> = {
  messages: ["mcp_servers", "container"],
  responses: ["previous_response_id", "conversation", "prompt", "background"],
  chat: ["plugins", "models", "route", "web_search_options"],
};

/** why a body would let the provider expand it beyond its bound, or null when it cannot */
function expandedState(shape: BodyShape, body: Record<string, unknown>): string | null {
  const field = EXPANDING_FIELDS[shape].find((f) => body[f] !== undefined && body[f] !== null);
  if (field !== undefined) return `a request with provider-side ${field}`;
  if (body.n !== undefined && body.n !== 1) return "a request for more than one completion";
  if (shape === "responses" && Array.isArray(body.input)) {
    const items = body.input as unknown[];
    if (items.some((i) => asRecord(i)?.type === "item_reference")) {
      return "a request that references stored items";
    }
  }
  const tools = body.tools === undefined ? [] : body.tools;
  if (!Array.isArray(tools)) return "tools that are not a list";
  for (const t of tools) {
    const type = asRecord(t)?.type;
    // only tools the client runs; a provider-run tool searches, fetches or executes unbounded
    const client =
      shape === "messages" ? type === undefined || type === "custom" : type === "function";
    if (!client) return "a provider-run tool";
  }
  return null;
}

/** JSON with sorted keys, so equal definitions hash equally whatever order the sdk wrote */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const r = asRecord(value);
  if (r) {
    return `{${Object.keys(r)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(r[k])}`)
      .join(",")}}`;
  }
  // undefined has no JSON form; it hashes as null, the way JSON.stringify writes it in an array
  return value === undefined ? "null" : JSON.stringify(value);
}

/**
 * the one door every model request of a run goes through: it installs as the global fetch, so
 * both arms, every retry, tool round and fallback and every pipeline stage pass it. it refuses
 * what it cannot bound, clamps the output, reserves each attempt's worst case before sending,
 * keeps the reservation when billed usage is unknown and aborts what stalls
 */
export class TransportGate {
  readonly byRole: Record<string, TransportUsage> = {};
  readonly promptVariants: Record<string, Record<string, number>> = {};
  refusals = 0;
  /** refusals with no dispatch scope to charge them to: a request from outside the run's plan */
  unscopedRefusals = 0;
  /** set when a provider billed more than an attempt reserved; nothing is sent after that */
  halted = false;

  constructor(
    private readonly next: typeof globalThis.fetch,
    readonly approved: ApprovedTransport,
    readonly ledger: TokenLedger,
    readonly limits: GateLimits = DEFAULT_GATE_LIMITS,
  ) {}

  /** every refusal or lost answer counts against its scope and role, even when later caught */
  private record(ctx: DispatchContext | undefined, role?: DispatchRole): void {
    this.refusals++;
    if (ctx) ctx.refusals++;
    else this.unscopedRefusals++;
    if (role) (this.byRole[role] ??= emptyUsage()).refusals++;
  }

  private refuse(reason: string, ctx?: DispatchContext, role?: DispatchRole): never {
    this.record(ctx, role);
    throw new RefusedDispatchError(reason);
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const ctx = contextStorage.getStore();
    if (this.halted)
      this.refuse("dispatch halted after a provider billed more than was reserved", ctx);
    if (!ctx || ctx.closed) this.refuse("a request outside an open dispatch scope", ctx);
    const role: DispatchRole | undefined =
      ctx.kind === "sample" ? (roleStorage.getStore() as DispatchRole | undefined) : ctx.kind;
    if (role !== "baseline" && role !== "candidate" && role !== "review" && role !== "optional") {
      this.refuse("a pipeline request with no known role", ctx);
    }
    const refuse: (reason: string) => never = (reason) => this.refuse(reason, ctx, role);
    if (input instanceof Request) refuse("a Request object; the sdk sends a url and a body");
    const url = new URL(String(input));
    if (url.origin !== this.approved.origin)
      refuse("a request to a route other than the approved one");
    if ((init?.method ?? "GET").toUpperCase() !== "POST" || typeof init?.body !== "string") {
      refuse("a request that is not a JSON POST");
    }
    const shape = bodyShape(this.approved.provider, url.pathname);
    if (!shape) refuse("an endpoint whose body the gate cannot bound");
    let body: Record<string, unknown> | null;
    try {
      body = asRecord(JSON.parse(init.body) as unknown);
    } catch {
      body = null;
    }
    if (!body) refuse("a body that is not a JSON object");
    if (body.model !== this.approved.modelId)
      refuse("a request naming a model other than the approved one");
    if (body.stream === true) refuse("a streaming request");
    const expanded = expandedState(shape, body);
    if (expanded !== null) refuse(expanded);
    const cap = this.limits.outputCapTokens;
    const fields = OUTPUT_FIELD[shape];
    const present = fields.find((f) => body[f] !== undefined);
    if (present !== undefined) {
      const asked = body[present];
      if (typeof asked !== "number" || !Number.isSafeInteger(asked) || asked <= 0)
        refuse("an invalid output limit");
      if (asked > cap) body[present] = cap;
    } else {
      body[fields[fields.length - 1]] = cap;
    }
    const sent = JSON.stringify(body);
    const bytes = Buffer.byteLength(sent);
    if (role !== "review" && bytes > this.limits.maxDescriptionRequestBytes) {
      refuse("a description request larger than its bound");
    }
    if (role !== "review") {
      const left = ctx.attemptsLeft[role] ?? 0;
      if (left <= 0) refuse("the scope has used all its attempts");
      ctx.attemptsLeft[role] = left - 1;
    }
    const bound = attemptBound(this.limits, bytes);
    const sub = role === "review" ? ctx.reviewLedger : undefined;
    if (role === "review" && !sub) refuse("a review request outside a sample's budget");
    let reservation: Reservation;
    let subReservation: Reservation | undefined;
    try {
      reservation = this.ledger.reserve(bound, `a ${role} attempt`);
    } catch (err) {
      this.record(ctx, role);
      throw err;
    }
    try {
      subReservation = sub?.reserve(bound, "the sample's review budget");
    } catch (err) {
      this.ledger.settle(reservation, 0);
      this.record(ctx, role);
      throw err;
    }
    const usage = (this.byRole[role] ??= emptyUsage());
    const ctxUsage = (ctx.usage[role] ??= emptyUsage());
    usage.attempts++;
    ctxUsage.attempts++;
    const hash = createHash("sha256").update(promptVariant(shape, body)).digest("hex").slice(0, 16);
    const variants = (this.promptVariants[role] ??= {});
    variants[hash] = (variants[hash] ?? 0) + 1;

    let billed: { input: number; output: number } | null = null;
    try {
      const signals = [ctx.controller.signal, AbortSignal.timeout(this.limits.attemptTimeoutMs)];
      if (init.signal) signals.push(init.signal);
      // native fetch rejects on a redirect and looks like any other network failure, so every
      // attempt that was sent and lost its answer counts
      const orLost = async <T>(step: () => Promise<T>): Promise<T> => {
        try {
          return await step();
        } catch (err) {
          this.record(ctx, role);
          throw err;
        }
      };
      // a redirect would send the same prompt to a route nobody approved
      const res = await orLost(() =>
        this.next(url, {
          ...init,
          body: sent,
          redirect: "error",
          signal: AbortSignal.any(signals),
        }),
      );
      // refused on status alone: a redirect's body is never read, as it could fail or stall
      if (res.status >= 300 && res.status < 400) refuse("a redirect answer");
      const text = await orLost(() => res.text());
      if (res.ok) {
        try {
          billed = billedTokens(shape, JSON.parse(text) as unknown);
        } catch {
          billed = null;
        }
      }
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(text, { status: res.status, statusText: res.statusText, headers });
    } finally {
      const total = billed ? safeAdd(billed.input, billed.output) : null;
      if (total !== null && total > bound) {
        this.halted = true;
        this.record(ctx, role);
      }
      for (const u of [usage, ctxUsage]) {
        if (billed) {
          u.inputTokens += billed.input;
          u.outputTokens += billed.output;
        } else {
          u.unknownAttempts++;
          u.retainedTokens += bound;
        }
      }
      this.ledger.settle(reservation, total);
      if (sub && subReservation) sub.settle(subReservation, total);
    }
  };
}

/** a bounded failure label: the error's class and an http status, never its message */
export function failureReason(err: unknown): string {
  const name =
    err instanceof Error && /^[A-Za-z_][\w.-]{0,79}$/.test(err.name) ? err.name : "Error";
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? `${name} ${status}`
    : name;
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
  ctx: DispatchContext,
  draft: () => Promise<unknown>,
  usage: () => RoleUsage | null,
): Promise<ArmResult> {
  const startedAt = performance.now();
  try {
    const parsed = ArmOutputSchema.safeParse(await draft());
    const durationMs = Math.round(performance.now() - startedAt);
    if (!parsed.success) return { status: "failed", reason: "MalformedResult", durationMs };
    // a draft that came back after a refused or overrun request was cut short somewhere
    if (ctx.refusals > 0) return { status: "failed", reason: "TruncatedDispatch", durationMs };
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

/** the attempts a candidate draft may make: every tool round and the one tool-free fallback */
export function candidateAttempts(snapshot: ReplaySnapshot): number {
  return resolveDescriptionBudget(snapshot.patches).maxSteps + 1;
}

/** the baseline sdk's own retries: one call and its default two retries */
export const BASELINE_ATTEMPTS = 3;
export const DEFAULT_BASELINE_TIMEOUT_MS = 900_000;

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
  const ctx = new DispatchContext("candidate", { candidate: candidateAttempts(snapshot) });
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
    ctx,
    () =>
      withDispatchContext(ctx, () =>
        withMeter(meter, () =>
          generatePRDescription(clone(snapshot.patches), clone(snapshot.metadata), undefined, {
            stamp: { revision: snapshot.headSha, headSha: snapshot.headSha },
            maxSteps: budget.maxSteps,
            tickets: clone(snapshot.tickets),
            filteredOut: snapshot.filteredOut,
            diagramFormat: "mermaid",
            abortSignal: AbortSignal.any([
              AbortSignal.timeout(budget.timeoutMs),
              ctx.controller.signal,
            ]),
            ...(investigation && { investigation }),
            ...(snapshot.maxLength !== undefined && { maxLength: snapshot.maxLength }),
          }),
        ),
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
}

export class StalledDispatchError extends Error {
  constructor() {
    super("the arm did not finish in time and was aborted");
    this.name = "StalledDispatchError";
  }
}

/**
 * the baseline in its own scope: at most three attempts, and the whole scope is aborted once its
 * deadline passes, so a stalled transport cannot keep spending or hold the run
 */
export function runBaselineArm(
  baseline: BaselineModule,
  snapshot: ReplaySnapshot,
  timeoutMs = DEFAULT_BASELINE_TIMEOUT_MS,
): Promise<ArmResult> {
  const ctx = new DispatchContext("baseline", { baseline: BASELINE_ATTEMPTS });
  return armResult(
    ctx,
    () =>
      withDispatchContext(ctx, () => {
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            ctx.close();
            reject(new StalledDispatchError());
          }, timeoutMs);
        });
        return Promise.race([
          baseline.generatePRDescription(clone(snapshot.patches), clone(snapshot.metadata)),
          deadline,
        ]).finally(() => clearTimeout(timer));
      }),
    () => null,
  );
}

const BASELINE_GENERATE = join("packages", "core", "dist", "description", "generate.js");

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
  await access(join(basePath, BASELINE_GENERATE)).catch(() => {
    throw new Error(
      `EVAL_BASE has no build output at ${BASELINE_GENERATE}; build it in that worktree`,
    );
  });
}

export type ModuleImporter = (url: string) => Promise<unknown>;

const BaselineGenerateSchema = z.object({ generatePRDescription: z.function() }).loose();

export async function loadBaseline(
  basePath: string,
  importer: ModuleImporter = (url) => import(url),
): Promise<BaselineModule> {
  await verifyBaselineCheckout(basePath);
  const generate = BaselineGenerateSchema.parse(
    await importer(pathToFileURL(join(basePath, BASELINE_GENERATE)).href),
  );
  return {
    generatePRDescription:
      generate.generatePRDescription as BaselineModule["generatePRDescription"],
  };
}

export interface CapturedWrite {
  method: string;
  /** the time since the provider was made, so a run can tell when its summary went out */
  atMs: number;
  chars: number;
}

/**
 * a provider over one frozen snapshot. the target branch is the case's first parent and the source
 * its commit, read from pinned git objects; any other ref reads nothing. every write is kept in
 * memory, and the call that would act on people outside the PR is refused
 */
export function createCaptureProvider(snapshot: ReplaySnapshot, repo?: string) {
  const startedAt = performance.now();
  const writes: CapturedWrite[] = [];
  let description = snapshot.metadata.description;
  const capture = (method: string, text = "") => {
    writes.push({ method, atMs: Math.round(performance.now() - startedAt), chars: text.length });
    return Promise.resolve();
  };
  const at = (ref: string): string | null =>
    ref === snapshot.headSha
      ? snapshot.headSha
      : ref === snapshot.metadata.targetBranch
        ? snapshot.baseSha
        : null;
  const read = (path: string, ref: string) => {
    const sha = at(ref);
    return repo && sha ? readBlobAt(repo, sha, path) : Promise.resolve(null);
  };
  const provider: GitProvider = {
    getDiff: () => Promise.resolve(clone(snapshot.patches)),
    getPRMetadata: () => Promise.resolve({ ...clone(snapshot.metadata), description }),
    getFileContent: read,
    readFile: read,
    listDirectory: (path, ref) => {
      const sha = at(ref);
      return repo && sha ? listDirectoryAt(repo, sha, path) : Promise.resolve(null);
    },
    // a hosted code search indexes the default branch, which is the target
    searchCode: (query) => (repo ? grepAt(repo, snapshot.baseSha, query) : Promise.resolve([])),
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

export interface SampleOptions {
  repo?: string;
  runReview?: (platform: ReviewPlatform) => Promise<number>;
  /** the sample's own review budget; omitted only where nothing can be sent */
  reviewRunTokens?: number;
}

/**
 * one full review with cold caches: a new provider, meter and scope every time. the review and the
 * writer are recorded apart: the review must return 0 and post a summary, and a description must be
 * written exactly when the writer is on
 */
export async function runPipelineSample(
  snapshot: ReplaySnapshot,
  planned: PlannedSample,
  options: SampleOptions = {},
): Promise<PipelineSample> {
  const meter = new UsageMeter();
  const { provider, writes } = createCaptureProvider(snapshot, options.repo);
  const ctx = new DispatchContext(
    "sample",
    { optional: candidateAttempts(snapshot) },
    options.reviewRunTokens === undefined ? undefined : new TokenLedger(options.reviewRunTokens),
  );
  const startedAt = performance.now();
  let failure: string | undefined;
  let exitCode: number | null = null;
  try {
    exitCode = await withDispatchContext(ctx, () =>
      withMeter(meter, () =>
        (options.runReview ?? runPrReview)(samplePlatform(provider, planned.writer === "on")),
      ),
    );
  } catch (err) {
    failure = failureReason(err);
  }
  const summary = writes.find((w) => w.method === "postSummaryComment");
  const reviewFailure =
    failure ?? (exitCode !== 0 ? "NonZeroExit" : !summary ? "NoSummaryPosted" : undefined);
  return {
    caseId: planned.caseId,
    repeat: planned.repeat,
    writer: planned.writer,
    order: planned.order,
    review: {
      status: reviewFailure === undefined ? "ok" : "failed",
      exitCode,
      summaryPosted: summary !== undefined,
      ...(reviewFailure !== undefined && { failure: reviewFailure }),
    },
    description: {
      expected: planned.writer === "on",
      written: writes.some((w) => w.method === "updatePRDescription"),
    },
    summaryMs: summary?.atMs ?? null,
    totalMs: Math.round(performance.now() - startedAt),
    usage: meter.byRole,
    toolCalls: meter.toolCalls,
    timeouts: meter.timeouts,
    peakRequests: meter.peak,
    refusals: ctx.refusals,
  };
}

/**
 * the most a run can spend, from bounds the gate enforces: each case's baseline and candidate
 * attempts at their largest request, and each sample's review budget plus its writer's attempts
 */
export function worstCaseTokens(
  snapshots: readonly ReplaySnapshot[],
  reviewRunTokens: number,
  limits: GateLimits = DEFAULT_GATE_LIMITS,
): number {
  const attempt = attemptBound(limits, limits.maxDescriptionRequestBytes);
  let total = 0;
  for (const s of snapshots) {
    const writer = safeMul(candidateAttempts(s), attempt);
    total = safeAdd(
      total,
      safeMul(BASELINE_ATTEMPTS, attempt),
      writer,
      safeMul(SAMPLE_REPEATS, safeAdd(safeMul(2, reviewRunTokens), writer)),
    );
  }
  return total;
}

export interface LiveApproval {
  model: string;
  maxTokens: number;
  reviewRunTokens: number;
  base: string;
  out: string;
  seed: string;
  baselineTimeoutMs: number;
}

const MAX_DIGITS = 15;

/** a positive integer that stays exact in a double; anything longer or stranger is refused */
export function safePositiveInt(raw: string | undefined, name: string): number {
  const value = raw?.trim() ?? "";
  if (
    !new RegExp(`^[1-9]\\d{0,${MAX_DIGITS - 1}}$`).test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error(`${name} must be a positive integer of at most ${MAX_DIGITS} digits`);
  }
  return Number(value);
}

/**
 * a live run needs a human to have named the model, confirmed the inputs are sanitized and set
 * numeric token bounds; every missing piece stops it before any model is called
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
  const seed = env.EVAL_SEED ?? "";
  if (seed !== "" && !SeedSchema.safeParse(seed).success) {
    throw new Error("EVAL_SEED must be 1 to 200 printable characters with no whitespace");
  }
  return {
    model: resolvedModel,
    maxTokens: safePositiveInt(env.EVAL_MAX_TOKENS, "EVAL_MAX_TOKENS"),
    reviewRunTokens: safePositiveInt(env.EVAL_REVIEW_RUN_TOKENS, "EVAL_REVIEW_RUN_TOKENS"),
    base,
    out,
    seed:
      seed === ""
        ? createHash("sha256")
            .update(String(Date.now()) + String(Math.random()))
            .digest("hex")
            .slice(0, 16)
        : seed,
    baselineTimeoutMs:
      env.EVAL_BASELINE_TIMEOUT_MS === undefined
        ? DEFAULT_BASELINE_TIMEOUT_MS
        : safePositiveInt(env.EVAL_BASELINE_TIMEOUT_MS, "EVAL_BASELINE_TIMEOUT_MS"),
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

export interface EvaluationDeps {
  /** the candidate checkout, whose git objects hold every case's history */
  repo: string;
  baseline: BaselineModule;
  cases: readonly HistoricalCase[];
  approval: LiveApproval;
  /** a directory reserveEvalOut made for this run, before anything was spent */
  out: string;
  /** installed as the global fetch; the run refuses to start without it */
  gate: TransportGate;
  mode?: "offline" | "live";
  runReview?: (platform: ReviewPlatform) => Promise<number>;
}

export interface EvaluationSummary {
  pairs: number;
  samples: number;
  failedDrafts: number;
  failedReviews: number;
  stoppedEarly: boolean;
  tokensCommitted: number;
}

/**
 * the whole acceptance exercise: the gate, the evidence and the worst case are checked before the
 * first model call, then the paired drafts, then the writer off and on samples. every outcome,
 * failures included, is written to the reserved private directory with a blank sheet for the rater
 */
export async function runEvaluation(deps: EvaluationDeps): Promise<EvaluationSummary> {
  const { repo, baseline, cases, approval, out, gate } = deps;
  if (globalThis.fetch !== gate.fetch) {
    throw new RefusedDispatchError(
      "the transport gate must be the global fetch before anything is sent",
    );
  }
  if (gate.approved.model !== approval.model)
    throw new RefusedDispatchError("the gate guards another model");
  const evidence = (await Promise.all(cases.map((c) => caseEvidenceProblems(repo, c)))).flat();
  if (evidence.length > 0) throw new Error(`case evidence does not hold: ${evidence.join("; ")}`);
  const snapshots = await Promise.all(cases.map((c) => buildHistoricalSnapshot(repo, c)));
  gate.ledger.assertFits(
    worstCaseTokens(snapshots, approval.reviewRunTokens, gate.limits),
    `the full set of ${cases.length} cases`,
  );

  const shared = sharedSettings();
  const ids = cases.map((c) => c.id);
  const key = assignBlind(ids, approval.seed);
  let stoppedEarly = false;
  const draftBound = attemptBound(gate.limits, gate.limits.maxDescriptionRequestBytes);
  const pairs: PairRecord[] = [];
  const statuses: CaseRunStatus[] = [];
  const notSent = (): ArmResult => ({
    status: "failed",
    reason: "BudgetExceededError",
    durationMs: 0,
  });
  for (const [i, c] of cases.entries()) {
    const snapshot = snapshots[i];
    let base: ArmResult;
    let candidate: ArmResult;
    try {
      gate.ledger.assertFits(
        safeMul(BASELINE_ATTEMPTS + candidateAttempts(snapshot), draftBound),
        `the drafts for ${c.id}`,
      );
      base = await runBaselineArm(baseline, snapshot, approval.baselineTimeoutMs);
      candidate = await runCandidateArm(snapshot, { repo });
    } catch {
      stoppedEarly = true;
      base = notSent();
      candidate = notSent();
    }
    pairs.push({ caseId: c.id, baseline: base, candidate });
    const failures = [base, candidate].flatMap((r) => (r.status === "failed" ? [r.reason] : []));
    statuses.push({ caseId: c.id, status: failures.length === 0 ? "drafted" : "failed", failures });
  }

  const samples: PipelineSample[] = [];
  for (const planned of planSamples(ids, SAMPLE_REPEATS)) {
    const snapshot = snapshots[ids.indexOf(planned.caseId)];
    const writerTokens =
      planned.writer === "on" ? safeMul(candidateAttempts(snapshot), draftBound) : 0;
    let sample: PipelineSample;
    try {
      gate.ledger.assertFits(
        safeAdd(approval.reviewRunTokens, writerTokens),
        `sample ${planned.order}`,
      );
      sample = await runPipelineSample(snapshot, planned, {
        repo,
        reviewRunTokens: approval.reviewRunTokens,
        ...(deps.runReview && { runReview: deps.runReview }),
      });
    } catch {
      stoppedEarly = true;
      sample = {
        ...planned,
        review: {
          status: "failed",
          exitCode: null,
          summaryPosted: false,
          failure: "BudgetExceededError",
        },
        description: { expected: planned.writer === "on", written: false },
        summaryMs: null,
        totalMs: 0,
        usage: {},
        toolCalls: 0,
        timeouts: 0,
        peakRequests: 0,
        refusals: 0,
      };
    }
    samples.push(sample);
  }

  const metadata: RunMetadata = {
    mode: deps.mode ?? "live",
    createdAt: new Date().toISOString(),
    candidateRevision: (await git(repo, ["rev-parse", "HEAD"])).trim(),
    baselineRevision: BASELINE_SHA,
    model: shared.model,
    settings: shared.settings,
    promptVariants: gate.promptVariants,
    transport: gate.byRole,
    unscopedRefusals: gate.unscopedRefusals,
    seed: approval.seed,
    budget: {
      maxTokens: approval.maxTokens,
      reviewRunTokens: approval.reviewRunTokens,
      outputCapTokens: gate.limits.outputCapTokens,
      maxDescriptionRequestBytes: gate.limits.maxDescriptionRequestBytes,
      attemptTimeoutMs: gate.limits.attemptTimeoutMs,
      baselineTimeoutMs: approval.baselineTimeoutMs,
    },
    tokensCommitted: gate.ledger.spent,
    stoppedEarly: stoppedEarly || gate.halted,
    plannedCaseIds: ids,
    repeats: SAMPLE_REPEATS,
    provenance: { ...METADATA_PROVENANCE },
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
    failedDrafts: statuses.reduce((n, s) => n + s.failures.length, 0),
    failedReviews: samples.filter((s) => s.review.status === "failed").length,
    stoppedEarly: metadata.stoppedEarly,
    tokensCommitted: gate.ledger.spent,
  };
}
