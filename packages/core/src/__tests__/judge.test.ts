import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type * as AiModule from "ai";
import { toGenerateTextResult, type FakeResponse } from "./fake-generate-text.js";
import type { FilePatch, Finding, ReviewResult } from "../types.js";
import { logger } from "../logger.js";

const generateMock = vi.fn();

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof AiModule>();
  return {
    ...actual,
    generateText: async (opts: Record<string, unknown>) =>
      toGenerateTextResult(opts, (await generateMock(opts)) as FakeResponse | undefined, actual),
    // opaque marker so tests can read back the schema handed to Output.object
    Output: { ...actual.Output, object: (opts: unknown) => ({ __output: opts }) },
  };
});

const resolveJsonPromptInjectionMock = vi.fn(() => false);

vi.mock("../agent/model.js", () => ({
  resolveModelConfig: vi.fn(() => ({ type: "router", model: "test-model" })),
  resolveModelConfigWithOverride: vi.fn((model: string) => ({ type: "router", model })),
  resolveModel: vi.fn((config: { type: string; model?: string }) =>
    config.type === "router" ? (config.model ?? "test-model") : "test-model",
  ),
  getModelDisplayName: vi.fn((config: { type: string; model?: string }) =>
    config.type === "router" ? (config.model ?? "test-model") : "test-model",
  ),
  resolveModelSettings: vi.fn(() => ({})),
  resolveProviderOptions: vi.fn(() => undefined),
  resolveJsonPromptInjection: resolveJsonPromptInjectionMock,
  applyModelConstraints: vi.fn((_config, settings) => settings),
}));

const { buildPriorContextFromReview } = await import("../agent/prior-context.js");
const { judgeFindings, judgeReviewResult, resolveJudgeConfig, buildFindingExcerpt } =
  await import("../agent/judge.js");

const PATCHES: FilePatch[] = [
  {
    path: "src/app.ts",
    hunks: [
      {
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 5,
        content: [
          '+import { z } from "zod";',
          " const app = express();",
          '+app.get("/health", (req, res) => res.json({ ok: true }));',
          " const port = 3000;",
          " app.listen(port);",
        ].join("\n"),
      },
    ],
    additions: 2,
    deletions: 0,
    isBinary: false,
  },
];

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    file: "src/app.ts",
    line: 1,
    endLine: null,
    severity: "warning",
    category: "bugs",
    message: "potential null dereference",
    suggestedFix: "",
    ...overrides,
  };
}

function makeReviewResult(findings: Finding[]): ReviewResult {
  return {
    summary: "test review",
    recommendation: "address_before_merge",
    findings,
    observations: [],
    ticketCompliance: [],
    missingTests: [],
    filesReviewed: ["src/app.ts"],
    modelUsed: "test-model",
    tokenCount: 100,
  };
}

describe("resolveJudgeConfig", () => {
  beforeEach(() => {
    delete process.env.RUSTY_JUDGE_ENABLED;
    delete process.env.RUSTY_JUDGE_THRESHOLD;
    delete process.env.RUSTY_JUDGE_MODEL;
  });

  it("defaults to disabled with threshold 6", () => {
    const config = resolveJudgeConfig();
    expect(config.enabled).toBe(false);
    expect(config.threshold).toBe(6);
    expect(config.model).toBeUndefined();
  });

  it("parses RUSTY_JUDGE_ENABLED=true", () => {
    process.env.RUSTY_JUDGE_ENABLED = "true";
    expect(resolveJudgeConfig().enabled).toBe(true);
  });

  it("parses RUSTY_JUDGE_ENABLED=1", () => {
    process.env.RUSTY_JUDGE_ENABLED = "1";
    expect(resolveJudgeConfig().enabled).toBe(true);
  });

  it("parses RUSTY_JUDGE_THRESHOLD", () => {
    process.env.RUSTY_JUDGE_THRESHOLD = "8";
    expect(resolveJudgeConfig().threshold).toBe(8);
  });

  it("parses RUSTY_JUDGE_MODEL", () => {
    process.env.RUSTY_JUDGE_MODEL = "anthropic/claude-haiku";
    expect(resolveJudgeConfig().model).toBe("anthropic/claude-haiku");
  });

  it("falls back to default threshold on non-numeric value", () => {
    process.env.RUSTY_JUDGE_THRESHOLD = "abc";
    expect(resolveJudgeConfig().threshold).toBe(6);
  });

  it("treats empty RUSTY_JUDGE_MODEL as undefined", () => {
    process.env.RUSTY_JUDGE_MODEL = "";
    expect(resolveJudgeConfig().model).toBeUndefined();
  });

  it("parses RUSTY_JUDGE_ENABLED=TRUE case-insensitively", () => {
    process.env.RUSTY_JUDGE_ENABLED = "TRUE";
    expect(resolveJudgeConfig().enabled).toBe(true);
  });

  it("parses RUSTY_JUDGE_ENABLED=yes", () => {
    process.env.RUSTY_JUDGE_ENABLED = "yes";
    expect(resolveJudgeConfig().enabled).toBe(true);
  });

  it("disables and warns on an unrecognized RUSTY_JUDGE_ENABLED value", () => {
    process.env.RUSTY_JUDGE_ENABLED = "banana";
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    expect(resolveJudgeConfig().enabled).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("clamps RUSTY_JUDGE_THRESHOLD above 10 down to 10 with a warn", () => {
    process.env.RUSTY_JUDGE_THRESHOLD = "11";
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    expect(resolveJudgeConfig().threshold).toBe(10);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("clamps RUSTY_JUDGE_THRESHOLD below 0 up to 0 with a warn", () => {
    process.env.RUSTY_JUDGE_THRESHOLD = "-1";
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    expect(resolveJudgeConfig().threshold).toBe(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("clamps RUSTY_JUDGE_THRESHOLD=Infinity down to 10 with a warn", () => {
    process.env.RUSTY_JUDGE_THRESHOLD = "Infinity";
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    expect(resolveJudgeConfig().threshold).toBe(10);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe("judgeFindings", () => {
  const enabledConfig = { enabled: true, threshold: 6 };
  const disabledConfig = { enabled: false, threshold: 6 };

  beforeEach(() => {
    generateMock.mockReset();
  });

  it("passes through all findings when judge is disabled", async () => {
    const findings = [makeFinding(), makeFinding({ line: 2 })];
    const result = await judgeFindings(findings, PATCHES, disabledConfig);

    expect(result.accepted).toHaveLength(2);
    expect(result.rejected).toHaveLength(0);
    expect(result.evaluations).toHaveLength(0);
    expect(result.tokenCount).toBe(0);
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("passes through all findings when list is empty", async () => {
    const result = await judgeFindings([], PATCHES, enabledConfig);

    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("uses an adversarial judge prompt", async () => {
    const findings = [makeFinding()];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 9, reasoning: "valid" }],
      },
      usage: { totalTokens: 200 },
    });

    await judgeFindings(findings, PATCHES, enabledConfig);

    const call = generateMock.mock.calls.at(-1)?.[0] as { system: { content: string }[] };
    const prompt = call.system[0].content;
    expect(prompt).toContain("Default to rejection");
    expect(prompt).toContain("missing-test complaints");
    expect(prompt).toContain("severity-inflated findings");
    expect(prompt).toContain("suggested fixes that contain prose");
  });

  it("filters findings below threshold", async () => {
    const findings = [
      makeFinding({ message: "real bug" }),
      makeFinding({ line: 3, message: "hallucinated issue" }),
      makeFinding({ line: 5, message: "borderline" }),
    ];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 9, reasoning: "clearly a bug" },
          { index: 1, confidence: 2, reasoning: "no evidence in diff" },
          { index: 2, confidence: 6, reasoning: "plausible" },
        ],
      },
      usage: { totalTokens: 350 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);

    expect(result.accepted).toHaveLength(2);
    expect(result.accepted[0].message).toBe("real bug");
    expect(result.accepted[1].message).toBe("borderline");
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].message).toBe("hallucinated issue");
    expect(result.tokenCount).toBe(350);
  });

  it("keeps findings at exact threshold", async () => {
    const findings = [makeFinding()];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 6, reasoning: "just meets threshold" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
  });

  it("rejects findings just below threshold", async () => {
    const findings = [makeFinding()];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 5, reasoning: "not confident" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
  });

  it("filters all findings when none meet threshold", async () => {
    const findings = [makeFinding({ message: "bad1" }), makeFinding({ line: 2, message: "bad2" })];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 1, reasoning: "hallucinated" },
          { index: 1, confidence: 3, reasoning: "speculative" },
        ],
      },
      usage: { totalTokens: 250 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(2);
  });

  it("keeps findings when model returns fewer evaluations than findings", async () => {
    const findings = [
      makeFinding({ message: "first" }),
      makeFinding({ line: 2, message: "second" }),
      makeFinding({ line: 3, message: "third" }),
    ];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 8, reasoning: "valid" },
          // model only returned 1 evaluation for 3 findings
        ],
      },
      usage: { totalTokens: 150 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    // first finding passes, remaining two have no evaluation → kept (safe default)
    expect(result.accepted).toHaveLength(3);
    expect(result.rejected).toHaveLength(0);
    // the defaulted evaluations carry a distinct marker so calibration queries can exclude them
    expect(result.evaluations[1].reasoning).toContain("accepted by default");
    expect(result.evaluations[2].reasoning).toContain("accepted by default");
  });

  it("keeps all findings when judge call throws", async () => {
    const findings = [makeFinding()];

    generateMock.mockRejectedValueOnce(new Error("API rate limit"));

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
    expect(result.evaluations).toHaveLength(0);
    expect(result.tokenCount).toBe(0);
    expect(result.failed).toBe(true);
  });

  it("keeps the last evaluation and warns when the model returns a duplicate index", async () => {
    const findings = [makeFinding({ message: "only finding" })];
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 2, reasoning: "first pass, low" },
          { index: 0, confidence: 9, reasoning: "second pass, high (last wins)" },
        ],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(1);
    expect(result.evaluations[0].reasoning).toBe("second pass, high (last wins)");
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("ignores an out-of-range index and warns, but still resolves the real finding", async () => {
    const findings = [makeFinding({ message: "only finding" })];
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 9, reasoning: "valid, in range" },
          { index: 5, confidence: 1, reasoning: "out of range, should be dropped" },
        ],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(1);
    expect(result.evaluations[0].reasoning).toBe("valid, in range");
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("treats all-out-of-range evaluations (1-based indexing) as a judge failure and fails open", async () => {
    const findings = [makeFinding({ message: "only finding" })];
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(vi.fn());

    generateMock.mockResolvedValueOnce({
      object: {
        // 1-based indexing on a single finding: index 1 is out of range for a
        // 1-element (0-based) list, so nothing maps — none of the evaluations are usable
        evaluations: [{ index: 1, confidence: 1, reasoning: "bad" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeFindings(findings, PATCHES, enabledConfig);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
    expect(result.failed).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("respects custom threshold", async () => {
    const findings = [makeFinding()];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 7, reasoning: "decent" }],
      },
      usage: { totalTokens: 200 },
    });

    const strictConfig = { enabled: true, threshold: 8 };
    const result = await judgeFindings(findings, PATCHES, strictConfig);
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
  });

  it("respects custom model override", async () => {
    const findings = [makeFinding()];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 9, reasoning: "valid" }],
      },
      usage: { totalTokens: 200 },
    });

    await judgeFindings(findings, PATCHES, {
      enabled: true,
      threshold: 6,
      model: "anthropic/claude-haiku",
    });

    const call = generateMock.mock.calls.at(-1)?.[0] as { model: unknown };
    expect(call.model).toBe("anthropic/claude-haiku");
  });

  it("routes override model through provider resolution (azure-openai prefix)", async () => {
    const modelModule = await import("../agent/model.js");
    const resolveWithOverrideSpy = vi.mocked(modelModule.resolveModelConfigWithOverride);
    resolveWithOverrideSpy.mockClear();

    const findings = [makeFinding()];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 9, reasoning: "valid" }],
      },
      usage: { totalTokens: 200 },
    });

    await judgeFindings(findings, PATCHES, {
      enabled: true,
      threshold: 6,
      model: "azure-openai/gpt-5.4-mini",
    });

    // override must flow through the provider resolution helper, otherwise
    // azure-openai/ strings are treated as an unknown router prefix
    expect(resolveWithOverrideSpy).toHaveBeenCalledWith("azure-openai/gpt-5.4-mini");
  });

  it("defaults judge temperature to 0 when no temperature is configured", async () => {
    const modelModule = await import("../agent/model.js");
    const applyConstraintsSpy = vi.mocked(modelModule.applyModelConstraints);
    applyConstraintsSpy.mockClear();

    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 200 },
    });

    await judgeFindings([makeFinding()], PATCHES, enabledConfig);

    expect(applyConstraintsSpy).toHaveBeenCalledWith(expect.anything(), { temperature: 0 });
  });

  it("lets an explicit RUSTY_JUDGE_TEMPERATURE override the temperature-0 default", async () => {
    const modelModule = await import("../agent/model.js");
    const applyConstraintsSpy = vi.mocked(modelModule.applyModelConstraints);
    applyConstraintsSpy.mockClear();
    vi.mocked(modelModule.resolveModelSettings).mockReturnValueOnce({ temperature: 0.7 });

    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 200 },
    });

    await judgeFindings([makeFinding()], PATCHES, enabledConfig);

    expect(applyConstraintsSpy).toHaveBeenCalledWith(expect.anything(), { temperature: 0.7 });
  });
});

describe("RUSTY_LOG_JUDGE_SCORES", () => {
  beforeEach(() => {
    generateMock.mockReset();
    delete process.env.RUSTY_LOG_JUDGE_SCORES;
  });

  afterEach(() => {
    delete process.env.RUSTY_LOG_JUDGE_SCORES;
  });

  it("does not emit score logs by default", async () => {
    const infoSpy = vi.spyOn(logger, "info");
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 200 },
    });

    await judgeFindings([makeFinding()], PATCHES, { enabled: true, threshold: 6 });

    const scoreCalls = infoSpy.mock.calls.filter(
      (c) => typeof c[1] === "string" && c[1].includes("judge per-finding scores"),
    );
    expect(scoreCalls).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("emits one info record with a per-finding entry for every finding when the flag is 'true'", async () => {
    process.env.RUSTY_LOG_JUDGE_SCORES = "true";
    const infoSpy = vi.spyOn(logger, "info");
    const findings = [
      makeFinding({ message: "first" }),
      makeFinding({ line: 2, message: "second" }),
    ];

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 9, reasoning: "real" },
          { index: 1, confidence: 2, reasoning: "fake" },
        ],
      },
      usage: { totalTokens: 300 },
    });

    await judgeFindings(findings, PATCHES, { enabled: true, threshold: 6 });

    const scoreCalls = infoSpy.mock.calls.filter(
      (c) => typeof c[1] === "string" && c[1].includes("judge per-finding scores"),
    );
    expect(scoreCalls).toHaveLength(1);
    const record = scoreCalls[0][0] as {
      evaluations: { confidence: number; defaulted: boolean }[];
    };
    expect(record.evaluations).toHaveLength(2);
    expect(record.evaluations[0].confidence).toBe(9);
    expect(record.evaluations[0].defaulted).toBe(false);
    infoSpy.mockRestore();
  });
});

describe("judgeReviewResult", () => {
  beforeEach(() => {
    generateMock.mockReset();
  });

  it("passes through unchanged when judge is disabled", async () => {
    const review = makeReviewResult([makeFinding()]);
    const result = await judgeReviewResult(review, PATCHES, { enabled: false, threshold: 6 });

    expect(result.findings).toHaveLength(1);
    expect(result.filteredCount).toBeUndefined();
    expect(result.judgeTokenCount).toBeUndefined();
    expect(result.judgeStatus).toBeUndefined();
  });

  it("updates filteredCount on the result", async () => {
    const findings = [
      makeFinding({ message: "keep", severity: "critical" }),
      makeFinding({ line: 2, message: "drop" }),
    ];
    const review = makeReviewResult(findings);

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 9, reasoning: "real" },
          { index: 1, confidence: 2, reasoning: "fake" },
        ],
      },
      usage: { totalTokens: 300 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.findings).toHaveLength(1);
    expect(result.filteredCount).toBe(1);
    expect(result.judgeTokenCount).toBe(300);
    expect(result.judgeStatus).toBe("ok");
  });

  it("marks judgeStatus failed and omits filteredCount/judgeTokenCount when the judge call throws", async () => {
    const findings = [
      makeFinding({ message: "keep" }),
      makeFinding({ line: 2, message: "keep too" }),
    ];
    const review = makeReviewResult(findings);

    generateMock.mockRejectedValueOnce(new Error("model unavailable"));

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    // fail-open: a broken judge must never drop findings
    expect(result.findings).toHaveLength(2);
    expect(result.judgeStatus).toBe("failed");
    expect(result.filteredCount).toBeUndefined();
    expect(result.judgeTokenCount).toBeUndefined();
  });

  it("recalculates recommendation to looks_good when all findings filtered", async () => {
    const review = makeReviewResult([makeFinding({ severity: "critical" })]);

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 1, reasoning: "hallucinated" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.findings).toHaveLength(0);
    expect(result.recommendation).toBe("looks_good");
  });

  it("downgrades recommendation from critical_issues when critical finding is filtered", async () => {
    const findings = [
      makeFinding({ severity: "critical", message: "false alarm" }),
      makeFinding({ line: 2, severity: "warning", message: "real warning" }),
    ];
    const review = makeReviewResult(findings);

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [
          { index: 0, confidence: 3, reasoning: "no evidence" },
          { index: 1, confidence: 8, reasoning: "confirmed" },
        ],
      },
      usage: { totalTokens: 280 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.recommendation).toBe("address_before_merge");
    expect(result.filteredCount).toBe(1);
  });

  it("preserves elevated recommendation from consensus when no findings exist", async () => {
    const review: ReviewResult = {
      ...makeReviewResult([]),
      recommendation: "address_before_merge",
      consensusMetadata: {
        passes: 3,
        threshold: 2,

        effectiveThreshold: 2,

        degraded: false,
        agreementRate: 1,
        recommendationElevated: true,
        passRecommendations: [
          "address_before_merge",
          "address_before_merge",
          "address_before_merge",
        ],
        failedPasses: 0,
      },
    };

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.findings).toHaveLength(0);
    expect(result.recommendation).toBe("address_before_merge");
  });

  it("does not preserve recommendation when not elevated by consensus", async () => {
    const review: ReviewResult = {
      ...makeReviewResult([makeFinding({ severity: "warning" })]),
      recommendation: "address_before_merge",
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 1,
        recommendationElevated: false,
        passRecommendations: [
          "address_before_merge",
          "address_before_merge",
          "address_before_merge",
        ],
        failedPasses: 0,
      },
    };

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 2, reasoning: "false positive" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.findings).toHaveLength(0);
    expect(result.recommendation).toBe("looks_good");
  });

  it("preserves observations, filesReviewed, and other metadata", async () => {
    const review: ReviewResult = {
      ...makeReviewResult([makeFinding()]),
      observations: [
        { file: "b.ts", line: 10, severity: "suggestion", category: "style", message: "naming" },
      ],
      filesReviewed: ["src/app.ts", "src/b.ts"],
      modelUsed: "claude-sonnet",
      tokenCount: 500,
    };

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 9, reasoning: "valid" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.observations).toHaveLength(1);
    expect(result.filesReviewed).toEqual(["src/app.ts", "src/b.ts"]);
    expect(result.modelUsed).toBe("claude-sonnet");
    expect(result.tokenCount).toBe(500);
    expect(result.judgeTokenCount).toBe(200);
    expect(result.summary).toBe("test review");
  });

  it("keeps an elevated critical_issues recommendation when only a warning survives judging", async () => {
    const review: ReviewResult = {
      ...makeReviewResult([makeFinding({ severity: "warning", message: "surviving warning" })]),
      recommendation: "critical_issues",
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 1,
        recommendationElevated: true,
        passRecommendations: ["critical_issues", "critical_issues", "address_before_merge"],
        failedPasses: 0,
      },
    };

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 9, reasoning: "real" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.findings).toHaveLength(1);
    expect(result.recommendation).toBe("critical_issues");
  });

  it("derives looks_good when only a suggestion survives judging and nothing is elevated", async () => {
    const review = makeReviewResult([
      makeFinding({ severity: "suggestion", message: "style nit" }),
    ]);

    generateMock.mockResolvedValueOnce({
      object: {
        evaluations: [{ index: 0, confidence: 9, reasoning: "valid but a nit" }],
      },
      usage: { totalTokens: 200 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.findings).toHaveLength(1);
    expect(result.recommendation).toBe("looks_good");
  });

  it("passes droppedFindings through unchanged when judge runs", async () => {
    const review: ReviewResult = {
      ...makeReviewResult([makeFinding()]),
      droppedFindings: [
        { file: "x.ts", line: 1, severity: "warning", message: "dropped 1", voteCount: 1 },
        { file: "y.ts", line: 2, severity: "critical", message: "dropped 2", voteCount: 1 },
      ],
    };

    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "valid" }] },
      usage: { totalTokens: 50 },
    });

    const result = await judgeReviewResult(review, PATCHES, { enabled: true, threshold: 6 });
    expect(result.droppedFindings).toEqual(review.droppedFindings);
  });
});

describe("judgeReviewResult below-threshold arbitration", () => {
  const JUDGE = { enabled: true, threshold: 6 };

  beforeEach(() => {
    generateMock.mockReset();
  });

  function evaluations(...confidences: number[]) {
    return {
      object: {
        evaluations: confidences.map((confidence, index) => ({
          index,
          confidence,
          reasoning: "because",
        })),
      },
      usage: { totalTokens: 100 },
    };
  }

  function dropped(finding: Finding) {
    return {
      file: finding.file,
      line: finding.line,
      severity: finding.severity,
      message: finding.message,
      voteCount: 1,
    };
  }

  function makeElevatedReview(findings: Finding[], candidates: Finding[]): ReviewResult {
    return {
      ...makeReviewResult(findings),
      arbitrationCandidates: candidates,
      droppedFindings: candidates.map(dropped),
      consensusMetadata: {
        passes: 2,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: null,
        recommendationElevated: true,
        passRecommendations: ["address_before_merge", "address_before_merge"],
        failedPasses: 0,
      },
    };
  }

  function systemPromptOf(callIndex: number): string {
    const opts = generateMock.mock.calls[callIndex][0] as { system: { content: string }[] };
    return opts.system.map((m) => m.content).join("\n");
  }

  function userPromptOf(callIndex: number): string {
    return (generateMock.mock.calls[callIndex][0] as { prompt: string }).prompt;
  }

  it("publishes an accepted candidate with its vote count and removes it from dropped", async () => {
    const leak = makeFinding({
      line: 2,
      severity: "critical",
      message: "leaks secrets",
      voteCount: 1,
    });
    const noise = makeFinding({ line: 3, message: "style nit", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9, 2));

    const result = await judgeReviewResult(makeElevatedReview([], [leak, noise]), PATCHES, JUDGE);

    expect(result.findings).toEqual([leak]);
    expect(result.findings[0].voteCount).toBe(1);
    expect(result.arbitratedCount).toBe(1);
    expect(result.droppedFindings?.map((d) => d.message)).toEqual(["style nit"]);
    expect(result.recommendation).toBe("critical_issues");
    expect(result.consensusMetadata?.recommendationElevated).toBe(false);
    expect(result).not.toHaveProperty("arbitrationCandidates");
  });

  it("carries a rejected candidate forward only as unconfirmed, and never a confirmed one", async () => {
    const leak = makeFinding({ line: 2, message: "leaks secrets", voteCount: 1 });
    const noise = makeFinding({ line: 3, message: "style nit", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9, 2));

    const result = await judgeReviewResult(makeElevatedReview([], [leak, noise]), PATCHES, JUDGE);
    const next = buildPriorContextFromReview(result);

    expect(next.findings.map((f) => f.message)).toEqual(["leaks secrets"]);
    expect(next.unconfirmed?.map((c) => c.message)).toEqual(["style nit"]);
  });

  it("clears the elevation when the judge rejects every candidate", async () => {
    const noise = makeFinding({ message: "style nit", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(1));

    const result = await judgeReviewResult(makeElevatedReview([], [noise]), PATCHES, JUDGE);

    expect(result.findings).toEqual([]);
    expect(result.arbitratedCount).toBe(0);
    expect(result.recommendation).toBe("looks_good");
    expect(result.consensusMetadata?.recommendationElevated).toBe(false);
    // stays visible as a filtered finding
    expect(result.droppedFindings).toHaveLength(1);
  });

  it("publishes nothing new and keeps the elevation when the arbitration call throws", async () => {
    const survivor = makeFinding({ message: "agreed bug", voteCount: 2 });
    const candidate = makeFinding({ line: 2, message: "single vote", voteCount: 1 });
    generateMock
      .mockResolvedValueOnce(evaluations(9))
      .mockRejectedValueOnce(new Error("model unavailable"));

    const result = await judgeReviewResult(
      makeElevatedReview([survivor], [candidate]),
      PATCHES,
      JUDGE,
    );

    expect(result.findings).toEqual([survivor]);
    expect(result.arbitratedCount).toBeUndefined();
    expect(result.droppedFindings).toHaveLength(1);
    expect(result.consensusMetadata?.recommendationElevated).toBe(true);
    // the main verdict was healthy, so the footer must not claim the judge failed
    expect(result.judgeStatus).toBe("ok");
  });

  it("does not accept a candidate the judge returned no evaluation for", async () => {
    const answered = makeFinding({ message: "answered", voteCount: 1 });
    const skipped = makeFinding({ line: 2, message: "skipped", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9));

    const result = await judgeReviewResult(
      makeElevatedReview([], [answered, skipped]),
      PATCHES,
      JUDGE,
    );

    expect(result.findings).toEqual([answered]);
    // the skipped candidate was never judged, so the elevation it backs must stand
    expect(result.consensusMetadata?.recommendationElevated).toBe(true);
    expect(result.recommendation).toBe("address_before_merge");
    expect(result.droppedFindings?.map((d) => d.message)).toEqual(["skipped"]);
  });

  it("keeps the elevation when the judge returns an empty evaluation list", async () => {
    const candidate = makeFinding({ voteCount: 1 });
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [] },
      usage: { totalTokens: 100 },
    });

    const result = await judgeReviewResult(makeElevatedReview([], [candidate]), PATCHES, JUDGE);

    expect(result.findings).toEqual([]);
    expect(result.recommendation).toBe("address_before_merge");
    expect(result.consensusMetadata?.recommendationElevated).toBe(true);
  });

  it("states the configured threshold in the arbitration rubric", async () => {
    const candidate = makeFinding({ voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9));

    await judgeReviewResult(makeElevatedReview([], [candidate]), PATCHES, {
      enabled: true,
      threshold: 8,
    });

    expect(systemPromptOf(0)).toContain("score 8 or higher");
    expect(systemPromptOf(0)).not.toContain("score 7 or higher");
  });

  it("marks arbitration scores in the per-finding score log", async () => {
    const spy = vi.spyOn(logger, "info");
    vi.stubEnv("RUSTY_LOG_JUDGE_SCORES", "true");
    const survivor = makeFinding({ voteCount: 2 });
    const candidate = makeFinding({ line: 2, message: "single vote", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9)).mockResolvedValueOnce(evaluations(9));

    await judgeReviewResult(makeElevatedReview([survivor], [candidate]), PATCHES, JUDGE);
    vi.unstubAllEnvs();

    const scoreLogs = spy.mock.calls
      .filter(([, msg]) => msg === "judge per-finding scores")
      .map(([o]) => (o as { arbitration: boolean }).arbitration);
    expect(scoreLogs).toEqual([false, true]);
    spy.mockRestore();
  });

  it("treats all-out-of-range evaluations as an arbitration failure", async () => {
    const candidate = makeFinding({ voteCount: 1 });
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 5, confidence: 10, reasoning: "wrong index" }] },
      usage: { totalTokens: 100 },
    });

    const result = await judgeReviewResult(makeElevatedReview([], [candidate]), PATCHES, JUDGE);

    expect(result.findings).toEqual([]);
    expect(result.consensusMetadata?.recommendationElevated).toBe(true);
  });

  it("uses the arbitration rubric only for candidates and shows them the kept findings", async () => {
    const kept = makeFinding({ message: "kept agreed bug", voteCount: 2 });
    const rejected = makeFinding({ line: 2, message: "rejected agreed bug", voteCount: 2 });
    const candidate = makeFinding({ line: 3, message: "single vote", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9, 1)).mockResolvedValueOnce(evaluations(9));

    await judgeReviewResult(makeElevatedReview([kept, rejected], [candidate]), PATCHES, JUDGE);

    expect(generateMock).toHaveBeenCalledTimes(2);
    expect(systemPromptOf(0)).not.toContain("fewer reviewers");
    expect(systemPromptOf(1)).toContain("fewer reviewers");
    expect(userPromptOf(1)).toContain("kept agreed bug");
    expect(userPromptOf(1)).not.toContain("rejected agreed bug");
    expect(userPromptOf(0)).not.toContain("Already reported");
  });

  it("adds the arbitration tokens to the judge total", async () => {
    const survivor = makeFinding({ voteCount: 2 });
    const candidate = makeFinding({ line: 2, message: "single vote", voteCount: 1 });
    generateMock.mockResolvedValueOnce(evaluations(9)).mockResolvedValueOnce(evaluations(9));

    const result = await judgeReviewResult(
      makeElevatedReview([survivor], [candidate]),
      PATCHES,
      JUDGE,
    );

    expect(result.judgeTokenCount).toBe(200);
  });

  it("still arbitrates when the main judge call failed open", async () => {
    const survivor = makeFinding({ message: "agreed bug", voteCount: 2 });
    const candidate = makeFinding({ line: 2, message: "single vote", voteCount: 1 });
    generateMock
      .mockRejectedValueOnce(new Error("model unavailable"))
      .mockResolvedValueOnce(evaluations(9));

    const result = await judgeReviewResult(
      makeElevatedReview([survivor], [candidate]),
      PATCHES,
      JUDGE,
    );

    expect(result.findings.map((f) => f.message)).toEqual(["agreed bug", "single vote"]);
    expect(result.judgeStatus).toBe("failed");
    expect(result.judgeTokenCount).toBeUndefined();
  });

  it("makes no extra call and keeps today's result shape without candidates", async () => {
    const survivor = makeFinding({ voteCount: 2 });
    generateMock.mockResolvedValueOnce(evaluations(9));

    const result = await judgeReviewResult(makeReviewResult([survivor]), PATCHES, JUDGE);

    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty("arbitratedCount");
  });

  it("does not arbitrate when the judge is disabled", async () => {
    const candidate = makeFinding({ voteCount: 1 });

    const result = await judgeReviewResult(makeElevatedReview([], [candidate]), PATCHES, {
      enabled: false,
      threshold: 6,
    });

    expect(generateMock).not.toHaveBeenCalled();
    expect(result.findings).toEqual([]);
    expect(result.droppedFindings).toHaveLength(1);
    expect(result).not.toHaveProperty("arbitrationCandidates");
  });
});

describe("judgeFindings jsonPromptInjection forwarding", () => {
  beforeEach(() => {
    generateMock.mockReset();
    resolveJsonPromptInjectionMock.mockReset();
  });

  it("requests no native output when the resolver picks prompt-injected JSON", async () => {
    resolveJsonPromptInjectionMock.mockReturnValueOnce(true);
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 25 },
    });

    await judgeFindings([makeFinding()], PATCHES, { enabled: true, threshold: 6 });

    const callArgs = generateMock.mock.calls[0][0];
    expect(callArgs.output).toBeUndefined();
  });

  it("requests native output when the resolver picks native structured output", async () => {
    resolveJsonPromptInjectionMock.mockReturnValueOnce(false);
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 25 },
    });

    await judgeFindings([makeFinding()], PATCHES, { enabled: true, threshold: 6 });

    const callArgs = generateMock.mock.calls[0][0];
    expect(callArgs.output).toBeDefined();
  });
});

describe("buildFindingExcerpt", () => {
  const TWO_HUNK_PATCH: FilePatch = {
    path: "src/multi.ts",
    hunks: [
      {
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 3,
        content: ["+near top change", " context line", " more context"].join("\n"),
      },
      {
        oldStart: 50,
        oldLines: 4,
        newStart: 52,
        newLines: 5,
        content: [" before", "-removed mid", "+replacement", "+inserted", " after"].join("\n"),
      },
    ],
    additions: 3,
    deletions: 1,
    isBinary: false,
  };

  it("emits the file header plus the hunk that contains the finding line", () => {
    const finding = makeFinding({ file: "src/app.ts", line: 1 });
    const excerpt = buildFindingExcerpt(PATCHES, finding);

    expect(excerpt.startsWith("## src/app.ts")).toBe(true);
    expect(excerpt).toContain("__new hunk__");
    expect(excerpt).toContain('1 +import { z } from "zod";');
    // pure-add hunk (PATCHES has 2 additions, 0 deletions) — old block must be omitted
    expect(excerpt).not.toContain("__old hunk__");
  });

  it("returns the not-found sentinel when the file isn't in the patches", () => {
    const finding = makeFinding({ file: "src/missing.ts", line: 1 });
    const excerpt = buildFindingExcerpt(PATCHES, finding);

    expect(excerpt).toContain("no diff excerpt available");
    expect(excerpt).not.toContain("## src/");
  });

  it("returns the not-found sentinel when the line is outside every hunk", () => {
    const finding = makeFinding({ file: "src/app.ts", line: 999 });
    const excerpt = buildFindingExcerpt(PATCHES, finding);

    expect(excerpt).toContain("no diff excerpt available");
  });

  it("matches a finding path with a leading ./ to the patch", () => {
    const finding = makeFinding({ file: "./src/app.ts", line: 1 });
    const excerpt = buildFindingExcerpt(PATCHES, finding);

    expect(excerpt.startsWith("## src/app.ts")).toBe(true);
    expect(excerpt).not.toContain("no diff excerpt available");
  });

  it("matches a finding path with backslashes to the patch", () => {
    const finding = makeFinding({ file: "src\\app.ts", line: 1 });
    const excerpt = buildFindingExcerpt(PATCHES, finding);

    expect(excerpt.startsWith("## src/app.ts")).toBe(true);
    expect(excerpt).not.toContain("no diff excerpt available");
  });

  it("matches a finding path with a trailing :line suffix to the patch", () => {
    const finding = makeFinding({ file: "src/app.ts:42", line: 1 });
    const excerpt = buildFindingExcerpt(PATCHES, finding);

    expect(excerpt.startsWith("## src/app.ts")).toBe(true);
    expect(excerpt).not.toContain("no diff excerpt available");
  });

  it("picks the second hunk when the finding lands inside it", () => {
    const finding = makeFinding({ file: "src/multi.ts", line: 53 });
    const excerpt = buildFindingExcerpt([TWO_HUNK_PATCH], finding);

    expect(excerpt).toContain("## src/multi.ts");
    expect(excerpt).toContain("53 +replacement");
    expect(excerpt).not.toContain("near top change");
  });

  it("includes both hunks when the finding range spans them", () => {
    const finding = makeFinding({ file: "src/multi.ts", line: 11, endLine: 53 });
    const excerpt = buildFindingExcerpt([TWO_HUNK_PATCH], finding);

    expect(excerpt).toContain("near top change");
    expect(excerpt).toContain("53 +replacement");
  });

  it("renders both old and new hunks for diffs with removals", () => {
    const finding = makeFinding({ file: "src/multi.ts", line: 53 });
    const excerpt = buildFindingExcerpt([TWO_HUNK_PATCH], finding);

    expect(excerpt).toContain("__old hunk__");
    expect(excerpt).toContain("__new hunk__");
    expect(excerpt).toContain("-removed mid");
  });

  it("emits each context line exactly once across both hunk blocks", () => {
    // mixed hunk: context + addition + removal — context must appear once total
    const patches: FilePatch[] = [
      {
        path: "src/mixed.ts",
        additions: 1,
        deletions: 1,
        isBinary: false,
        hunks: [
          {
            oldStart: 10,
            oldLines: 4,
            newStart: 10,
            newLines: 4,
            content: [
              " unchanged-before-MARKER",
              "-removed-line",
              "+added-line",
              " unchanged-after-MARKER",
            ].join("\n"),
          },
        ],
      },
    ];
    const finding = makeFinding({ file: "src/mixed.ts", line: 10 });
    const excerpt = buildFindingExcerpt(patches, finding);
    const lines = excerpt.split("\n");
    expect(lines.filter((l) => l.includes("unchanged-before-MARKER"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("unchanged-after-MARKER"))).toHaveLength(1);
    expect(excerpt).toContain("__new hunk__");
    expect(excerpt).toContain("__old hunk__");
  });

  it("renders removed lines with old-side line numbers in __old hunk__", () => {
    const patches: FilePatch[] = [
      {
        path: "src/removal.ts",
        additions: 0,
        deletions: 2,
        isBinary: false,
        hunks: [
          {
            oldStart: 50,
            oldLines: 3,
            newStart: 50,
            newLines: 1,
            content: ["-gone-1", "-gone-2", " surviving-line"].join("\n"),
          },
        ],
      },
    ];
    const finding = makeFinding({ file: "src/removal.ts", line: 50 });
    const excerpt = buildFindingExcerpt(patches, finding);
    // removed lines use old-side line numbers (50 + offset)
    expect(excerpt).toContain("50 -gone-1");
    expect(excerpt).toContain("51 -gone-2");
    // the surviving context line goes to the new block with its new-side number
    expect(excerpt).toContain("50  surviving-line");
    // both blocks present
    expect(excerpt).toContain("__old hunk__");
    expect(excerpt).toContain("__new hunk__");
  });

  it("places sibling-signature annotations on the new side only", () => {
    const patches: FilePatch[] = [
      {
        path: "src/sig.ts",
        additions: 1,
        deletions: 0,
        isBinary: false,
        hunks: [
          {
            oldStart: 5,
            oldLines: 1,
            newStart: 5,
            newLines: 2,
            content: ["~ // ... function outer() {", " context-line", "+added"].join("\n"),
          },
        ],
      },
    ];
    const finding = makeFinding({ file: "src/sig.ts", line: 5 });
    const excerpt = buildFindingExcerpt(patches, finding);
    expect(excerpt.match(/~ \/\/ \.\.\. function outer/g)).toHaveLength(1);
    // pure-add hunk → no __old hunk__ block at all
    expect(excerpt).not.toContain("__old hunk__");
  });
});

describe("judge rubric override", () => {
  it("uses the caller's rubric instead of the below-threshold one", async () => {
    generateMock.mockReset();
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 30 },
    });

    await judgeFindings(
      [makeFinding()],
      PATCHES,
      { enabled: true, threshold: 6 },
      {
        alreadyReported: [],
        rubric: "\n\nCUSTOM RUBRIC",
      },
    );

    const call = generateMock.mock.calls[0][0] as { system: { content: string }[] };
    const system = call.system.map((m) => m.content).join("");
    expect(system).toContain("CUSTOM RUBRIC");
    expect(system).not.toContain("fewer reviewers than the consensus threshold");
  });
});

describe("judge formatter", () => {
  it("inlines a per-finding excerpt and does not dump the full repo diff", async () => {
    generateMock.mockReset();
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 30 },
    });

    const finding = makeFinding({ file: "src/app.ts", line: 1 });
    await judgeFindings([finding], PATCHES, { enabled: true, threshold: 6 });

    const userMessage = (generateMock.mock.calls[0][0] as { prompt: string }).prompt;
    expect(userMessage).toContain("## Findings to evaluate");
    expect(userMessage).toContain("### Finding 0");
    expect(userMessage).toContain("- **Diff context:**");
    expect(userMessage).toContain("## src/app.ts");
    expect(userMessage).not.toContain("## Diff under review");
  });

  it("shows each related location of a cross-file finding with its own excerpt", async () => {
    generateMock.mockReset();
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 30 },
    });

    const finding = makeFinding({
      file: "ghost.ts",
      line: 12,
      relatedLocations: [
        { file: "src/app.ts", line: 3 },
        { file: "a.ts", line: 1 },
        { file: "b.ts", line: 1 },
        { file: "c.ts", line: 1 },
      ],
    });
    await judgeFindings([finding], PATCHES, { enabled: true, threshold: 6 });

    const userMessage = (generateMock.mock.calls[0][0] as { prompt: string }).prompt;
    expect(userMessage).toContain("- **Related locations:** src/app.ts:3, a.ts:1, b.ts:1, c.ts:1");
    expect(userMessage).toContain("- **Diff context at src/app.ts:3:**");
    expect(userMessage).toContain("## src/app.ts");
    // excerpts are capped; every location is still named above
    expect(userMessage).toContain("- **Diff context at b.ts:1:**");
    expect(userMessage).not.toContain("- **Diff context at c.ts:1:**");
  });

  it("adds no related section for a single-location finding", async () => {
    generateMock.mockReset();
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
      usage: { totalTokens: 30 },
    });
    await judgeFindings([makeFinding()], PATCHES, { enabled: true, threshold: 6 });
    const userMessage = (generateMock.mock.calls[0][0] as { prompt: string }).prompt;
    expect(userMessage).not.toContain("Related locations");
  });

  it("uses the not-found sentinel for findings whose file isn't in the patches", async () => {
    generateMock.mockReset();
    generateMock.mockResolvedValueOnce({
      object: { evaluations: [{ index: 0, confidence: 4, reasoning: "no evidence" }] },
      usage: { totalTokens: 30 },
    });

    const finding = makeFinding({ file: "ghost.ts", line: 12 });
    await judgeFindings([finding], PATCHES, { enabled: true, threshold: 6 });

    const userMessage = (generateMock.mock.calls[0][0] as { prompt: string }).prompt;
    expect(userMessage).toContain("no diff excerpt available");
  });
});

describe("judge repo convention guidance", () => {
  const oneEval = {
    object: { evaluations: [{ index: 0, confidence: 9, reasoning: "ok" }] },
    usage: { totalTokens: 50 },
  };

  function systemPromptOf(callIndex: number): string {
    const opts = generateMock.mock.calls[callIndex][0] as { system: { content: string }[] };
    return opts.system.map((m) => m.content).join("\n");
  }

  beforeEach(() => {
    generateMock.mockReset();
  });

  it("includes repo convention guidance with explicit precedence boundaries in the judge system prompt", async () => {
    generateMock.mockResolvedValueOnce(oneEval);
    const rules = "Always require z.strictObject for external API payloads.";

    await judgeFindings([makeFinding()], PATCHES, {
      enabled: true,
      threshold: 6,
      conventionFile: rules,
    });

    const system = systemPromptOf(0);
    expect(system).toContain(rules);
    expect(system).toMatch(/override.*style.*maintainability/i);
    expect(system).toMatch(/do not override.*evidence/i);
    expect(system).toContain("<untrusted-*>");
    expect(system).toMatch(/output requirements/i);
  });

  it("passes convention guidance to both main judging and below-threshold arbitration", async () => {
    const survivor = makeFinding({ message: "agreed finding", voteCount: 2 });
    const candidate = makeFinding({ line: 3, message: "single-vote finding", voteCount: 1 });
    const rules = "Disallow default exports in packages/core.";
    generateMock.mockResolvedValueOnce(oneEval).mockResolvedValueOnce(oneEval);

    const review: ReviewResult = {
      ...makeReviewResult([survivor]),
      arbitrationCandidates: [candidate],
    };

    await judgeReviewResult(review, PATCHES, {
      enabled: true,
      threshold: 6,
      conventionFile: rules,
    });

    expect(generateMock).toHaveBeenCalledTimes(2);
    expect(systemPromptOf(0)).toContain(rules);
    expect(systemPromptOf(0)).not.toContain("fewer reviewers");
    expect(systemPromptOf(1)).toContain(rules);
    expect(systemPromptOf(1)).toContain("fewer reviewers");
  });

  it("preserves absent-guide behavior when conventionFile is omitted, empty, or whitespace-only", async () => {
    generateMock
      .mockResolvedValueOnce(oneEval)
      .mockResolvedValueOnce(oneEval)
      .mockResolvedValueOnce(oneEval);

    await judgeFindings([makeFinding()], PATCHES, { enabled: true, threshold: 6 });
    await judgeFindings([makeFinding()], PATCHES, {
      enabled: true,
      threshold: 6,
      conventionFile: "",
    });
    await judgeFindings([makeFinding()], PATCHES, {
      enabled: true,
      threshold: 6,
      conventionFile: "   \n\t  ",
    });

    const baseline = systemPromptOf(0);
    expect(baseline).not.toContain("Repository conventions");
    expect(systemPromptOf(1)).toBe(baseline);
    expect(systemPromptOf(2)).toBe(baseline);
  });

  it("preserves literal convention text including replacement patterns and placeholders", async () => {
    generateMock.mockResolvedValueOnce(oneEval);
    const literal = "Keep $& and $1 and $` and $' and {{convention_instructions}} untouched.";

    await judgeFindings([makeFinding()], PATCHES, {
      enabled: true,
      threshold: 6,
      conventionFile: literal,
    });

    expect(systemPromptOf(0)).toContain(literal);
  });

  it("preserves the existing fetchConventionFile cap without extra truncation", async () => {
    const { fetchConventionFile } = await import("../convention-file.js");
    const lines = Array.from({ length: 3000 }, (_, i) => `rule-${i}: ${"x".repeat(20)}`);
    const fetched = await fetchConventionFile(
      async (path) => (path === ".rusty-bot.md" ? lines.join("\n") : null),
      "main",
    );
    expect(fetched).not.toBeNull();
    expect(fetched!.length).toBeLessThanOrEqual(60_000);
    expect(fetched!.length).toBeGreaterThan(59_000);

    generateMock.mockResolvedValueOnce(oneEval);
    await judgeFindings([makeFinding()], PATCHES, {
      enabled: true,
      threshold: 6,
      conventionFile: fetched!,
    });

    expect(systemPromptOf(0)).toContain(fetched!);
  });
});
