import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { countTokens } from "../diff/compress.js";
import type {
  FilePatch,
  ReviewConfig,
  ReviewResult,
  TicketInfo,
  Observation,
  GitProvider,
} from "../types.js";
import type { OpenGrepFinding } from "../opengrep/types.js";
import type * as ReviewModule from "../agent/review.js";
import type * as GenerateModule from "../agent/generate.js";

function makeMockReview(diff: string): ReviewResult {
  return {
    summary: `Reviewed ${countTokens(diff)} tokens`,
    recommendation: "looks_good" as const,
    findings: [
      {
        file: "a.ts",
        line: 1,
        endLine: 1,
        severity: "warning" as const,
        category: "bugs" as const,
        message: `finding from chunk with ${countTokens(diff)} tokens`,
        suggestedFix: null,
      },
    ],
    observations: [],
    ticketCompliance: [],
    missingTests: [],
    filesReviewed: ["a.ts"],
    modelUsed: "test-model",
    tokenCount: countTokens(diff),
  };
}

vi.mock("../agent/review.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewModule>()),
  runReview: vi.fn(async (_config, diff, _prMeta, _tickets, _opts) => makeMockReview(diff)),
}));

const prepareCodeGraphMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock("../repo/codegraph.js", () => ({ prepareCodeGraph: prepareCodeGraphMock }));

const generateStructuredMock = vi.hoisted(() => vi.fn());
vi.mock("../agent/generate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GenerateModule>()),
  generateStructured: generateStructuredMock,
}));

const { runMultiCallReview, runCascadeReview, filterObservationsForPrFiles, mergeResults } =
  await import("../agent/multi-call.js");
const { runReview } = await import("../agent/review.js");
const { ToolCache, checkoutCodeSource, providerCodeSource } =
  await import("../agent/tool-cache.js");
const runReviewMock = vi.mocked(runReview);

function makePatch(path: string, contentSize: number): FilePatch {
  const lines = Array.from({ length: contentSize }, (_, i) => `+line ${i}`).join("\n");
  return {
    path,
    additions: contentSize,
    deletions: 0,
    isBinary: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: contentSize,
        content: lines,
      },
    ],
  };
}

const prMetadata = {
  id: "1",
  title: "test PR",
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
  consensusPasses: 1,
};

const tickets: TicketInfo[] = [
  {
    id: "AUTH-42",
    title: "Implement auth",
    description: "Add JWT auth",
    acceptanceCriteria: "- Login returns JWT\n- Protected routes validate JWT",
    labels: [],
    source: "jira",
  },
];

describe("runMultiCallReview", () => {
  beforeEach(() => {
    runReviewMock.mockReset();
    runReviewMock.mockImplementation(async (_config, diff) => makeMockReview(diff));
    delete process.env.RUSTY_GRAPH_CONTEXT;
  });

  it("uses single call when diff fits in budget", async () => {
    const patches = [makePatch("small.ts", 10)];
    const result = await runMultiCallReview(patches, config, prMetadata);
    expect(result.findings).toHaveLength(1);
    expect(result.modelUsed).toBe("test-model");
  });

  it("splits into multiple calls when diff exceeds budget", async () => {
    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    const result = await runMultiCallReview(patches, config, prMetadata, undefined, {
      maxTokens: 3000,
    });
    expect(result.findings.length).toBeGreaterThanOrEqual(1);
    expect(result.tokenCount).toBeGreaterThan(0);
  });

  it("deduplicates findings with same file+line+message", async () => {
    const patches = [makePatch("a.ts", 10)];
    const result = await runMultiCallReview(patches, config, prMetadata);
    expect(result.findings).toHaveLength(1);
  });

  it("merges summaries from multiple passes", async () => {
    const patches = [
      makePatch("big1.ts", 1000),
      makePatch("big2.ts", 1000),
      makePatch("big3.ts", 1000),
    ];
    const result = await runMultiCallReview(patches, config, prMetadata, undefined, {
      maxTokens: 3000,
    });
    expect(result.summary).toContain("passes");
  });

  it("merges ticket compliance and keeps the strongest status", async () => {
    runReviewMock
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-1"),
        summary: "First chunk",
        ticketCompliance: [
          {
            ticketId: "AUTH-42",
            requirement: "Protected routes validate JWT",
            status: "unclear",
            evidence: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-2"),
        summary: "Second chunk",
        ticketCompliance: [
          {
            ticketId: "AUTH-42",
            requirement: "Protected routes validate JWT",
            status: "addressed",
            evidence: "auth-middleware.ts verifies JWT on protected endpoints",
          },
        ],
      });

    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    const result = await runMultiCallReview(patches, config, prMetadata, tickets, {
      maxTokens: 3000,
    });

    expect(result.ticketCompliance).toEqual([
      {
        ticketId: "AUTH-42",
        requirement: "Protected routes validate JWT",
        status: "addressed",
        evidence: "auth-middleware.ts verifies JWT on protected endpoints",
      },
    ]);
  });

  it("merges evidence when duplicate compliance items have the same priority", async () => {
    runReviewMock
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-1"),
        ticketCompliance: [
          {
            ticketId: "AUTH-42",
            requirement: "Protected routes validate JWT",
            status: "partially_addressed",
            evidence: "middleware.ts validates most protected routes",
          },
        ],
      })
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-2"),
        ticketCompliance: [
          {
            ticketId: "auth-42",
            requirement: "protected routes validate jwt",
            status: "partially_addressed",
            evidence: "admin.ts still has one bypass path",
          },
        ],
      });

    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    const result = await runMultiCallReview(patches, config, prMetadata, tickets, {
      maxTokens: 3000,
    });

    expect(result.ticketCompliance).toEqual([
      {
        ticketId: "AUTH-42",
        requirement: "Protected routes validate JWT",
        status: "partially_addressed",
        evidence:
          "middleware.ts validates most protected routes | admin.ts still has one bypass path",
      },
    ]);
  });

  it("preserves previously accumulated evidence when a later chunk upgrades the status", async () => {
    runReviewMock
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-1"),
        ticketCompliance: [
          {
            ticketId: "AUTH-42",
            requirement: "Protected routes validate JWT",
            status: "unclear",
            evidence: "middleware.ts is added",
          },
        ],
      })
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-2"),
        ticketCompliance: [
          {
            ticketId: "AUTH-42",
            requirement: "Protected routes validate JWT",
            status: "unclear",
            evidence: "route-guard.ts is wired into most routes",
          },
        ],
      })
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-3"),
        ticketCompliance: [
          {
            ticketId: "AUTH-42",
            requirement: "Protected routes validate JWT",
            status: "addressed",
            evidence: "admin-routes.ts now uses the shared auth guard",
          },
        ],
      });

    const patches = [
      makePatch("big1.ts", 1000),
      makePatch("big2.ts", 1000),
      makePatch("big3.ts", 1000),
    ];
    const result = await runMultiCallReview(patches, config, prMetadata, tickets, {
      maxTokens: 3000,
    });

    expect(result.ticketCompliance).toEqual([
      {
        ticketId: "AUTH-42",
        requirement: "Protected routes validate JWT",
        status: "addressed",
        evidence:
          "middleware.ts is added | route-guard.ts is wired into most routes | admin-routes.ts now uses the shared auth guard",
      },
    ]);
  });

  it("merges and deduplicates missing tests across chunks", async () => {
    runReviewMock
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-1"),
        missingTests: [
          { file: "src/auth.ts", description: "edge case: empty token string" },
          { file: "src/db.ts", description: "error path: connection refused" },
        ],
      })
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-2"),
        missingTests: [
          { file: "src/auth.ts", description: "edge case: empty token string" },
          { file: "src/auth.ts", description: "boundary: token with 0 expiry" },
        ],
      });

    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    const result = await runMultiCallReview(patches, config, prMetadata, undefined, {
      maxTokens: 3000,
    });

    expect(result.missingTests).toHaveLength(3);
    expect(result.missingTests).toEqual([
      { file: "src/auth.ts", description: "edge case: empty token string" },
      { file: "src/db.ts", description: "error path: connection refused" },
      { file: "src/auth.ts", description: "boundary: token with 0 expiry" },
    ]);
  });

  it("deduplicates missing tests case-insensitively", async () => {
    runReviewMock
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-1"),
        missingTests: [{ file: "src/Auth.ts", description: "Edge case: empty token" }],
      })
      .mockResolvedValueOnce({
        ...makeMockReview("chunk-2"),
        missingTests: [{ file: "src/auth.ts", description: "edge case: empty token" }],
      });

    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    const result = await runMultiCallReview(patches, config, prMetadata, undefined, {
      maxTokens: 3000,
    });

    expect(result.missingTests).toHaveLength(1);
  });

  it("returns empty missing tests when no chunks produce them", async () => {
    const patches = [makePatch("small.ts", 10)];
    const result = await runMultiCallReview(patches, config, prMetadata);
    expect(result.missingTests).toEqual([]);
  });

  it("handles empty patches", async () => {
    runReviewMock.mockResolvedValueOnce({
      summary: "Nothing to review",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: [],
      modelUsed: "test",
      tokenCount: 0,
    });
    const result = await runMultiCallReview([], config, prMetadata);
    expect(result.findings).toHaveLength(0);
  });

  it("routes through consensus when consensusPasses > 1", async () => {
    const consensusConfig: ReviewConfig = { ...config, consensusPasses: 3 };
    const patches = [makePatch("src/auth/handler.ts", 10)];
    const result = await runMultiCallReview(patches, consensusConfig, prMetadata);
    expect(result.consensusMetadata).toMatchObject({ passes: 3, threshold: 2 });
    expect(result.findings.length).toBeGreaterThanOrEqual(1);
  });

  it("passes otherPrFiles to each chunk in multi-call review", async () => {
    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    await runMultiCallReview(patches, config, prMetadata, undefined, {
      maxTokens: 3000,
    });

    expect(runReviewMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of runReviewMock.mock.calls) {
      const opts = call[4];
      expect(opts?.otherPrFiles).toBeDefined();
      expect(opts!.otherPrFiles!.length).toBeGreaterThan(0);
    }

    // first chunk sees big1.ts, so otherPrFiles should contain big2.ts
    const firstCallOpts = runReviewMock.mock.calls[0][4];
    const secondCallOpts = runReviewMock.mock.calls[1][4];
    expect(firstCallOpts?.otherPrFiles).toContain("big2.ts");
    expect(secondCallOpts?.otherPrFiles).toContain("big1.ts");
  });

  it("shares one toolCache across every chunk of a multi-call review", async () => {
    const provider = { searchCode: vi.fn(), getFileContent: vi.fn() } as any;
    const patches = [makePatch("big1.ts", 1000), makePatch("big2.ts", 1000)];
    await runMultiCallReview(patches, config, prMetadata, undefined, {
      maxTokens: 3000,
      provider,
    });

    expect(runReviewMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const caches = runReviewMock.mock.calls.map((call) => call[4]?.toolCache);
    expect(caches[0]).toBeDefined();
    for (const cache of caches) expect(cache).toBe(caches[0]);
  });

  it("creates a fresh toolCache per review, not per process", async () => {
    const provider = { searchCode: vi.fn(), getFileContent: vi.fn() } as any;
    const patches = [makePatch("small.ts", 10)];
    await runMultiCallReview(patches, config, prMetadata, undefined, { provider });
    await runMultiCallReview(patches, config, prMetadata, undefined, { provider });

    expect(runReviewMock.mock.calls[0][4]?.toolCache).not.toBe(
      runReviewMock.mock.calls[1][4]?.toolCache,
    );
  });

  it("builds the shared toolCache from the checkout when one is passed, even next to a provider", async () => {
    const provider = { searchCode: vi.fn(), getFileContent: vi.fn() } as any;
    const checkout = { approximate: true, grep: vi.fn(), readFile: vi.fn() } as any;
    await runMultiCallReview([makePatch("small.ts", 10)], config, prMetadata, undefined, {
      provider,
      checkout,
    });

    const cache = runReviewMock.mock.calls[0][4]?.toolCache;
    expect(cache?.scope).toBe("pr-head");
    expect(cache?.approximate).toBe(true);
  });

  it("does not create a toolCache without a provider", async () => {
    await runMultiCallReview([makePatch("small.ts", 10)], config, prMetadata);

    expect(runReviewMock.mock.calls[0][4]?.toolCache).toBeUndefined();
  });

  it("does not pass otherPrFiles in single-call mode", async () => {
    const patches = [makePatch("small.ts", 10)];
    await runMultiCallReview(patches, config, prMetadata);

    expect(runReviewMock).toHaveBeenCalledTimes(1);
    const opts = runReviewMock.mock.calls[0][4];
    expect(opts?.otherPrFiles).toBeUndefined();
  });

  it("filters observations that target files changed in the PR", async () => {
    runReviewMock.mockResolvedValueOnce({
      ...makeMockReview("chunk"),
      observations: [
        {
          file: "big1.ts",
          line: 10,
          severity: "warning" as const,
          category: "bugs" as const,
          message: "stale reference found via searchCode",
        },
        {
          file: "unrelated-lib.ts",
          line: 5,
          severity: "suggestion" as const,
          category: "style" as const,
          message: "genuine observation about unchanged code",
        },
      ],
    });

    const patches = [makePatch("big1.ts", 10)];
    const result = await runMultiCallReview(patches, config, prMetadata);

    expect(result.observations).toHaveLength(1);
    expect(result.observations[0].file).toBe("unrelated-lib.ts");
  });
});

describe("filterObservationsForPrFiles", () => {
  function makeObservation(file: string): Observation {
    return {
      file,
      line: 1,
      severity: "warning",
      category: "bugs",
      message: `observation in ${file}`,
    };
  }

  it("removes observations whose file is in the PR", () => {
    const observations = [makeObservation("src/a.ts"), makeObservation("src/b.ts")];
    const prFiles = new Set(["src/a.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toEqual([makeObservation("src/b.ts")]);
  });

  it("keeps all observations when none match PR files", () => {
    const observations = [makeObservation("lib/x.ts"), makeObservation("lib/y.ts")];
    const prFiles = new Set(["src/a.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(2);
  });

  it("removes all observations when all match PR files", () => {
    const observations = [makeObservation("src/a.ts"), makeObservation("src/b.ts")];
    const prFiles = new Set(["src/a.ts", "src/b.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(0);
  });

  it("returns empty array for empty observations", () => {
    const filtered = filterObservationsForPrFiles([], new Set(["src/a.ts"]));
    expect(filtered).toHaveLength(0);
  });

  it("requires exact path match (no partial matching)", () => {
    const observations = [makeObservation("src/auth.ts")];
    const prFiles = new Set(["src/auth.test.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(1);
  });

  it("matches observation with leading ./ against PR file without it", () => {
    const observations = [makeObservation("./src/a.ts")];
    const prFiles = new Set(["src/a.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(0);
  });

  it("matches observation with trailing line number against PR file", () => {
    const observations = [makeObservation("src/a.ts:42")];
    const prFiles = new Set(["src/a.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(0);
  });

  it("matches observation with trailing line:col against PR file", () => {
    const observations = [makeObservation("src/a.ts:42:10")];
    const prFiles = new Set(["src/a.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(0);
  });

  it("matches observation with backslash separators against PR file", () => {
    const observations = [makeObservation("src\\utils\\a.ts")];
    const prFiles = new Set(["src/utils/a.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(0);
  });

  it("handles mixed normalization between observation and PR files", () => {
    const observations = [makeObservation("./src\\config.ts:15")];
    const prFiles = new Set(["src/config.ts"]);
    const filtered = filterObservationsForPrFiles(observations, prFiles);
    expect(filtered).toHaveLength(0);
  });
});

describe("mergeResults", () => {
  it("carries arbitration candidates from every chunk and removes duplicates", () => {
    const candidate = (file: string) => ({
      file,
      line: 1,
      endLine: null,
      severity: "warning" as const,
      category: "bugs" as const,
      message: `issue in ${file}`,
      suggestedFix: "",
      voteCount: 1,
    });
    const merged = mergeResults(
      [
        { ...makeMockReview("a"), arbitrationCandidates: [candidate("a.ts")] },
        { ...makeMockReview("b"), arbitrationCandidates: [candidate("b.ts"), candidate("a.ts")] },
        makeMockReview("c"),
      ],
      "test-model",
    );

    expect(merged.arbitrationCandidates?.map((f) => f.file)).toEqual(["a.ts", "b.ts"]);
  });

  it("merges chunk risk answers and evaluates the repo rules on the result", () => {
    const risk = (over: Partial<NonNullable<ReviewResult["riskAssessment"]>>) => ({
      justification: "j",
      reasons: [],
      scope: "one_user" as const,
      detectability: "immediate" as const,
      reversibility: "redeploy" as const,
      level: "low" as const,
      ...over,
    });
    const chunks = [
      { ...makeMockReview("a"), riskAssessment: risk({ scope: "everyone", level: "high" }) },
      { ...makeMockReview("b"), riskAssessment: risk({ reasons: ["infra"] }) },
    ];

    expect(mergeResults(chunks, "test-model").riskAssessment?.level).toBe("high");
    const merged = mergeResults(chunks, "test-model", [
      { level: "high", anyReason: ["authz"] },
      { level: "medium" },
    ]);
    expect(merged.riskAssessment).toMatchObject({
      scope: "everyone",
      reasons: ["infra"],
      level: "medium",
    });
  });

  it("omits arbitration candidates when no chunk has any", () => {
    const merged = mergeResults([makeMockReview("a")], "test-model");
    expect(merged).not.toHaveProperty("arbitrationCandidates");
  });

  it("preserves elevated recommendation from consensus pass when merging with skim results", () => {
    const skimResult: ReviewResult = {
      summary: "Skim pass looks fine",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 100,
    };

    const deepResult: ReviewResult = {
      summary: "Deep pass found an issue described in prose",
      recommendation: "address_before_merge",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["b.ts"],
      modelUsed: "test-model",
      tokenCount: 500,
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 0,
        recommendationElevated: true,
        passRecommendations: [
          "address_before_merge",
          "address_before_merge",
          "address_before_merge",
        ],
        failedPasses: 0,
      },
    };

    const merged = mergeResults([skimResult, deepResult], "test-model");
    expect(merged.recommendation).toBe("address_before_merge");
    expect(merged.consensusMetadata?.recommendationElevated).toBe(true);
  });

  it("does not elevate when no consensus pass has recommendationElevated", () => {
    const result1: ReviewResult = {
      summary: "Pass 1",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 100,
    };

    const result2: ReviewResult = {
      summary: "Pass 2",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["b.ts"],
      modelUsed: "test-model",
      tokenCount: 100,
    };

    const merged = mergeResults([result1, result2], "test-model");
    expect(merged.recommendation).toBe("looks_good");
  });

  it("carries droppedFindings from each input result through into the merged result", () => {
    const skimResult: ReviewResult = {
      summary: "skim",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
    };

    const deepResult: ReviewResult = {
      summary: "deep elevated",
      recommendation: "address_before_merge",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["b.ts"],
      modelUsed: "test-model",
      tokenCount: 50,
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 0,
        recommendationElevated: true,
        passRecommendations: [
          "address_before_merge",
          "address_before_merge",
          "address_before_merge",
        ],
        failedPasses: 0,
      },
      droppedFindings: [
        { file: "b.ts", line: 10, severity: "warning", message: "fallback bug", voteCount: 1 },
        {
          file: "c.ts",
          line: 20,
          severity: "warning",
          message: "dao delete helper safety",
          voteCount: 1,
        },
      ],
    };

    const merged = mergeResults([skimResult, deepResult], "test-model");

    expect(merged.droppedFindings).toBeDefined();
    expect(merged.droppedFindings).toHaveLength(2);
    expect(merged.droppedFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "b.ts", line: 10, message: "fallback bug" }),
        expect.objectContaining({ file: "c.ts", line: 20, message: "dao delete helper safety" }),
      ]),
    );
  });

  it("merges droppedFindings across multiple results and deduplicates by file:line:message", () => {
    const r1: ReviewResult = {
      summary: "r1",
      recommendation: "address_before_merge",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
      droppedFindings: [
        { file: "a.ts", line: 5, severity: "warning", message: "shared finding", voteCount: 1 },
        { file: "a.ts", line: 8, severity: "warning", message: "r1 only", voteCount: 1 },
      ],
    };

    const r2: ReviewResult = {
      summary: "r2",
      recommendation: "address_before_merge",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
      droppedFindings: [
        { file: "a.ts", line: 5, severity: "warning", message: "shared finding", voteCount: 1 },
        { file: "a.ts", line: 12, severity: "critical", message: "r2 only", voteCount: 1 },
      ],
    };

    const merged = mergeResults([r1, r2], "test-model");

    expect(merged.droppedFindings).toHaveLength(3);
    const messages = (merged.droppedFindings ?? []).map((d) => d.message).sort();
    expect(messages).toEqual(["r1 only", "r2 only", "shared finding"]);
  });

  it("omits droppedFindings when no input result has any", () => {
    const r1: ReviewResult = {
      summary: "r1",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
    };

    const merged = mergeResults([r1, r1], "test-model");
    expect(merged.droppedFindings).toBeUndefined();
  });

  it("does not let an elevated-but-findings-empty chunk override another chunk's critical finding", () => {
    const elevatedResult: ReviewResult = {
      summary: "elevated chunk",
      recommendation: "address_before_merge",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 0,
        recommendationElevated: true,
        passRecommendations: ["address_before_merge", "address_before_merge", "looks_good"],
        failedPasses: 0,
      },
    };

    const criticalResult: ReviewResult = {
      summary: "critical chunk",
      recommendation: "critical_issues",
      findings: [
        {
          file: "b.ts",
          line: 1,
          endLine: 1,
          severity: "critical",
          category: "bugs",
          message: "real bug",
          suggestedFix: null,
        },
      ],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["b.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
    };

    const merged = mergeResults([elevatedResult, criticalResult], "test-model");
    expect(merged.recommendation).toBe("critical_issues");
  });

  it("consults every chunk's elevated recommendation, not just the first with consensusMetadata", () => {
    const firstMetadataChunk: ReviewResult = {
      summary: "first chunk, not elevated",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 1,
        recommendationElevated: false,
        passRecommendations: ["looks_good", "looks_good", "looks_good"],
        failedPasses: 0,
      },
    };

    const secondElevatedChunk: ReviewResult = {
      summary: "second chunk, elevated",
      recommendation: "address_before_merge",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["b.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
      consensusMetadata: {
        passes: 3,
        threshold: 2,
        effectiveThreshold: 2,
        degraded: false,
        agreementRate: 0,
        recommendationElevated: true,
        passRecommendations: ["address_before_merge", "address_before_merge", "looks_good"],
        failedPasses: 0,
      },
    };

    const merged = mergeResults([firstMetadataChunk, secondElevatedChunk], "test-model");
    expect(merged.recommendation).toBe("address_before_merge");
  });

  it("derives looks_good for a single chunk whose only finding is a suggestion", () => {
    const suggestionOnly: ReviewResult = {
      summary: "style nit",
      recommendation: "address_before_merge",
      findings: [
        {
          file: "a.ts",
          line: 1,
          endLine: 1,
          severity: "suggestion",
          category: "style",
          message: "consider renaming this variable",
          suggestedFix: null,
        },
      ],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: ["a.ts"],
      modelUsed: "test-model",
      tokenCount: 10,
    };

    const merged = mergeResults([suggestionOnly], "test-model");
    expect(merged.recommendation).toBe("looks_good");
  });
});

describe("runCascadeReview", () => {
  beforeEach(() => {
    runReviewMock.mockReset();
    runReviewMock.mockImplementation(async (_config, diff) => makeMockReview(diff));
  });

  it("passes skim file paths as otherPrFiles to the deep-review tier", async () => {
    const skimPatches = [makePatch("tests/test_auth.py", 20)];
    const deepPatches = [makePatch("src/auth.ts", 20)];

    await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);

    // find the deep-review call (tier !== "skim")
    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls.length).toBeGreaterThanOrEqual(1);

    const deepOpts = deepCalls[0][4];
    expect(deepOpts?.otherPrFiles).toContain("tests/test_auth.py");
  });

  it("shares one toolCache between the skim and deep-review tiers", async () => {
    const provider = { searchCode: vi.fn(), getFileContent: vi.fn() } as any;

    await runCascadeReview(
      [makePatch("tests/test_auth.py", 20)],
      [makePatch("src/auth.ts", 20)],
      config,
      prMetadata,
      undefined,
      { provider },
    );

    const caches = runReviewMock.mock.calls.map((call) => call[4]?.toolCache);
    expect(caches.length).toBeGreaterThanOrEqual(2);
    expect(caches[0]).toBeDefined();
    for (const cache of caches) expect(cache).toBe(caches[0]);
  });

  it("does not inject skim paths when there are no skim files", async () => {
    const deepPatches = [makePatch("src/auth.ts", 20)];

    await runCascadeReview([], deepPatches, config, prMetadata, undefined);

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls.length).toBeGreaterThanOrEqual(1);

    const deepOpts = deepCalls[0][4];
    expect(deepOpts?.otherPrFiles).toBeUndefined();
  });

  it("injects graph-ranked context into deep-review tier when enabled", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const files = new Map([
      [
        "src/auth.ts",
        'import { validateToken } from "./token";\nexport function auth() { return validateToken("x"); }',
      ],
      ["src/token.ts", "export function validateToken(token: string) { return token.length > 0; }"],
    ]);
    const provider = {
      getFileContent: async (path: string) => files.get(path) ?? null,
    } as unknown as GitProvider;

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      provider,
      sourceRef: "feature/auth",
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toContain("## Graph-ranked Context");
    expect(deepCalls[0][4]?.rankedContext).toContain("src/token.ts");
  });

  it("reads graph-ranked context from the checkout, without a sourceRef or provider", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const files = new Map([
      ["src/auth.ts", 'import { validateToken } from "./token";\nexport const a = validateToken;'],
      ["src/token.ts", "export function validateToken(token: string) { return token; }"],
    ]);
    const readFile = vi.fn(async (path: string) => files.get(path) ?? null);

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      checkout: { approximate: false, grep: vi.fn(), readFile } as any,
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toContain("src/token.ts");
    expect(readFile).toHaveBeenCalledWith("src/token.ts");
  });

  it("reads graph-ranked context through a provided tool cache so its reads are shared", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const files = new Map([
      ["src/auth.ts", 'import { validateToken } from "./token";\nexport const a = validateToken;'],
      ["src/token.ts", "export function validateToken(token: string) { return token; }"],
    ]);
    const getFileContent = vi.fn(async (path: string) => files.get(path) ?? null);
    const provider = { searchCode: vi.fn(), getFileContent } as unknown as GitProvider;
    const toolCache = new ToolCache(providerCodeSource(provider, "abc123", "commit"));
    await toolCache.getFileContent("src/token.ts");

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      provider,
      sourceRef: "abc123",
      sourceRefKind: "commit",
      toolCache,
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toContain("src/token.ts");
    expect(deepCalls[0][4]?.toolCache).toBe(toolCache);
    expect(getFileContent.mock.calls.filter(([path]) => path === "src/token.ts")).toHaveLength(1);
    for (const call of getFileContent.mock.calls)
      expect(call).toEqual([call[0], "abc123", "commit"]);
  });

  it("reads graph-ranked context from a provided checkout-backed cache alone", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const files = new Map([
      ["src/auth.ts", 'import { validateToken } from "./token";\nexport const a = validateToken;'],
      ["src/token.ts", "export function validateToken(token: string) { return token; }"],
    ]);
    const readFile = vi.fn(async (path: string) => files.get(path) ?? null);
    const exactCheckout = { approximate: false, grep: vi.fn(), readFile } as any;
    const toolCache = new ToolCache(checkoutCodeSource(exactCheckout));

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      toolCache,
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toContain("src/token.ts");
    expect(deepCalls[0][4]?.checkout).toBeUndefined();
    expect(readFile).toHaveBeenCalledWith("src/token.ts");
  });

  it("reads graph-ranked context from an explicitly pinned remote cache without a sourceRef", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const files = new Map([
      ["src/auth.ts", 'import { validateToken } from "./token";\nexport const a = validateToken;'],
      ["src/token.ts", "export function validateToken(token: string) { return token; }"],
    ]);
    const getFileContent = vi.fn(async (path: string) => files.get(path) ?? null);
    const provider = { searchCode: vi.fn(), getFileContent } as unknown as GitProvider;
    const toolCache = new ToolCache(providerCodeSource(provider, "abc123", "commit"));

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      toolCache,
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toContain("src/token.ts");
    expect(getFileContent).toHaveBeenCalledWith("src/token.ts", "abc123", "commit");
  });

  it("skips graph-ranked context for an explicit unpinned HEAD cache without a sourceRef", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const getFileContent = vi.fn(async () => "export const x = 1;");
    const provider = { searchCode: vi.fn(), getFileContent } as unknown as GitProvider;
    const toolCache = new ToolCache(providerCodeSource(provider, "HEAD"));

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      toolCache,
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toBeUndefined();
    expect(getFileContent).not.toHaveBeenCalled();
  });

  it("keeps a commit-pinned graph-ranked read for direct callers without a cache", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const getFileContent = vi.fn(async () => null);
    const provider = { getFileContent } as unknown as GitProvider;

    await runMultiCallReview([makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      provider,
      sourceRef: "abc123",
      sourceRefKind: "commit",
    });

    expect(getFileContent).toHaveBeenCalledWith(expect.any(String), "abc123", "commit");
  });

  it("skips graph-ranked context without a checkout or source ref, even with a cache", async () => {
    process.env.RUSTY_GRAPH_CONTEXT = "true";
    const getFileContent = vi.fn(async () => "export const x = 1;");
    const provider = { searchCode: vi.fn(), getFileContent } as unknown as GitProvider;

    await runCascadeReview([], [makePatch("src/auth.ts", 20)], config, prMetadata, undefined, {
      provider,
    });

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(deepCalls[0][4]?.rankedContext).toBeUndefined();
    expect(getFileContent).not.toHaveBeenCalled();
  });

  function makeFinding(file: string): OpenGrepFinding {
    return {
      ruleId: "python.sqlalchemy.security.text-sql-injection",
      file,
      startLine: 10,
      endLine: 10,
      message: "Potential SQL injection",
      severity: "error",
    };
  }

  it("does not leak skim-file opengrep findings into the deep-review tier (single-group)", async () => {
    const skimPatches = [makePatch("tests/test_auth.py", 20)];
    const deepPatches = [makePatch("src/datasource_service.py", 20)];
    const findings = [makeFinding("tests/test_auth.py")];

    await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined, {
      openGrepFindings: findings,
    });

    const skimCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier === "skim");
    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    expect(skimCalls.length).toBeGreaterThanOrEqual(1);
    expect(deepCalls.length).toBeGreaterThanOrEqual(1);

    expect(skimCalls[0][4]?.openGrepFindings).toHaveLength(1);
    expect(skimCalls[0][4]?.openGrepFindings?.[0].file).toBe("tests/test_auth.py");
    expect(deepCalls[0][4]?.openGrepFindings).toBeUndefined();
  });

  it("does not leak deep-file opengrep findings into the skim tier (single-group)", async () => {
    const skimPatches = [makePatch("tests/test_auth.py", 20)];
    const deepPatches = [makePatch("src/datasource_service.py", 20)];
    const findings = [makeFinding("src/datasource_service.py")];

    await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined, {
      openGrepFindings: findings,
    });

    const skimCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier === "skim");
    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");

    expect(skimCalls[0][4]?.openGrepFindings).toBeUndefined();
    expect(deepCalls[0][4]?.openGrepFindings).toHaveLength(1);
    expect(deepCalls[0][4]?.openGrepFindings?.[0].file).toBe("src/datasource_service.py");
  });

  it("routes opengrep findings to both tiers when each has a matching file", async () => {
    const skimPatches = [makePatch("tests/test_auth.py", 20)];
    const deepPatches = [makePatch("src/datasource_service.py", 20)];
    const findings = [makeFinding("tests/test_auth.py"), makeFinding("src/datasource_service.py")];

    await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined, {
      openGrepFindings: findings,
    });

    const skimCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier === "skim");
    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");

    expect(skimCalls[0][4]?.openGrepFindings).toHaveLength(1);
    expect(skimCalls[0][4]?.openGrepFindings?.[0].file).toBe("tests/test_auth.py");
    expect(deepCalls[0][4]?.openGrepFindings).toHaveLength(1);
    expect(deepCalls[0][4]?.openGrepFindings?.[0].file).toBe("src/datasource_service.py");
  });

  it("drops findings whose file is in neither tier", async () => {
    const skimPatches = [makePatch("tests/test_auth.py", 20)];
    const deepPatches = [makePatch("src/auth.py", 20)];
    const findings = [makeFinding("src/not-in-pr.py")];

    await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined, {
      openGrepFindings: findings,
    });

    for (const call of runReviewMock.mock.calls) {
      expect(call[4]?.openGrepFindings).toBeUndefined();
    }
  });

  it("routes the skim tier through RUSTY_REVIEW_MODELS[0] / RUSTY_REVIEW_TEMPERATURES[0]", async () => {
    process.env.RUSTY_REVIEW_MODELS = "anthropic/skim-model,requesty/moonshot/kimi-k2.5";
    process.env.RUSTY_REVIEW_TEMPERATURES = "0.2,1";
    process.env.RUSTY_LLM_MODEL = "requesty/moonshot/kimi-k2.5";
    process.env.RUSTY_REVIEW_TEMPERATURE = "0.2";

    try {
      await runCascadeReview(
        [makePatch("tests/test_auth.py", 20)],
        [],
        config,
        prMetadata,
        undefined,
      );

      const skimCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier === "skim");
      expect(skimCalls.length).toBeGreaterThanOrEqual(1);
      const skimOpts = skimCalls[0][4];
      expect(skimOpts?.modelConfig).toEqual({ type: "router", model: "anthropic/skim-model" });
      expect(skimOpts?.modelSettings).toEqual({ temperature: 0.2 });
    } finally {
      delete process.env.RUSTY_REVIEW_MODELS;
      delete process.env.RUSTY_REVIEW_TEMPERATURES;
      delete process.env.RUSTY_LLM_MODEL;
      delete process.env.RUSTY_REVIEW_TEMPERATURE;
    }
  });
});

describe("runCascadeReview tier failure tolerance", () => {
  const skimPatches = [makePatch("tests/test_auth.py", 20)];
  const deepPatches = [makePatch("src/auth.ts", 20)];

  beforeEach(() => {
    runReviewMock.mockReset();
  });

  it("promotes the skim files into the deep tier when the skim model is dead", async () => {
    const deepDiffs: string[] = [];
    runReviewMock.mockImplementation(async (_config, diff, _prMeta, _tickets, opts) => {
      if (opts?.tier === "skim") throw new Error("provider returned an empty completion");
      deepDiffs.push(diff);
      return makeMockReview(diff);
    });

    const result = await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);

    // the skim file was actually reviewed, by the deep tier
    expect(deepDiffs.join("\n")).toContain("tests/test_auth.py");
    expect(result.findings.length).toBeGreaterThan(0);
    // nothing went unreviewed, so nothing to disclose
    expect(result.summary).not.toContain("not reviewed");
  });

  it("does not also list promoted files as out-of-scope context for the deep tier", async () => {
    runReviewMock.mockImplementation(async (_config, diff, _prMeta, _tickets, opts) => {
      if (opts?.tier === "skim") throw new Error("provider returned an empty completion");
      return makeMockReview(diff);
    });

    await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);

    const deepCalls = runReviewMock.mock.calls.filter((call) => call[4]?.tier !== "skim");
    for (const call of deepCalls) {
      expect(call[4]?.otherPrFiles ?? []).not.toContain("tests/test_auth.py");
    }
  });

  it("still returns a review when the deep tier is the one that died", async () => {
    runReviewMock.mockImplementation(async (_config, diff, _prMeta, _tickets, opts) => {
      if (opts?.tier !== "skim") throw new Error("provider returned an empty completion");
      return makeMockReview(diff);
    });

    const result = await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);

    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.summary).toContain("deep-review pass failed");
    expect(result.summary).toContain("1 file(s)");
  });

  it("reviews promoted skim files even when the PR has no deep-review files", async () => {
    const deepDiffs: string[] = [];
    runReviewMock.mockImplementation(async (_config, diff, _prMeta, _tickets, opts) => {
      if (opts?.tier === "skim") throw new Error("provider returned an empty completion");
      deepDiffs.push(diff);
      return makeMockReview(diff);
    });

    const result = await runCascadeReview(skimPatches, [], config, prMetadata, undefined);

    expect(deepDiffs.join("\n")).toContain("tests/test_auth.py");
    expect(result.summary).not.toContain("not reviewed");
  });

  it("throws rather than reporting an all-clear when the promotion fails too", async () => {
    runReviewMock.mockRejectedValue(new Error("provider returned an empty completion"));

    await expect(
      runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined),
    ).rejects.toThrow("cascade review failed");
  });

  describe("with a review deadline", () => {
    function timeoutError() {
      const err = new Error("review pass exceeded its time budget");
      (err as Error & { id?: string }).id = "REVIEW_PASS_TIMEOUT";
      return err;
    }

    beforeEach(() => {
      vi.useFakeTimers();
      process.env.RUSTY_REVIEW_DEADLINE_MS = "1000";
    });

    afterEach(() => {
      vi.useRealTimers();
      delete process.env.RUSTY_REVIEW_DEADLINE_MS;
    });

    it("does not promote skim files when the skim tier ran out of time", async () => {
      const deepDiffs: string[] = [];
      // stands in for the real runReview, which enforces the budget itself
      runReviewMock.mockImplementation(async (_config, diff, _prMeta, _tickets, opts) => {
        if (opts?.tier === "skim") {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          throw timeoutError();
        }
        deepDiffs.push(diff);
        return makeMockReview(diff);
      });

      const pending = runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);
      await vi.advanceTimersByTimeAsync(1000);
      const result = await pending;

      expect(deepDiffs.join("\n")).not.toContain("tests/test_auth.py");
      expect(result.summary).toContain("not reviewed");
      expect(result.summary).toContain("1 file(s)");
    });

    it("still promotes skim files when the skim tier failed for another reason", async () => {
      const deepDiffs: string[] = [];
      runReviewMock.mockImplementation(async (_config, diff, _prMeta, _tickets, opts) => {
        if (opts?.tier === "skim") throw new Error("provider returned an empty completion");
        deepDiffs.push(diff);
        return makeMockReview(diff);
      });

      const result = await runCascadeReview(
        skimPatches,
        deepPatches,
        config,
        prMetadata,
        undefined,
      );

      expect(deepDiffs.join("\n")).toContain("tests/test_auth.py");
      expect(result.summary).not.toContain("not reviewed");
    });

    it("hands every pass the same deadline", async () => {
      runReviewMock.mockImplementation(async (_config, diff) => makeMockReview(diff));

      await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);

      const deadlines = runReviewMock.mock.calls.map((call) => call[4]?.deadlineAt);
      expect(deadlines.length).toBeGreaterThan(1);
      expect(new Set(deadlines).size).toBe(1);
      expect(deadlines[0]).toBe(Date.now() + 1000);
    });
  });

  it("does not annotate the summary when every tier succeeded", async () => {
    runReviewMock.mockImplementation(async (_config, diff) => makeMockReview(diff));

    const result = await runCascadeReview(skimPatches, deepPatches, config, prMetadata, undefined);

    expect(result.summary).not.toContain("review pass failed");
  });

  it("keeps the no-files-to-review response an all-clear when nothing actually failed", async () => {
    runReviewMock.mockImplementation(async (_config, diff) => makeMockReview(diff));

    const result = await runCascadeReview([], [], config, prMetadata, undefined);

    expect(result.recommendation).toBe("looks_good");
    expect(result.summary).toBe("No files required review after triage.");
  });
});

describe("mergeResults scope creep", () => {
  function makeScoped(overrides: Partial<ReviewResult>): ReviewResult {
    return {
      summary: "s",
      recommendation: "looks_good",
      findings: [],
      observations: [],
      ticketCompliance: [],
      missingTests: [],
      filesReviewed: [],
      modelUsed: "m",
      tokenCount: 1,
      ...overrides,
    };
  }

  it("concatenates entries across chunks and keeps the first description per file", async () => {
    const { mergeResults } = await import("../agent/multi-call.js");
    const merged = mergeResults(
      [
        makeScoped({
          scopeCreep: [
            { file: "src/a.ts", description: "first" },
            { file: "src/b.ts", description: "b" },
          ],
        }),
        makeScoped({ scopeCreep: [{ file: "SRC/A.ts", description: "duplicate by path" }] }),
        makeScoped({}),
      ],
      "m",
    );
    expect(merged.scopeCreep).toEqual([
      { file: "src/a.ts", description: "first" },
      { file: "src/b.ts", description: "b" },
    ]);
  });

  it("omits scopeCreep entirely when no chunk reported any", async () => {
    const { mergeResults } = await import("../agent/multi-call.js");
    const merged = mergeResults([makeScoped({}), makeScoped({ scopeCreep: [] })], "m");
    expect(merged).not.toHaveProperty("scopeCreep");
  });
});

describe("CodeGraph lifecycle", () => {
  const checkout = { approximate: false, grep: vi.fn(), readFile: vi.fn() } as any;
  let graph: { dispose: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    delete process.env.RUSTY_GRAPH_CONTEXT;
    runReviewMock.mockReset();
    runReviewMock.mockImplementation(async (_config, diff) => makeMockReview(diff));
    graph = { dispose: vi.fn(async () => undefined) };
    prepareCodeGraphMock.mockReset();
    prepareCodeGraphMock.mockResolvedValue(graph);
  });

  it("prepares one index for every chunk of a multi-call review and disposes it after", async () => {
    await runMultiCallReview(
      [makePatch("big1.ts", 30_000), makePatch("big2.ts", 30_000)],
      config,
      prMetadata,
      undefined,
      { checkout },
    );

    expect(runReviewMock.mock.calls.length).toBeGreaterThan(1);
    for (const call of runReviewMock.mock.calls) expect(call[4]?.codeGraph).toBe(graph);
    expect(prepareCodeGraphMock).toHaveBeenCalledTimes(1);
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });

  it("shares the index between the skim and deep-review tiers and disposes it after", async () => {
    await runCascadeReview(
      [makePatch("tests/a.test.ts", 20)],
      [makePatch("src/a.ts", 20)],
      config,
      prMetadata,
      undefined,
      { checkout },
    );

    for (const call of runReviewMock.mock.calls) expect(call[4]?.codeGraph).toBe(graph);
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });

  it("does not index a cascade that has no deep-review files", async () => {
    await runCascadeReview([makePatch("tests/a.test.ts", 20)], [], config, prMetadata, undefined, {
      checkout,
    });

    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
    expect(runReviewMock).toHaveBeenCalled();
    for (const call of runReviewMock.mock.calls) expect(call[4]?.codeGraph).toBeUndefined();
  });

  it("disposes the index when the review throws", async () => {
    runReviewMock.mockRejectedValue(new Error("boom"));

    await expect(
      runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata, undefined, { checkout }),
    ).rejects.toThrow();
    await expect(
      runCascadeReview([], [makePatch("a.ts", 10)], config, prMetadata, undefined, { checkout }),
    ).rejects.toThrow();
    expect(graph.dispose).toHaveBeenCalledTimes(2);
  });

  it("does not try to index without a local checkout", async () => {
    await runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata);

    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
    expect(runReviewMock.mock.calls[0][4]?.codeGraph).toBeUndefined();
  });

  it("borrows the owner's index without preparing or disposing one", async () => {
    const borrowed = { dispose: vi.fn(async () => undefined) } as any;
    const acquireGraph = vi.fn(async () => borrowed);

    await runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata, undefined, {
      checkout,
      acquireGraph,
    });
    await runCascadeReview([], [makePatch("b.ts", 10)], config, prMetadata, undefined, {
      checkout,
      acquireGraph,
    });

    expect(acquireGraph).toHaveBeenCalledTimes(2);
    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
    for (const call of runReviewMock.mock.calls) expect(call[4]?.codeGraph).toBe(borrowed);
    expect(borrowed.dispose).not.toHaveBeenCalled();
  });

  it("does not dispose a borrowed index when the review throws", async () => {
    const borrowed = { dispose: vi.fn(async () => undefined) } as any;
    runReviewMock.mockRejectedValue(new Error("boom"));

    await expect(
      runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata, undefined, {
        checkout,
        acquireGraph: async () => borrowed,
      }),
    ).rejects.toThrow("boom");

    expect(borrowed.dispose).not.toHaveBeenCalled();
  });

  it("prefers an injected index over the owner callback", async () => {
    const injected = { dispose: vi.fn(async () => undefined) } as any;
    const acquireGraph = vi.fn(async () => graph as any);

    await runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata, undefined, {
      checkout,
      codeGraph: injected,
      acquireGraph,
    });

    expect(acquireGraph).not.toHaveBeenCalled();
    expect(runReviewMock.mock.calls[0][4]?.codeGraph).toBe(injected);
    expect(injected.dispose).not.toHaveBeenCalled();
  });

  it("asks the owner for no index on a skim-only cascade", async () => {
    const acquireGraph = vi.fn(async () => graph as any);

    await runCascadeReview([makePatch("tests/a.test.ts", 20)], [], config, prMetadata, undefined, {
      checkout,
      acquireGraph,
    });

    expect(acquireGraph).not.toHaveBeenCalled();
    for (const call of runReviewMock.mock.calls) expect(call[4]?.codeGraph).toBeUndefined();
  });

  it("runs with the plain tools when the owner has no index", async () => {
    await runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata, undefined, {
      checkout,
      acquireGraph: async () => null,
    });

    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
    expect(runReviewMock.mock.calls[0][4]?.codeGraph).toBeUndefined();
  });

  it("runs with the plain tools when indexing is unavailable", async () => {
    prepareCodeGraphMock.mockResolvedValue(null);

    await runMultiCallReview([makePatch("a.ts", 10)], config, prMetadata, undefined, { checkout });

    expect(runReviewMock.mock.calls[0][4]?.codeGraph).toBeUndefined();
    expect(runReviewMock.mock.calls[0][4]?.toolCache?.scope).toBe("pr-head");
  });
});

describe("judge convention forwarding", () => {
  const RULES = "Always require explicit return types on exported functions.";

  function makeJudgeEval(count: number) {
    return {
      object: {
        evaluations: Array.from({ length: count }, (_, index) => ({
          index,
          confidence: 9,
          reasoning: "grounded in diff",
        })),
      },
      usage: { totalTokens: 40 },
    };
  }

  beforeEach(() => {
    vi.stubEnv("RUSTY_JUDGE_ENABLED", "true");
    generateStructuredMock.mockReset();
    runReviewMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("forwards config.conventionFile to both main judge and arbitration in runMultiCallReview", async () => {
    const agreed = {
      file: "a.ts",
      line: 1,
      endLine: 1,
      severity: "warning" as const,
      category: "bugs" as const,
      message: "agreed issue",
      suggestedFix: null,
    };
    const singleVote = {
      file: "a.ts",
      line: 2,
      endLine: 2,
      severity: "suggestion" as const,
      category: "style" as const,
      message: "missing explicit return type",
      suggestedFix: null,
    };
    runReviewMock.mockResolvedValueOnce({
      ...makeMockReview("+a"),
      findings: [agreed],
      arbitrationCandidates: [singleVote],
    });
    generateStructuredMock
      .mockResolvedValueOnce(makeJudgeEval(1))
      .mockResolvedValueOnce(makeJudgeEval(1));

    await runMultiCallReview(
      [makePatch("a.ts", 5)],
      { ...config, conventionFile: RULES },
      prMetadata,
    );

    expect(generateStructuredMock).toHaveBeenCalledTimes(2);
    expect((generateStructuredMock.mock.calls[0][0] as { system: string }).system).toContain(RULES);
    expect((generateStructuredMock.mock.calls[1][0] as { system: string }).system).toContain(RULES);
    expect((generateStructuredMock.mock.calls[1][0] as { system: string }).system).toContain(
      "fewer reviewers",
    );
  });

  it("omits repo conventions in runMultiCallReview judge calls when conventionFile is absent", async () => {
    runReviewMock.mockResolvedValueOnce(makeMockReview("+a"));
    generateStructuredMock.mockResolvedValueOnce(makeJudgeEval(1));

    await runMultiCallReview([makePatch("a.ts", 5)], config, prMetadata);

    expect(generateStructuredMock).toHaveBeenCalledTimes(1);
    expect((generateStructuredMock.mock.calls[0][0] as { system: string }).system).not.toContain(
      "Repository conventions",
    );
  });

  it("forwards config.conventionFile to both main judge and arbitration in runCascadeReview", async () => {
    const agreed = {
      file: "deep.ts",
      line: 1,
      endLine: 1,
      severity: "warning" as const,
      category: "bugs" as const,
      message: "agreed deep issue",
      suggestedFix: null,
    };
    const singleVote = {
      file: "deep.ts",
      line: 2,
      endLine: 2,
      severity: "suggestion" as const,
      category: "style" as const,
      message: "single-vote convention issue",
      suggestedFix: null,
    };
    runReviewMock.mockResolvedValueOnce({
      ...makeMockReview("+a"),
      findings: [agreed],
      arbitrationCandidates: [singleVote],
    });
    generateStructuredMock
      .mockResolvedValueOnce(makeJudgeEval(1))
      .mockResolvedValueOnce(makeJudgeEval(1));

    await runCascadeReview(
      [],
      [makePatch("deep.ts", 5)],
      { ...config, conventionFile: RULES },
      prMetadata,
      undefined,
    );

    expect(generateStructuredMock).toHaveBeenCalledTimes(2);
    expect((generateStructuredMock.mock.calls[0][0] as { system: string }).system).toContain(RULES);
    expect((generateStructuredMock.mock.calls[1][0] as { system: string }).system).toContain(RULES);
    expect((generateStructuredMock.mock.calls[1][0] as { system: string }).system).toContain(
      "fewer reviewers",
    );
  });
});
