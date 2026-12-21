import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type * as ModelModule from "../agent/model.js";
import type { ModelConfig } from "../agent/model.js";
import type { FilePatch, GitProvider, PRMetadata, ReviewConfig } from "../types.js";

const mocks = vi.hoisted(() => ({ resolveModel: vi.fn(), warn: vi.fn() }));

vi.mock("../agent/model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelModule>()),
  resolveModel: mocks.resolveModel,
}));
vi.mock("../logger.js", () => {
  const log = { info: vi.fn(), warn: mocks.warn, debug: vi.fn(), error: vi.fn() };
  return { logger: { ...log, child: () => log }, flushLogger: vi.fn() };
});

const { runReview } = await import("../agent/review.js");
const { runConsensusReview } = await import("../agent/consensus.js");

type CallOptions = Parameters<MockLanguageModelV3["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>;

const REVIEWER = "openai/reviewer";
const OTHER_REVIEWER = "openai/other-reviewer";
const STRUCTURER = "openai/structurer";
const MAX_STEPS = 3;

const FINAL_STEP_TEXT = "No tools are available anymore";
// stands in for "text that is not a review"; the raw output of the real failure was never seen
const NO_REVIEW = "I will search the codebase for handleRequest next.";
const RISK_LINE = "Risk: scope=one_feature, detectability=monitored, reversibility=rerun";
const REVIEW_WITHOUT_RISK = "Adds a handler. src/a.ts:1 dereferences a null user.";
const REVIEW = `${REVIEW_WITHOUT_RISK}\nOne feature is affected.\n${RISK_LINE}`;
const CLEAN_REVIEW = `Renames a constant. No problems found.\n${RISK_LINE}`;

const FINDING = {
  file: "src/a.ts",
  line: 1,
  endLine: null,
  severity: "warning",
  category: "bugs",
  message: "null user is dereferenced",
  suggestedFix: null,
};
const STATED_RISK = {
  justification: "one feature is affected",
  reasons: ["api"],
  scope: "one_feature",
  detectability: "monitored",
  reversibility: "rerun",
};
const INVENTED_RISK = {
  justification: "placeholders required by the response schema",
  reasons: [],
  scope: "everyone",
  detectability: "silent",
  reversibility: "repair",
};

function structured(overrides: Record<string, unknown> = {}) {
  return {
    hasReview: true,
    summary: "adds a handler",
    recommendation: "address_before_merge",
    findings: [FINDING],
    observations: [],
    ticketCompliance: [],
    missingTests: [],
    filesReviewed: ["src/a.ts"],
    riskAssessment: STATED_RISK,
    ...overrides,
  };
}

const NOT_A_REVIEW = structured({
  hasReview: false,
  summary: "No code review findings or diff were provided",
  recommendation: "critical_issues",
  findings: [],
  filesReviewed: [],
  riskAssessment: INVENTED_RISK,
});

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

function textResult(text: string): GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage,
    warnings: [],
  };
}

function toolCallResult(id: string): GenerateResult {
  return {
    content: [
      {
        type: "tool-call",
        toolCallId: id,
        toolName: "searchCode",
        input: JSON.stringify({ query: "handleRequest" }),
      },
    ],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
    usage,
    warnings: [],
  };
}

/** spends every step but the last on tool calls, then answers with `finalTexts` in order */
function toolLoopingReviewer(...finalTexts: (string | Error | Promise<never>)[]) {
  let call = 0;
  return new MockLanguageModelV3({
    doGenerate: () => {
      const index = call++;
      if (index < MAX_STEPS - 1) return Promise.resolve(toolCallResult(`call-${index}`));
      const answer = finalTexts[index - (MAX_STEPS - 1)];
      if (answer === undefined) throw new Error("the reviewer was called too often");
      if (answer instanceof Promise) return answer;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(textResult(answer));
    },
  });
}

/** answers by looking the prose up, so concurrent passes cannot swap replies */
function structurerFor(replies: Record<string, unknown>) {
  return new MockLanguageModelV3({
    doGenerate: (options) => {
      const user = options.prompt.at(-1);
      const part = user?.role === "user" ? user.content[0] : undefined;
      const prose = part?.type === "text" ? part.text : "";
      if (!(prose in replies)) throw new Error(`unexpected prose: ${prose}`);
      return Promise.resolve(textResult(JSON.stringify(replies[prose])));
    },
  });
}

function useModels(models: Record<string, MockLanguageModelV3>) {
  mocks.resolveModel.mockImplementation((config: ModelConfig) => {
    const model = config.type === "router" ? models[config.model] : undefined;
    if (!model) throw new Error("unexpected model");
    return model;
  });
}

const provider = {
  searchCode: () => Promise.resolve([]),
  getFileContent: () => Promise.resolve(null),
} as unknown as GitProvider;

const prMetadata: PRMetadata = {
  id: "1",
  title: "test",
  description: "",
  author: "dev",
  sourceBranch: "feat",
  targetBranch: "main",
  url: "https://example.com/pr/1",
};
const config: ReviewConfig = {
  style: "balanced",
  focusAreas: [],
  ignorePatterns: [],
  assessRisk: true,
};

const review = (overrides: Partial<ReviewConfig> = {}) =>
  runReview({ ...config, ...overrides }, "THE-DIFF", prMetadata, undefined, { provider });

const promptText = (options: CallOptions) => JSON.stringify(options.prompt);
const lastMessage = (options: CallOptions) => JSON.stringify(options.prompt.at(-1));

beforeEach(() => {
  mocks.warn.mockClear();
  vi.stubEnv("RUSTY_LLM_MODEL", REVIEWER);
  vi.stubEnv("RUSTY_LLM_STRUCTURING_MODEL", STRUCTURER);
  vi.stubEnv("RUSTY_LLM_MAX_STEPS", String(MAX_STEPS));
  vi.stubEnv("RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT", "openai/*");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a pass whose final text holds no review", () => {
  it("fails with its own error id after one tool-free retry of the final answer", async () => {
    const reviewer = toolLoopingReviewer(NO_REVIEW, NO_REVIEW);
    useModels({ [REVIEWER]: reviewer, [STRUCTURER]: structurerFor({ [NO_REVIEW]: NOT_A_REVIEW }) });

    await expect(review()).rejects.toMatchObject({ id: "NO_REVIEW_IN_OUTPUT" });

    // the full trajectory once, then the final answer once: neither retry wrapper reruns it
    expect(reviewer.doGenerateCalls).toHaveLength(MAX_STEPS + 1);
    const previews = mocks.warn.mock.calls.map(
      ([f]) => (f as { textPreview?: string }).textPreview,
    );
    expect(previews.filter((p) => p === NO_REVIEW)).toHaveLength(2);
  });

  it("succeeds when the retry returns a real review, without rerunning the trajectory", async () => {
    const reviewer = toolLoopingReviewer(NO_REVIEW, REVIEW);
    useModels({
      [REVIEWER]: reviewer,
      [STRUCTURER]: structurerFor({ [NO_REVIEW]: NOT_A_REVIEW, [REVIEW]: structured() }),
    });

    const result = await review();

    expect(result.summary).toBe("adds a handler");
    expect(result.findings).toHaveLength(1);
    expect(result.riskAssessment).toMatchObject(STATED_RISK);
    // reviewer: 3 steps + 1 retry; structurer: 2 calls; 15 tokens each
    expect(result.tokenCount).toBe(6 * 15);

    expect(reviewer.doGenerateCalls).toHaveLength(MAX_STEPS + 1);
    const retry = reviewer.doGenerateCalls[MAX_STEPS];
    expect(retry.tools ?? []).toEqual([]);
    expect(promptText(retry)).toContain("THE-DIFF");
    expect(promptText(retry)).toContain("call-0");
    expect(promptText(retry)).toContain("call-1");
    expect(lastMessage(retry)).toContain(FINAL_STEP_TEXT);
  });

  it("does not rerun the trajectory when the retry itself fails with a transient error", async () => {
    const reviewer = toolLoopingReviewer(
      NO_REVIEW,
      Object.assign(new Error("upstream 503"), { isRetryable: true }),
    );
    useModels({ [REVIEWER]: reviewer, [STRUCTURER]: structurerFor({ [NO_REVIEW]: NOT_A_REVIEW }) });

    await expect(review()).rejects.toMatchObject({ id: "NO_REVIEW_IN_OUTPUT" });
    expect(reviewer.doGenerateCalls).toHaveLength(MAX_STEPS + 1);
  });

  it("keeps the retry inside the pass time budget", async () => {
    vi.stubEnv("RUSTY_REVIEW_PASS_TIMEOUT_MS", "300");
    const reviewer = toolLoopingReviewer(NO_REVIEW, new Promise<never>(() => undefined));
    useModels({ [REVIEWER]: reviewer, [STRUCTURER]: structurerFor({ [NO_REVIEW]: NOT_A_REVIEW }) });

    await expect(review()).rejects.toMatchObject({ id: "REVIEW_PASS_TIMEOUT" });
    const retry = reviewer.doGenerateCalls[MAX_STEPS];
    expect(retry.abortSignal?.aborted).toBe(true);
  });

  it("is also caught when only the structurer retry reports it", async () => {
    const reviewer = toolLoopingReviewer(NO_REVIEW, NO_REVIEW);
    let call = 0;
    const structurer = new MockLanguageModelV3({
      doGenerate: () =>
        Promise.resolve(textResult(call++ === 0 ? "not json" : JSON.stringify(NOT_A_REVIEW))),
    });
    useModels({ [REVIEWER]: reviewer, [STRUCTURER]: structurer });

    await expect(review()).rejects.toMatchObject({ id: "NO_REVIEW_IN_OUTPUT" });
    expect(reviewer.doGenerateCalls).toHaveLength(MAX_STEPS + 1);
  });

  it("leaves the vote, the summary, the recommendation and the risk to the surviving pass", async () => {
    vi.stubEnv("RUSTY_REVIEW_MODELS", `${REVIEWER},${OTHER_REVIEWER}`);
    vi.stubEnv("RUSTY_REVIEW_ADAPTIVE_PASSES", "false");
    useModels({
      [REVIEWER]: toolLoopingReviewer(REVIEW),
      [OTHER_REVIEWER]: toolLoopingReviewer(NO_REVIEW, NO_REVIEW),
      [STRUCTURER]: structurerFor({ [NO_REVIEW]: NOT_A_REVIEW, [REVIEW]: structured() }),
    });
    const patch: FilePatch = {
      path: "src/a.ts",
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, content: "+added\n context" }],
      additions: 1,
      deletions: 0,
      isBinary: false,
    };

    const result = await runConsensusReview(
      [patch],
      { ...config, consensusPasses: 2 },
      prMetadata,
      "THE-DIFF",
      undefined,
      { provider },
    );

    expect(result.findings).toMatchObject([{ message: FINDING.message, voteCount: 1 }]);
    expect(result.summary).toBe("adds a handler");
    expect(result.recommendation).toBe("address_before_merge");
    expect(result.riskAssessment).toMatchObject(STATED_RISK);
    expect(result.consensusMetadata).toMatchObject({
      threshold: 2,
      effectiveThreshold: 1,
      degraded: true,
      failedPasses: 1,
      passRecommendations: ["address_before_merge"],
    });
  });
});

describe("a pass that did review", () => {
  it.each([
    ["the structurer leaves them out", null],
    ["the structurer invents them", INVENTED_RISK],
  ])("keeps its findings without risk answers it never stated: %s", async (_name, risk) => {
    const reviewer = toolLoopingReviewer(REVIEW_WITHOUT_RISK);
    useModels({
      [REVIEWER]: reviewer,
      [STRUCTURER]: structurerFor({
        [REVIEW_WITHOUT_RISK]: structured({ riskAssessment: risk }),
      }),
    });

    const result = await review();

    expect(result.findings).toHaveLength(1);
    expect(result).not.toHaveProperty("riskAssessment");
    expect(reviewer.doGenerateCalls).toHaveLength(MAX_STEPS);
  });

  it.each([
    ["the contract line", RISK_LINE],
    [
      "markdown emphasis",
      "**Risk:** **scope** = `one_feature`, **detectability** = `monitored`, **reversibility** = `rerun`",
    ],
    ["json", '{"scope": "one_feature", "detectability": "monitored", "reversibility": "rerun"}'],
  ])("keeps the risk answers it stated as %s", async (_name, line) => {
    const prose = `${REVIEW_WITHOUT_RISK}\n${line}`;
    useModels({
      [REVIEWER]: toolLoopingReviewer(prose),
      [STRUCTURER]: structurerFor({ [prose]: structured() }),
    });

    expect((await review()).riskAssessment).toMatchObject(STATED_RISK);
  });

  it("passes with zero findings", async () => {
    const reviewer = toolLoopingReviewer(CLEAN_REVIEW);
    useModels({
      [REVIEWER]: reviewer,
      [STRUCTURER]: structurerFor({
        [CLEAN_REVIEW]: structured({ findings: [], recommendation: "looks_good" }),
      }),
    });

    const result = await review();

    expect(result.recommendation).toBe("looks_good");
    expect(result.findings).toEqual([]);
    expect(result.riskAssessment).toMatchObject(STATED_RISK);
    expect(reviewer.doGenerateCalls).toHaveLength(MAX_STEPS);
  });
});

describe("the last step", () => {
  it.each([true, false])(
    "alone tells the model to write the review now (assessRisk=%s)",
    async (assessRisk) => {
      const reviewer = toolLoopingReviewer(REVIEW);
      useModels({
        [REVIEWER]: reviewer,
        [STRUCTURER]: structurerFor({ [REVIEW]: structured() }),
      });

      await review({ assessRisk });

      const calls = reviewer.doGenerateCalls;
      expect(calls).toHaveLength(MAX_STEPS);
      for (const call of calls.slice(0, -1)) {
        expect(promptText(call)).not.toContain(FINAL_STEP_TEXT);
      }
      const last = calls[MAX_STEPS - 1];
      expect(last.prompt.at(-1)?.role).toBe("user");
      expect(lastMessage(last)).toContain(FINAL_STEP_TEXT);
      expect(lastMessage(last).includes("Risk: scope=")).toBe(assessRisk);
      // the system prompt, and with it any anthropic cache marker, stays as it was
      expect(last.prompt[0]).toEqual(calls[0].prompt[0]);
    },
  );
});
