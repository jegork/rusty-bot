import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type * as ModelModule from "../agent/model.js";
import type * as BudgetModule from "../agent/request-budget.js";
import type { ReviewPlatform } from "../review-pipeline.js";

// offline is the default and the only mode a plain test run takes; live and report need an operator
const MODE = process.env.EVAL_MODE ?? "offline";
const OFFLINE = MODE === "offline";

const resolveModelMock = vi.hoisted(() => vi.fn<() => unknown>());
// set once the replay module is loaded; importing it inside the mock below would be a cycle
const meterHook = vi.hoisted(() => ({ wrap: (model: unknown, _role: string): unknown => model }));
vi.mock("../agent/model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ModelModule>();
  return {
    ...actual,
    resolveModel: (...args: Parameters<typeof actual.resolveModel>) =>
      OFFLINE ? resolveModelMock() : actual.resolveModel(...args),
  };
});
// every model call is metered by role inside the request budget, so usage and peak requests are
// read without touching a prompt
vi.mock("../agent/request-budget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BudgetModule>();
  type Model = Parameters<typeof actual.applyRequestBudget>[0];
  return {
    ...actual,
    applyRequestBudget: (model: Model, priority?: BudgetModule.RequestPriority) =>
      actual.applyRequestBudget(meterHook.wrap(model, priority ?? "review") as Model, priority),
  };
});
vi.mock("../description/generate.js", { spy: true });
vi.mock("../logger.js", async (importOriginal) => {
  if (!OFFLINE) return importOriginal();
  const log: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) log[level] = vi.fn();
  log.child = () => log;
  return { logger: log, flushLogger: vi.fn() };
});

const { generatePRDescription } = await import("../description/generate.js");
const { HISTORICAL_CASES, SYNTHETIC_CASES, BASELINE_SHA } =
  await import("../description/evaluation/cases.js");
const replay = await import("../description/evaluation/replay.js");
meterHook.wrap = (model, role) =>
  replay.meteredModel(model as Parameters<typeof replay.meteredModel>[0], role);
const { ARTIFACTS, reportEvaluation, resolveEvalOut } =
  await import("../description/evaluation/report.js");
const { labelOf } = await import("../description/evaluation/score.js");

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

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

/** a repository that reads nothing from the host, with one commit per entry */
async function fixtureRepo(
  commits: Record<string, string>[],
): Promise<{ dir: string; shas: string[] }> {
  const dir = await tempDir();
  const env = {
    ...replay.isolatedGitEnv(),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const run = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
  run("init", "-q", "-b", "main");
  const shas: string[] = [];
  for (const files of commits) {
    for (const [path, content] of Object.entries(files)) await writeFile(join(dir, path), content);
    run("add", "-A");
    run("commit", "-q", "--no-verify", "-m", `commit ${shas.length}`);
    shas.push(run("rev-parse", "HEAD"));
  }
  return { dir, shas };
}

function fixtureCase(id: string, parent: string, sha: string) {
  return {
    ...HISTORICAL_CASES[0],
    id,
    sha,
    parent,
  };
}

function fakeBaseline(
  result: unknown = { markdown: "## Summary\n\nOld style.", modelUsed: "m", tokenCount: 3 },
) {
  return {
    generatePRDescription: vi.fn(() =>
      result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
    ),
    systemPrompt: "baseline prompt",
  };
}

/** stands in for the review: posts a summary and, with the writer on, a description */
function fakeReview(platform: ReviewPlatform): Promise<number> {
  const p = platform.provider;
  return (async () => {
    await p.deleteExistingBotComments();
    if (platform.generateDescription) await p.updatePRDescription("described");
    await p.postSummaryComment("summary");
    return 0;
  })();
}

const approval = (out: string, overrides: Partial<{ maxTokens: number }> = {}) => ({
  model: "openai/gpt-x",
  maxTokens: overrides.maxTokens ?? 1e12,
  reviewRunTokens: 10_000,
  base: "/unused",
  out,
  seed: "fixed-seed",
});

if (OFFLINE) {
  describe("offline replay", () => {
    let remoteAttempts: string[];

    beforeEach(() => {
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      vi.stubEnv("RUSTY_DESCRIPTION_MAX_STEPS", "");
      vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "");
      remoteAttempts = [];
      // nothing in this mode may leave the machine: any fetch or socket is recorded and refused
      vi.stubGlobal("fetch", (input: unknown) => {
        remoteAttempts.push(`fetch ${String(input)}`);
        return Promise.reject(new Error("network is disabled in offline evaluation"));
      });
      vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket) {
        remoteAttempts.push("socket");
        throw new Error("network is disabled in offline evaluation");
      });
      vi.mocked(generatePRDescription).mockClear();
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      resolveModelMock.mockReset();
      await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
    });

    it("refuses and records a remote call", async () => {
      await expect(fetch("https://example.invalid/")).rejects.toThrow(/network is disabled/);
      expect(() => new net.Socket().connect(443, "example.invalid")).toThrow(/network is disabled/);
      expect(remoteAttempts).toEqual(["fetch https://example.invalid/", "socket"]);
    });

    it("drafts every synthetic edge case as recorded and never reaches a remote", async () => {
      for (const c of SYNTHETIC_CASES) {
        scriptModel(c.answer);
        const result = await replay.runCandidateArm(replay.buildSyntheticSnapshot(c));
        if (c.expect.outcome === "failed") {
          expect(result, c.id).toMatchObject({ status: "failed" });
          expect(result.status === "failed" && result.reason, c.id).toContain(c.expect.error);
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
      expect(snapshot.metadata).toMatchObject({ description: "", headSha: shas[1] });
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

    it("reads only regular files at exact paths from the pinned commit", async () => {
      const { dir } = await fixtureRepo([{ "a.ts": "export const needle = 1;\n" }]);
      const env = {
        ...replay.isolatedGitEnv(),
        GIT_AUTHOR_NAME: "T",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "T",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      };
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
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
      await expect(source.searchCode("needle")).resolves.toEqual([
        { file: "a.ts", line: 1, content: "export const needle = 1;" },
      ]);
      await expect(source.searchCode("absent-term")).resolves.toEqual([]);
    });

    it("gives a larger change read-only lookups over the pinned commit only", async () => {
      const files = (v: number) =>
        Object.fromEntries(
          ["a", "b", "c", "d"].map((n) => [`${n}.ts`, `export const ${n} = ${v};\n`]),
        );
      const { dir, shas } = await fixtureRepo([files(1), files(2)]);
      const snapshot = await replay.buildHistoricalSnapshot(
        dir,
        fixtureCase("fx", shas[0], shas[1]),
      );
      const calls = scriptModel(BRIEFING);
      await expect(replay.runCandidateArm(snapshot, { repo: dir })).resolves.toMatchObject({
        status: "ok",
      });
      expect((calls[0].tools ?? []).map((t) => t.name).sort()).toEqual([
        "getFileContext",
        "searchCode",
      ]);
      expect(remoteAttempts).toEqual([]);
    });

    it("keeps malformed or failed results as failures", async () => {
      const snapshot = replay.buildSyntheticSnapshot(SYNTHETIC_CASES[0]);
      await expect(
        replay.runBaselineArm(fakeBaseline({ markdown: 42 }), snapshot),
      ).resolves.toMatchObject({
        status: "failed",
        reason: "malformed result",
      });
      await expect(
        replay.runBaselineArm(fakeBaseline(new TypeError("boom\nsecond line")), snapshot),
      ).resolves.toMatchObject({ status: "failed", reason: "TypeError: boom" });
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

    it("requires a named model, sanitized inputs and numeric bounds for a live run", () => {
      const env = {
        EVAL_APPROVED_MODEL: "openai/gpt-x",
        EVAL_INPUTS_SANITIZED: "yes",
        EVAL_MAX_TOKENS: "5000000",
        EVAL_REVIEW_RUN_TOKENS: "200000",
        EVAL_BASE: "/base",
        EVAL_OUT: "/out",
        EVAL_SEED: "s",
      };
      expect(replay.readLiveApproval(env, "openai/gpt-x")).toMatchObject({
        maxTokens: 5_000_000,
        seed: "s",
      });
      expect(() => replay.readLiveApproval(env, "other/model")).toThrow(/EVAL_APPROVED_MODEL/);
      expect(() =>
        replay.readLiveApproval({ ...env, EVAL_INPUTS_SANITIZED: "" }, "openai/gpt-x"),
      ).toThrow(/SANITIZED/);
      expect(() =>
        replay.readLiveApproval({ ...env, EVAL_MAX_TOKENS: "lots" }, "openai/gpt-x"),
      ).toThrow(/EVAL_MAX_TOKENS/);
      expect(() => replay.readLiveApproval({ ...env, EVAL_OUT: "" }, "openai/gpt-x")).toThrow(
        /EVAL_OUT/,
      );
    });

    it("stops before any dispatch when the worst case cannot fit the token bound", async () => {
      const { dir, shas } = await fixtureRepo([{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
      const cases = [fixtureCase("fx", shas[0], shas[1])];
      const out = await resolveEvalOut(join(await tempDir(), "out"), REPO);
      const calls = scriptModel(BRIEFING);
      const baseline = fakeBaseline();
      const runReview = vi.fn(fakeReview);
      await expect(
        replay.runEvaluation({
          repo: dir,
          baseline,
          cases,
          approval: approval(out, { maxTokens: 1000 }),
          out,
          runReview,
        }),
      ).rejects.toThrow(replay.BudgetExceededError);
      expect(baseline.generatePRDescription).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
      expect(runReview).not.toHaveBeenCalled();
      await expect(readFile(join(out, ARTIFACTS.run), "utf8")).rejects.toThrow(/ENOENT/);
    });

    it("records every pair and sample, and reports only from a complete sheet", async () => {
      const { dir, shas } = await fixtureRepo([
        { "a.ts": "1\n" },
        { "a.ts": "2\n" },
        { "a.ts": "3\n" },
      ]);
      const cases = [fixtureCase("fx-1", shas[0], shas[1]), fixtureCase("fx-2", shas[1], shas[2])];
      const out = await resolveEvalOut(join(await tempDir(), "out"), REPO);
      scriptModel(BRIEFING);
      const summary = await replay.runEvaluation({
        repo: dir,
        baseline: fakeBaseline(),
        cases,
        approval: approval(out),
        out,
        runReview: fakeReview,
      });
      expect(summary).toMatchObject({ pairs: 2, samples: 12, failedDrafts: 0, failedSamples: 0 });
      const samples = JSON.parse(await readFile(join(out, ARTIFACTS.samples), "utf8")) as {
        writer: string;
        descriptionWritten: boolean;
      }[];
      expect(samples.every((s) => s.descriptionWritten === (s.writer === "on"))).toBe(true);
      // the rater's file names labels only
      const blind = await readFile(join(out, ARTIFACTS.outputs), "utf8");
      expect(blind).not.toMatch(/baseline|candidate/);

      const incomplete = await reportEvaluation(out);
      expect(incomplete).toMatchObject({ status: "broken" });
      expect(incomplete.status === "broken" && incomplete.problems).toContain("fx-1 A: unscored");
      const verdictFile = JSON.parse(await readFile(join(out, ARTIFACTS.verdict), "utf8")) as {
        verdict: { status: string };
      };
      expect(verdictFile.verdict.status).toBe("broken");

      const key = JSON.parse(await readFile(join(out, ARTIFACTS.key), "utf8")) as Parameters<
        typeof labelOf
      >[0];
      const score = {
        usefulness: 2,
        concision: 2,
        diagram: null,
        requiredFactsMissed: 0,
        unsupportedSafetyClaims: 0,
        invalidDiagram: false,
      };
      const sheet = {
        cases: cases.map((c) => ({
          caseId: c.id,
          A: null,
          B: null,
          [labelOf(key, c.id, "candidate")]: { ...score, accuracy: 2 },
          [labelOf(key, c.id, "baseline")]: { ...score, accuracy: 1 },
        })),
      };
      await writeFile(join(out, ARTIFACTS.ratings), JSON.stringify(sheet));
      const verdict = await reportEvaluation(out);
      // a complete run of two cases is a real, negative verdict: too few wins to adopt
      expect(verdict).toMatchObject({ status: "complete", decision: "revise" });
      const report = await readFile(join(out, ARTIFACTS.report), "utf8");
      expect(report).toContain("## Verdict: revise");
      expect(report).toContain("price unknown");
      expect(remoteAttempts).toEqual([]);
    });
  });
}

// an operator's acceptance run; see the README. never part of a plain test run
if (MODE === "live") {
  describe("live acceptance run", () => {
    it(
      "drafts twelve blind pairs and 72 pipeline samples with no provider writes",
      async () => {
        const approved = replay.readLiveApproval(process.env, replay.sharedSettings().model);
        const out = await resolveEvalOut(approved.out, REPO);
        const baseline = await replay.loadBaseline(approved.base);
        const summary = await replay.runEvaluation({
          repo: REPO,
          baseline,
          cases: HISTORICAL_CASES,
          approval: approved,
          out,
        });
        expect(summary).toMatchObject({ pairs: 12, samples: 72 });
      },
      Number(process.env.EVAL_TIMEOUT_MS ?? 4 * 60 * 60 * 1000),
    );
  });
}

if (MODE === "report") {
  describe("acceptance report", () => {
    it("reveals a complete sheet and writes a verdict", async () => {
      const out = await resolveEvalOut(process.env.EVAL_OUT, REPO);
      const verdict = await reportEvaluation(out, process.env.EVAL_RATE_CARD);
      expect(verdict.status === "broken" ? verdict.problems : []).toEqual([]);
      expect(verdict).toMatchObject({ status: "complete" });
    });
  });
}
