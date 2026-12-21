import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type * as ModelModule from "../agent/model.js";
import type * as BudgetModule from "../agent/request-budget.js";
import type * as McpModule from "../mcp/client.js";
import type * as OpenGrepModule from "../opengrep/runner.js";
import type * as CodeGraphModule from "../repo/codegraph.js";
import type * as ReplayModule from "../description/evaluation/replay.js";
import type { ReviewPlatform } from "../review-pipeline.js";
import type { HistoricalCase } from "../description/evaluation/cases.js";

// offline is the default and the only mode a plain test run takes; live and report need an operator
const MODE = process.env.EVAL_MODE ?? "offline";
const OFFLINE = MODE === "offline";

const resolveModelMock = vi.hoisted(() => vi.fn<(config: unknown) => unknown>());
// set once the replay module is loaded; importing it inside the mocks below would be a cycle
const hooks = vi.hoisted(() => ({
  wrap: (model: unknown, _role: string): unknown => model,
  /** every resolved model passes this first; a live run pins it to the approved model */
  pin: (_config: unknown): void => undefined,
  actualResolve: (_config: unknown): unknown => {
    throw new Error("the real resolver is not loaded yet");
  },
}));
// log lines are counted, never kept or printed: production code may log upstream error text
const logCounts = vi.hoisted((): Record<string, number> => ({}));

vi.mock("../agent/model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ModelModule>();
  hooks.actualResolve = actual.resolveModel as (config: unknown) => unknown;
  return {
    ...actual,
    resolveModel: (config: Parameters<typeof actual.resolveModel>[0]) => {
      hooks.pin(config);
      return OFFLINE ? resolveModelMock(config) : actual.resolveModel(config);
    },
  };
});
// every model call is metered by role inside the request budget, so usage, peak requests and the
// role the transport gate charges are known without reading a prompt
vi.mock("../agent/request-budget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BudgetModule>();
  type Model = Parameters<typeof actual.applyRequestBudget>[0];
  return {
    ...actual,
    applyRequestBudget: (model: Model, priority?: BudgetModule.RequestPriority) =>
      actual.applyRequestBudget(hooks.wrap(model, priority ?? "review") as Model, priority),
  };
});
// replay never loads MCP servers, runs OpenGrep or builds a code graph, whatever the host's
// defaults: ./mcp-servers.json, RUSTY_OPENGREP_RULES=auto and an installed opengrep are ignored
vi.mock("../mcp/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof McpModule>()),
  loadMcpServerConfigsFromEnv: () => Promise.resolve({}),
  connectMcpServers: () => Promise.reject(new Error("MCP is disabled for replay")),
}));
vi.mock("../opengrep/runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OpenGrepModule>()),
  runOpenGrep: () =>
    Promise.resolve({ findings: [], rawCount: 0, available: false, error: "disabled for replay" }),
}));
vi.mock("../repo/codegraph.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CodeGraphModule>()),
  prepareCodeGraph: () => Promise.resolve(null),
}));
vi.mock("../description/generate.js", { spy: true });
vi.mock("../logger.js", () => {
  const log: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) {
    log[level] = () => {
      logCounts[level] = (logCounts[level] ?? 0) + 1;
    };
  }
  log.child = () => log;
  return { logger: log, flushLogger: (cb?: () => void) => cb?.() };
});

const { generatePRDescription } = await import("../description/generate.js");
const { generateProse } = await import("../agent/generate.js");
const { resolveModelConfig, resolveModelSettings } = await import("../agent/model.js");
const { loadMcpServerConfigsFromEnv } = await import("../mcp/client.js");
const { runOpenGrep } = await import("../opengrep/runner.js");
const { HISTORICAL_CASES, SYNTHETIC_CASES, BASELINE_SHA } =
  await import("../description/evaluation/cases.js");
const replay = await import("../description/evaluation/replay.js");
hooks.wrap = (model, role) =>
  replay.meteredModel(model as Parameters<typeof replay.meteredModel>[0], role);
const { classifyPair, decide, summarizeLatency } =
  await import("../description/evaluation/score.js");
const { ARTIFACTS, openEvalOut, reportEvaluation, reserveEvalOut } =
  await import("../description/evaluation/report.js");

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHALLOW =
  (await replay.git(REPO, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
const SENTINEL = "UPSTREAM-SENTINEL-4b1d";
const APPROVED = "openrouter/acme/m1";

type CallOptions = Parameters<MockLanguageModelV3["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>;

function answerResult(answer: unknown): GenerateResult {
  return {
    content: [{ type: "text", text: typeof answer === "string" ? answer : JSON.stringify(answer) }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 8, text: 8, reasoning: undefined },
    },
    warnings: [],
  };
}

function scriptModel(answer: unknown) {
  const calls: CallOptions[] = [];
  resolveModelMock.mockReturnValue(
    new MockLanguageModelV3({
      modelId: "scripted",
      doGenerate: (options) => {
        calls.push(options);
        return Promise.resolve(answerResult(answer));
      },
    }),
  );
  return calls;
}

const BRIEFING = {
  summary: "Adds the change.",
  beforeAfter: null,
  impacts: [],
  safety: null,
  risks: [],
  cleared: [],
  verification: [],
  diagram: null,
  breakingChanges: [],
  migrationNotes: null,
};

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "desc-replay-"));
  tempDirs.push(dir);
  return dir;
}

function fixtureGit(dir: string) {
  const env = {
    ...replay.isolatedGitEnv(),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  return (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
}

/** a repository that reads nothing from the host, with one commit per entry */
async function fixtureRepo(
  commits: Record<string, string>[],
): Promise<{ dir: string; shas: string[] }> {
  const dir = await tempDir();
  const run = fixtureGit(dir);
  run("init", "-q", "-b", "main");
  const shas: string[] = [];
  for (const files of commits) {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    run("add", "-A");
    run("commit", "-q", "--no-verify", "-m", `commit ${shas.length}`);
    shas.push(run("rev-parse", "HEAD"));
  }
  return { dir, shas };
}

function fixtureCase(id: string, parent: string, sha: string): HistoricalCase {
  return { ...HISTORICAL_CASES[0], id, sha, parent };
}

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  $ref?: string;
  minItems?: number;
  minLength?: number;
  minimum?: number;
  exclusiveMinimum?: number;
  $defs?: Record<string, JsonSchema>;
  definitions?: Record<string, JsonSchema>;
}

/** the smallest value a native output schema accepts, so a scripted upstream answers every stage */
function minimalInstance(schema: JsonSchema, root: JsonSchema): unknown {
  if (schema.$ref) {
    const name = schema.$ref.split("/").pop() ?? "";
    const target = root.$defs?.[name] ?? root.definitions?.[name];
    return target ? minimalInstance(target, root) : null;
  }
  if ("const" in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    const none = variants.find((v) => v.type === "null");
    return none ? null : minimalInstance(variants[0], root);
  }
  if (schema.allOf) return minimalInstance(schema.allOf[0], root);
  const type = Array.isArray(schema.type)
    ? schema.type.includes("null")
      ? "null"
      : schema.type[0]
    : schema.type;
  switch (type) {
    case "object":
      return Object.fromEntries(
        (schema.required ?? []).map((k) => [
          k,
          minimalInstance(schema.properties?.[k] ?? {}, root),
        ]),
      );
    case "array":
      return Array.from({ length: schema.minItems ?? 0 }, () =>
        minimalInstance(schema.items ?? {}, root),
      );
    case "string":
      return "x".repeat(Math.max(1, schema.minLength ?? 1));
    case "integer":
    case "number":
      return (
        schema.minimum ?? (schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : 0)
      );
    case "boolean":
      return false;
    case undefined:
    default:
      return null;
  }
}

const LEGACY_BODY = "<!-- rusty-bot-description -->\n## Summary\n\nOld style.";

function fakeBaseline(result: unknown = { markdown: LEGACY_BODY, modelUsed: "m", tokenCount: 3 }) {
  return {
    generatePRDescription: vi.fn(() =>
      result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
    ),
  };
}

/** stands in for the review: posts a summary and, with the writer on, a description */
async function fakeReview(platform: ReviewPlatform): Promise<number> {
  const p = platform.provider;
  await p.deleteExistingBotComments();
  if (platform.generateDescription) await p.updatePRDescription("described");
  await p.postSummaryComment("summary");
  return 0;
}

function chatCompletion(
  content: string,
  usage: unknown = { prompt_tokens: 40, completion_tokens: 8 },
) {
  return {
    id: "c",
    object: "chat.completion",
    created: 0,
    model: "acme/m1",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    ...(usage !== null && { usage }),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Sent {
  url: string;
  body: Record<string, unknown>;
  signal: AbortSignal | null | undefined;
}

/** the provider side of the gate: records what was sent and answers as told, never the network */
function fakeTransport(answer: (body: Record<string, unknown>) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const next = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "null") as Record<
      string,
      unknown
    >;
    sent.push({
      url: input instanceof Request ? input.url : input.toString(),
      body,
      signal: init?.signal,
    });
    return Promise.resolve(answer(body));
  });
  return { next: next as unknown as typeof fetch, spy: next, sent };
}

/** the real openrouter route through the real sdk, every stage pinned to the approved model */
function useRealProvider(approved = APPROVED) {
  vi.stubEnv("RUSTY_LLM_MODEL", APPROVED);
  vi.stubEnv("OPENROUTER_API_KEY", "test-key-not-a-secret");
  resolveModelMock.mockImplementation((config) => hooks.actualResolve(config));
  hooks.pin = (config) => replay.assertGatedModel(config as ModelModule.ModelConfig, approved);
}

function installGate(
  next: typeof fetch,
  options: { max?: number; limits?: Partial<ReplayModule.GateLimits> } = {},
) {
  const gate = new replay.TransportGate(
    next,
    replay.approvedTransport(APPROVED),
    new replay.TokenLedger(options.max ?? 1e12),
    { ...replay.DEFAULT_GATE_LIMITS, ...options.limits },
  );
  vi.stubGlobal("fetch", gate.fetch);
  return gate;
}

const approval = (out: string, overrides: Partial<{ maxTokens: number }> = {}) => ({
  model: APPROVED,
  maxTokens: overrides.maxTokens ?? 1e14,
  reviewRunTokens: 50_000,
  base: "/unused",
  out,
  seed: "fixed-seed",
  baselineTimeoutMs: 60_000,
});

/**
 * the operator's acceptance run, in the order that keeps spend safe: approval, pins and the fresh
 * output directory first, then the baseline import, then the gate as the global fetch
 */
async function startAcceptanceRun(deps: {
  env: NodeJS.ProcessEnv;
  next: typeof fetch;
  importer?: ReplayModule.ModuleImporter;
  runReview?: (platform: ReviewPlatform) => Promise<number>;
}) {
  const approved = replay.readLiveApproval(deps.env, replay.sharedSettings().model);
  replay.assertPinnedEnvironment(deps.env, approved.model);
  const transport = replay.approvedTransport(approved.model);
  const out = await reserveEvalOut(approved.out, REPO);
  const baseline = await replay.loadBaseline(approved.base, deps.importer);
  hooks.pin = (config) =>
    replay.assertGatedModel(config as ModelModule.ModelConfig, approved.model);
  const gate = new replay.TransportGate(
    deps.next,
    transport,
    new replay.TokenLedger(approved.maxTokens),
  );
  vi.stubGlobal("fetch", gate.fetch);
  return replay.runEvaluation({
    repo: REPO,
    baseline,
    cases: HISTORICAL_CASES,
    approval: approved,
    out,
    gate,
    mode: MODE === "live" ? "live" : "offline",
    ...(deps.runReview && { runReview: deps.runReview }),
  });
}

/** every file a run left behind, as text */
async function allText(dir: string): Promise<string> {
  const names = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = names.filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name));
  return (await Promise.all(files.map((f) => readFile(f, "utf8")))).join("\n");
}

let remoteAttempts: string[] = [];

/** nothing in offline mode may leave the machine: any fetch or socket is recorded and refused */
function guardNetwork() {
  remoteAttempts = [];
  vi.stubGlobal("fetch", (input: unknown) => {
    remoteAttempts.push(`fetch ${String(input)}`);
    return Promise.reject(new Error("network is disabled in offline evaluation"));
  });
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket) {
    remoteAttempts.push("socket");
    throw new Error("network is disabled in offline evaluation");
  });
}

const refusingNext = (() =>
  Promise.reject(new Error("no transport in offline evaluation"))) as unknown as typeof fetch;

if (OFFLINE) {
  describe("offline replay", () => {
    beforeEach(() => {
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      vi.stubEnv("RUSTY_DESCRIPTION_MAX_STEPS", "");
      vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "");
      guardNetwork();
      vi.mocked(generatePRDescription).mockClear();
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      resolveModelMock.mockReset();
      hooks.pin = () => undefined;
      await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
    });

    it("refuses and records a remote call", async () => {
      await expect(fetch("https://example.invalid/")).rejects.toThrow(/network is disabled/);
      expect(() => new net.Socket().connect(443, "example.invalid")).toThrow(/network is disabled/);
      expect(remoteAttempts).toEqual(["fetch https://example.invalid/", "socket"]);
    });

    it("loads no MCP server and runs no OpenGrep, whatever the host's defaults", async () => {
      const dir = await tempDir();
      await writeFile(
        join(dir, "mcp-servers.json"),
        JSON.stringify({ local: { command: "/bin/false" } }),
      );
      vi.stubEnv("RUSTY_MCP_CONFIG", join(dir, "mcp-servers.json"));
      vi.stubEnv("RUSTY_OPENGREP_RULES", "auto");
      await expect(loadMcpServerConfigsFromEnv()).resolves.toEqual({});
      await expect(runOpenGrep(["a.ts"])).resolves.toMatchObject({ available: false });
      expect(remoteAttempts).toEqual([]);
    });

    it("drafts every synthetic edge case as recorded and never reaches a remote", async () => {
      for (const c of SYNTHETIC_CASES) {
        scriptModel(c.answer);
        const result = await replay.runCandidateArm(replay.buildSyntheticSnapshot(c));
        if (c.expect.outcome === "failed") {
          expect(result, c.id).toMatchObject({ status: "failed", reason: c.expect.error });
          continue;
        }
        expect(result.status, c.id).toBe("ok");
        if (result.status !== "ok") continue;
        expect(result.partial, c.id).toBe(c.expect.partial);
        for (const text of c.expect.present) expect(result.markdown, c.id).toContain(text);
        for (const text of c.expect.absent) expect(result.markdown, c.id).not.toContain(text);
        expect(result.usage, c.id).toMatchObject({ calls: 1, inputTokens: 40, outputTokens: 8 });
      }
      expect(remoteAttempts).toEqual([]);
    });

    it("hands both arms equal copies of one frozen snapshot read from pinned git objects", async () => {
      const { dir, shas } = await fixtureRepo([
        { "a.ts": "export const a = 1;\n", "pnpm-lock.yaml": "lock: 1\n" },
        { "a.ts": "export const a = 2;\n", "pnpm-lock.yaml": "lock: 2\n" },
      ]);
      const snapshot = await replay.buildHistoricalSnapshot(
        dir,
        fixtureCase("fx", shas[0], shas[1]),
      );
      expect(snapshot.patches.map((p) => p.path)).toEqual(["a.ts"]);
      expect(snapshot.filteredOut).toBe(1);
      expect(snapshot.baseSha).toBe(shas[0]);
      expect(Object.isFrozen(snapshot.patches[0].hunks[0])).toBe(true);
      const before = structuredClone(snapshot);

      scriptModel(BRIEFING);
      const baseline = fakeBaseline();
      const base = await replay.runBaselineArm(baseline, snapshot);
      const candidate = await replay.runCandidateArm(snapshot, { repo: dir });

      expect(base.status).toBe("ok");
      expect(candidate.status).toBe("ok");
      const [basePatches, baseMetadata] = baseline.generatePRDescription.mock.calls[0] as unknown[];
      const [candPatches, candMetadata, prior] = vi.mocked(generatePRDescription).mock.calls[0];
      expect(candPatches).toEqual(basePatches);
      expect(candMetadata).toEqual(baseMetadata);
      expect(prior).toBeUndefined();
      expect(candPatches).not.toBe(basePatches);
      expect(snapshot).toEqual(before);
      expect(remoteAttempts).toEqual([]);
    });

    it("takes the title from the commit and marks what git does not hold as unknown", async () => {
      const { dir, shas } = await fixtureRepo([{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
      const snapshot = await replay.buildHistoricalSnapshot(
        dir,
        fixtureCase("fx", shas[0], shas[1]),
      );
      expect(snapshot.metadata).toEqual({
        id: "fx",
        title: "commit 1",
        description: "",
        author: replay.UNKNOWN,
        sourceBranch: replay.UNKNOWN,
        targetBranch: replay.UNKNOWN,
        url: "",
        headSha: shas[1],
      });
      expect(replay.sanitizeSubject("fix:\u0007 a b\u0085c\n")).toBe("fix: a b c");
    });

    it("reads the target at the case's parent and the source at its commit, nothing else", async () => {
      const { dir, shas } = await fixtureRepo([
        { ".rusty-bot.yml": "style: base\n", "skills/s.md": "base skill\n", "a.ts": "old\n" },
        { ".rusty-bot.yml": "style: head\n", "skills/s.md": "head skill\n", "a.ts": "new\n" },
      ]);
      const snapshot = await replay.buildHistoricalSnapshot(
        dir,
        fixtureCase("fx", shas[0], shas[1]),
      );
      const { provider } = replay.createCaptureProvider(snapshot, dir);
      const target = snapshot.metadata.targetBranch;
      await expect(provider.readFile?.(".rusty-bot.yml", target)).resolves.toBe("style: base\n");
      await expect(provider.getFileContent("skills/s.md", target)).resolves.toBe("base skill\n");
      await expect(provider.listDirectory?.("skills", target)).resolves.toEqual([
        { name: "s.md", type: "file" },
      ]);
      await expect(provider.getFileContent("a.ts", shas[1])).resolves.toBe("new\n");
      // any other ref, a branch name or the parent's sha included, reads nothing
      await expect(provider.getFileContent("a.ts", "main")).resolves.toBeNull();
      await expect(provider.getFileContent("a.ts", shas[0])).resolves.toBeNull();
      await expect(provider.addRequiredReviewers?.([])).rejects.toThrow(/never adds reviewers/);
    });

    it("reads paths exactly, through NUL-delimited git output", async () => {
      const { dir, shas } = await fixtureRepo([
        {
          "dir/we:ird.ts": "const needle = 1;\n",
          "dir/line\nfeed.ts": "const needle = 2;\n",
          "dir/plain.ts": "const other = 3;\n",
        },
      ]);
      const head = shas[0];
      await expect(replay.grepAt(dir, head, "needle")).resolves.toEqual([
        { file: "dir/line\nfeed.ts", line: 1, content: "const needle = 2;" },
        { file: "dir/we:ird.ts", line: 1, content: "const needle = 1;" },
      ]);
      await expect(replay.readBlobAt(dir, head, "dir/we:ird.ts")).resolves.toBe(
        "const needle = 1;\n",
      );
      await expect(replay.readBlobAt(dir, head, "dir/*.ts")).resolves.toBeNull();
      const entries = await replay.listDirectoryAt(dir, head, "dir");
      expect(entries?.map((e) => e.name).sort()).toEqual([
        "line\nfeed.ts",
        "plain.ts",
        "we:ird.ts",
      ]);
    });

    it("reads only regular files at exact paths from the pinned commit", async () => {
      const { dir } = await fixtureRepo([{ "a.ts": "export const needle = 1;\n" }]);
      const git = fixtureGit(dir);
      await symlink("a.ts", join(dir, "link.ts"));
      git("add", "link.ts");
      git("commit", "-q", "--no-verify", "-m", "link");
      const head = git("rev-parse", "HEAD");
      expect(git("ls-tree", head, "link.ts")).toMatch(/^120000 /);

      const source = replay.gitObjectSource(dir, head);
      await expect(source.readBlob?.("a.ts")).resolves.toBe("export const needle = 1;\n");
      // a committed link and names that are not exact are refused rather than resolved
      await expect(source.readBlob?.("link.ts")).resolves.toBeNull();
      await expect(source.readBlob?.("./a.ts")).resolves.toBeNull();
      await expect(source.readBlob?.("../a.ts")).resolves.toBeNull();
      await expect(source.searchCode("absent-term")).resolves.toEqual([]);
    });

    it("keeps malformed or failed results as bounded failures, never upstream text", async () => {
      const snapshot = replay.buildSyntheticSnapshot(SYNTHETIC_CASES[0]);
      await expect(
        replay.runBaselineArm(fakeBaseline({ markdown: 42 }), snapshot),
      ).resolves.toMatchObject({ status: "failed", reason: "MalformedResult" });
      const thrown = await replay.runBaselineArm(
        fakeBaseline(new TypeError(`boom ${SENTINEL}`)),
        snapshot,
      );
      expect(thrown).toMatchObject({ status: "failed", reason: "TypeError" });
      expect(JSON.stringify(thrown)).not.toContain(SENTINEL);
      const apiError = Object.assign(new Error(SENTINEL), {
        name: "AI_APICallError",
        statusCode: 503,
      });
      expect(replay.failureReason(apiError)).toBe("AI_APICallError 503");
      expect(
        replay.failureReason(Object.assign(new Error("x"), { name: `bad ${SENTINEL}\n` })),
      ).toBe("Error");
      scriptModel("this is not json");
      await expect(replay.runCandidateArm(snapshot)).resolves.toMatchObject({ status: "failed" });
    });

    it("refuses a baseline at the wrong revision before importing anything", async () => {
      const { dir } = await fixtureRepo([{ "a.ts": "1\n" }]);
      const importer = vi.fn();
      await expect(replay.loadBaseline(dir, importer)).rejects.toThrow(
        new RegExp(`expected ${BASELINE_SHA}`),
      );
      await expect(replay.loadBaseline("relative/base", importer)).rejects.toThrow(/absolute/);
      expect(importer).not.toHaveBeenCalled();
    });

    it("refuses a baseline with edited files or no build, at the right revision", async () => {
      const { dir, shas } = await fixtureRepo([{ "a.ts": "1\n" }]);
      await expect(replay.verifyBaselineCheckout(dir, shas[0])).rejects.toThrow(/no build output/);
      await writeFile(join(dir, "a.ts"), "2\n");
      await expect(replay.verifyBaselineCheckout(dir, shas[0])).rejects.toThrow(/modified tracked/);
    });

    it("never fetches from a remote, a partial clone's promisor included", async () => {
      const { dir: origin, shas } = await fixtureRepo([{ "a.txt": "needle\n" }]);
      const plain: NodeJS.ProcessEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) plain[k] = v;
      const clone = join(await tempDir(), "clone");
      execFileSync("git", ["-C", origin, "config", "uploadpack.allowFilter", "true"], {
        env: plain,
      });
      execFileSync(
        "git",
        ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, clone],
        { env: plain },
      );
      // a repository's own config must not be able to open a transport again
      execFileSync("git", ["-C", clone, "config", "protocol.file.allow", "always"], { env: plain });
      const env = replay.isolatedGitEnv();
      expect(env.GIT_NO_LAZY_FETCH).toBe("1");
      await expect(replay.readBlobAt(clone, shas[0], "a.txt")).rejects.toThrow();
      await expect(replay.grepAt(clone, shas[0], "needle")).rejects.toThrow(/partial clone/);
      await expect(replay.git(clone, ["ls-remote", `file://${origin}`])).rejects.toThrow(
        /not allowed/,
      );
      // the blob is still missing: nothing was fetched on the reads' behalf
      expect(() =>
        execFileSync("git", ["-C", clone, "cat-file", "-e", `${shas[0]}:a.txt`], {
          env: { ...plain, GIT_NO_LAZY_FETCH: "1" },
          stdio: "ignore",
        }),
      ).toThrow();
    });
  });

  describe("spend bounds", () => {
    const env = {
      EVAL_APPROVED_MODEL: APPROVED,
      EVAL_INPUTS_SANITIZED: "yes",
      EVAL_MAX_TOKENS: "5000000",
      EVAL_REVIEW_RUN_TOKENS: "200000",
      EVAL_BASE: "/base",
      EVAL_OUT: "/out",
      EVAL_SEED: "s",
    };

    it("requires a named model, sanitized inputs and numeric bounds for a live run", () => {
      expect(replay.readLiveApproval(env, APPROVED)).toMatchObject({
        maxTokens: 5_000_000,
        reviewRunTokens: 200_000,
        seed: "s",
        baselineTimeoutMs: replay.DEFAULT_BASELINE_TIMEOUT_MS,
      });
      expect(() => replay.readLiveApproval(env, "other/model")).toThrow(/EVAL_APPROVED_MODEL/);
      expect(() =>
        replay.readLiveApproval({ ...env, EVAL_INPUTS_SANITIZED: "" }, APPROVED),
      ).toThrow(/SANITIZED/);
      expect(() => replay.readLiveApproval({ ...env, EVAL_OUT: "" }, APPROVED)).toThrow(/EVAL_OUT/);
      expect(() =>
        replay.readLiveApproval({ ...env, EVAL_REVIEW_RUN_TOKENS: undefined }, APPROVED),
      ).toThrow(/EVAL_REVIEW_RUN_TOKENS/);
    });

    it("accepts only safe positive integers, so no bound can become infinite", () => {
      for (const raw of [
        "1".repeat(310),
        "9".repeat(16),
        "9007199254740993",
        "0",
        "-5",
        "1e6",
        "1.5",
        "0x10",
        "Infinity",
        "",
      ]) {
        expect(() => replay.safePositiveInt(raw, "EVAL_MAX_TOKENS"), raw).toThrow(
          /EVAL_MAX_TOKENS/,
        );
        expect(() => replay.readLiveApproval({ ...env, EVAL_MAX_TOKENS: raw }, APPROVED)).toThrow(
          /EVAL_MAX_TOKENS/,
        );
      }
      expect(replay.safePositiveInt(" 900719925474099 ", "n")).toBe(900_719_925_474_099);
      for (const max of [Infinity, Number.NaN, 2 ** 53, 0, -1, 1.5]) {
        expect(() => new replay.TokenLedger(max), String(max)).toThrow(RangeError);
      }
      const snapshot = replay.buildSyntheticSnapshot(SYNTHETIC_CASES[0]);
      expect(() => replay.worstCaseTokens([snapshot], Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
    });

    it("refuses routes and pins the gate cannot bound", () => {
      for (const model of [
        "azure/gpt",
        "ollama/llama",
        "google/gemini",
        "openrouter/acme/m1:free",
        "anthropic/claude:high",
        "plain",
        "/x",
        "openai/gpt-x",
      ]) {
        expect(() => replay.approvedTransport(model), model).toThrow(replay.RefusedDispatchError);
      }
      expect(() => replay.approvedTransport("openai/gpt-x")).toThrow(/Responses/);
      expect(replay.approvedTransport("openrouter/openai/gpt-x")).toMatchObject({
        provider: "openrouter",
        origin: "https://openrouter.ai",
        modelId: "openai/gpt-x",
      });
      expect(replay.approvedTransport(APPROVED)).toEqual({
        model: APPROVED,
        provider: "openrouter",
        origin: "https://openrouter.ai",
        modelId: "acme/m1",
      });
      const pinned = { RUSTY_LLM_MODEL: APPROVED, RUSTY_REVIEW_MODELS: `${APPROVED}, ${APPROVED}` };
      expect(() => replay.assertPinnedEnvironment(pinned, APPROVED)).not.toThrow();
      for (const [key, value] of [
        ["RUSTY_LLM_MODEL", "openrouter/acme/other"],
        ["RUSTY_JUDGE_MODEL", "openrouter/acme/other"],
        ["RUSTY_LLM_TRIAGE_MODEL", "anthropic/claude"],
        ["RUSTY_LLM_STRUCTURING_MODEL", "openrouter/acme/other"],
        ["RUSTY_REVIEW_MODELS", `${APPROVED},openrouter/acme/other`],
        ["RUSTY_LLM_BASE_URL", "http://localhost:1234"],
        ["RUSTY_OLLAMA_BASE_URL", "http://localhost:11434"],
        ["RUSTY_AZURE_ANTHROPIC_BASE_URL", "https://example.invalid"],
        ["RUSTY_CODEGRAPH", "true"],
      ]) {
        expect(
          () => replay.assertPinnedEnvironment({ ...pinned, [key]: value }, APPROVED),
          key,
        ).toThrow(replay.RefusedDispatchError);
      }
    });
  });

  describe("transport gate", () => {
    beforeEach(() => {
      vi.stubEnv("RUSTY_DESCRIPTION_MAX_STEPS", "");
      vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "");
      guardNetwork();
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      resolveModelMock.mockReset();
      hooks.pin = () => undefined;
      await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
    });

    const synthetic = () => replay.buildSyntheticSnapshot(SYNTHETIC_CASES[0]);
    const POST = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
    const ROUTE = "https://openrouter.ai/api/v1/chat/completions";

    it("sends a candidate draft through the real sdk with the approved model and a capped output", async () => {
      useRealProvider();
      const t = fakeTransport(() => json(chatCompletion(JSON.stringify(BRIEFING))));
      const gate = installGate(t.next, { limits: { outputCapTokens: 100 } });

      const result = await replay.runCandidateArm(synthetic());

      expect(result.status).toBe("ok");
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0].url).toBe(ROUTE);
      expect(t.sent[0].body).toMatchObject({ model: "acme/m1", max_tokens: 100 });
      expect(t.sent[0].body.stream).not.toBe(true);
      expect(gate.byRole).toEqual({
        candidate: {
          attempts: 1,
          inputTokens: 40,
          outputTokens: 8,
          unknownAttempts: 0,
          retainedTokens: 0,
          refusals: 0,
        },
      });
      expect(gate.ledger.spent).toBe(48);
      expect(Object.values(gate.promptVariants.candidate ?? {})).toEqual([1]);
      expect(remoteAttempts).toEqual([]);
    });

    it("bounds and hashes the tool rounds and the tool-free fallback apart", async () => {
      const files = (v: number) =>
        Object.fromEntries(
          ["a", "b", "c", "d"].map((n) => [`${n}.ts`, `export const ${n} = ${v};\n`]),
        );
      const { dir, shas } = await fixtureRepo([files(1), files(2)]);
      const snapshot = await replay.buildHistoricalSnapshot(
        dir,
        fixtureCase("fx", shas[0], shas[1]),
      );
      useRealProvider();
      const t = fakeTransport((body) =>
        Array.isArray(body.tools)
          ? json({ error: { message: `this model does not support tools ${SENTINEL}` } }, 400)
          : json(chatCompletion(JSON.stringify(BRIEFING))),
      );
      const gate = installGate(t.next);

      const result = await replay.runCandidateArm(snapshot, { repo: dir });

      expect(result.status).toBe("ok");
      expect(t.sent.map((s) => Array.isArray(s.body.tools))).toEqual([true, false]);
      const variants = gate.promptVariants.candidate ?? {};
      expect(Object.keys(variants)).toHaveLength(2);
      expect(Object.values(variants)).toEqual([1, 1]);
      // the refused round billed nothing the gate could read, so its whole reservation is kept
      expect(gate.byRole.candidate).toMatchObject({ attempts: 2, unknownAttempts: 1 });
      expect(gate.ledger.spent).toBe(48 + (gate.byRole.candidate?.retainedTokens ?? 0));
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
    });

    it("refuses a stage that resolves another model before anything is sent", async () => {
      useRealProvider("openrouter/acme/other");
      const t = fakeTransport(() => json(chatCompletion(JSON.stringify(BRIEFING))));
      installGate(t.next);
      await expect(replay.runCandidateArm(synthetic())).resolves.toMatchObject({
        status: "failed",
        reason: "RefusedDispatchError",
      });
      expect(t.spy).not.toHaveBeenCalled();
    });

    it("refuses what it cannot bound before the transport sees it", async () => {
      const t = fakeTransport(() => json(chatCompletion("x")));
      const gate = installGate(t.next);
      const body = { model: "acme/m1", messages: [] };
      await expect(gate.fetch(ROUTE, POST(body))).rejects.toThrow(/outside an open dispatch scope/);
      const ctx = new replay.DispatchContext("candidate", { candidate: 10 });
      await replay.withDispatchContext(ctx, async () => {
        for (const [input, init, why] of [
          ["https://api.openai.com/v1/chat/completions", POST(body), /route other than/],
          ["https://openrouter.ai/api/v1/embeddings", POST(body), /cannot bound/],
          [ROUTE, POST({ ...body, model: "acme/other" }), /model other than/],
          [ROUTE, POST({ ...body, stream: true }), /streaming/],
          [ROUTE, POST({ ...body, max_tokens: "lots" }), /invalid output limit/],
          [ROUTE, { method: "GET" }, /not a JSON POST/],
          [ROUTE, { method: "POST", body: "[1]" }, /not a JSON object/],
          [new Request(ROUTE, POST(body)), undefined, /Request object/],
        ] as [string | Request, RequestInit | undefined, RegExp][]) {
          await expect(gate.fetch(input, init), String(why)).rejects.toThrow(why);
        }
        await expect(
          gate.fetch(
            ROUTE,
            POST({ ...body, messages: [{ role: "user", content: "x".repeat(500_000) }] }),
          ),
        ).rejects.toThrow(/larger than its bound/);
      });
      expect(t.spy).not.toHaveBeenCalled();
      expect(gate.ledger.spent).toBe(0);
      await expect(gate.fetch(ROUTE, POST(body))).rejects.toThrow(/outside an open dispatch scope/);
    });

    it("caps each arm's attempts, retries included", async () => {
      const t = fakeTransport(() => json({ error: { message: "overloaded" } }, 503));
      const gate = installGate(t.next);
      const body = JSON.stringify({ model: "acme/m1", messages: [] });
      // a baseline whose sdk would retry five times is stopped after its three attempts
      const retrying = {
        generatePRDescription: async () => {
          for (let i = 0; i < 6; i++) await fetch(ROUTE, { method: "POST", body });
          return { markdown: "never", tokenCount: 1 };
        },
      };
      const result = await replay.runBaselineArm(retrying, synthetic());
      expect(result).toMatchObject({ status: "failed", reason: "RefusedDispatchError" });
      expect(t.spy).toHaveBeenCalledTimes(replay.BASELINE_ATTEMPTS);
      expect(gate.byRole.baseline).toMatchObject({ attempts: 3, unknownAttempts: 3 });
      expect(
        t.sent.every((s) => s.body.max_tokens === replay.DEFAULT_GATE_LIMITS.outputCapTokens),
      ).toBe(true);
    });

    it("keeps the whole reservation when billed usage is unknown and halts on an overrun", async () => {
      let usage: unknown = null;
      const t = fakeTransport(() => json(chatCompletion("x", usage)));
      const gate = installGate(t.next);
      const init = POST({ model: "acme/m1", messages: [] });
      const ctx = new replay.DispatchContext("candidate", { candidate: 5 });
      await replay.withDispatchContext(ctx, async () => {
        await gate.fetch(ROUTE, init);
        const sentBytes = Buffer.byteLength(JSON.stringify(t.sent[0].body));
        const bound = replay.attemptBound(gate.limits, sentBytes);
        expect(gate.ledger.spent).toBe(bound);
        expect(gate.byRole.candidate).toMatchObject({ unknownAttempts: 1, retainedTokens: bound });
        usage = { prompt_tokens: 10, completion_tokens: 10 ** 9 };
        await gate.fetch(ROUTE, init);
        expect(gate.halted).toBe(true);
        // the overrun is recorded against the scope, so its work cannot count
        expect(ctx.refusals).toBe(1);
        await expect(gate.fetch(ROUTE, init)).rejects.toThrow(/halted/);
        expect(ctx.refusals).toBe(2);
      });
      expect(t.spy).toHaveBeenCalledTimes(2);
    });

    it("refuses an attempt that does not fit the run's bound", async () => {
      const t = fakeTransport(() => json(chatCompletion("x")));
      const gate = installGate(t.next, { max: 1000 });
      const ctx = new replay.DispatchContext("candidate", { candidate: 5 });
      await replay.withDispatchContext(ctx, () =>
        expect(gate.fetch(ROUTE, POST({ model: "acme/m1", messages: [] }))).rejects.toThrow(
          replay.BudgetExceededError,
        ),
      );
      expect(t.spy).not.toHaveBeenCalled();
    });

    it("aborts a stalled baseline and keeps what it reserved", async () => {
      const t = fakeTransport(() => new Promise<Response>(() => undefined));
      t.spy.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      );
      const gate = installGate(t.next);
      const body = JSON.stringify({ model: "acme/m1", messages: [] });
      const stalled = {
        generatePRDescription: () => fetch(ROUTE, { method: "POST", body }),
      };
      const result = await replay.runBaselineArm(stalled, synthetic(), 50);
      expect(result).toMatchObject({ status: "failed", reason: "StalledDispatchError" });
      const signal = t.spy.mock.calls[0][1]?.signal;
      expect(signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(gate.byRole.baseline?.unknownAttempts).toBe(1));
      expect(gate.ledger.spent).toBe(gate.byRole.baseline?.retainedTokens);
      // a late retry from the closed scope is refused
      await expect(fetch(ROUTE, { method: "POST", body })).rejects.toThrow(/outside an open/);
    });

    it("charges review traffic to the sample's own budget and refuses past it", async () => {
      useRealProvider();
      const t = fakeTransport(() => json(chatCompletion("a review")));
      const gate = installGate(t.next);
      const review = async (platform: ReviewPlatform) => {
        await generateProse({
          modelConfig: resolveModelConfig(),
          system: "review",
          prompt: "the diff",
          settings: resolveModelSettings("review"),
          maxRetries: 0,
        });
        await platform.provider.postSummaryComment("summary");
        return 0;
      };
      const snapshot = synthetic();
      const planned = { caseId: snapshot.caseId, repeat: 0, writer: "off" as const, order: 0 };

      const ok = await replay.runPipelineSample(snapshot, planned, {
        runReview: review,
        reviewRunTokens: 100_000,
      });
      expect(ok.review.status).toBe("ok");
      expect(ok.usage.review).toMatchObject({ calls: 1 });
      expect(gate.byRole.review).toMatchObject({ attempts: 1, inputTokens: 40, outputTokens: 8 });

      const over = await replay.runPipelineSample(snapshot, planned, {
        runReview: review,
        reviewRunTokens: 100,
      });
      expect(over.review).toMatchObject({ status: "failed", failure: "BudgetExceededError" });
      expect(t.spy).toHaveBeenCalledTimes(1);
      expect(gate.ledger.spent).toBe(48);

      // a sample has no baseline or candidate attempts of its own
      const ctx = new replay.DispatchContext("sample", { optional: 1 });
      await replay.withDispatchContext(ctx, () =>
        expect(gate.fetch(ROUTE, POST({ model: "acme/m1", messages: [] }))).rejects.toThrow(
          /no known role/,
        ),
      );
    });

    it("keeps upstream error text out of the failure label", async () => {
      useRealProvider();
      const t = fakeTransport(() => json({ error: { message: SENTINEL } }, 500));
      installGate(t.next);
      const result = await replay.runCandidateArm(synthetic());
      expect(result.status).toBe("failed");
      expect(result.status === "failed" && result.reason).toMatch(/^[A-Za-z_][\w.-]*( \d{3})?$/);
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
    });

    it("refuses to run without the gate as the global fetch", async () => {
      const t = fakeTransport(() => json(chatCompletion("x")));
      const gate = new replay.TransportGate(
        t.next,
        replay.approvedTransport(APPROVED),
        new replay.TokenLedger(1e12),
      );
      const baseline = fakeBaseline();
      const out = await reserveEvalOut(join(await tempDir(), "out"), REPO);
      await expect(
        replay.runEvaluation({
          repo: REPO,
          baseline,
          cases: HISTORICAL_CASES,
          approval: approval(out),
          out,
          gate,
          runReview: fakeReview,
        }),
      ).rejects.toThrow(/global fetch/);
      expect(baseline.generatePRDescription).not.toHaveBeenCalled();
    });

    it("refuses direct openai at preflight, before reserving, importing or sending anything", async () => {
      const model = "openai/gpt-x";
      vi.stubEnv("RUSTY_LLM_MODEL", model);
      const out = join(await tempDir(), "out");
      const importer = vi.fn();
      const t = fakeTransport(() => json({}));
      await expect(
        startAcceptanceRun({
          env: {
            RUSTY_LLM_MODEL: model,
            EVAL_APPROVED_MODEL: model,
            EVAL_INPUTS_SANITIZED: "yes",
            EVAL_MAX_TOKENS: "900000000000000",
            EVAL_REVIEW_RUN_TOKENS: "200000",
            EVAL_BASE: "/base",
            EVAL_OUT: out,
          },
          next: t.next,
          importer,
        }),
      ).rejects.toThrow(replay.RefusedDispatchError);
      await expect(readdir(out)).rejects.toThrow(/ENOENT/);
      expect(importer).not.toHaveBeenCalled();
      expect(t.spy).not.toHaveBeenCalled();
    });

    it("rejects a reused or linked output directory before importing or sending anything", async () => {
      useRealProvider();
      const dir = await tempDir();
      const used = await reserveEvalOut(join(dir, "used"), REPO);
      await symlink(await tempDir(), join(dir, "link"));
      const importer = vi.fn();
      const t = fakeTransport(() => json(chatCompletion("x")));
      const runReview = vi.fn(fakeReview);
      const env = {
        RUSTY_LLM_MODEL: APPROVED,
        EVAL_APPROVED_MODEL: APPROVED,
        EVAL_INPUTS_SANITIZED: "yes",
        EVAL_MAX_TOKENS: "900000000000000",
        EVAL_REVIEW_RUN_TOKENS: "200000",
        EVAL_BASE: "/base",
      };
      for (const out of [used, join(dir, "link")]) {
        await expect(
          startAcceptanceRun({ env: { ...env, EVAL_OUT: out }, next: t.next, importer, runReview }),
        ).rejects.toThrow(/already exists/);
      }
      expect(importer).not.toHaveBeenCalled();
      expect(t.spy).not.toHaveBeenCalled();
      expect(runReview).not.toHaveBeenCalled();
      expect(await readdir(join(dir, "link"))).toEqual([]);
    });

    it("sends with redirects refused and treats a redirect answer as a refusal", async () => {
      const t = fakeTransport(
        () =>
          new Response(null, { status: 307, headers: { location: "https://elsewhere.invalid/" } }),
      );
      const gate = installGate(t.next);
      const ctx = new replay.DispatchContext("candidate", { candidate: 5 });
      await replay.withDispatchContext(ctx, () =>
        expect(gate.fetch(ROUTE, POST({ model: "acme/m1", messages: [] }))).rejects.toThrow(
          /redirect/,
        ),
      );
      expect(t.spy.mock.calls[0][1]?.redirect).toBe("error");
      expect(ctx.refusals).toBe(1);
    });

    it("refuses a returned redirect on its status, without reading a body that may never end", async () => {
      const res = new Response(new ReadableStream(), { status: 307 });
      const text = vi.spyOn(res, "text").mockRejectedValue(new Error("unreadable body"));
      const t = fakeTransport(() => res);
      const gate = installGate(t.next);
      const ctx = new replay.DispatchContext("candidate", { candidate: 5 });
      await replay.withDispatchContext(ctx, () =>
        expect(gate.fetch(ROUTE, POST({ model: "acme/m1", messages: [] }))).rejects.toThrow(
          new replay.RefusedDispatchError("a redirect answer"),
        ),
      );
      const bound = replay.attemptBound(
        gate.limits,
        Buffer.byteLength(JSON.stringify(t.sent[0].body)),
      );
      expect(text).not.toHaveBeenCalled();
      expect(res.bodyUsed).toBe(false);
      expect(ctx.refusals).toBe(1);
      expect(gate.refusals).toBe(1);
      expect(gate.byRole.candidate).toMatchObject({
        attempts: 1,
        refusals: 1,
        unknownAttempts: 1,
        retainedTokens: bound,
      });
      expect(gate.ledger.spent).toBe(bound);
    });

    it("counts a rejected dispatch or a lost answer once and keeps its reservation", async () => {
      const failure = new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
      const lost = new ReadableStream({ start: (c) => c.error(new Error("connection reset")) });
      for (const answer of [() => Promise.reject(failure), () => new Response(lost)]) {
        const t = fakeTransport(answer);
        const gate = installGate(t.next);
        const ctx = new replay.DispatchContext("candidate", { candidate: 5 });
        await replay.withDispatchContext(ctx, () =>
          expect(gate.fetch(ROUTE, POST({ model: "acme/m1", messages: [] }))).rejects.toThrow(),
        );
        const bound = replay.attemptBound(
          gate.limits,
          Buffer.byteLength(JSON.stringify(t.sent[0].body)),
        );
        expect(ctx.refusals).toBe(1);
        expect(gate.refusals).toBe(1);
        expect(gate.unscopedRefusals).toBe(0);
        expect(gate.byRole.candidate).toMatchObject({
          attempts: 1,
          refusals: 1,
          unknownAttempts: 1,
          retainedTokens: bound,
        });
        expect(gate.ledger.spent).toBe(bound);
      }
    });

    it("refuses provider-side state and server tools on every route before dispatch", async () => {
      const routes: {
        model: string;
        /** direct openai never passes preflight; its per-request checks still have to hold */
        transport?: ReplayModule.ApprovedTransport;
        url: string;
        base: Record<string, unknown>;
        expanded: Record<string, unknown>[];
      }[] = [
        {
          model: "openai/gpt-x",
          transport: {
            model: "openai/gpt-x",
            provider: "openai",
            origin: "https://api.openai.com",
            modelId: "gpt-x",
          },
          url: "https://api.openai.com/v1/responses",
          base: { model: "gpt-x", input: [{ role: "user", content: "x" }] },
          expanded: [
            { previous_response_id: "resp_1" },
            { conversation: "conv_1" },
            { prompt: { id: "pmpt_1" } },
            { background: true },
            { input: [{ type: "item_reference", id: "rs_1" }] },
            { tools: [{ type: "web_search" }] },
            { tools: [{ type: "mcp", server_url: "https://example.invalid" }] },
          ],
        },
        {
          model: APPROVED,
          url: ROUTE,
          base: { model: "acme/m1", messages: [{ role: "user", content: "x" }] },
          expanded: [
            { plugins: [{ id: "web" }] },
            { models: ["acme/m1", "acme/other"] },
            { n: 2 },
            { tools: [{ type: "web_search" }] },
          ],
        },
        {
          model: "anthropic/claude-x",
          url: "https://api.anthropic.com/v1/messages",
          base: { model: "claude-x", messages: [{ role: "user", content: "x" }] },
          expanded: [
            { mcp_servers: [{ type: "url", url: "https://example.invalid" }] },
            { container: "c_1" },
            { tools: [{ type: "web_search_20250305", name: "web_search" }] },
          ],
        },
      ];
      for (const route of routes) {
        const t = fakeTransport(() => json({}));
        const gate = new replay.TransportGate(
          t.next,
          route.transport ?? replay.approvedTransport(route.model),
          new replay.TokenLedger(1e12),
        );
        const ctx = new replay.DispatchContext("candidate", { candidate: 50 });
        await replay.withDispatchContext(ctx, async () => {
          for (const extra of route.expanded) {
            await expect(
              gate.fetch(route.url, POST({ ...route.base, ...extra })),
              `${route.model} ${JSON.stringify(extra)}`,
            ).rejects.toThrow(replay.RefusedDispatchError);
          }
          expect(t.spy, route.model).not.toHaveBeenCalled();
          await gate.fetch(route.url, POST(route.base));
        });
        expect(t.spy, route.model).toHaveBeenCalledTimes(1);
        expect(ctx.refusals, route.model).toBe(route.expanded.length);
      }
    });

    it("fingerprints static tool definitions and the output schema, never the prompt", async () => {
      const t = fakeTransport(() => json(chatCompletion("x")));
      const gate = installGate(t.next);
      const tool = (description: string, type = "string") => ({
        type: "function",
        function: {
          name: "searchCode",
          description,
          parameters: { type: "object", properties: { q: { type } } },
        },
      });
      const schema = (key: string) => ({
        type: "json_schema",
        json_schema: {
          name: "out",
          schema: { type: "object", properties: { [key]: { type: "string" } } },
        },
      });
      const body = (user: string, extra: Record<string, unknown>) =>
        POST({
          model: "acme/m1",
          messages: [
            { role: "system", content: "static system" },
            { role: "user", content: user },
          ],
          ...extra,
        });
      const ctx = new replay.DispatchContext("candidate", { candidate: 10 });
      await replay.withDispatchContext(ctx, async () => {
        await gate.fetch(
          ROUTE,
          body("diff one", { tools: [tool("search")], response_format: schema("a") }),
        );
        await gate.fetch(
          ROUTE,
          body("diff two", { tools: [tool("search")], response_format: schema("a") }),
        );
        await gate.fetch(
          ROUTE,
          body("diff one", { tools: [tool("search the repo")], response_format: schema("a") }),
        );
        await gate.fetch(
          ROUTE,
          body("diff one", { tools: [tool("search", "number")], response_format: schema("a") }),
        );
        await gate.fetch(
          ROUTE,
          body("diff one", { tools: [tool("search")], response_format: schema("b") }),
        );
      });
      const variants = gate.promptVariants.candidate ?? {};
      // the user message differs between the first two; only the static parts tell variants apart
      expect(Object.values(variants).sort()).toEqual([1, 1, 1, 2]);
      expect(JSON.stringify(gate.promptVariants)).not.toMatch(
        /diff one|diff two|static system|search/,
      );
    });

    it("fingerprints anthropic's native output schema, never the user text", async () => {
      const t = fakeTransport(() => json({ usage: { input_tokens: 1, output_tokens: 1 } }));
      const gate = new replay.TransportGate(
        t.next,
        replay.approvedTransport("anthropic/claude-x"),
        new replay.TokenLedger(1e12),
      );
      const body = (user: string, key: string) =>
        POST({
          model: "claude-x",
          system: "static system",
          messages: [{ role: "user", content: user }],
          output_config: {
            format: {
              type: "json_schema",
              schema: { type: "object", properties: { [key]: { type: "string" } } },
            },
          },
        });
      const ctx = new replay.DispatchContext("candidate", { candidate: 3 });
      await replay.withDispatchContext(ctx, async () => {
        const send = async (user: string, key: string) => {
          await gate.fetch("https://api.anthropic.com/v1/messages", body(user, key));
          return { ...gate.promptVariants.candidate };
        };
        const [first] = Object.keys(await send("diff one", "a"));
        // only the user text changes: the same key again
        expect(await send("diff two", "a")).toEqual({ [first]: 2 });
        // only the schema changes: a second key, the first untouched
        const variants = await send("diff two", "b");
        const [second, ...rest] = Object.keys(variants).filter((k) => k !== first);
        expect(rest).toEqual([]);
        expect(variants).toEqual({ [first]: 2, [second]: 1 });
      });
    });

    it("truncates a pair whose rejected dispatch was caught before a successful summary", async () => {
      useRealProvider();
      let rejects = true;
      const t = fakeTransport(() => {
        if (!rejects) return json(chatCompletion("a review"));
        rejects = false;
        return Promise.reject(
          new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
        );
      });
      const gate = installGate(t.next);
      const review = async (platform: ReviewPlatform) => {
        await generateProse({
          modelConfig: resolveModelConfig(),
          system: "review",
          prompt: "the diff",
          settings: resolveModelSettings("review"),
          maxRetries: 0,
        }).catch(() => undefined);
        return fakeReview(platform);
      };
      const snapshot = synthetic();
      const planned = { caseId: snapshot.caseId, repeat: 0 };
      const options = { runReview: review, reviewRunTokens: 100_000 };
      const off = await replay.runPipelineSample(
        snapshot,
        { ...planned, writer: "off", order: 0 },
        options,
      );
      const on = await replay.runPipelineSample(
        snapshot,
        { ...planned, writer: "on", order: 1 },
        options,
      );
      expect(off).toMatchObject({ review: { status: "ok", summaryPosted: true }, refusals: 1 });
      expect(on.refusals).toBe(0);
      expect(gate.refusals).toBe(1);
      expect(t.spy).toHaveBeenCalledTimes(2);
      expect(classifyPair(off, on)).toBe("truncated");

      const arm = { requiredFactsMissed: 0, unsupportedSafetyClaims: 0, invalidDiagrams: 0 };
      const quality = {
        cases: 12,
        wins: 12,
        losses: 0,
        ties: 0,
        baselineFailures: 0,
        candidateFailures: 0,
        meanAccuracy: { baseline: 2, candidate: 2, pairedCases: 12 },
        baseline: arm,
        candidate: arm,
      };
      const verdict = (refusals: number) =>
        decide(
          quality,
          summarizeLatency([
            { ...off, refusals, summaryMs: 1000 },
            { ...on, summaryMs: 1000 },
          ]),
        );
      // the refusal alone is what blocks adoption
      expect(verdict(0)).toMatchObject({ decision: "adopt" });
      expect(verdict(off.refusals)).toMatchObject({ decision: "revise" });
    });

    it("records a refusal the pipeline caught, so a successful summary still cannot count", async () => {
      useRealProvider();
      const t = fakeTransport(() => json(chatCompletion("a review")));
      const gate = installGate(t.next);
      const review = async (platform: ReviewPlatform) => {
        try {
          await generateProse({
            modelConfig: resolveModelConfig(),
            system: "review",
            prompt: "the diff",
            settings: resolveModelSettings("review"),
            maxRetries: 0,
          });
        } catch {
          // a stage that fails soft, as the pipeline's optional stages do
        }
        if (platform.generateDescription) await platform.provider.updatePRDescription("described");
        await platform.provider.postSummaryComment("summary");
        return 0;
      };
      const snapshot = synthetic();
      const off = await replay.runPipelineSample(
        snapshot,
        { caseId: snapshot.caseId, repeat: 0, writer: "off", order: 0 },
        { runReview: review, reviewRunTokens: 100 },
      );
      const on = await replay.runPipelineSample(
        snapshot,
        { caseId: snapshot.caseId, repeat: 0, writer: "on", order: 1 },
        { runReview: review, reviewRunTokens: 100_000 },
      );
      expect(off.review).toMatchObject({ status: "ok", summaryPosted: true });
      expect(off.refusals).toBe(1);
      expect(on.refusals).toBe(0);
      expect(classifyPair(off, on)).toBe("truncated");
      expect(t.spy).toHaveBeenCalledTimes(1);
      expect(gate.refusals).toBe(1);
    });

    it("fails an arm whose draft came back after one of its requests was refused", async () => {
      const t = fakeTransport(() => json(chatCompletion("x")));
      installGate(t.next);
      const caught = {
        generatePRDescription: async () => {
          await fetch(ROUTE, POST({ model: "acme/other", messages: [] })).catch(() => undefined);
          return { markdown: "## Summary\n\nlooks complete", tokenCount: 1 };
        },
      };
      await expect(replay.runBaselineArm(caught, synthetic())).resolves.toMatchObject({
        status: "failed",
        reason: "TruncatedDispatch",
      });
    });

    it("runs a real writer-off and writer-on review pair through the sdk and the gate", async () => {
      const { dir, shas } = await fixtureRepo([
        { "src/a.ts": "export const a = 1;\n" },
        { "src/a.ts": "export function a(x: number) {\n  return x + 1;\n}\n" },
      ]);
      const snapshot = await replay.buildHistoricalSnapshot(
        dir,
        fixtureCase("fx", shas[0], shas[1]),
      );
      useRealProvider();
      // the scripted upstream reads the schema from the system message, openrouter's default; a host
      // that opts it into native output would move the schema out of there
      vi.stubEnv("RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT", "");
      const t = fakeTransport((body) => {
        const system = (body.messages as { role: string; content: unknown }[])
          .filter((m) => m.role === "system")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : (m.content as { text?: string }[]).map((c) => c.text ?? "").join(""),
          )
          .join("\n");
        const at = system.lastIndexOf('{"$schema"');
        if (at === -1) return json(chatCompletion("A review with no findings."));
        const schema = JSON.parse(system.slice(at)) as JsonSchema;
        const answer = schema.properties?.migrationNotes
          ? BRIEFING
          : minimalInstance(schema, schema);
        return json(chatCompletion(JSON.stringify(answer)));
      });
      const gate = installGate(t.next);

      const off = await replay.runPipelineSample(
        snapshot,
        { caseId: "fx", repeat: 0, writer: "off", order: 0 },
        { repo: dir, reviewRunTokens: 5_000_000 },
      );
      const on = await replay.runPipelineSample(
        snapshot,
        { caseId: "fx", repeat: 0, writer: "on", order: 1 },
        { repo: dir, reviewRunTokens: 5_000_000 },
      );

      expect(off).toMatchObject({
        review: { status: "ok", exitCode: 0, summaryPosted: true },
        description: { expected: false, written: false },
        refusals: 0,
      });
      expect(on).toMatchObject({
        review: { status: "ok", exitCode: 0, summaryPosted: true },
        description: { expected: true, written: true },
        refusals: 0,
      });
      expect(classifyPair(off, on)).toBe("usable");
      expect(gate.byRole.review?.attempts).toBeGreaterThan(0);
      expect(gate.byRole.optional?.attempts).toBeGreaterThan(0);
      expect(gate.refusals).toBe(0);
      for (const call of t.spy.mock.calls) expect(call[1]?.redirect).toBe("error");
      expect(t.sent.every((s) => s.body.model === "acme/m1")).toBe(true);
      expect(remoteAttempts).toEqual([]);
    });
  });

  // the full set is read from this checkout's history, which a shallow clone does not hold
  describe.skipIf(SHALLOW)("offline acceptance run of the full set", () => {
    let out: string;
    let summary: Awaited<ReturnType<typeof replay.runEvaluation>>;
    let gate: ReplayModule.TransportGate;
    const failingCase = HISTORICAL_CASES[3].id;

    beforeAll(async () => {
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      vi.stubEnv("RUSTY_DESCRIPTION_MAX_STEPS", "");
      vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "");
      guardNetwork();
      scriptModel(BRIEFING);
      vi.mocked(generatePRDescription).mockClear();
      out = await reserveEvalOut(join(await tempDir(), "out"), REPO);
      gate = installGate(refusingNext);
      const baseline = {
        generatePRDescription: vi.fn((_patches: unknown, metadata: { id: string }) =>
          metadata.id === failingCase
            ? Promise.reject(new Error(`baseline down ${SENTINEL}`))
            : Promise.resolve({ markdown: LEGACY_BODY, modelUsed: "m", tokenCount: 3 }),
        ),
      };
      let n = 0;
      const runReview = (platform: ReviewPlatform) =>
        ++n === 6 ? Promise.reject(new Error(`review down ${SENTINEL}`)) : fakeReview(platform);
      summary = await replay.runEvaluation({
        repo: REPO,
        baseline,
        cases: HISTORICAL_CASES,
        approval: approval(out),
        out,
        gate,
        mode: "offline",
        runReview,
      });
    }, 120_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      resolveModelMock.mockReset();
      await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
    });

    const read = async <T>(dir: string, file: string) =>
      JSON.parse(await readFile(join(dir, file), "utf8")) as T;
    const write = (dir: string, file: string, value: unknown) =>
      writeFile(join(dir, file), JSON.stringify(value));

    /** the sheet a rater fills: every output that exists is scored, a failed one stays null */
    async function completeSheet(dir: string) {
      const { cases } = await read<{
        cases: {
          caseId: string;
          diagramUseful: boolean;
          A: { failed: boolean; diagramEmitted: boolean };
          B: { failed: boolean; diagramEmitted: boolean };
        }[];
      }>(dir, ARTIFACTS.outputs);
      const score = (o: { failed: boolean; diagramEmitted: boolean }, useful: boolean) =>
        o.failed
          ? null
          : {
              accuracy: 2,
              usefulness: 2,
              concision: 2,
              diagram: useful ? 1 : o.diagramEmitted ? 0 : null,
              requiredFactsMissed: 0,
              unsupportedSafetyClaims: 0,
              invalidDiagram: false,
            };
      await write(dir, ARTIFACTS.ratings, {
        cases: cases.map((c) => ({
          caseId: c.caseId,
          A: score(c.A, c.diagramUseful),
          B: score(c.B, c.diagramUseful),
        })),
      });
    }

    let copies = 0;
    async function copyRun(): Promise<string> {
      const copy = join(dirname(out), `copy-${++copies}`);
      await cp(out, copy, { recursive: true });
      return copy;
    }

    async function expectHidden(dir: string) {
      const report = await readFile(join(dir, ARTIFACTS.report), "utf8");
      const verdict = await readFile(join(dir, ARTIFACTS.verdict), "utf8");
      for (const text of [report, verdict]) {
        expect(text).not.toMatch(/fixed\\?-seed/);
        expect(text).not.toMatch(/Candidate label|"entries"|"seed"|## Quality|## Cost/);
      }
      expect(report).toContain("## Verdict: broken evaluation");
    }

    it("records twelve pairs and 72 samples, failures included, with no remote call", async () => {
      expect(summary).toMatchObject({
        pairs: 12,
        samples: 72,
        failedDrafts: 1,
        failedReviews: 1,
        stoppedEarly: false,
      });
      expect(remoteAttempts).toEqual([]);
      expect(gate.refusals).toBe(0);
      const samples = await read<
        { writer: string; review: { status: string }; description: { written: boolean } }[]
      >(out, ARTIFACTS.samples);
      expect(samples.filter((s) => s.review.status === "ok")).toHaveLength(71);
      for (const s of samples.filter((x) => x.review.status === "ok")) {
        expect(s.description.written).toBe(s.writer === "on");
      }
      const run = await read<{ cases: { caseId: string; failures: string[] }[] }>(
        out,
        ARTIFACTS.run,
      );
      expect(run.cases.find((c) => c.caseId === failingCase)?.failures).toEqual(["Error"]);
    });

    it("gives the rater labels only, without transport markers, and the writers no invented metadata", async () => {
      const blind = await readFile(join(out, ARTIFACTS.outputs), "utf8");
      expect(blind).not.toContain("rusty-bot-description");
      expect(blind).not.toMatch(/"(baseline|candidate)"/);
      expect(JSON.stringify(await read(out, ARTIFACTS.pairs))).toContain("rusty-bot-description");
      const [, metadata] = vi.mocked(generatePRDescription).mock.calls[0];
      expect(metadata).toMatchObject({
        description: "",
        author: replay.UNKNOWN,
        sourceBranch: replay.UNKNOWN,
        targetBranch: replay.UNKNOWN,
      });
    });

    it("reports an incomplete sheet as broken without the key", async () => {
      const dir = await copyRun();
      await expect(reportEvaluation(await openEvalOut(dir, REPO))).resolves.toMatchObject({
        status: "broken",
      });
      await expectHidden(dir);
    });

    it("decides from a complete sheet and keeps upstream text out of every file", async () => {
      const dir = await copyRun();
      await completeSheet(dir);
      const verdict = await reportEvaluation(dir);
      expect(verdict).toMatchObject({ status: "complete", decision: "revise" });
      expect(verdict.status === "complete" && verdict.reasons).toEqual(
        expect.arrayContaining(["1 baseline drafts failed"]),
      );
      const report = await readFile(join(dir, ARTIFACTS.report), "utf8");
      expect(report).toContain("Blind seed: fixed\\-seed");
      expect(report).toContain("## Cost");
      expect(await allText(dir)).not.toContain(SENTINEL);
    });

    it("calls a duplicated pair standing in for a missing one broken", async () => {
      const dir = await copyRun();
      await completeSheet(dir);
      const pairs = await read<unknown[]>(dir, ARTIFACTS.pairs);
      pairs[1] = pairs[0];
      await write(dir, ARTIFACTS.pairs, pairs);
      const verdict = await reportEvaluation(dir);
      expect(verdict.status === "broken" && verdict.problems).toEqual(
        expect.arrayContaining([
          `${HISTORICAL_CASES[0].id}: expected one pair of drafts, found 2`,
          `${HISTORICAL_CASES[1].id}: expected one pair of drafts, found 0`,
        ]),
      );
      await expectHidden(dir);
    });

    it("calls a duplicated or missing writer sample broken", async () => {
      for (const tamper of [
        (s: { writer: string }[]) => s.filter((x, i) => !(x.writer === "on" && i === 1)),
        (s: unknown[]) => s.map((x, i) => (i === 1 ? s[0] : x)),
      ]) {
        const dir = await copyRun();
        await completeSheet(dir);
        await write(dir, ARTIFACTS.samples, tamper(await read(dir, ARTIFACTS.samples)));
        await expect(reportEvaluation(dir)).resolves.toMatchObject({ status: "broken" });
        await expectHidden(dir);
      }
    });

    it("calls malformed usage broken instead of throwing", async () => {
      const dir = await copyRun();
      await completeSheet(dir);
      const samples = await read<{ usage: unknown }[]>(dir, ARTIFACTS.samples);
      samples[0].usage = { review: { calls: "many" } };
      await write(dir, ARTIFACTS.samples, samples);
      await expect(reportEvaluation(dir)).resolves.toMatchObject({ status: "broken" });
      await expectHidden(dir);
    });

    it("never adopts when the writer-on runs wrote nothing", async () => {
      const dir = await copyRun();
      await completeSheet(dir);
      const samples = await read<{ writer: string; description: { written: boolean } }[]>(
        dir,
        ARTIFACTS.samples,
      );
      for (const s of samples) if (s.writer === "on") s.description.written = false;
      await write(dir, ARTIFACTS.samples, samples);
      const verdict = await reportEvaluation(dir);
      expect(verdict).toMatchObject({ status: "complete", decision: "revise" });
      expect(verdict.status === "complete" && verdict.latency.pairs.usable).toBe(0);
    });

    it("calls a writer-off run that wrote a description a broken harness", async () => {
      const dir = await copyRun();
      await completeSheet(dir);
      const samples = await read<{ writer: string; description: { written: boolean } }[]>(
        dir,
        ARTIFACTS.samples,
      );
      const off = samples.find((s) => s.writer === "off");
      if (off) off.description.written = true;
      await write(dir, ARTIFACTS.samples, samples);
      await expect(reportEvaluation(dir)).resolves.toMatchObject({ status: "broken" });
      await expectHidden(dir);
    });

    it("stops before any dispatch when the worst case cannot fit the token bound", async () => {
      const small = await reserveEvalOut(join(dirname(out), "small"), REPO);
      const baseline = fakeBaseline();
      const runReview = vi.fn(fakeReview);
      const calls = scriptModel(BRIEFING);
      const tight = installGate(refusingNext, { max: 1000 });
      await expect(
        replay.runEvaluation({
          repo: REPO,
          baseline,
          cases: HISTORICAL_CASES,
          approval: approval(small, { maxTokens: 1000 }),
          out: small,
          gate: tight,
          runReview,
        }),
      ).rejects.toThrow(replay.BudgetExceededError);
      expect(baseline.generatePRDescription).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
      expect(runReview).not.toHaveBeenCalled();
      await expect(readFile(join(small, ARTIFACTS.run), "utf8")).rejects.toThrow(/ENOENT/);
    });
  });
}

// an operator's acceptance run; see the README. never part of a plain test run
if (MODE === "live") {
  describe("live acceptance run", () => {
    it(
      "drafts twelve blind pairs and 72 pipeline samples with no provider writes",
      async () => {
        const summary = await startAcceptanceRun({
          env: process.env,
          next: globalThis.fetch.bind(globalThis),
        });
        expect(summary).toMatchObject({ pairs: 12, samples: 72, stoppedEarly: false });
      },
      Number(process.env.EVAL_TIMEOUT_MS ?? 4 * 60 * 60 * 1000),
    );
  });
}

if (MODE === "report") {
  describe("acceptance report", () => {
    it("reveals a complete sheet and writes a verdict", async () => {
      const out = await openEvalOut(process.env.EVAL_OUT, REPO);
      const verdict = await reportEvaluation(out, {
        ...(process.env.EVAL_RATE_CARD && { rateCardPath: process.env.EVAL_RATE_CARD }),
      });
      expect(verdict.status === "broken" ? verdict.problems : []).toEqual([]);
      expect(verdict).toMatchObject({ status: "complete" });
    });
  });
}
