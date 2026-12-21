import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FilePatch, Finding, GitProvider, PRMetadata, ReviewResult } from "../types.js";
import { gitEnv } from "../repo/git-env.js";
import { generateProse } from "../agent/generate.js";
import type * as TriageModule from "../triage/triage.js";
import type * as OpenGrepModule from "../opengrep/runner.js";
import type * as TitleModule from "../title/generate.js";
import type * as DescriptionModule from "../description/generate.js";
import type * as CodeGraphModule from "../repo/codegraph.js";
import type * as BudgetModule from "../description/budget.js";
import type * as ModelModule from "../agent/model.js";

const mocks = vi.hoisted(() => ({
  runCascadeReview: vi.fn(),
  runMultiCallReview: vi.fn(),
  runTriage: vi.fn(),
  isCascadeEnabled: vi.fn(),
  runOpenGrep: vi.fn(),
  generateConventionalTitle: vi.fn(),
  generatePRDescription: vi.fn(),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
  applyDesignPass: vi.fn(),
  prepareCodeGraph: vi.fn(),
  resolveDescriptionBudget: vi.fn(),
  resolveModel: vi.fn(),
}));

vi.mock("../agent/model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ModelModule>();
  mocks.resolveModel.mockImplementation(actual.resolveModel);
  return { ...actual, resolveModel: mocks.resolveModel };
});

vi.mock("../description/budget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BudgetModule>();
  mocks.resolveDescriptionBudget.mockImplementation(actual.resolveDescriptionBudget);
  return { ...actual, resolveDescriptionBudget: mocks.resolveDescriptionBudget };
});

vi.mock("../repo/codegraph.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CodeGraphModule>()),
  prepareCodeGraph: mocks.prepareCodeGraph,
}));

vi.mock("../agent/multi-call.js", () => ({
  runCascadeReview: mocks.runCascadeReview,
  runMultiCallReview: mocks.runMultiCallReview,
}));
vi.mock("../agent/design-pass.js", () => ({
  applyDesignPass: mocks.applyDesignPass,
  isDesignPassEnabled: () => process.env.RUSTY_DESIGN_PASS === "true",
}));
vi.mock("../triage/triage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof TriageModule>()),
  runTriage: mocks.runTriage,
  isCascadeEnabled: mocks.isCascadeEnabled,
}));
vi.mock("../opengrep/runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OpenGrepModule>()),
  runOpenGrep: mocks.runOpenGrep,
}));
vi.mock("../title/generate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof TitleModule>()),
  generateConventionalTitle: mocks.generateConventionalTitle,
}));
vi.mock("../description/generate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof DescriptionModule>()),
  generatePRDescription: mocks.generatePRDescription,
}));
vi.mock("../logger.js", () => {
  const log = { info: mocks.logInfo, warn: mocks.logWarn, debug: vi.fn(), error: vi.fn() };
  return { logger: { ...log, child: () => log }, flushLogger: vi.fn() };
});

const { runPrReview, headShaIncremental, runTriagedReview } = await import("../review-pipeline.js");
const { stampDescription, classifyDescription } = await import("../description/ownership.js");
const { getActiveRequestBudget } = await import("../agent/request-budget.js");
const { markDiffIncomplete } = await import("../description/generate.js");

const HEAD = "0123456789abcdef0123456789abcdef01234567";
// the revision an earlier review and description covered
const OLD = "fedcba9876543210fedcba9876543210fedcba98";

/** a v2 body as an earlier run would have posted it */
function generatedBody(
  body: string,
  stamp: { revision: string; headSha: string } = { revision: OLD, headSha: OLD },
  partial = false,
): string {
  return stampDescription(stamp, partial, body);
}

const METADATA: PRMetadata = {
  id: "7",
  title: "feat: add stuff",
  description: "body",
  author: "dev",
  sourceBranch: "feature/x",
  targetBranch: "main",
  url: "https://example.test/pr/7",
  headSha: HEAD,
};

const PATCH: FilePatch = {
  path: "src/index.ts",
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, content: "+added\n context" }],
  additions: 1,
  deletions: 0,
  isBinary: false,
};

// four files in one directory: the standard description budget of 6 rounds and 60s
const STANDARD_PATCHES: FilePatch[] = ["a", "b", "c", "d"].map((name) => ({
  ...PATCH,
  path: `src/${name}.ts`,
}));

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    file: PATCH.path,
    line: 1,
    endLine: null,
    severity: "warning",
    category: "bugs",
    message: "a problem",
    suggestedFix: null,
    ...overrides,
  };
}

function review(findings: Finding[] = []): ReviewResult {
  return {
    summary: "s",
    recommendation: "looks_good",
    findings,
    observations: [],
    ticketCompliance: [],
    missingTests: [],
    filesReviewed: [PATCH.path],
    modelUsed: "m",
    tokenCount: 1,
  };
}

function makeProvider(overrides: Partial<Record<keyof GitProvider, unknown>> = {}) {
  const base = {
    getDiff: vi.fn().mockResolvedValue([PATCH]),
    getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA }),
    getFileContent: vi.fn().mockResolvedValue(null),
    searchCode: vi.fn().mockResolvedValue([]),
    postSummaryComment: vi.fn().mockResolvedValue(undefined),
    postInlineComments: vi.fn().mockResolvedValue(undefined),
    deleteExistingBotComments: vi.fn().mockResolvedValue(undefined),
    updatePRDescription: vi.fn().mockResolvedValue(undefined),
    updatePRTitle: vi.fn().mockResolvedValue(undefined),
    getLastReviewedSha: vi.fn().mockResolvedValue(null),
    getDiffSinceSha: vi.fn().mockResolvedValue(null),
    getMergeBase: vi.fn().mockResolvedValue("base"),
    getPriorReviewContext: vi.fn().mockResolvedValue(null),
    readDescriptionSnapshot: vi.fn(),
  };
  const provider = { ...base, ...overrides } as typeof base & {
    readFullDiff?: ReturnType<typeof vi.fn>;
  };
  // by default nothing changes between capture and the write: the snapshot echoes the metadata
  // mock without calling it, so call counts on getPRMetadata stay as the tests expect
  if (!("readDescriptionSnapshot" in overrides)) {
    provider.readDescriptionSnapshot = vi.fn(async () => {
      const read = provider.getPRMetadata.getMockImplementation() as
        (() => Promise<PRMetadata>) | undefined;
      const metadata = (await read?.()) ?? METADATA;
      return { description: metadata.description, headSha: metadata.headSha ?? null };
    });
  }
  return provider;
}

function makePlatform(
  provider: ReturnType<typeof makeProvider>,
  overrides: Record<string, unknown> = {},
) {
  return {
    label: "PR" as const,
    provider: provider as unknown as GitProvider,
    config: { style: "balanced" as const, focusAreas: [], ignorePatterns: [] },
    failOnCritical: false,
    incrementalReview: true,
    renameTitleToConventional: false,
    generateDescription: false,
    maxTokens: 1000,
    workspacePath: undefined,
    fetchAuthHeader: undefined,
    incremental: headShaIncremental(provider as unknown as GitProvider),
    ticketSource: "github" as const,
    getLinkedTicketIds: vi.fn().mockResolvedValue([]),
    buildTicketProviders: vi.fn(() => new Map()),
    ...overrides,
  };
}

const tempDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.generateConventionalTitle.mockReset();
  mocks.generatePRDescription.mockReset();
  mocks.runOpenGrep.mockReset();
  mocks.runMultiCallReview.mockReset();
  mocks.runCascadeReview.mockReset();
  mocks.runTriage.mockReset();
  mocks.isCascadeEnabled.mockReset();
  mocks.applyDesignPass.mockReset();
  mocks.prepareCodeGraph.mockReset();
  mocks.prepareCodeGraph.mockResolvedValue(null);
  vi.stubEnv("RUSTY_MCP_CONFIG", "/nonexistent/mcp-servers.json");
  vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "");
  vi.stubEnv("RUSTY_SKILLS", "true");
  mocks.isCascadeEnabled.mockReturnValue(false);
  mocks.runOpenGrep.mockResolvedValue({ available: true, findings: [], rawCount: 0 });
  mocks.runMultiCallReview.mockResolvedValue(review());
  mocks.runCascadeReview.mockResolvedValue(review());
  mocks.applyDesignPass.mockImplementation((r: ReviewResult) => Promise.resolve(r));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("runPrReview incremental state", () => {
  it("skips without touching comments when this revision was already reviewed", async () => {
    const provider = makeProvider({ getLastReviewedSha: vi.fn().mockResolvedValue(HEAD) });

    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);

    expect(provider.deleteExistingBotComments).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
  });

  it("reads the marker and prior context before deleting old comments", async () => {
    const order: string[] = [];
    const provider = makeProvider({
      getLastReviewedSha: vi.fn(async () => {
        order.push("marker");
        return "old";
      }),
      getPriorReviewContext: vi.fn(async () => {
        order.push("context");
        return null;
      }),
      deleteExistingBotComments: vi.fn(async () => {
        order.push("delete");
      }),
    });

    await runPrReview(makePlatform(provider));

    expect(order).toEqual(["marker", "context", "delete"]);
  });

  it("does a full review when reading the marker throws", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockRejectedValue(new Error("api down")),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiff).toHaveBeenCalled();
    expect(mocks.runMultiCallReview).toHaveBeenCalled();
  });

  it("reviews only the delta and carries prior context forward", async () => {
    const prior = { summary: "before", recommendation: "looks_good", findings: [] };
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiffSinceSha).toHaveBeenCalledWith("old", HEAD);
    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview.mock.calls[0][4].priorContext).toEqual(prior);
  });

  it("carries earlier unconfirmed concerns into the next marker on an incremental run", async () => {
    const prior = {
      summary: "before",
      recommendation: "looks_good",
      findings: [],
      unconfirmed: [
        {
          file: "x.py",
          line: 1,
          severity: "warning",
          message: "quokka narwhal axolotl zebra",
          carriedRuns: 0,
        },
      ],
    };
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior),
    });

    await runPrReview(makePlatform(provider));

    const options = provider.postSummaryComment.mock.calls[0][1];
    expect(options.priorContext.unconfirmed).toEqual([{ ...prior.unconfirmed[0], carriedRuns: 1 }]);
  });

  it("starts unconfirmed concerns over on a full review", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue(null),
      getPriorReviewContext: vi.fn().mockResolvedValue({
        summary: "x",
        recommendation: "looks_good",
        findings: [],
        unconfirmed: [{ file: "x.py", line: 1, severity: "warning", message: "m", carriedRuns: 0 }],
      }),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.postSummaryComment.mock.calls[0][1].priorContext).not.toHaveProperty(
      "unconfirmed",
    );
  });

  it("falls back to the full diff, without prior context, when the delta is unreachable", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue(null),
      getPriorReviewContext: vi.fn().mockResolvedValue({ summary: "x" }),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiff).toHaveBeenCalled();
    expect(mocks.runMultiCallReview.mock.calls[0][4].priorContext).toBeUndefined();
  });

  it("keeps the prior context on the no-changes note, since the old summary holding it is deleted", async () => {
    const priorContext = { summary: "before", recommendation: "looks_good", findings: [] };
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([]),
      getPriorReviewContext: vi.fn().mockResolvedValue(priorContext),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.postSummaryComment).toHaveBeenCalledWith(
      "No reviewable changes since the last review.",
      { lastReviewedSha: HEAD, priorContext },
    );
  });

  it("posts a short note and skips the LLM when the delta has nothing reviewable", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([]),
    });

    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);

    expect(provider.postSummaryComment).toHaveBeenCalledWith(
      "No reviewable changes since the last review.",
      { lastReviewedSha: HEAD },
    );
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
  });

  it("does not read the marker when incremental review is off, but still embeds one", async () => {
    const provider = makeProvider();

    await runPrReview(makePlatform(provider, { incrementalReview: false }));

    expect(provider.getLastReviewedSha).not.toHaveBeenCalled();
    expect(provider.postSummaryComment.mock.calls[0][1]).toMatchObject({ lastReviewedSha: HEAD });
  });

  it("embeds no marker when the platform cannot identify the revision", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: undefined }),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getLastReviewedSha).not.toHaveBeenCalled();
    expect(provider.postSummaryComment.mock.calls[0][1]).toBeUndefined();
  });
});

describe("runPrReview title and description", () => {
  it("renames a non-conventional title while reviewing under the original title", async () => {
    mocks.generateConventionalTitle.mockResolvedValue({
      title: "fix: new",
      modelUsed: "m",
      tokenCount: 1,
    });
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, title: "stuff" }),
    });

    await runPrReview(makePlatform(provider, { renameTitleToConventional: true }));

    expect(provider.updatePRTitle).toHaveBeenCalledWith("fix: new");
    expect(mocks.runMultiCallReview.mock.calls[0][2].title).toBe("stuff");
  });

  it("leaves a conventional title alone and continues when renaming throws", async () => {
    mocks.generateConventionalTitle.mockRejectedValue(new Error("llm down"));
    const conventional = makeProvider();
    await runPrReview(makePlatform(conventional, { renameTitleToConventional: true }));
    expect(mocks.generateConventionalTitle).not.toHaveBeenCalled();

    const failing = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, title: "stuff" }),
    });
    await expect(
      runPrReview(makePlatform(failing, { renameTitleToConventional: true })),
    ).resolves.toBe(0);
    expect(mocks.runMultiCallReview).toHaveBeenCalledTimes(2);
  });

  it("generates a description for an empty body and continues when that throws", async () => {
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "generated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });
    await runPrReview(makePlatform(provider, { generateDescription: true }));
    expect(provider.updatePRDescription).toHaveBeenCalledWith("generated");

    mocks.generatePRDescription.mockRejectedValueOnce(new Error("llm down"));
    const failing = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });
    await expect(runPrReview(makePlatform(failing, { generateDescription: true }))).resolves.toBe(
      0,
    );
  });

  it("keeps generated #123 out of ticket extraction and the review prompt on the same run", async () => {
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nTouches diagram #123",
      modelUsed: "m",
      tokenCount: 1,
    });
    const buildTicketProviders = vi.fn(() => new Map());
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true, buildTicketProviders }));

    expect(provider.updatePRDescription).toHaveBeenCalledWith(
      "<!-- rusty-bot-description -->\n\n## Summary\nTouches diagram #123",
    );
    expect(buildTicketProviders).toHaveBeenCalledWith([]);
    expect(mocks.runMultiCallReview.mock.calls[0][2].description).toBe("");
  });

  it.each([true, false])(
    "excludes marked bot descriptions from review prompts and ticket extraction on reruns (generateDescription=%s)",
    async (generateDescription) => {
      const botBody = "<!-- rusty-bot-description -->\n\n## Summary\nDiagram #123";
      if (generateDescription) {
        mocks.generatePRDescription.mockResolvedValueOnce({
          markdown: "<!-- rusty-bot-description -->\n\n## Summary\nUpdated #456",
          modelUsed: "m",
          tokenCount: 1,
        });
      }
      const buildTicketProviders = vi.fn(() => new Map());
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({
          ...METADATA,
          description: botBody,
          sourceBranch: "feature/789-branch-ticket",
        }),
      });

      await runPrReview(
        makePlatform(provider, {
          generateDescription,
          getLinkedTicketIds: vi.fn().mockResolvedValue(["999"]),
          buildTicketProviders,
        }),
      );

      // branch ticket (789) and provider-linked ticket (999) survive; generated #123 is excluded
      const refs = buildTicketProviders.mock.calls[0] as unknown as [{ id: string }[]];
      expect(refs[0].map((r) => r.id).sort()).toEqual(["789", "999"]);
      expect(mocks.runMultiCallReview.mock.calls[0][2].description).toBe("");

      // a legacy body carries no checksum, so it stays protected: cleared by hand to opt back in
      expect(mocks.generatePRDescription).not.toHaveBeenCalled();
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
      if (generateDescription) {
        expect(mocks.logInfo).toHaveBeenCalledWith(
          { reason: "protected", ownership: "legacy" },
          "skipped the description update",
        );
      }
    },
  );

  it("regenerates an untouched v2 body on a full run without sending the old text", async () => {
    const prior = generatedBody("Diagram #123", { revision: HEAD, headSha: HEAD });
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "regenerated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const buildTicketProviders = vi.fn(() => new Map());
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: prior }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true, buildTicketProviders }));

    const [patches, metadata, priorBriefing, options] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual([PATCH]);
    // the writer sees the raw metadata, the review and ticket extraction do not
    expect(metadata.description).toBe(prior);
    expect(priorBriefing).toBeUndefined();
    expect(options.stamp).toEqual({ revision: HEAD, headSha: HEAD });
    expect(mocks.runMultiCallReview.mock.calls[0][2].description).toBe("");
    expect(buildTicketProviders).toHaveBeenCalledWith([]);
    expect(provider.updatePRDescription).toHaveBeenCalledWith("regenerated");
  });

  it("preserves ordinary human descriptions for review prompts and ticket extraction", async () => {
    const humanBody = "Fixes #42 — real author intent";
    const buildTicketProviders = vi.fn(() => new Map());
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: humanBody }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true, buildTicketProviders }));

    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    const refs = buildTicketProviders.mock.calls[0] as unknown as [{ id: string }[]];
    expect(refs[0].map((r) => r.id)).toEqual(["42"]);
    expect(mocks.runMultiCallReview.mock.calls[0][2].description).toBe(humanBody);
  });

  it("neither excludes nor overwrites a human description that quotes the bot marker further down", async () => {
    const humanQuotingMarker =
      "Fixes #42 — handle marker parsing.\n\nExample marker:\n<!-- rusty-bot-description -->";
    const buildTicketProviders = vi.fn(() => new Map());
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: humanQuotingMarker }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true, buildTicketProviders }));

    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
    const refs = buildTicketProviders.mock.calls[0] as unknown as [{ id: string }[]];
    expect(refs[0].map((r) => r.id)).toEqual(["42"]);
    expect(mocks.runMultiCallReview.mock.calls[0][2].description).toBe(humanQuotingMarker);
  });

  it("passes the original unmodified metadata snapshot to both title and description writers", async () => {
    mocks.generateConventionalTitle.mockResolvedValueOnce({
      title: "feat: rewritten title",
      modelUsed: "m",
      tokenCount: 1,
    });
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nGenerated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "WIP",
      }),
    });

    await runPrReview(
      makePlatform(provider, {
        renameTitleToConventional: true,
        generateDescription: true,
      }),
    );

    expect(mocks.generateConventionalTitle.mock.calls[0][1]).toMatchObject({
      title: "rough title",
      description: "WIP",
    });
    expect(mocks.generatePRDescription.mock.calls[0][1]).toMatchObject({
      title: "rough title",
      description: "WIP",
    });
    // a placeholder is replaced, never sent to the writer as author input
    expect(mocks.generatePRDescription.mock.calls[0][2]).toBeUndefined();
    expect(mocks.runMultiCallReview.mock.calls[0][2]).toMatchObject({
      title: "rough title",
      description: "WIP",
    });
  });

  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function nextTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  function trackSettlement<T>(promise: Promise<T>): {
    readonly settled: boolean;
    promise: Promise<T>;
  } {
    let settled = false;
    // observe settlement without rethrowing so draining across setImmediate cannot trigger unhandled rejections
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    return {
      get settled() {
        return settled;
      },
      promise,
    };
  }

  it("posts the review summary without waiting for a pending writer, then joins before returning", async () => {
    const descDraftGate = deferred<{ markdown: string; modelUsed: string; tokenCount: number }>();
    const summaryPosted = deferred();
    mocks.generatePRDescription.mockReturnValueOnce(descDraftGate.promise);

    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      postSummaryComment: vi.fn(async () => {
        summaryPosted.resolve();
      }),
    });

    const run = trackSettlement(runPrReview(makePlatform(provider, { generateDescription: true })));

    await summaryPosted.promise;
    await nextTurn();
    // summary is already posted even though description drafting has not finished
    expect(provider.postSummaryComment).toHaveBeenCalledTimes(1);
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
    expect(run.settled).toBe(false);

    descDraftGate.resolve({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nDone",
      modelUsed: "m",
      tokenCount: 1,
    });

    await expect(run.promise).resolves.toBe(0);
    expect(provider.updatePRDescription).toHaveBeenCalledWith(
      "<!-- rusty-bot-description -->\n\n## Summary\nDone",
    );
  });

  it("starts description drafting once tickets resolve without waiting on opengrep, skills, or title", async () => {
    vi.stubEnv("RUSTY_SKILLS", "true");
    const linkedTicketsGate = deferred<string[]>();
    const openGrepStarted = deferred();
    const openGrepGate = deferred<{ available: boolean; findings: never[]; rawCount: number }>();
    const skillsStarted = deferred();
    const skillsGate = deferred<null>();
    const titleStarted = deferred();
    const titleGate = deferred<{ title: string; modelUsed: string; tokenCount: number }>();
    const descStarted = deferred();

    mocks.runOpenGrep.mockImplementationOnce(() => {
      openGrepStarted.resolve();
      return openGrepGate.promise;
    });
    mocks.generateConventionalTitle.mockImplementationOnce(() => {
      titleStarted.resolve();
      return titleGate.promise;
    });
    mocks.generatePRDescription.mockImplementationOnce(async () => {
      descStarted.resolve();
      return {
        markdown: "<!-- rusty-bot-description -->\n\n## Summary\nBody",
        modelUsed: "m",
        tokenCount: 1,
      };
    });

    const listDirectory = vi.fn(() => {
      skillsStarted.resolve();
      return skillsGate.promise;
    });
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      listDirectory,
    });

    const runPromise = runPrReview(
      makePlatform(provider, {
        renameTitleToConventional: true,
        generateDescription: true,
        getLinkedTicketIds: vi.fn(() => linkedTicketsGate.promise),
      }),
    );

    await Promise.all([openGrepStarted.promise, skillsStarted.promise, titleStarted.promise]);
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();

    linkedTicketsGate.resolve([]);
    await descStarted.promise;
    // description drafting began immediately after tickets resolved, while scan/skills/title remain pending
    expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();

    openGrepGate.resolve({ available: true, findings: [], rawCount: 0 });
    skillsGate.resolve(null);
    titleGate.resolve({ title: "feat: rough title", modelUsed: "m", tokenCount: 1 });

    await expect(runPromise).resolves.toBe(0);
  });

  it("serializes optional PR writes in title-then-body order even when description drafts first", async () => {
    const titleDraftGate = deferred<{ title: string; modelUsed: string; tokenCount: number }>();
    const titleWriteStarted = deferred();
    const titleWriteGate = deferred();
    const descDrafted = deferred();
    const order: string[] = [];

    mocks.generateConventionalTitle.mockReturnValueOnce(titleDraftGate.promise);
    mocks.generatePRDescription.mockImplementationOnce(async () => {
      descDrafted.resolve();
      return {
        markdown: "<!-- rusty-bot-description -->\n\n## Summary\nFast draft",
        modelUsed: "m",
        tokenCount: 1,
      };
    });

    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      updatePRTitle: vi.fn(async () => {
        order.push("title-start");
        titleWriteStarted.resolve();
        await titleWriteGate.promise;
        order.push("title-end");
      }),
      updatePRDescription: vi.fn(async () => {
        order.push("description-start");
      }),
    });

    const runPromise = runPrReview(
      makePlatform(provider, {
        renameTitleToConventional: true,
        generateDescription: true,
      }),
    );

    await descDrafted.promise;
    await nextTurn();
    expect(order).toEqual([]);

    titleDraftGate.resolve({ title: "feat: rough title", modelUsed: "m", tokenCount: 1 });
    await titleWriteStarted.promise;
    await nextTurn();
    expect(order).toEqual(["title-start"]);

    titleWriteGate.resolve();
    await expect(runPromise).resolves.toBe(0);
    expect(order).toEqual(["title-start", "title-end", "description-start"]);
  });

  it("enforces independent 30s title and 60s standard description abort deadlines", async () => {
    vi.useFakeTimers();
    try {
      const titleStarted = deferred();
      const descStarted = deferred();
      let titleSignal: AbortSignal | undefined;
      let descriptionSignal: AbortSignal | undefined;

      mocks.generateConventionalTitle.mockImplementationOnce(
        (_patches: FilePatch[], _meta: PRMetadata, options?: { abortSignal?: AbortSignal }) => {
          titleSignal = options?.abortSignal;
          titleStarted.resolve();
          return new Promise((_resolve, reject) => {
            titleSignal?.addEventListener(
              "abort",
              () =>
                reject(
                  titleSignal?.reason instanceof Error ? titleSignal.reason : new Error("aborted"),
                ),
              { once: true },
            );
          });
        },
      );
      mocks.generatePRDescription.mockImplementationOnce(
        (
          _patches: FilePatch[],
          _meta: PRMetadata,
          _existing?: string,
          options?: { abortSignal?: AbortSignal },
        ) => {
          descriptionSignal = options?.abortSignal;
          descStarted.resolve();
          return new Promise((_resolve, reject) => {
            descriptionSignal?.addEventListener(
              "abort",
              () =>
                reject(
                  descriptionSignal?.reason instanceof Error
                    ? descriptionSignal.reason
                    : new Error("aborted"),
                ),
              { once: true },
            );
          });
        },
      );

      const provider = makeProvider({
        getDiff: vi.fn().mockResolvedValue(STANDARD_PATCHES),
        getPRMetadata: vi.fn().mockResolvedValue({
          ...METADATA,
          title: "rough title",
          description: "",
        }),
      });

      const runPromise = runPrReview(
        makePlatform(provider, {
          renameTitleToConventional: true,
          generateDescription: true,
        }),
      );

      await Promise.all([titleStarted.promise, descStarted.promise]);
      expect(titleSignal).toBeDefined();
      expect(descriptionSignal).toBeDefined();
      expect(titleSignal?.aborted).toBe(false);
      expect(descriptionSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(titleSignal?.aborted).toBe(true);
      expect(descriptionSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(descriptionSignal?.aborted).toBe(true);

      await expect(runPromise).resolves.toBe(0);
      expect(provider.postSummaryComment).toHaveBeenCalledTimes(1);
      expect(provider.updatePRTitle).not.toHaveBeenCalled();
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a trivial change one tool-free round and a 15s deadline", async () => {
    vi.useFakeTimers();
    try {
      const descStarted = deferred();
      let descriptionSignal: AbortSignal | undefined;
      let options: { maxSteps?: number } | undefined;
      mocks.generatePRDescription.mockImplementationOnce(
        (_p: FilePatch[], _m: PRMetadata, _e?: string, opts?: any) => {
          options = opts;
          descriptionSignal = opts?.abortSignal;
          descStarted.resolve();
          return new Promise((_resolve, reject) => {
            descriptionSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        },
      );
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      });

      const runPromise = runPrReview(makePlatform(provider, { generateDescription: true }));
      await descStarted.promise;
      expect(options?.maxSteps).toBe(1);

      await vi.advanceTimersByTimeAsync(14_999);
      expect(descriptionSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(descriptionSignal?.aborted).toBe(true);

      await expect(runPromise).resolves.toBe(0);
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets RUSTY_DESCRIPTION_MAX_STEPS lower the adaptive round cap", async () => {
    vi.stubEnv("RUSTY_DESCRIPTION_MAX_STEPS", "2");
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "generated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue(STANDARD_PATCHES),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(mocks.generatePRDescription.mock.calls[0][3].maxSteps).toBe(2);
  });

  it("hands the writer the tickets the run already resolved, fetching them once", async () => {
    const ticket = {
      id: "42",
      source: "github",
      title: "Linked work",
      description: "d",
      acceptanceCriteria: "it works",
      labels: [],
    };
    const fetchTicket = vi.fn(async () => ticket);
    const getLinkedTicketIds = vi.fn().mockResolvedValue(["42"]);
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "generated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(
      makePlatform(provider, {
        generateDescription: true,
        getLinkedTicketIds,
        buildTicketProviders: () => new Map([["github", { fetchTicket }]]),
      }),
    );

    expect(getLinkedTicketIds).toHaveBeenCalledTimes(1);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    expect(mocks.generatePRDescription.mock.calls[0][3].tickets).toEqual([ticket]);
  });

  it("rejects late successful title and description drafts after their child deadlines abort", async () => {
    vi.useFakeTimers();
    try {
      const titleStarted = deferred();
      const descStarted = deferred();
      const titleLateResult = deferred<{ title: string; modelUsed: string; tokenCount: number }>();
      const descLateResult = deferred<{
        markdown: string;
        modelUsed: string;
        tokenCount: number;
      }>();
      let titleSignal: AbortSignal | undefined;
      let descriptionSignal: AbortSignal | undefined;

      mocks.generateConventionalTitle.mockImplementationOnce(
        (_patches: FilePatch[], _meta: PRMetadata, options?: { abortSignal?: AbortSignal }) => {
          titleSignal = options?.abortSignal;
          titleStarted.resolve();
          return titleLateResult.promise;
        },
      );
      mocks.generatePRDescription.mockImplementationOnce(
        (
          _patches: FilePatch[],
          _meta: PRMetadata,
          _existing?: string,
          options?: { abortSignal?: AbortSignal },
        ) => {
          descriptionSignal = options?.abortSignal;
          descStarted.resolve();
          return descLateResult.promise;
        },
      );

      const provider = makeProvider({
        getDiff: vi.fn().mockResolvedValue(STANDARD_PATCHES),
        getPRMetadata: vi.fn().mockResolvedValue({
          ...METADATA,
          title: "rough title",
          description: "",
        }),
      });

      const runPromise = runPrReview(
        makePlatform(provider, {
          renameTitleToConventional: true,
          generateDescription: true,
        }),
      );

      await Promise.all([titleStarted.promise, descStarted.promise]);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(titleSignal?.aborted).toBe(true);
      expect(descriptionSignal?.aborted).toBe(false);
      // simulate a real SDK returning a late successful result after the child timeout fired
      titleLateResult.resolve({ title: "feat: too late", modelUsed: "m", tokenCount: 1 });

      await vi.advanceTimersByTimeAsync(30_000);
      expect(descriptionSignal?.aborted).toBe(true);
      descLateResult.resolve({
        markdown: "<!-- rusty-bot-description -->\n\n## Summary\nToo late",
        modelUsed: "m",
        tokenCount: 1,
      });

      await expect(runPromise).resolves.toBe(0);
      expect(provider.updatePRTitle).not.toHaveBeenCalled();
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
      expect(mocks.logWarn).toHaveBeenCalledWith(
        { operation: "title-draft", category: "timeout" },
        expect.stringContaining("title"),
      );
      expect(mocks.logWarn).toHaveBeenCalledWith(
        { operation: "description-draft", category: "timeout" },
        expect.stringContaining("description"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["an answer next to a tool call on a stopped round", "mixed", "openai/gpt-x"],
    ["an answer next to a tool call on a stopped round", "mixed", "ollama/llama3"],
    ["a complete answer cut off by the length limit", "length", "openai/gpt-x"],
    ["a complete answer cut off by the length limit", "length", "ollama/llama3"],
  ])("never publishes %s from the real generator (%s, %s)", async (_case, mode, modelId) => {
    const { MockLanguageModelV3 } = await import("ai/test");
    const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
    mocks.generatePRDescription.mockImplementationOnce(actual.generatePRDescription);
    vi.stubEnv("RUSTY_LLM_MODEL", modelId);
    const answer = JSON.stringify({
      summary: "PUBLISHED_ANSWER",
      beforeAfter: null,
      impacts: [],
      safety: null,
      risks: [],
      cleared: [],
      verification: [],
      diagram: null,
      breakingChanges: [],
      migrationNotes: null,
    });
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, text: 1, reasoning: undefined },
    };
    let rounds = 0;
    mocks.resolveModel.mockReturnValue(
      new MockLanguageModelV3({
        doGenerate: async () => {
          rounds++;
          return {
            content: [
              { type: "text" as const, text: answer },
              ...(mode === "mixed"
                ? [
                    {
                      type: "tool-call" as const,
                      toolCallId: `call-${rounds}`,
                      toolName: "searchCode",
                      input: JSON.stringify({ query: "load" }),
                    },
                  ]
                : []),
            ],
            finishReason:
              mode === "mixed"
                ? { unified: "stop" as const, raw: "stop" }
                : { unified: "length" as const, raw: "length" },
            usage,
            warnings: [],
          };
        },
      }),
    );
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue(STANDARD_PATCHES),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await expect(runPrReview(makePlatform(provider, { generateDescription: true }))).resolves.toBe(
      0,
    );

    expect(rounds).toBeGreaterThan(0);
    expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
    // one warning for the failed draft, none for publishing
    const draftWarnings = mocks.logWarn.mock.calls.filter(
      ([fields]) =>
        (fields as { operation?: string } | undefined)?.operation === "description-draft",
    );
    expect(draftWarnings).toHaveLength(1);
  });

  it.each([
    "Check passed.",
    "Test passed.",
    "I ran the tests.",
    "We ran the tests.",
    "Ran pnpm test.",
    "Tests passed when run locally.",
    "The tests that cover migrations passed locally.",
    "Tests and compilation passed locally.",
    "Before the refactor we ran the tests.",
    "Whether CI ran the tests or not, we ran the suite locally.",
    "The runner records whether CI ran the tests; we ran the suite.",
  ])("never publishes an incremental draft whose only summary is %j", async (summary) => {
    const { MockLanguageModelV3 } = await import("ai/test");
    const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
    mocks.generatePRDescription.mockImplementationOnce(actual.generatePRDescription);
    vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
    const answer = JSON.stringify({
      summary,
      beforeAfter: null,
      impacts: [],
      safety: null,
      risks: [],
      cleared: [],
      verification: [],
      diagram: null,
      breakingChanges: [],
      migrationNotes: null,
    });
    mocks.resolveModel.mockReturnValue(
      new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [{ type: "text" as const, text: answer }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        }),
      }),
    );
    const prior = generatedBody("Old briefing.");
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(OLD),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getMergeBase: vi.fn(async (earlier: string) => earlier),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: prior }),
    });

    await expect(runPrReview(makePlatform(provider, { generateDescription: true }))).resolves.toBe(
      0,
    );

    expect(provider.getDiffSinceSha).toHaveBeenCalledWith(OLD, HEAD);
    expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
    const [patches, , priorBriefing] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual([PATCH]);
    // the header is stripped: only the verified briefing goes to the writer, as history
    expect(priorBriefing).toBe("Old briefing.");
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
  });

  it("publishes a summary that only says whether a check ran", async () => {
    const { MockLanguageModelV3 } = await import("ai/test");
    const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
    mocks.generatePRDescription.mockImplementationOnce(actual.generatePRDescription);
    vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
    const summary = "The runner records whether CI ran the tests.";
    const answer = JSON.stringify({
      summary,
      beforeAfter: null,
      impacts: [],
      safety: null,
      risks: [],
      cleared: [],
      verification: [],
      diagram: null,
      breakingChanges: [],
      migrationNotes: null,
    });
    mocks.resolveModel.mockReturnValue(
      new MockLanguageModelV3({
        doGenerate: async () => ({
          content: [{ type: "text" as const, text: answer }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        }),
      }),
    );
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue(STANDARD_PATCHES),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await expect(runPrReview(makePlatform(provider, { generateDescription: true }))).resolves.toBe(
      0,
    );

    expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(provider.updatePRDescription).mock.calls[0][0])).toContain(summary);
  });

  it.each([
    ["an empty", ""],
    ["a previously generated", generatedBody("Old briefing.", { revision: HEAD, headSha: HEAD })],
  ])(
    "never publishes a draft whose only summary claims a check ran, over %s description",
    async (_case, prior) => {
      const { MockLanguageModelV3 } = await import("ai/test");
      const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
      mocks.generatePRDescription.mockImplementationOnce(actual.generatePRDescription);
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      const answer = JSON.stringify({
        summary: "Tests failed.",
        beforeAfter: null,
        impacts: [],
        safety: null,
        risks: [],
        cleared: [],
        verification: ["Run the suite."],
        diagram: null,
        breakingChanges: [],
        migrationNotes: null,
      });
      mocks.resolveModel.mockReturnValue(
        new MockLanguageModelV3({
          doGenerate: async () => ({
            content: [{ type: "text" as const, text: answer }],
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
            warnings: [],
          }),
        }),
      );
      const provider = makeProvider({
        getDiff: vi.fn().mockResolvedValue(STANDARD_PATCHES),
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: prior }),
      });

      await expect(
        runPrReview(makePlatform(provider, { generateDescription: true })),
      ).resolves.toBe(0);

      expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    },
  );

  it("defers optional drafting until required model calls finish when RUSTY_MODEL_CONCURRENCY=1, and overlaps above 1", async () => {
    // concurrency = 1: wait until both review and design pass finish before starting optional model calls
    vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "1");
    vi.stubEnv("RUSTY_DESIGN_PASS", "true");

    const reviewStarted = deferred();
    const reviewGate = deferred<ReviewResult>();
    const designStarted = deferred();
    const designGate = deferred<ReviewResult>();
    let observedCapacityAtReview: number | undefined;

    mocks.runMultiCallReview.mockImplementationOnce(() => {
      observedCapacityAtReview = getActiveRequestBudget()?.capacity;
      reviewStarted.resolve();
      return reviewGate.promise;
    });
    mocks.applyDesignPass.mockImplementationOnce((r: ReviewResult) => {
      designStarted.resolve();
      return designGate.promise.then(() => r);
    });
    mocks.generateConventionalTitle.mockResolvedValueOnce({
      title: "feat: rough title",
      modelUsed: "m",
      tokenCount: 1,
    });
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nBody",
      modelUsed: "m",
      tokenCount: 1,
    });

    const providerOne = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
    });

    const runOne = runPrReview(
      makePlatform(providerOne, {
        renameTitleToConventional: true,
        generateDescription: true,
      }),
    );

    await reviewStarted.promise;
    await nextTurn();
    expect(observedCapacityAtReview).toBe(1);
    expect(mocks.generateConventionalTitle).not.toHaveBeenCalled();
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();

    reviewGate.resolve(review());
    await designStarted.promise;
    await nextTurn();
    // still deferred while design pass (required model work) is in flight
    expect(mocks.generateConventionalTitle).not.toHaveBeenCalled();
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();

    designGate.resolve(review());
    await expect(runOne).resolves.toBe(0);
    expect(mocks.generateConventionalTitle).toHaveBeenCalledTimes(1);
    expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
    expect(providerOne.updatePRTitle).toHaveBeenCalledWith("feat: rough title");
    expect(providerOne.updatePRDescription).toHaveBeenCalledTimes(1);

    // concurrency = 2: optional drafting overlaps with required review model work
    vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "2");
    vi.stubEnv("RUSTY_DESIGN_PASS", "false");
    const reviewTwoStarted = deferred();
    const reviewTwoGate = deferred<ReviewResult>();
    const titleTwoStarted = deferred();
    const descTwoStarted = deferred();

    mocks.runMultiCallReview.mockImplementationOnce(() => {
      reviewTwoStarted.resolve();
      return reviewTwoGate.promise;
    });
    mocks.generateConventionalTitle.mockImplementationOnce(async () => {
      titleTwoStarted.resolve();
      return { title: "feat: rough title", modelUsed: "m", tokenCount: 1 };
    });
    mocks.generatePRDescription.mockImplementationOnce(async () => {
      descTwoStarted.resolve();
      return {
        markdown: "<!-- rusty-bot-description -->\n\n## Summary\nBody",
        modelUsed: "m",
        tokenCount: 1,
      };
    });

    const providerTwo = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
    });
    const runTwo = runPrReview(
      makePlatform(providerTwo, {
        renameTitleToConventional: true,
        generateDescription: true,
      }),
    );

    await Promise.all([reviewTwoStarted.promise, titleTwoStarted.promise, descTwoStarted.promise]);
    reviewTwoGate.resolve(review());
    await expect(runTwo).resolves.toBe(0);
  });

  it("aborts optional work and drains all started input promises on fatal prep failure without masking the error", async () => {
    vi.stubEnv("RUSTY_SKILLS", "true");
    const dir = await mkdtemp(join(tmpdir(), "rusty-bad-mcp-"));
    tempDirs.push(dir);
    const badMcpPath = join(dir, "mcp-servers.json");
    await writeFile(badMcpPath, "{not valid json");
    vi.stubEnv("RUSTY_MCP_CONFIG", badMcpPath);

    const ticketsStarted = deferred();
    const ticketsGate = deferred<string[]>();
    const openGrepStarted = deferred();
    const openGrepGate = deferred<{ available: boolean; findings: never[]; rawCount: number }>();
    const skillsStarted = deferred();
    const skillsGate = deferred<null>();
    const titleStarted = deferred();
    const titleAborted = deferred();
    const titleGate = deferred<never>();
    let titleSignal: AbortSignal | undefined;

    mocks.runOpenGrep.mockImplementationOnce(() => {
      openGrepStarted.resolve();
      return openGrepGate.promise;
    });
    mocks.generateConventionalTitle.mockImplementationOnce(
      (_patches: FilePatch[], _meta: PRMetadata, options?: { abortSignal?: AbortSignal }) => {
        titleSignal = options?.abortSignal;
        titleSignal?.addEventListener("abort", () => titleAborted.resolve(), { once: true });
        titleStarted.resolve();
        return titleGate.promise;
      },
    );

    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      listDirectory: vi.fn(() => {
        skillsStarted.resolve();
        return skillsGate.promise;
      }),
    });

    const run = trackSettlement(
      runPrReview(
        makePlatform(provider, {
          renameTitleToConventional: true,
          generateDescription: true,
          getLinkedTicketIds: vi.fn(() => {
            ticketsStarted.resolve();
            return ticketsGate.promise;
          }),
        }),
      ),
    );

    await Promise.all([
      ticketsStarted.promise,
      openGrepStarted.promise,
      skillsStarted.promise,
      titleStarted.promise,
      titleAborted.promise,
    ]);
    await nextTurn();

    // invalid MCP config fails immediately -> optional title job is aborted,
    // yet runPrReview waits until all started inputs (tickets, opengrep, skills) and title drain
    expect(titleSignal?.aborted).toBe(true);
    expect(run.settled).toBe(false);

    titleGate.reject(new Error("aborted title"));
    skillsGate.resolve(null);
    await nextTurn();
    expect(run.settled).toBe(false);

    openGrepGate.reject(new Error("secondary scan error"));
    await nextTurn();
    expect(run.settled).toBe(false);

    ticketsGate.resolve([]);
    await expect(run.promise).rejects.toThrow(/mcp|json/i);
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(provider.updatePRTitle).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
  });

  it("never copies upstream response bodies or arbitrary thrown strings into optional warnings", async () => {
    const privateBodyErr = Object.assign(
      new Error('GitLab API 422: {"private_code":"PRIVATE_CORP_PAYLOAD_XYZ","user":"alice"}'),
      {
        status: 422,
        requestHeaders: { authorization: "Bearer raw-header-secret" },
        requestBodyValues: "huge sensitive body",
      },
    );

    mocks.generateConventionalTitle.mockRejectedValueOnce("RAW_ARBITRARY_SECRET_STRING_999");
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nBody",
      modelUsed: "m",
      tokenCount: 1,
    });

    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      updatePRDescription: vi.fn().mockRejectedValueOnce(privateBodyErr),
    });

    await expect(
      runPrReview(
        makePlatform(provider, {
          renameTitleToConventional: true,
          generateDescription: true,
        }),
      ),
    ).resolves.toBe(0);

    const warnPayloads = mocks.logWarn.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(warnPayloads.some((s) => s.includes("PRIVATE_CORP_PAYLOAD_XYZ"))).toBe(false);
    expect(warnPayloads.some((s) => s.includes("RAW_ARBITRARY_SECRET_STRING_999"))).toBe(false);
    expect(warnPayloads.some((s) => s.includes("raw-header-secret"))).toBe(false);
    expect(warnPayloads.some((s) => s.includes("huge sensitive body"))).toBe(false);
    expect(warnPayloads.some((s) => s.includes("GitLab API"))).toBe(false);
    expect(mocks.logWarn).toHaveBeenCalledWith(
      { operation: "title-draft", category: "unknown" },
      expect.stringContaining("title"),
    );
    expect(mocks.logWarn).toHaveBeenCalledWith(
      { operation: "description-publish", category: "http", statusCode: 422 },
      expect.stringContaining("description"),
    );
  });

  describe("optional failure matrix", () => {
    type FailureMode =
      "title-draft" | "title-publish" | "description-draft" | "description-publish";
    type ReviewOutcome = "passing" | "critical" | "missing-label";

    const matrix: [FailureMode, ReviewOutcome, number][] = [
      ["title-draft", "passing", 0],
      ["title-draft", "critical", 1],
      ["title-draft", "missing-label", 1],
      ["title-publish", "passing", 0],
      ["title-publish", "critical", 1],
      ["title-publish", "missing-label", 1],
      ["description-draft", "passing", 0],
      ["description-draft", "critical", 1],
      ["description-draft", "missing-label", 1],
      ["description-publish", "passing", 0],
      ["description-publish", "critical", 1],
      ["description-publish", "missing-label", 1],
    ];

    it.each(matrix)(
      "contains %s failure and preserves %s exit code (%i)",
      async (failureMode, outcome, expectedExitCode) => {
        const upstreamError = Object.assign(new Error("SENSITIVE_UPSTREAM_BODY_LEAK_TEST"), {
          statusCode: 502,
        });

        if (failureMode === "title-draft") {
          mocks.generateConventionalTitle.mockRejectedValueOnce(upstreamError);
        } else {
          mocks.generateConventionalTitle.mockResolvedValueOnce({
            title: "feat: rough title",
            modelUsed: "m",
            tokenCount: 1,
          });
        }

        if (failureMode === "description-draft") {
          mocks.generatePRDescription.mockRejectedValueOnce(upstreamError);
        } else {
          mocks.generatePRDescription.mockResolvedValueOnce({
            markdown: "<!-- rusty-bot-description -->\n\n## Summary\nBody",
            modelUsed: "m",
            tokenCount: 1,
          });
        }

        if (outcome === "critical") {
          mocks.runMultiCallReview.mockResolvedValueOnce(
            review([finding({ severity: "critical" })]),
          );
        }

        const provider = makeProvider({
          getPRMetadata: vi.fn().mockResolvedValue({
            ...METADATA,
            title: "rough title",
            description: "",
          }),
          ...(failureMode === "title-publish" && {
            updatePRTitle: vi.fn().mockRejectedValueOnce(upstreamError),
          }),
          ...(failureMode === "description-publish" && {
            updatePRDescription: vi.fn().mockRejectedValueOnce(upstreamError),
          }),
          ...(outcome === "missing-label" && {
            getLabels: vi.fn().mockResolvedValue([]),
            postStandaloneComment: vi.fn().mockResolvedValue(undefined),
          }),
        });

        await expect(
          runPrReview(
            makePlatform(provider, {
              renameTitleToConventional: true,
              generateDescription: true,
              failOnCritical: outcome === "critical",
              ...(outcome === "missing-label" && {
                riskPolicy: { enabled: true, labelPrefix: "risk:", requireLabel: true },
              }),
            }),
          ),
        ).resolves.toBe(expectedExitCode);

        expect(mocks.logWarn).toHaveBeenCalledWith(
          { operation: failureMode, category: "http", statusCode: 502 },
          expect.any(String),
        );
        const serializedWarns = mocks.logWarn.mock.calls.map((c) => JSON.stringify(c[0]));
        expect(serializedWarns.some((s) => s.includes("SENSITIVE_UPSTREAM_BODY_LEAK_TEST"))).toBe(
          false,
        );
      },
    );
  });

  it("aborts pending optional jobs, prevents new writes, and drains started jobs without masking fatal review errors", async () => {
    const titleStarted = deferred();
    const descStarted = deferred();
    const titleAborted = deferred();
    const descAborted = deferred();
    const reviewStarted = deferred();
    const titleDrainGate = deferred<never>();
    const descDrainGate = deferred<{ markdown: string; modelUsed: string; tokenCount: number }>();
    const reviewGate = deferred<ReviewResult>();
    let titleSignal: AbortSignal | undefined;
    let descSignal: AbortSignal | undefined;

    mocks.generateConventionalTitle.mockImplementationOnce(
      (_patches: FilePatch[], _meta: PRMetadata, options?: { abortSignal?: AbortSignal }) => {
        titleSignal = options?.abortSignal;
        titleSignal?.addEventListener("abort", () => titleAborted.resolve(), { once: true });
        titleStarted.resolve();
        return titleDrainGate.promise;
      },
    );
    mocks.generatePRDescription.mockImplementationOnce(
      (
        _patches: FilePatch[],
        _meta: PRMetadata,
        _existing?: string,
        options?: { abortSignal?: AbortSignal },
      ) => {
        descSignal = options?.abortSignal;
        descSignal?.addEventListener("abort", () => descAborted.resolve(), { once: true });
        descStarted.resolve();
        return descDrainGate.promise;
      },
    );
    mocks.runMultiCallReview.mockImplementationOnce(() => {
      reviewStarted.resolve();
      return reviewGate.promise;
    });

    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
    });

    const run = trackSettlement(
      runPrReview(
        makePlatform(provider, {
          renameTitleToConventional: true,
          generateDescription: true,
        }),
      ),
    );

    await Promise.all([titleStarted.promise, descStarted.promise, reviewStarted.promise]);
    expect(titleSignal?.aborted).toBe(false);
    expect(descSignal?.aborted).toBe(false);

    reviewGate.reject(new Error("fatal review boom"));
    await Promise.all([titleAborted.promise, descAborted.promise]);
    await nextTurn();

    // pending optional jobs are aborted and runPrReview waits to drain them
    expect(titleSignal?.aborted).toBe(true);
    expect(descSignal?.aborted).toBe(true);
    expect(run.settled).toBe(false);

    // even if a draining draft rejects or resolves after abort, no new provider write starts
    titleDrainGate.reject(new Error("secondary title error"));
    descDrainGate.resolve({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nLate",
      modelUsed: "m",
      tokenCount: 1,
    });

    await expect(run.promise).rejects.toThrow("fatal review boom");
    expect(provider.updatePRTitle).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
  });

  it("drains an already-transmitted provider write on fatal gate failure while preventing subsequent writes", async () => {
    const titleWriteStarted = deferred();
    const titleWriteGate = deferred();
    const reviewStarted = deferred();
    const reviewGate = deferred<ReviewResult>();
    const gateFailed = deferred();

    mocks.generateConventionalTitle.mockResolvedValueOnce({
      title: "feat: rough title",
      modelUsed: "m",
      tokenCount: 1,
    });
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "<!-- rusty-bot-description -->\n\n## Summary\nBody",
      modelUsed: "m",
      tokenCount: 1,
    });
    mocks.runMultiCallReview.mockImplementationOnce(() => {
      reviewStarted.resolve();
      return reviewGate.promise;
    });

    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      updatePRTitle: vi.fn(() => {
        titleWriteStarted.resolve();
        return titleWriteGate.promise;
      }),
      getLabels: vi.fn().mockResolvedValue(["risk:high"]),
      addRequiredReviewers: vi.fn(async () => {
        gateFailed.resolve();
        throw new Error("required reviewer missing");
      }),
    });

    const run = trackSettlement(
      runPrReview(
        makePlatform(provider, {
          renameTitleToConventional: true,
          generateDescription: true,
          riskPolicy: {
            enabled: true,
            labelPrefix: "risk:",
            requireLabel: false,
            onLevel: { high: { requiredReviewers: ["sec@example.com"] } },
          },
        }),
      ),
    );

    await Promise.all([titleWriteStarted.promise, reviewStarted.promise]);
    // title update is already transmitted before the fatal gate error occurs
    expect(provider.updatePRTitle).toHaveBeenCalledWith("feat: rough title");

    reviewGate.resolve(review());
    await gateFailed.promise;
    await nextTurn();
    expect(run.settled).toBe(false);

    titleWriteGate.resolve();
    await expect(run.promise).rejects.toThrow("required reviewer missing");
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
  });

  it("starts no optional or prep work on early-return skip paths", async () => {
    const alreadyReviewed = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      getLastReviewedSha: vi.fn().mockResolvedValue(HEAD),
    });
    const linkedOnSameRev = vi.fn().mockResolvedValue([]);

    await expect(
      runPrReview(
        makePlatform(alreadyReviewed, {
          renameTitleToConventional: true,
          generateDescription: true,
          getLinkedTicketIds: linkedOnSameRev,
        }),
      ),
    ).resolves.toBe(0);
    expect(mocks.generateConventionalTitle).not.toHaveBeenCalled();
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(mocks.runOpenGrep).not.toHaveBeenCalled();
    expect(linkedOnSameRev).not.toHaveBeenCalled();

    const emptyDelta = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        title: "rough title",
        description: "",
      }),
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([]),
    });
    const linkedOnEmptyDelta = vi.fn().mockResolvedValue([]);

    await expect(
      runPrReview(
        makePlatform(emptyDelta, {
          renameTitleToConventional: true,
          generateDescription: true,
          getLinkedTicketIds: linkedOnEmptyDelta,
        }),
      ),
    ).resolves.toBe(0);
    expect(mocks.generateConventionalTitle).not.toHaveBeenCalled();
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(mocks.runOpenGrep).not.toHaveBeenCalled();
    expect(linkedOnEmptyDelta).not.toHaveBeenCalled();
  });
});

describe("runPrReview tickets", () => {
  it("adds linked tickets without duplicating ones found in the description", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "fixes #12" }),
    });
    const buildTicketProviders = vi.fn(() => new Map());

    await runPrReview(
      makePlatform(provider, {
        getLinkedTicketIds: vi.fn().mockResolvedValue(["12", "34"]),
        buildTicketProviders,
      }),
    );

    const refs = buildTicketProviders.mock.calls[0] as unknown as [{ id: string }[]];
    expect(refs[0].map((r) => r.id).sort()).toEqual(["12", "34"]);
  });

  it("continues with extracted refs when fetching linked tickets throws", async () => {
    const provider = makeProvider();

    await expect(
      runPrReview(
        makePlatform(provider, {
          getLinkedTicketIds: vi.fn().mockRejectedValue(new Error("api down")),
        }),
      ),
    ).resolves.toBe(0);
  });

  it("lets a platform normalize extracted refs before deduplicating", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "fixes #12" }),
    });
    const buildTicketProviders = vi.fn(() => new Map());

    await runPrReview(
      makePlatform(provider, {
        ticketSource: "gitlab",
        normalizeTicketRefs: (refs: { id: string }[]) =>
          refs.map((r) => ({ ...r, source: "gitlab" })),
        getLinkedTicketIds: vi.fn().mockResolvedValue(["12"]),
        buildTicketProviders,
      }),
    );

    const refs = buildTicketProviders.mock.calls[0] as unknown as [{ source: string }[]];
    expect(refs[0]).toHaveLength(1);
    expect(refs[0][0].source).toBe("gitlab");
  });
});

describe("runPrReview convention file", () => {
  it("reads it from the target branch through the provider, without changing the caller's config", async () => {
    const provider = makeProvider({
      getFileContent: vi.fn(async (path: string, ref: string) =>
        path === ".rusty-bot.md" && ref === "main" ? "house rules" : null,
      ),
    });
    const platform = makePlatform(provider);

    await runPrReview(platform);

    expect(mocks.runMultiCallReview.mock.calls[0][1].conventionFile).toBe("house rules");
    expect(platform.config).not.toHaveProperty("conventionFile");
  });
});

describe("runPrReview checkout", () => {
  async function setupRepo(): Promise<{ path: string; headSha: string }> {
    const path = await mkdtemp(join(tmpdir(), "rusty-pipeline-"));
    tempDirs.push(path);
    const env = gitEnv({
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    });
    const git = (args: string[]) => execFileSync("git", args, { cwd: path, env }).toString().trim();
    git(["init", "--initial-branch=main", "--quiet"]);
    git(["config", "commit.gpgsign", "false"]);
    await writeFile(join(path, "index.ts"), "export const fromCheckout = 1;\n");
    git(["add", "."]);
    git(["commit", "-m", "head", "--quiet"]);
    return { path, headSha: git(["rev-parse", "HEAD"]) };
  }

  it("uses provider-backed tools pinned to the head sha when there is no workspace", async () => {
    const provider = makeProvider();

    await runPrReview(makePlatform(provider));

    const options = mocks.runMultiCallReview.mock.calls[0][4];
    expect(options.checkout).toBeUndefined();
    expect(options.provider).toBeDefined();
    expect(options.sourceRef).toBe(HEAD);
    expect(options.sourceRefKind).toBe("commit");
    expect(provider.getFileContent).toHaveBeenCalledWith(PATCH.path, HEAD, "commit");
  });

  it("falls back to an unpinned source branch read when the head sha is unknown", async () => {
    const { headSha: _omitted, ...withoutHead } = METADATA;
    const provider = makeProvider({ getPRMetadata: vi.fn().mockResolvedValue(withoutHead) });

    await runPrReview(makePlatform(provider));

    const options = mocks.runMultiCallReview.mock.calls[0][4];
    expect(options.sourceRef).toBe("feature/x");
    expect(options).not.toHaveProperty("sourceRefKind");
    expect(options.toolCache.approximate).toBe(true);
    const sourceReads = provider.getFileContent.mock.calls.filter(([path]) => path === PATCH.path);
    expect(sourceReads).toEqual([[PATCH.path, "feature/x"]]);
  });

  it("falls back to provider tools when the workspace is not a git repo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rusty-pipeline-empty-"));
    tempDirs.push(dir);

    await runPrReview(makePlatform(makeProvider(), { workspacePath: dir }));

    expect(mocks.runMultiCallReview.mock.calls[0][4].checkout).toBeUndefined();
  });

  it("passes a checkout at the PR head and only reads the target branch through the API", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: repo.headSha }),
    });

    await runPrReview(makePlatform(provider, { workspacePath: repo.path }));

    const checkout = mocks.runMultiCallReview.mock.calls[0][4].checkout;
    expect(checkout.tree).toBe(repo.headSha);
    expect(checkout.approximate).toBe(false);
    for (const [, ref] of provider.getFileContent.mock.calls) expect(ref).toBe("main");
  });

  it("offers the target branch history of a full-history checkout", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: repo.headSha }),
    });

    await runPrReview(makePlatform(provider, { workspacePath: repo.path }));

    const { gitHistory } = mocks.runMultiCallReview.mock.calls[0][4];
    expect(gitHistory.targetBranch).toBe("main");
    expect(gitHistory.ref).toBe(repo.headSha);
  });

  it("offers no history without a checkout", async () => {
    await runPrReview(makePlatform(makeProvider()));
    expect(mocks.runMultiCallReview.mock.calls[0][4]).not.toHaveProperty("gitHistory");
  });
});

describe("runPrReview head drift", () => {
  const NEXT = "fedcba9876543210fedcba9876543210fedcba98";

  function expectNoWrites(provider: ReturnType<typeof makeProvider>) {
    expect(provider.deleteExistingBotComments).not.toHaveBeenCalled();
    expect(provider.postSummaryComment).not.toHaveBeenCalled();
    expect(provider.postInlineComments).not.toHaveBeenCalled();
    expect(provider.updatePRTitle).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(mocks.generateConventionalTitle).not.toHaveBeenCalled();
  }

  function draftingPlatform(provider: ReturnType<typeof makeProvider>) {
    return makePlatform(provider, { generateDescription: true, renameTitleToConventional: true });
  }

  it("stops without writes when a push lands while the full diff is read", async () => {
    const metadata = { ...METADATA, title: "add stuff", description: "" };
    let head = HEAD;
    const provider = makeProvider({
      getPRMetadata: vi.fn(async () => ({ ...metadata, headSha: head })),
      getDiff: vi.fn(async () => {
        head = NEXT;
        return [PATCH];
      }),
    });

    await expect(runPrReview(draftingPlatform(provider))).rejects.toThrow(
      /head moved .*0123456789ab.* to .*fedcba987654/,
    );
    expectNoWrites(provider);
  });

  it("stops without writes when the head sha vanishes on the recheck", async () => {
    const metadata = { ...METADATA, title: "add stuff", description: "" };
    const { headSha: _omitted, ...withoutHead } = metadata;
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValueOnce(metadata).mockResolvedValue(withoutHead),
    });

    await expect(runPrReview(draftingPlatform(provider))).rejects.toThrow(/head sha disappeared/);
    expectNoWrites(provider);
  });

  it("stops without writes when the recheck itself fails", async () => {
    const metadata = { ...METADATA, title: "add stuff", description: "" };
    const provider = makeProvider({
      getPRMetadata: vi
        .fn()
        .mockResolvedValueOnce(metadata)
        .mockRejectedValue(new Error("502 bad gateway")),
    });

    await expect(runPrReview(draftingPlatform(provider))).rejects.toThrow(
      /could not recheck the PR head/,
    );
    expectNoWrites(provider);
  });

  it("never keeps an upstream error body in the stale-run error or the logs", async () => {
    const SENTINEL = "SENTINEL-upstream-body-7f3a";
    const metadata = { ...METADATA, title: "add stuff", description: "" };
    const upstream = Object.assign(new Error(`GitLab API error 502: Bad Gateway - ${SENTINEL}`), {
      status: 502,
      body: SENTINEL,
    });
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValueOnce(metadata).mockRejectedValue(upstream),
    });

    const err = (await runPrReview(draftingPlatform(provider)).catch((e: unknown) => e)) as Error;

    expect(err.message).toMatch(/could not recheck the PR head/);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify({ message: err.message, stack: err.stack })).not.toContain(SENTINEL);
    expect(JSON.stringify(Object.entries(err))).not.toContain(SENTINEL);
    const logged = JSON.stringify(
      [...mocks.logWarn.mock.calls, ...mocks.logInfo.mock.calls],
      (_k, v: unknown) =>
        v instanceof Error ? { message: v.message, stack: v.stack, cause: String(v.cause) } : v,
    );
    expect(logged).not.toContain(SENTINEL);
    expectNoWrites(provider);
  });

  it("uses the provider's side-effect-free revision check instead of refetching metadata", async () => {
    const metadata = { ...METADATA, title: "add stuff", description: "" };
    const checkRevisionUnchanged = vi
      .fn()
      .mockResolvedValue("the MR diff refs changed (base, start or head)");
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue(metadata),
      checkRevisionUnchanged,
    });

    await expect(runPrReview(draftingPlatform(provider))).rejects.toThrow(/diff refs changed/);

    expect(checkRevisionUnchanged).toHaveBeenCalledWith({ headSha: HEAD, targetBranch: "main" });
    expect(provider.getPRMetadata).toHaveBeenCalledTimes(1);
    expectNoWrites(provider);
  });

  it("redacts a failing provider revision check too", async () => {
    const SENTINEL = "SENTINEL-gitlab-body-91c2";
    const provider = makeProvider({
      checkRevisionUnchanged: vi.fn().mockRejectedValue(new Error(SENTINEL)),
    });

    const err = (await runPrReview(makePlatform(provider)).catch((e: unknown) => e)) as Error;

    expect(err.message).toMatch(/could not recheck the PR head/);
    expect(`${err.message}${err.stack}${String(err.cause)}`).not.toContain(SENTINEL);
    expectNoWrites(provider);
  });

  it("stops when the target branch changed under the same head", async () => {
    const provider = makeProvider({
      getPRMetadata: vi
        .fn()
        .mockResolvedValueOnce({ ...METADATA })
        .mockResolvedValue({ ...METADATA, targetBranch: "release" }),
    });

    await expect(runPrReview(makePlatform(provider))).rejects.toThrow(
      /target changed from main to release/,
    );
    expectNoWrites(provider);
  });

  it("rechecks a stable head after the full diff and before deleting comments", async () => {
    const order: string[] = [];
    const provider = makeProvider({
      getPRMetadata: vi.fn(async () => {
        order.push("metadata");
        return { ...METADATA };
      }),
      getDiff: vi.fn(async () => {
        order.push("diff");
        return [PATCH];
      }),
      deleteExistingBotComments: vi.fn(async () => {
        order.push("delete");
      }),
    });

    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);

    expect(order).toEqual(["metadata", "diff", "metadata", "delete"]);
    expect(mocks.runMultiCallReview).toHaveBeenCalledTimes(1);
  });

  it("keeps the unpinned fallback without a recheck when the head sha was never known", async () => {
    const { headSha: _omitted, ...withoutHead } = METADATA;
    const provider = makeProvider({ getPRMetadata: vi.fn().mockResolvedValue(withoutHead) });

    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);

    expect(provider.getPRMetadata).toHaveBeenCalledTimes(1);
    expect(mocks.runMultiCallReview).toHaveBeenCalledTimes(1);
  });

  it("does not recheck a pinned incremental delta", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
    });

    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);

    expect(provider.getDiffSinceSha).toHaveBeenCalledWith("old", HEAD);
    expect(provider.getPRMetadata).toHaveBeenCalledTimes(1);
  });
});

describe("runPrReview captured revision strategy", () => {
  function iterationStrategy(overrides: Record<string, unknown> = {}) {
    return {
      readState: vi.fn(async () => ({ lastReviewed: null, current: "7" })),
      getDiffSince: vi.fn(async () => [PATCH]),
      marker: (current: string) => ({ lastReviewedIteration: current }),
      targetMergedSince: vi.fn(async () => false),
      getFullDiff: vi.fn(async (current: string | null) => ({
        patches: [PATCH],
        revision: current,
      })),
      isStillCurrent: vi.fn(async () => true),
      ...overrides,
    };
  }

  function expectNoWrites(provider: ReturnType<typeof makeProvider>) {
    expect(provider.deleteExistingBotComments).not.toHaveBeenCalled();
    expect(provider.postSummaryComment).not.toHaveBeenCalled();
    expect(provider.postInlineComments).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
  }

  it("reads the full diff at the captured revision through the strategy", async () => {
    const provider = makeProvider();
    const incremental = iterationStrategy();

    await expect(runPrReview(makePlatform(provider, { incremental }))).resolves.toBe(0);

    expect(incremental.getFullDiff).toHaveBeenCalledWith(
      "7",
      expect.objectContaining({ headSha: HEAD }),
    );
    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(incremental.isStillCurrent).toHaveBeenCalledWith("7");
    expect(provider.postSummaryComment).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ lastReviewedIteration: "7" }),
    );
  });

  it("does not close old threads when a newer revision lands during a full read", async () => {
    const provider = makeProvider();
    const incremental = iterationStrategy({ isStillCurrent: vi.fn(async () => false) });

    await expect(runPrReview(makePlatform(provider, { incremental }))).rejects.toThrow(
      /revision 7 is no longer the latest/,
    );
    expectNoWrites(provider);
  });

  it("does not close old threads when a push lands during an incremental read", async () => {
    const provider = makeProvider();
    const incremental = iterationStrategy({
      readState: vi.fn(async () => ({ lastReviewed: "6", current: "7" })),
      isStillCurrent: vi.fn(async () => false),
    });

    await expect(runPrReview(makePlatform(provider, { incremental }))).rejects.toThrow(
      /revision 7 is no longer the latest/,
    );
    expect(incremental.targetMergedSince).toHaveBeenCalledWith(
      "6",
      "7",
      expect.objectContaining({ targetBranch: "main" }),
    );
    expect(incremental.getDiffSince).toHaveBeenCalledWith(
      "6",
      "7",
      expect.objectContaining({ headSha: HEAD }),
    );
    expectNoWrites(provider);
  });

  it("stops without the upstream body when the currency check fails", async () => {
    const SENTINEL = "SENTINEL-ado-body-55e1";
    const provider = makeProvider();
    const incremental = iterationStrategy({
      isStillCurrent: vi.fn().mockRejectedValue(new Error(SENTINEL)),
    });

    const err = (await runPrReview(makePlatform(provider, { incremental })).catch(
      (e: unknown) => e,
    )) as Error;

    expect(err.message).toMatch(/could not confirm revision 7 is still the latest/);
    expect(`${err.message}${err.stack}${String(err.cause)}`).not.toContain(SENTINEL);
    expectNoWrites(provider);
  });

  it("skips the currency check when no revision was captured", async () => {
    const provider = makeProvider();
    const incremental = iterationStrategy({
      readState: vi.fn(async () => ({ lastReviewed: null, current: null })),
    });

    await expect(runPrReview(makePlatform(provider, { incremental }))).resolves.toBe(0);

    expect(incremental.isStillCurrent).not.toHaveBeenCalled();
    expect(incremental.getFullDiff).toHaveBeenCalledWith(null, expect.any(Object));
  });

  it("rechecks the revision a fallback full read selected before closing threads", async () => {
    const provider = makeProvider();
    const incremental = iterationStrategy({
      readState: vi.fn(async () => ({ lastReviewed: null, current: null })),
      getFullDiff: vi.fn(async () => ({ patches: [PATCH], revision: "8" })),
      isStillCurrent: vi.fn(async () => false),
    });

    await expect(runPrReview(makePlatform(provider, { incremental }))).rejects.toThrow(
      /revision 8 is no longer the latest/,
    );
    expect(incremental.isStillCurrent).toHaveBeenCalledWith("8");
    expectNoWrites(provider);
  });

  it("stops before writes when the strategy refuses a delta at another head", async () => {
    const provider = makeProvider();
    const incremental = iterationStrategy({
      readState: vi.fn(async () => ({ lastReviewed: "6", current: "7" })),
      getDiffSince: vi.fn().mockRejectedValue(new Error("iteration 7 is not the captured head")),
    });

    await expect(runPrReview(makePlatform(provider, { incremental }))).rejects.toThrow(
      /not the captured head/,
    );
    expect(incremental.getFullDiff).not.toHaveBeenCalled();
    expectNoWrites(provider);
  });
});

describe("runPrReview shared investigation context", () => {
  async function setupRepo(): Promise<{ path: string; headSha: string }> {
    const path = await mkdtemp(join(tmpdir(), "rusty-pipeline-ctx-"));
    tempDirs.push(path);
    const env = gitEnv({
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    });
    const git = (args: string[]) => execFileSync("git", args, { cwd: path, env }).toString().trim();
    git(["init", "--initial-branch=main", "--quiet"]);
    git(["config", "commit.gpgsign", "false"]);
    await writeFile(join(path, "index.ts"), "export const fromCheckout = 1;\n");
    git(["add", "."]);
    git(["commit", "-m", "head", "--quiet"]);
    return { path, headSha: git(["rev-parse", "HEAD"]) };
  }

  function makeGraph() {
    return {
      dir: "/tmp/graph",
      explore: vi.fn(async () => "explored"),
      node: vi.fn(async () => "node"),
      dispose: vi.fn(async () => undefined),
    };
  }

  function emptyDescriptionPlatform(provider: ReturnType<typeof makeProvider>, extra = {}) {
    return makePlatform(provider, { generateDescription: true, ...extra });
  }

  it("reads a source file from the provider once across review and description", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      getFileContent: vi.fn(async (path: string) => (path === PATCH.path ? "body" : null)),
    });
    let reviewRead: string | null | undefined;
    mocks.runMultiCallReview.mockImplementationOnce(async (...args: any[]) => {
      reviewRead = (await args[4].toolCache.getFileContent(PATCH.path)).content;
      return review();
    });
    let descriptionRead: string | null | undefined;
    mocks.generatePRDescription.mockImplementationOnce(async (...args: any[]) => {
      descriptionRead = await args[3].investigation.getFileContent(PATCH.path);
      return { markdown: "generated", modelUsed: "m", tokenCount: 1 };
    });

    await runPrReview(emptyDescriptionPlatform(provider));

    expect(reviewRead).toBe("body");
    expect(descriptionRead).toBe("body");
    const sourceReads = provider.getFileContent.mock.calls.filter(([path]) => path === PATCH.path);
    expect(sourceReads).toEqual([[PATCH.path, HEAD, "commit"]]);
  });

  it("hands the description a view with no graph access that never starts indexing", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi
        .fn()
        .mockResolvedValue({ ...METADATA, headSha: repo.headSha, description: "" }),
    });
    let view: any;
    mocks.generatePRDescription.mockImplementationOnce(async (...args: any[]) => {
      view = args[3].investigation;
      return { markdown: "generated", modelUsed: "m", tokenCount: 1 };
    });

    await runPrReview(emptyDescriptionPlatform(provider, { workspacePath: repo.path }));

    expect(view).not.toHaveProperty("peekGraph");
    expect(Object.keys(view.tools).sort()).toEqual([
      "getFileContext",
      "gitHistory",
      "pinned",
      "searchCode",
      "searchScope",
    ]);
    expect(mocks.prepareCodeGraph).not.toHaveBeenCalled();
  });

  async function captureView(platform: ReturnType<typeof makePlatform>) {
    let view: any;
    mocks.generatePRDescription.mockImplementationOnce(async (...args: any[]) => {
      view = args[3].investigation;
      return { markdown: "generated", modelUsed: "m", tokenCount: 1 };
    });
    await runPrReview(platform);
    return view;
  }

  it("marks reads pinned to the head commit as exact in the writer view", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    const view = await captureView(emptyDescriptionPlatform(provider));

    expect(view.approximate).toBe(false);
  });

  it("spends no tokens on a branch-only run, whose body could not record its head", async () => {
    const { headSha: _omitted, ...withoutHead } = METADATA;
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...withoutHead, description: "" }),
    });

    await runPrReview(emptyDescriptionPlatform(provider));

    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledWith(
      { reason: "unknown-revision" },
      "skipped the description update",
    );
  });

  it("marks an approximate checkout as approximate in the writer view", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    const view = await captureView(
      emptyDescriptionPlatform(provider, { workspacePath: repo.path }),
    );

    expect(mocks.runMultiCallReview.mock.calls[0][4].checkout.approximate).toBe(true);
    expect(view.approximate).toBe(true);
  });

  it("marks an exact checkout as exact in the writer view", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi
        .fn()
        .mockResolvedValue({ ...METADATA, headSha: repo.headSha, description: "" }),
    });

    const view = await captureView(
      emptyDescriptionPlatform(provider, { workspacePath: repo.path }),
    );

    expect(view.approximate).toBe(false);
  });

  it("treats a head-pinned remote read as pinned but withholds its link-resolving file reads", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    const view = await captureView(emptyDescriptionPlatform(provider));

    expect(view.tools.pinned).toBe(true);
    expect(view.tools.searchScope).toBe("remote");
    // the hosted contents API follows in-repo links, so it cannot promise the exact blob
    expect(view.tools.getFileContext()).toBeNull();
    expect(view.tools.searchCode()).not.toBeNull();
    expect(view.tools).not.toHaveProperty("exploreCode");
    expect(view.commitRange).toBeUndefined();
  });

  it("gives an exact full-history checkout reads, history and a validated commit range", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi
        .fn()
        .mockResolvedValue({ ...METADATA, headSha: repo.headSha, description: "" }),
    });

    const view = await captureView(
      emptyDescriptionPlatform(provider, { workspacePath: repo.path }),
    );

    expect(view.tools.pinned).toBe(true);
    expect(view.tools.searchScope).toBe("pr-head");
    expect(view.tools.getFileContext()).not.toBeNull();
    expect(view.tools.gitHistory()).not.toBeNull();
    // never builds the graph for the writer
    expect(view.tools).not.toHaveProperty("exploreCode");
    expect(mocks.prepareCodeGraph).not.toHaveBeenCalled();
    expect(view.commitRange).toEqual({
      repoPath: repo.path,
      targetSha: repo.headSha,
      headSha: repo.headSha,
    });
  });

  it("does not treat an approximate checkout as pinned", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    const view = await captureView(
      emptyDescriptionPlatform(provider, { workspacePath: repo.path }),
    );

    expect(view.tools.pinned).toBe(false);
    expect(view.tools.getFileContext()).toBeNull();
    // the merge commit is not the PR head, so it is not searched either
    expect(view.tools.searchCode()).toBeNull();
    expect(view.commitRange).toBeUndefined();
  });

  it("answers the writer's hosted searches from the review's cache until the review is done", async () => {
    const gate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const reviewSearched = gate();
    const writerSearched = gate();
    let early: string[] = [];
    let late = "";
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      searchCode: vi.fn(async (q: string) => [{ file: `${q}.ts`, line: 1, content: q }]),
    });
    mocks.runMultiCallReview.mockImplementationOnce(async (...args: any[]) => {
      await args[4].toolCache.searchCode("cached");
      reviewSearched.resolve();
      await writerSearched.promise;
      return review();
    });
    mocks.generatePRDescription.mockImplementationOnce(async (...args: any[]) => {
      const search = args[3].investigation.tools.searchCode();
      const run = (query: string) =>
        search.execute({ query }, { toolCallId: "t", messages: [] }).then(JSON.stringify);
      await reviewSearched.promise;
      early = [await run("cached"), await run("miss")];
      writerSearched.resolve();
      // the review has returned and published by the time its summary is posted
      await vi.waitFor(() => expect(provider.postSummaryComment).toHaveBeenCalled());
      late = await run("late");
      return { markdown: "generated", modelUsed: "m", tokenCount: 1 };
    });

    await runPrReview(emptyDescriptionPlatform(provider));

    expect(early[0]).toContain("cached.ts");
    expect(early[1]).toContain('"unavailable":true');
    expect(late).toContain("late.ts");
    expect(provider.searchCode.mock.calls.map(([q]) => q)).toEqual(["cached", "late"]);
  });

  it("sets up no description budget or tools when the writer is off", async () => {
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: false }));
    await runPrReview(
      makePlatform(
        makeProvider({
          getPRMetadata: vi.fn().mockResolvedValue({
            ...METADATA,
            description: "A real human description of the change.",
          }),
        }),
        { generateDescription: true },
      ),
    );

    expect(mocks.resolveDescriptionBudget).not.toHaveBeenCalled();
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "text"],
    ["text", "text"],
    ["mermaid", "mermaid"],
  ] as const)(
    "passes the platform's diagram format %s to the writer as %s",
    async (format, expected) => {
      mocks.generatePRDescription.mockResolvedValueOnce({
        markdown: "generated",
        modelUsed: "m",
        tokenCount: 1,
      });
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      });

      await runPrReview(
        makePlatform(provider, {
          generateDescription: true,
          ...(format && { descriptionDiagramFormat: format }),
        }),
      );

      expect(mocks.generatePRDescription.mock.calls[0][3].diagramFormat).toBe(expected);
    },
  );

  it("sizes the budget on every selected patch but never shows ignored files to the writer", async () => {
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "generated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const ignored: FilePatch = {
      ...PATCH,
      path: "vendor/SECRET_IGNORED.js",
      hunks: [
        { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, content: "+SECRET_IGNORED_BODY" },
      ],
    };
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue([PATCH, ignored]),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(
      makePlatform(provider, {
        generateDescription: true,
        config: { style: "balanced", focusAreas: [], ignorePatterns: ["vendor/**"] },
      }),
    );

    const [patches, , , options] = mocks.generatePRDescription.mock.calls[0];
    expect(JSON.stringify(patches)).not.toContain("SECRET_IGNORED");
    expect(options.filteredOut).toBe(1);
    // two top-level directories in the selected set make this a broad change
    expect(options.maxSteps).toBe(10);
  });

  it("hides the paths its tools refuse from the writer's inventory, leaving the review's own", async () => {
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "generated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const casedAlias: FilePatch = { ...PATCH, path: "Vendor/CASED_ALIAS.js" };
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue([PATCH, casedAlias]),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(
      makePlatform(provider, {
        generateDescription: true,
        config: { style: "balanced", focusAreas: [], ignorePatterns: ["vendor/**"] },
      }),
    );

    const [patches, , , options] = mocks.generatePRDescription.mock.calls[0];
    expect(JSON.stringify(patches)).not.toContain("CASED_ALIAS");
    expect(options.filteredOut).toBe(1);
    const reviewed = mocks.runMultiCallReview.mock.calls[0][0] as FilePatch[];
    expect(reviewed.map((p) => p.path)).toEqual(["src/index.ts", "Vendor/CASED_ALIAS.js"]);
  });

  it("lists a binary the patterns keep for the writer while the review still skips it", async () => {
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown: "generated",
      modelUsed: "m",
      tokenCount: 1,
    });
    const binary: FilePatch = { ...PATCH, path: "assets/logo.png", hunks: [], isBinary: true };
    const ignoredBinary: FilePatch = { ...binary, path: "vendor/SECRET_BLOB.bin" };
    // a name an adapter decoded to U+FFFD cannot be told apart from undecodable bytes
    const ambiguousBinary: FilePatch = { ...binary, path: "assets/x\uFFFD.png" };
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue([PATCH, binary, ignoredBinary, ambiguousBinary]),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(
      makePlatform(provider, {
        generateDescription: true,
        config: { style: "balanced", focusAreas: [], ignorePatterns: ["vendor/**"] },
      }),
    );

    const [patches, , , options] = mocks.generatePRDescription.mock.calls[0];
    expect((patches as FilePatch[]).map((p) => p.path)).toEqual([
      "src/index.ts",
      "assets/logo.png",
    ]);
    expect(JSON.stringify(patches)).not.toContain("SECRET_BLOB");
    expect(JSON.stringify(patches)).not.toContain("\uFFFD");
    expect(options.filteredOut).toBe(2);
    // the required review's own selection is unchanged: no binaries, no ignored files
    const reviewed = mocks.runMultiCallReview.mock.calls[0][0] as FilePatch[];
    expect(reviewed.map((p) => p.path)).toEqual(["src/index.ts"]);
  });

  it("keeps a borrowed index alive until the review settles, then disposes it once", async () => {
    const repo = await setupRepo();
    const graph = makeGraph();
    mocks.prepareCodeGraph.mockResolvedValue(graph);
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: repo.headSha }),
    });
    let disposedDuringReview: boolean | undefined;
    mocks.runMultiCallReview.mockImplementationOnce(async (...args: any[]) => {
      const borrowed = await args[4].acquireGraph();
      await borrowed.dispose();
      await borrowed.explore("flow");
      disposedDuringReview = graph.dispose.mock.calls.length > 0;
      return review();
    });

    await runPrReview(makePlatform(provider, { workspacePath: repo.path }));

    expect(disposedDuringReview).toBe(false);
    expect(mocks.prepareCodeGraph).toHaveBeenCalledTimes(1);
    expect(graph.explore).toHaveBeenCalledWith("flow");
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });

  it("does not index a run whose review never asks for the graph", async () => {
    const repo = await setupRepo();
    const provider = makeProvider({
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: repo.headSha }),
    });

    await runPrReview(makePlatform(provider, { workspacePath: repo.path }));

    expect(mocks.prepareCodeGraph).not.toHaveBeenCalled();
  });

  it("disposes after a thrown review and a cancelled writer, keeping the review error", async () => {
    const repo = await setupRepo();
    const graph = makeGraph();
    graph.dispose.mockRejectedValue(new Error("rm failed"));
    mocks.prepareCodeGraph.mockResolvedValue(graph);
    const provider = makeProvider({
      getPRMetadata: vi
        .fn()
        .mockResolvedValue({ ...METADATA, headSha: repo.headSha, description: "" }),
    });
    let writerSettled = false;
    let disposedBeforeWriterSettled: boolean | undefined;
    mocks.generatePRDescription.mockImplementationOnce(
      (...args: any[]) =>
        new Promise((_resolve, reject) => {
          args[3].abortSignal.addEventListener("abort", () => {
            setTimeout(() => {
              disposedBeforeWriterSettled = graph.dispose.mock.calls.length > 0;
              writerSettled = true;
              reject(new Error("aborted"));
            }, 5);
          });
        }),
    );
    mocks.runMultiCallReview.mockImplementationOnce(async (...args: any[]) => {
      await args[4].acquireGraph();
      // let the ticket gate open so the writer is in flight when the review fails
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("review boom");
    });

    await expect(
      runPrReview(emptyDescriptionPlatform(provider, { workspacePath: repo.path })),
    ).rejects.toThrow("review boom");

    expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
    expect(writerSettled).toBe(true);
    expect(disposedBeforeWriterSettled).toBe(false);
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("runPrReview opengrep", () => {
  const OPEN_GREP_FINDING = {
    ruleId: "r",
    file: PATCH.path,
    startLine: 1,
    endLine: 1,
    message: "m",
    severity: "error",
  };

  it("feeds findings to triage and the review, and records the stats", async () => {
    mocks.isCascadeEnabled.mockReturnValue(true);
    mocks.runOpenGrep.mockResolvedValue({
      available: true,
      findings: [OPEN_GREP_FINDING],
      rawCount: 1,
    });
    mocks.runTriage.mockResolvedValue({
      files: [{ path: PATCH.path, classification: "deep-review", reason: "r" }],
      modelUsed: "t",
      tokenCount: 5,
    });
    const provider = makeProvider();

    await runPrReview(makePlatform(provider));

    expect(mocks.runTriage).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ path: PATCH.path })]),
      [OPEN_GREP_FINDING],
    );
    expect(mocks.runCascadeReview.mock.calls[0][5].openGrepFindings).toEqual([OPEN_GREP_FINDING]);
  });

  it("warns when the scan fails and still reviews", async () => {
    mocks.runOpenGrep.mockResolvedValue({
      available: false,
      findings: [],
      rawCount: 0,
      error: "scan blew up",
    });

    await expect(runPrReview(makePlatform(makeProvider()))).resolves.toBe(0);

    expect(mocks.logWarn).toHaveBeenCalledWith(
      { error: "scan blew up" },
      expect.stringContaining("opengrep"),
    );
    expect(mocks.runMultiCallReview).toHaveBeenCalled();
  });
});

describe("runPrReview posting", () => {
  it("posts only findings that anchor to the diff, and never line 0", async () => {
    const anchored = finding({ line: 1 });
    mocks.runMultiCallReview.mockResolvedValue(
      review([anchored, finding({ line: 0, message: "file level" }), finding({ line: 999 })]),
    );
    const provider = makeProvider();

    await runPrReview(makePlatform(provider));

    expect(provider.postInlineComments).toHaveBeenCalledWith([anchored]);
  });

  it("does not call postInlineComments when nothing anchors", async () => {
    const provider = makeProvider();

    await runPrReview(makePlatform(provider));

    expect(provider.postInlineComments).not.toHaveBeenCalled();
    expect(provider.postSummaryComment).toHaveBeenCalledTimes(1);
  });

  it("embeds the marker and prior context in the summary", async () => {
    const provider = makeProvider();

    await runPrReview(makePlatform(provider));

    const options = provider.postSummaryComment.mock.calls[0][1];
    expect(options.lastReviewedSha).toBe(HEAD);
    expect(options.priorContext).toBeDefined();
  });
});

describe("runPrReview exit code", () => {
  it("returns 1 only for a critical finding with failOnCritical on", async () => {
    mocks.runMultiCallReview.mockResolvedValue(review([finding({ severity: "critical" })]));
    await expect(runPrReview(makePlatform(makeProvider(), { failOnCritical: true }))).resolves.toBe(
      1,
    );
    await expect(
      runPrReview(makePlatform(makeProvider(), { failOnCritical: false })),
    ).resolves.toBe(0);

    mocks.runMultiCallReview.mockResolvedValue(review([finding({ severity: "warning" })]));
    await expect(runPrReview(makePlatform(makeProvider(), { failOnCritical: true }))).resolves.toBe(
      0,
    );
  });
});

describe("runTriagedReview", () => {
  const base = {
    patches: [PATCH],
    config: { style: "balanced" as const, focusAreas: [], ignorePatterns: [] },
    metadata: METADATA,
    tickets: undefined,
    fetchSourceFile: vi.fn().mockResolvedValue(null),
    options: { sourceRef: "feature/x" },
  };

  async function gatewayCall(model: string) {
    const actual = await vi.importActual<typeof ModelModule>("../agent/model.js");
    mocks.resolveModel.mockImplementationOnce(actual.resolveModel);
    return generateProse({
      modelConfig: { type: "router", model: `openrouter/${model}` },
      system: "Review",
      prompt: "Check changes",
      settings: {},
    });
  }

  function gatewayReply(cost?: number) {
    return Response.json({
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: {
        cost,
        prompt_tokens: 10000,
        completion_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 2000, cache_write_tokens: 1000 },
        completion_tokens_details: { reasoning_tokens: 300 },
      },
    });
  }

  it("combines reported charges and cache-aware estimates without mixing concurrent reviews", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test");
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      if (init.body.includes("unknown/free")) return gatewayReply(0);
      return gatewayReply(init.body.includes("sonnet-4.6") ? 0.12 : undefined);
    });
    mocks.runMultiCallReview
      .mockImplementationOnce(async () => {
        await gatewayCall("anthropic/claude-sonnet-4.6");
        await gatewayCall("anthropic/claude-sonnet-4-6");
        return review();
      })
      .mockImplementationOnce(async () => {
        await gatewayCall("unknown/free");
        return review();
      });

    const [paid, free] = await Promise.all([runTriagedReview(base), runTriagedReview(base)]);
    expect(paid.estimatedCostUsd).toBeCloseTo(0.16035, 7);
    expect(free.estimatedCostUsd).toBe(0);
  });

  it("omits the entire total when one model has no charge or known rates", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(gatewayReply(0.12)).mockResolvedValueOnce(gatewayReply()),
    );
    mocks.runMultiCallReview.mockImplementationOnce(async () => {
      await gatewayCall("unknown/paid");
      await gatewayCall("unknown/unpriced");
      return review();
    });

    expect((await runTriagedReview(base)).estimatedCostUsd).toBeUndefined();
  });

  it("runs a plain multi-call review when the cascade is off", async () => {
    await runTriagedReview(base);

    expect(mocks.runTriage).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview).toHaveBeenCalledTimes(1);
  });

  it("falls back to a multi-call review when triage throws", async () => {
    mocks.isCascadeEnabled.mockReturnValue(true);
    mocks.runTriage.mockRejectedValue(new Error("triage down"));

    await runTriagedReview(base);

    expect(mocks.runCascadeReview).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview).toHaveBeenCalledTimes(1);
  });

  it("splits by triage class, expands only deep files, and records triage stats", async () => {
    mocks.isCascadeEnabled.mockReturnValue(true);
    const skimmed = { ...PATCH, path: "docs/a.md" };
    mocks.runTriage.mockResolvedValue({
      files: [
        { path: PATCH.path, classification: "deep-review", reason: "r" },
        { path: skimmed.path, classification: "skim", reason: "r" },
      ],
      modelUsed: "t",
      tokenCount: 5,
    });
    const fetchSourceFile = vi.fn().mockResolvedValue(null);

    const result = await runTriagedReview({ ...base, patches: [PATCH, skimmed], fetchSourceFile });

    const [skim, deep] = mocks.runCascadeReview.mock.calls[0];
    expect(skim.map((p: FilePatch) => p.path)).toEqual([skimmed.path]);
    expect(deep.map((p: FilePatch) => p.path)).toEqual([PATCH.path]);
    expect(fetchSourceFile).not.toHaveBeenCalledWith(skimmed.path);
    expect(result.triageStats).toEqual({
      filesSkipped: 0,
      filesSkimmed: 1,
      filesDeepReviewed: 1,
      triageModelUsed: "t",
      triageTokenCount: 5,
    });
  });

  it("forwards config.conventionFile to runCascadeReview when cascade is enabled", async () => {
    mocks.isCascadeEnabled.mockReturnValue(true);
    mocks.runTriage.mockResolvedValue({
      files: [{ path: PATCH.path, classification: "deep-review", reason: "r" }],
      modelUsed: "t",
      tokenCount: 5,
    });

    await runTriagedReview({
      ...base,
      config: { ...base.config, conventionFile: "cascade rules" },
    });

    expect(mocks.runCascadeReview.mock.calls[0][2].conventionFile).toBe("cascade rules");
  });
});

describe("runPrReview risk policy", () => {
  const assessment = {
    scope: "everyone" as const,
    detectability: "silent" as const,
    reversibility: "repair" as const,
    reasons: ["migration"],
    justification: "rewrites a status column for every row",
    level: "high" as const,
  };
  const lowAssessment = {
    ...assessment,
    scope: "one_user" as const,
    detectability: "immediate" as const,
    reversibility: "redeploy" as const,
    level: "low" as const,
  };
  const envPolicy = { enabled: true, labelPrefix: "risk:", requireLabel: true };

  function riskProvider(labels: string[] | Error, files: Record<string, string> = {}) {
    return makeProvider({
      getFileContent: vi.fn().mockImplementation(async (path: string) => files[path] ?? null),
      getLabels:
        labels instanceof Error
          ? vi.fn().mockRejectedValue(labels)
          : vi.fn().mockResolvedValue(labels),
      postStandaloneComment: vi.fn().mockResolvedValue(undefined),
      closeStandaloneComments: vi.fn().mockResolvedValue(undefined),
    }) as ReturnType<typeof makeProvider> & {
      getLabels: ReturnType<typeof vi.fn>;
      postStandaloneComment: ReturnType<typeof vi.fn>;
      closeStandaloneComments: ReturnType<typeof vi.fn>;
    };
  }

  beforeEach(() => {
    mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: assessment });
  });

  it("asks for an assessment and reads the label when the env policy is on", async () => {
    const provider = riskProvider(["risk:high"]);
    await expect(runPrReview(makePlatform(provider, { riskPolicy: envPolicy }))).resolves.toBe(0);
    expect(mocks.runMultiCallReview.mock.calls[0][1].assessRisk).toBe(true);
    expect(provider.postSummaryComment.mock.calls[0][0]).toContain("## Risk: High\n");
    expect(provider.postStandaloneComment).not.toHaveBeenCalled();
  });

  it("does nothing when no policy is configured anywhere", async () => {
    const provider = riskProvider(["risk:low"]);
    await runPrReview(makePlatform(provider));
    expect(mocks.runMultiCallReview.mock.calls[0][1].assessRisk).toBeUndefined();
    expect(provider.getLabels).not.toHaveBeenCalled();
  });

  it("opens a disagreement thread when the bot rates higher, without failing", async () => {
    const provider = riskProvider(["risk:low"]);
    await expect(runPrReview(makePlatform(provider, { riskPolicy: envPolicy }))).resolves.toBe(0);
    expect(provider.postSummaryComment.mock.calls[0][0]).toContain(
      "## Risk: High (author says Low)",
    );
    expect(provider.postStandaloneComment.mock.calls[0][0]).toContain("## Risk label disagreement");
    expect(provider.postStandaloneComment.mock.calls[0][1]).toEqual({ tag: "risk-disagreement" });
  });

  it("does not argue when the author rates higher than the bot", async () => {
    mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: lowAssessment });
    const provider = riskProvider(["risk:high"]);
    await runPrReview(makePlatform(provider, { riskPolicy: envPolicy }));
    expect(provider.postStandaloneComment).not.toHaveBeenCalled();
  });

  it("posts the review, then fails when the label is missing or doubled", async () => {
    const missing = riskProvider(["bug"]);
    await expect(runPrReview(makePlatform(missing, { riskPolicy: envPolicy }))).resolves.toBe(1);
    expect(missing.postSummaryComment).toHaveBeenCalled();
    expect(missing.postStandaloneComment.mock.calls[0][0]).toContain("## Risk label required");
    expect(missing.postStandaloneComment.mock.calls[0][1]).toEqual({ tag: "risk-label" });

    const doubled = riskProvider(["risk:low", "risk:high"]);
    await expect(runPrReview(makePlatform(doubled, { riskPolicy: envPolicy }))).resolves.toBe(1);
    expect(doubled.postStandaloneComment.mock.calls[0][0]).toContain("more than one risk label");
  });

  it("does not fail when enforcement is off, labels cannot be read, or the platform has none", async () => {
    const lenient = riskProvider([]);
    await expect(
      runPrReview(makePlatform(lenient, { riskPolicy: { ...envPolicy, requireLabel: false } })),
    ).resolves.toBe(0);
    expect(lenient.postStandaloneComment).not.toHaveBeenCalled();

    const broken = riskProvider(new Error("403"));
    await expect(runPrReview(makePlatform(broken, { riskPolicy: envPolicy }))).resolves.toBe(0);

    const noLabels = makeProvider();
    await expect(runPrReview(makePlatform(noLabels, { riskPolicy: envPolicy }))).resolves.toBe(0);
    expect(mocks.runMultiCallReview.mock.calls.at(-1)?.[1].assessRisk).toBe(true);
  });

  it("still enforces the label when the revision was already reviewed, without stacking reminders", async () => {
    const provider = riskProvider([]);
    provider.getLastReviewedSha.mockResolvedValue(HEAD);
    await expect(runPrReview(makePlatform(provider, { riskPolicy: envPolicy }))).resolves.toBe(1);
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
    expect(provider.closeStandaloneComments).toHaveBeenCalledWith("risk-label");
    expect(provider.postStandaloneComment.mock.calls[0][0]).toContain("## Risk label required");
    expect(provider.deleteExistingBotComments).not.toHaveBeenCalled();
  });

  it("clears the reminder and passes when the label arrives on an already-reviewed revision", async () => {
    const provider = riskProvider(["risk:low"]);
    provider.getLastReviewedSha.mockResolvedValue(HEAD);
    await expect(runPrReview(makePlatform(provider, { riskPolicy: envPolicy }))).resolves.toBe(0);
    expect(provider.closeStandaloneComments).toHaveBeenCalledWith("risk-label");
    expect(provider.postStandaloneComment).not.toHaveBeenCalled();
  });

  it("still enforces the label when the incremental delta has nothing reviewable", async () => {
    const missing = riskProvider([]);
    missing.getLastReviewedSha.mockResolvedValue("old");
    missing.getDiffSinceSha.mockResolvedValue([]);
    await expect(runPrReview(makePlatform(missing, { riskPolicy: envPolicy }))).resolves.toBe(1);
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
    expect(missing.postSummaryComment.mock.calls[0][0]).toContain("No reviewable changes");
    expect(missing.postStandaloneComment.mock.calls[0][0]).toContain("## Risk label required");

    const labelled = riskProvider(["risk:low"]);
    labelled.getLastReviewedSha.mockResolvedValue("old");
    labelled.getDiffSinceSha.mockResolvedValue([]);
    await expect(runPrReview(makePlatform(labelled, { riskPolicy: envPolicy }))).resolves.toBe(0);
    expect(labelled.postStandaloneComment).not.toHaveBeenCalled();
  });

  it("leaves other threads alone on the skip path when no policy is on", async () => {
    const provider = riskProvider([]);
    provider.getLastReviewedSha.mockResolvedValue(HEAD);
    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);
    expect(provider.closeStandaloneComments).not.toHaveBeenCalled();
  });

  it("reads the policy and rubric through the strict reader when the provider has one", async () => {
    const provider = riskProvider(["risk:low"]);
    const readFile = vi
      .fn()
      .mockImplementation(async (path: string) =>
        path === ".rusty-bot.json" ? JSON.stringify({ risk: { promptFile: "r.md" } }) : "# rubric",
      );
    (provider as unknown as { readFile: typeof readFile }).readFile = readFile;
    await runPrReview(makePlatform(provider));
    expect(readFile).toHaveBeenCalledWith(".rusty-bot.json", METADATA.targetBranch);
    expect(readFile).toHaveBeenCalledWith("r.md", METADATA.targetBranch);
    expect(provider.getFileContent).not.toHaveBeenCalledWith(
      ".rusty-bot.json",
      METADATA.targetBranch,
    );
    expect(mocks.runMultiCallReview.mock.calls[0][1].riskPrompt).toBe("# rubric");
  });

  it("fails the run when the strict reader cannot read the policy", async () => {
    const provider = riskProvider(["risk:low"]);
    (provider as unknown as { readFile: unknown }).readFile = vi
      .fn()
      .mockRejectedValue(new Error("Azure DevOps API error 503"));
    await expect(runPrReview(makePlatform(provider, { riskPolicy: envPolicy }))).rejects.toThrow(
      "503",
    );
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
  });

  it("keeps the prior pass's higher level on an incremental re-review", async () => {
    mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: lowAssessment });
    const provider = riskProvider(["risk:high"]);
    provider.getLastReviewedSha.mockResolvedValue("old");
    provider.getDiffSinceSha.mockResolvedValue([PATCH]);
    provider.getPriorReviewContext.mockResolvedValue({
      summary: "earlier",
      recommendation: "looks_good",
      findings: [],
      riskAssessment: assessment,
    });
    await runPrReview(makePlatform(provider, { riskPolicy: envPolicy }));
    expect(provider.postSummaryComment.mock.calls[0][0]).toContain("## Risk: High\n");
  });

  describe("from .rusty-bot.json on the target branch", () => {
    it("turns the policy on from the repo file when the platform has none", async () => {
      const provider = riskProvider(["risk:medium"], {
        ".rusty-bot.json": JSON.stringify({
          risk: { reasons: ["ui-only"], promptFile: ".rusty-bot/risk.md" },
        }),
        ".rusty-bot/risk.md": "# our rubric",
      });
      await runPrReview(makePlatform(provider));
      const config = mocks.runMultiCallReview.mock.calls[0][1];
      expect(config).toMatchObject({
        assessRisk: true,
        riskReasons: ["ui-only"],
        riskPrompt: "# our rubric",
      });
      expect(provider.getFileContent).toHaveBeenCalledWith(
        ".rusty-bot.json",
        METADATA.targetBranch,
      );
      expect(provider.getFileContent).toHaveBeenCalledWith(
        ".rusty-bot/risk.md",
        METADATA.targetBranch,
      );
      expect(provider.getLabels).toHaveBeenCalled();
    });

    it("overrides the platform policy in both directions", async () => {
      const off = riskProvider([], {
        ".rusty-bot.json": JSON.stringify({ risk: { enabled: false } }),
      });
      await expect(runPrReview(makePlatform(off, { riskPolicy: envPolicy }))).resolves.toBe(0);
      expect(mocks.runMultiCallReview.mock.calls[0][1].assessRisk).toBe(false);
      expect(off.getLabels).not.toHaveBeenCalled();

      const prefixed = riskProvider(["Risk/low"], {
        ".rusty-bot.json": JSON.stringify({ risk: { labelPrefix: "Risk/" } }),
      });
      await runPrReview(makePlatform(prefixed, { riskPolicy: { ...envPolicy, enabled: false } }));
      expect(prefixed.postSummaryComment.mock.calls[0][0]).toContain(
        "## Risk: High (author says Low)",
      );
      expect(prefixed.postStandaloneComment.mock.calls[0][0]).toContain("`Risk/low`");
    });

    it("fails the run on a malformed repo file or a missing rubric file", async () => {
      const malformed = riskProvider(["risk:low"], {
        ".rusty-bot.json": '{"risk": {"require_label": false}}',
      });
      await expect(runPrReview(makePlatform(malformed))).rejects.toThrow(/invalid repo config/);

      const missingRubric = riskProvider(["risk:low"], {
        ".rusty-bot.json": JSON.stringify({ risk: { promptFile: "missing.md" } }),
      });
      await expect(runPrReview(makePlatform(missingRubric))).rejects.toThrow(
        /promptFile "missing.md" not found/,
      );
      expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
    });
  });

  describe("repo level rules", () => {
    const rules = [
      { level: "high", anyReason: ["authz"] },
      { level: "high", any: { detectability: "silent", reversibility: "repair" } },
      {
        level: "low",
        all: { scope: "one_user", detectability: "immediate", reversibility: "redeploy" },
      },
      { level: "medium" },
    ];
    const loudEveryone = {
      ...lowAssessment,
      scope: "everyone" as const,
      reasons: ["infra"],
      // stored under the bot's default rules
      level: "high" as const,
    };

    it("hands the repo rules to the review", async () => {
      const provider = riskProvider(["risk:medium"], {
        ".rusty-bot.json": JSON.stringify({ risk: { rules } }),
      });
      await runPrReview(makePlatform(provider));
      expect(mocks.runMultiCallReview.mock.calls[0][1].riskRules).toEqual(rules);
    });

    it("leaves the default rules in place when the repo sets none", async () => {
      const provider = riskProvider(["risk:medium"], {
        ".rusty-bot.json": JSON.stringify({ risk: {} }),
      });
      await runPrReview(makePlatform(provider));
      expect(mocks.runMultiCallReview.mock.calls[0][1].riskRules).toBeUndefined();
    });

    it("re-derives the carried-forward level with the repo rules on an incremental review", async () => {
      mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: lowAssessment });
      const provider = riskProvider(["risk:medium"], {
        ".rusty-bot.json": JSON.stringify({ risk: { rules } }),
      });
      provider.getLastReviewedSha.mockResolvedValue("old");
      provider.getDiffSinceSha.mockResolvedValue([PATCH]);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: loudEveryone,
      });
      await runPrReview(makePlatform(provider));
      expect(provider.postSummaryComment.mock.calls[0][0]).toContain("## Risk: Medium\n");
    });

    it("lets a reason carried from the prior pass trigger anyReason after the merge", async () => {
      mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: lowAssessment });
      const provider = riskProvider(["risk:high"], {
        ".rusty-bot.json": JSON.stringify({ risk: { rules } }),
      });
      provider.getLastReviewedSha.mockResolvedValue("old");
      provider.getDiffSinceSha.mockResolvedValue([PATCH]);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: { ...lowAssessment, reasons: ["AuthZ"] },
      });
      await runPrReview(makePlatform(provider));
      expect(provider.postSummaryComment.mock.calls[0][0]).toContain("## Risk: High\n");
    });
  });

  describe("onLevel required reviewers", () => {
    const onLevel = {
      medium: { requiredReviewers: ["tech-lead@example.com"] },
      high: { requiredReviewers: ["security@example.com", "cto@example.com"] },
    };
    const mediumAssessment = {
      ...lowAssessment,
      scope: "one_feature" as const,
      level: "medium" as const,
    };

    function gatedProvider(labels: string[], policy: Record<string, unknown> = { onLevel }) {
      const provider = riskProvider(labels, {
        ".rusty-bot.json": JSON.stringify({ risk: policy }),
      }) as ReturnType<typeof riskProvider> & { addRequiredReviewers: ReturnType<typeof vi.fn> };
      provider.addRequiredReviewers = vi
        .fn()
        .mockResolvedValue({ added: [], unchanged: [], skippedAuthor: [] });
      return provider;
    }

    it("acts on the bot's level when it is higher than the author's", async () => {
      const provider = gatedProvider(["risk:low"]);
      await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);
      expect(provider.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });

    it("acts on the author's level when it is higher than the bot's", async () => {
      mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: mediumAssessment });
      const provider = gatedProvider(["risk:high"]);
      await runPrReview(makePlatform(provider));
      expect(provider.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });

    it("runs only the entry for the effective level, and nothing for a level without one", async () => {
      mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: mediumAssessment });
      const medium = gatedProvider(["risk:low"]);
      await runPrReview(makePlatform(medium));
      expect(medium.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "tech-lead@example.com",
      ]);

      mocks.runMultiCallReview.mockResolvedValue({ ...review(), riskAssessment: lowAssessment });
      const low = gatedProvider(["risk:low"]);
      await runPrReview(makePlatform(low));
      expect(low.addRequiredReviewers).not.toHaveBeenCalled();
    });

    it("acts on the bot's level alone when the label is missing, and still fails the label gate", async () => {
      const provider = gatedProvider([]);
      await expect(runPrReview(makePlatform(provider))).resolves.toBe(1);
      expect(provider.addRequiredReviewers).toHaveBeenCalledWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });

    it("does nothing when the policy is disabled", async () => {
      const provider = gatedProvider(["risk:high"], { enabled: false, onLevel });
      await runPrReview(makePlatform(provider));
      expect(provider.addRequiredReviewers).not.toHaveBeenCalled();
    });

    it("fails the run when a reviewer cannot be added, after the review is posted", async () => {
      const provider = gatedProvider(["risk:high"]);
      provider.addRequiredReviewers.mockRejectedValue(
        new Error('risk.onLevel: no active Azure DevOps identity matches "cto@example.com"'),
      );
      await expect(runPrReview(makePlatform(provider))).rejects.toThrow("cto@example.com");
      expect(provider.postSummaryComment).toHaveBeenCalled();
    });

    it("warns and continues on a platform that cannot add reviewers", async () => {
      const provider = riskProvider(["risk:high"], {
        ".rusty-bot.json": JSON.stringify({ risk: { onLevel } }),
      });
      await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);
      expect(mocks.logWarn).toHaveBeenCalledWith(
        { level: "high", reviewers: ["security@example.com", "cto@example.com"] },
        "risk.onLevel.requiredReviewers is not supported on this platform; skipping",
      );
    });

    it("applies on the already-reviewed skip path from the label and the stored bot level", async () => {
      const provider = gatedProvider(["risk:low"]);
      provider.getLastReviewedSha.mockResolvedValue(HEAD);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: mediumAssessment,
      });
      await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);
      expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
      expect(provider.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "tech-lead@example.com",
      ]);
    });

    it("re-derives a stale stored level with the current rules on the skip path", async () => {
      // stored as low under older rules, but silent is high under the default rules today
      const provider = gatedProvider(["risk:low"]);
      provider.getLastReviewedSha.mockResolvedValue(HEAD);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: {
          ...lowAssessment,
          detectability: "silent" as const,
          level: "low" as const,
        },
      });
      await runPrReview(makePlatform(provider));
      expect(provider.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });

    it("does not run the high entry when the current rules lower a stored high", async () => {
      // stored as high under the default rules; the repo rules now keep everyone at medium
      const provider = gatedProvider(["risk:low"], {
        onLevel,
        rules: [
          { level: "high", any: { detectability: "silent", reversibility: "repair" } },
          { level: "medium" },
        ],
      });
      provider.getLastReviewedSha.mockResolvedValue("old");
      provider.getDiffSinceSha.mockResolvedValue([]);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: { ...lowAssessment, scope: "everyone" as const, level: "high" as const },
      });
      await runPrReview(makePlatform(provider));
      expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
      expect(provider.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "tech-lead@example.com",
      ]);
    });

    it("still takes the author's higher label over a re-derived stored level", async () => {
      const provider = gatedProvider(["risk:high"], {
        onLevel,
        rules: [{ level: "high", anyReason: ["authz"] }, { level: "low" }],
      });
      provider.getLastReviewedSha.mockResolvedValue(HEAD);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: assessment,
      });
      await runPrReview(makePlatform(provider));
      expect(provider.addRequiredReviewers).toHaveBeenCalledExactlyOnceWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });

    it("applies on the skip path from the label alone when no prior level is stored", async () => {
      const provider = gatedProvider(["risk:high"]);
      provider.getLastReviewedSha.mockResolvedValue(HEAD);
      await runPrReview(makePlatform(provider));
      expect(provider.addRequiredReviewers).toHaveBeenCalledWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });

    it("applies when the incremental delta has nothing reviewable", async () => {
      const provider = gatedProvider(["risk:low"]);
      provider.getLastReviewedSha.mockResolvedValue("old");
      provider.getDiffSinceSha.mockResolvedValue([]);
      provider.getPriorReviewContext.mockResolvedValue({
        summary: "earlier",
        recommendation: "looks_good",
        findings: [],
        riskAssessment: assessment,
      });
      await runPrReview(makePlatform(provider));
      expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
      expect(provider.addRequiredReviewers).toHaveBeenCalledWith([
        "security@example.com",
        "cto@example.com",
      ]);
    });
  });
});

describe("runPrReview repository skills", () => {
  const SKILL_MD = "---\nname: migrations\ndescription: Use for migrations.\n---\nRules.\n";

  function skillsProvider(files: Record<string, string>, folders: Record<string, string[]>) {
    return makeProvider({
      getFileContent: vi.fn(async (path: string, ref: string) =>
        ref === METADATA.targetBranch ? (files[path] ?? null) : null,
      ),
      listDirectory: vi.fn(async (path: string, ref: string) =>
        ref === METADATA.targetBranch && folders[path]
          ? folders[path].map((name) => ({ name, type: "dir" as const }))
          : null,
      ),
      getLabels: vi.fn().mockResolvedValue(["risk:low"]),
      postStandaloneComment: vi.fn().mockResolvedValue(undefined),
      closeStandaloneComments: vi.fn().mockResolvedValue(undefined),
    }) as ReturnType<typeof makeProvider> & { listDirectory: ReturnType<typeof vi.fn> };
  }

  function configReads(provider: ReturnType<typeof makeProvider>) {
    return provider.getFileContent.mock.calls.filter((c) => c[0] === ".rusty-bot.json");
  }

  it("fetches .rusty-bot.json once and feeds both the risk policy and skill discovery", async () => {
    const provider = skillsProvider(
      {
        ".rusty-bot.json": JSON.stringify({
          risk: { requireLabel: false },
          skills: { paths: ["docs/skills"] },
        }),
        "docs/skills/migrations/SKILL.md": SKILL_MD,
      },
      { "docs/skills": ["migrations"] },
    );

    await runPrReview(makePlatform(provider));

    expect(configReads(provider)).toHaveLength(1);
    const [, config, , , options] = mocks.runMultiCallReview.mock.calls[0];
    expect(config.assessRisk).toBe(true);
    expect(provider.listDirectory.mock.calls).toEqual([["docs/skills", METADATA.targetBranch]]);
    expect(options.skills.ref).toBe(METADATA.targetBranch);
    expect(options.skills.skills).toEqual([
      { name: "migrations", description: "Use for migrations.", dir: "docs/skills/migrations" },
    ]);
  });

  it("runs discovery once per review on the default folders", async () => {
    const provider = skillsProvider(
      { ".skills/migrations/SKILL.md": SKILL_MD },
      { ".skills": ["migrations"] },
    );

    await runPrReview(makePlatform(provider));

    expect(provider.listDirectory.mock.calls.map((c) => c[0])).toEqual([
      ".rusty-bot/skills",
      ".skills",
    ]);
    expect(mocks.runMultiCallReview.mock.calls[0][4].skills.skills).toHaveLength(1);
  });

  it("passes no skills option when the repo has no skill folders", async () => {
    const provider = skillsProvider({}, {});

    await runPrReview(makePlatform(provider));

    expect(mocks.runMultiCallReview.mock.calls[0][4]).not.toHaveProperty("skills");
  });

  it("does not run discovery when the revision was already reviewed", async () => {
    const provider = skillsProvider(
      { ".skills/migrations/SKILL.md": SKILL_MD },
      { ".skills": ["migrations"] },
    );
    provider.getLastReviewedSha.mockResolvedValue(HEAD);

    await runPrReview(makePlatform(provider));

    expect(provider.listDirectory).not.toHaveBeenCalled();
  });
});

describe("runPrReview review scope", () => {
  const MAIN_ONLY: FilePatch = { ...PATCH, path: "src/from-main.ts" };
  const PR_FILE_FULL: FilePatch = {
    ...PATCH,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 3, content: "+pr\n+pr2\n ctx" }],
  };
  const OTHER_PR_FILE: FilePatch = { ...PATCH, path: "src/untouched-since.ts" };

  function prior(overrides: Record<string, unknown> = {}) {
    return { summary: "before", recommendation: "looks_good", findings: [], ...overrides };
  }

  // merge bases keyed by the sha they are asked about; the target ref is always first
  function mergeBases(before: string | null, after: string | null) {
    return vi.fn(async (_target: string, sha: string) => (sha === HEAD ? after : before));
  }

  function reviewedPaths(): string[] {
    return (mocks.runMultiCallReview.mock.calls[0][0] as FilePatch[]).map((p) => p.path);
  }

  function summary(provider: ReturnType<typeof makeProvider>): string {
    return provider.postSummaryComment.mock.calls[0][0] as string;
  }

  it("reviews the whole PR after a target merge and starts the run count over", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH, MAIN_ONLY]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 2 })),
      getMergeBase: mergeBases("fork", "merged"),
      getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL, OTHER_PR_FILE]),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getMergeBase).toHaveBeenCalledWith("main", "old");
    expect(provider.getMergeBase).toHaveBeenCalledWith("main", HEAD);
    expect(provider.getDiffSinceSha).not.toHaveBeenCalled();
    expect(reviewedPaths()).toEqual(["src/index.ts", "src/untouched-since.ts"]);
    expect(mocks.runMultiCallReview.mock.calls[0][4].priorContext).toBeUndefined();
    expect(summary(provider)).toContain(
      "**Review scope:** whole PR (main was merged in since the last review)",
    );
    expect(provider.postSummaryComment.mock.calls[0][1].priorContext.incrementalRuns).toBe(0);
  });

  it("stays incremental when the merge base did not move", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 1 })),
      getMergeBase: mergeBases("fork", "fork"),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(summary(provider)).toContain(
      "**Review scope:** changes since the last review (re-review of new commits)",
    );
    expect(provider.postSummaryComment.mock.calls[0][1].priorContext.incrementalRuns).toBe(2);
  });

  it.each([
    ["prior merge base is unknown", mergeBases(null, "merged")],
    ["current merge base is unknown", mergeBases("fork", null)],
    ["both merge bases are unknown", mergeBases(null, null)],
    ["the lookup throws", vi.fn().mockRejectedValue(new Error("api down"))],
    ["the provider cannot resolve merge bases", undefined],
  ])("falls back to a full PR review when %s", async (_label, getMergeBase) => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH, MAIN_ONLY]),
      getPriorReviewContext: vi.fn().mockResolvedValue(
        prior({
          incrementalRuns: 3,
          unconfirmed: [
            { file: "x.py", line: 1, severity: "warning", message: "stale", carriedRuns: 1 },
          ],
        }),
      ),
      getMergeBase,
      getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL, OTHER_PR_FILE]),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiffSinceSha).not.toHaveBeenCalled();
    expect(provider.getDiff).toHaveBeenCalledTimes(1);
    expect(reviewedPaths()).toEqual(["src/index.ts", "src/untouched-since.ts"]);
    expect(mocks.runMultiCallReview.mock.calls[0][4].priorContext).toBeUndefined();
    expect(summary(provider)).toContain(
      "**Review scope:** whole PR (could not verify whether main was merged in since the last review)",
    );
    const postedPrior = provider.postSummaryComment.mock.calls[0][1].priorContext;
    expect(postedPrior.incrementalRuns).toBe(0);
    expect(postedPrior).not.toHaveProperty("unconfirmed");
    expect(mocks.logWarn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("treating the delta as PR code"),
    );
  });

  it("logs a warning when merge-base lookup throws and runs the design pass on fallback", async () => {
    vi.stubEnv("RUSTY_DESIGN_PASS", "true");
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getMergeBase: vi.fn().mockRejectedValue(new Error("api down")),
      getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL, OTHER_PR_FILE]),
    });

    await runPrReview(makePlatform(provider));

    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ lastReviewed: "old", current: HEAD, targetBranch: "main" }),
      "failed to check for a target branch merge; falling back to full review",
    );
    expect(mocks.applyDesignPass).toHaveBeenCalledTimes(1);
  });

  it("does not skip LLM review on an empty delta when merge base cannot be verified", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([]),
      getMergeBase: mergeBases(null, "fork"),
      getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL]),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiff).toHaveBeenCalledTimes(1);
    expect(mocks.runMultiCallReview).toHaveBeenCalledTimes(1);
    expect(summary(provider)).toContain(
      "**Review scope:** whole PR (could not verify whether main was merged in since the last review)",
    );
  });

  it("preserves the already-reviewed skip even when merge-base lookup is unavailable", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(HEAD),
      getMergeBase: undefined,
    });

    await expect(runPrReview(makePlatform(provider))).resolves.toBe(0);

    expect(provider.deleteExistingBotComments).not.toHaveBeenCalled();
    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview).not.toHaveBeenCalled();
  });

  it("falls back to a full PR review when the incremental strategy has no merge-base check or no current revision", async () => {
    const noCheckProvider = makeProvider({
      getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL, OTHER_PR_FILE]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 2 })),
    });
    await runPrReview(
      makePlatform(noCheckProvider, {
        incremental: {
          readState: vi.fn().mockResolvedValue({ lastReviewed: "3", current: "5" }),
          getDiffSince: vi.fn().mockResolvedValue([PATCH]),
          marker: (current: string) => ({ lastReviewedIteration: current }),
        },
      }),
    );
    expect(noCheckProvider.getDiff).toHaveBeenCalledTimes(1);
    expect(mocks.runMultiCallReview.mock.calls[0][4].priorContext).toBeUndefined();
    expect(noCheckProvider.postSummaryComment.mock.calls[0][1]).toMatchObject({
      lastReviewedIteration: "5",
      priorContext: expect.objectContaining({ incrementalRuns: 0 }),
    });

    const missingCurrentProvider = makeProvider({
      getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL]),
    });
    await runPrReview(
      makePlatform(missingCurrentProvider, {
        incremental: {
          readState: vi.fn().mockResolvedValue({ lastReviewed: "3", current: null }),
          getDiffSince: vi.fn().mockResolvedValue([PATCH]),
          marker: (current: string) => ({ lastReviewedIteration: current }),
          targetMergedSince: vi.fn().mockResolvedValue(false),
        },
      }),
    );
    expect(missingCurrentProvider.getDiff).toHaveBeenCalledTimes(1);
    expect(summary(missingCurrentProvider)).toContain(
      "**Review scope:** whole PR (could not verify whether main was merged in since the last review)",
    );
  });

  it.each([
    ["returns null (missing prior or current base)", vi.fn().mockResolvedValue(null)],
    ["throws an error", vi.fn().mockRejectedValue(new Error("ado api down"))],
  ])(
    "falls back to a full PR review on the iteration path when targetMergedSince %s",
    async (_label, targetMergedSince) => {
      const provider = makeProvider({
        getDiff: vi.fn().mockResolvedValue([PR_FILE_FULL, OTHER_PR_FILE]),
        getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 2 })),
      });
      const getDiffSince = vi.fn().mockResolvedValue([PATCH]);

      await runPrReview(
        makePlatform(provider, {
          incremental: {
            readState: vi.fn().mockResolvedValue({ lastReviewed: "3", current: "5" }),
            getDiffSince,
            marker: (current: string) => ({ lastReviewedIteration: current }),
            targetMergedSince,
          },
        }),
      );

      expect(targetMergedSince).toHaveBeenCalledWith(
        "3",
        "5",
        expect.objectContaining({ targetBranch: "main" }),
      );
      expect(getDiffSince).not.toHaveBeenCalled();
      expect(provider.getDiff).toHaveBeenCalledTimes(1);
      expect(reviewedPaths()).toEqual(["src/index.ts", "src/untouched-since.ts"]);
      expect(mocks.runMultiCallReview.mock.calls[0][4].priorContext).toBeUndefined();
      expect(provider.postSummaryComment.mock.calls[0][1]).toMatchObject({
        lastReviewedIteration: "5",
        priorContext: expect.objectContaining({ incrementalRuns: 0 }),
      });
      expect(summary(provider)).toContain(
        "**Review scope:** whole PR (could not verify whether main was merged in since the last review)",
      );
    },
  );

  it("stays incremental on the iteration path when targetMergedSince confirms false", async () => {
    const provider = makeProvider({
      getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 1 })),
    });
    const targetMergedSince = vi.fn().mockResolvedValue(false);
    const getDiffSince = vi.fn().mockResolvedValue([PATCH]);

    await runPrReview(
      makePlatform(provider, {
        incremental: {
          readState: vi.fn().mockResolvedValue({ lastReviewed: "3", current: "5" }),
          getDiffSince,
          marker: (current: string) => ({ lastReviewedIteration: current }),
          targetMergedSince,
        },
      }),
    );

    expect(targetMergedSince).toHaveBeenCalledWith(
      "3",
      "5",
      expect.objectContaining({ targetBranch: "main" }),
    );
    expect(getDiffSince).toHaveBeenCalledWith(
      "3",
      "5",
      expect.objectContaining({ targetBranch: "main", headSha: HEAD }),
    );
    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(provider.postSummaryComment.mock.calls[0][1]).toMatchObject({
      lastReviewedIteration: "5",
      priorContext: expect.objectContaining({ incrementalRuns: 2 }),
    });
  });

  it("reviews the whole PR once the incremental run count reaches the interval", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 5 })),
      getMergeBase: mergeBases("fork", "fork"),
    });

    await runPrReview(makePlatform(provider));

    // no delta or merge lookups are spent on a run that reviews everything anyway
    expect(provider.getDiffSinceSha).not.toHaveBeenCalled();
    expect(provider.getMergeBase).not.toHaveBeenCalled();
    expect(provider.getDiff).toHaveBeenCalled();
    expect(summary(provider)).toContain(
      "**Review scope:** whole PR (5 incremental reviews since the last whole-PR review)",
    );
  });

  it("stays incremental one run before the interval", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior({ incrementalRuns: 4 })),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(provider.postSummaryComment.mock.calls[0][1].priorContext.incrementalRuns).toBe(5);
  });

  it("counts a missing run count as zero (markers from older versions)", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
      getPriorReviewContext: vi.fn().mockResolvedValue(prior()),
    });

    await runPrReview(makePlatform(provider));

    expect(provider.getDiff).not.toHaveBeenCalled();
  });

  it("labels a first review and a review with incremental review off", async () => {
    const first = makeProvider();
    await runPrReview(makePlatform(first));
    expect(summary(first)).toContain("**Review scope:** whole PR (first review)");

    const off = makeProvider();
    await runPrReview(makePlatform(off, { incrementalReview: false }));
    expect(summary(off)).toContain("**Review scope:** whole PR (incremental review is off)");
  });

  it("labels a full review when the delta cannot be computed", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue(null),
    });
    await runPrReview(makePlatform(provider));
    expect(summary(provider)).toContain(
      "whole PR (the changes since the last review could not be computed)",
    );
  });
});

describe("runPrReview design pass", () => {
  it("runs on a whole-PR review, over every reviewable file, and publishes its result", async () => {
    vi.stubEnv("RUSTY_DESIGN_PASS", "true");
    const designFinding = finding({ message: "Design consistency: x" });
    mocks.applyDesignPass.mockImplementationOnce((r: ReviewResult) =>
      Promise.resolve({ ...r, findings: [designFinding] }),
    );
    const provider = makeProvider();

    await runPrReview(makePlatform(provider));

    const [, patches, metadata, maxTokens] = mocks.applyDesignPass.mock.calls[0] as [
      ReviewResult,
      FilePatch[],
      PRMetadata,
      number,
    ];
    expect(patches.map((p) => p.path)).toEqual([PATCH.path]);
    expect(metadata.id).toBe(METADATA.id);
    expect(maxTokens).toBe(1000);
    expect(provider.postInlineComments).toHaveBeenCalledWith([designFinding]);
  });

  it("does not run on an incremental review, which only sees a delta", async () => {
    vi.stubEnv("RUSTY_DESIGN_PASS", "true");
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue("old"),
      getDiffSinceSha: vi.fn().mockResolvedValue([PATCH]),
    });

    await runPrReview(makePlatform(provider));

    expect(mocks.applyDesignPass).not.toHaveBeenCalled();
  });

  it("does not run when the flag is off", async () => {
    await runPrReview(makePlatform(makeProvider()));
    expect(mocks.applyDesignPass).not.toHaveBeenCalled();
  });

  it("passes the already-loaded target-branch convention file to applyDesignPass without duplicate reads", async () => {
    vi.stubEnv("RUSTY_DESIGN_PASS", "true");
    const provider = makeProvider({
      getFileContent: vi.fn(async (path: string, ref: string) =>
        path === ".rusty-bot.md" && ref === "main" ? "target-branch rules" : null,
      ),
      getPRMetadata: vi.fn().mockResolvedValue({
        ...METADATA,
        description: "<!-- rusty-bot-description -->\n\n## Summary\nGenerated body",
      }),
    });

    await runPrReview(makePlatform(provider));

    const [, , metadata, , options] = mocks.applyDesignPass.mock.calls[0] as [
      ReviewResult,
      FilePatch[],
      PRMetadata,
      number,
      { conventionFile?: string } | undefined,
    ];
    expect(options).toEqual({ conventionFile: "target-branch rules" });
    // the design pass gets the sanitized review metadata, never the bot's own body
    expect(metadata.description).toBe("");
    const conventionReads = provider.getFileContent.mock.calls.filter(
      ([path]) => path === ".rusty-bot.md",
    );
    expect(conventionReads).toEqual([[".rusty-bot.md", "main"]]);
  });

  it("passes no convention file to applyDesignPass when none exists on the target branch", async () => {
    vi.stubEnv("RUSTY_DESIGN_PASS", "true");

    await runPrReview(makePlatform(makeProvider()));

    const [, , , , options] = mocks.applyDesignPass.mock.calls[0] as [
      ReviewResult,
      FilePatch[],
      PRMetadata,
      number,
      { conventionFile?: string } | undefined,
    ];
    expect(options).toBeUndefined();
  });
});

describe("runPrReview description baseline and write guard", () => {
  const NEW = "abababababababababababababababababababab";
  const FULL_PATCHES: FilePatch[] = [
    PATCH,
    { ...PATCH, path: "src/earlier.ts" },
    { ...PATCH, path: "dist/bundle.js" },
  ];
  const DELTA: FilePatch[] = [{ ...PATCH, path: "src/new.ts" }];

  function draft(markdown = "generated") {
    mocks.generatePRDescription.mockResolvedValueOnce({
      markdown,
      partial: false,
      modelUsed: "m",
      tokenCount: 1,
    });
  }

  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  /** an incremental sha run from OLD to HEAD whose current body is `description` */
  function incrementalProvider(description: string, overrides: Record<string, unknown> = {}) {
    return makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(OLD),
      getDiffSinceSha: vi.fn().mockResolvedValue(DELTA),
      getDiff: vi.fn().mockResolvedValue(FULL_PATCHES),
      readFullDiff: vi.fn().mockResolvedValue(FULL_PATCHES),
      // OLD is an ancestor of HEAD unless a test says otherwise
      getMergeBase: vi.fn(async (earlier: string) => earlier),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description }),
      ...overrides,
    });
  }

  function skipped(reason: string) {
    return mocks.logInfo.mock.calls.some(
      ([fields, message]) =>
        message === "skipped the description update" &&
        (fields as { reason?: string }).reason === reason,
    );
  }

  it("extends an untouched, complete body written for the last reviewed revision", async () => {
    draft();
    const provider = incrementalProvider(generatedBody("Earlier briefing."));

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(provider.getDiff).not.toHaveBeenCalled();
    expect(provider.readFullDiff).not.toHaveBeenCalled();
    expect(provider.getMergeBase).toHaveBeenCalledWith(OLD, HEAD, expect.any(AbortSignal));
    const [patches, , prior, options] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(DELTA);
    expect(prior).toBe("Earlier briefing.");
    expect(options.stamp).toEqual({ revision: HEAD, headSha: HEAD });
    expect(provider.updatePRDescription).toHaveBeenCalledWith("generated");
  });

  it.each([
    ["a partial body", generatedBody("Earlier.", { revision: OLD, headSha: OLD }, true)],
    [
      "a body written for another revision",
      generatedBody("Earlier.", { revision: NEW, headSha: NEW }),
    ],
    [
      "a sha body whose head is not its revision",
      generatedBody("Earlier.", { revision: OLD, headSha: NEW }),
    ],
    ["a placeholder", "WIP"],
    ["an empty body", ""],
  ])("reads the whole PR once for %s instead of trusting the delta", async (_case, body) => {
    draft();
    const provider = incrementalProvider(body);

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    // the review still reviews only the delta
    expect(mocks.runMultiCallReview.mock.calls[0][0]).toEqual(DELTA);
    expect(provider.readFullDiff).toHaveBeenCalledTimes(1);
    expect(provider.getDiff).not.toHaveBeenCalled();
    const [patches, , prior] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
    expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it("applies the writer's path guard to the baseline, not the review's filter", async () => {
    draft();
    const provider = incrementalProvider("", {
      readFullDiff: vi
        .fn()
        .mockResolvedValue([
          ...FULL_PATCHES,
          { ...PATCH, path: "logo.png", isBinary: true, hunks: [] },
        ]),
    });

    await runPrReview(
      makePlatform(provider, {
        generateDescription: true,
        config: { style: "balanced" as const, focusAreas: [], ignorePatterns: ["dist/**"] },
      }),
    );

    const [patches, , , options] = mocks.generatePRDescription.mock.calls[0];
    expect(patches.map((p: FilePatch) => p.path)).toEqual([
      "src/index.ts",
      "src/earlier.ts",
      "logo.png",
    ]);
    expect(options.filteredOut).toBe(1);
    // the budget is chosen once, from the whole baseline rather than the review delta
    expect(mocks.resolveDescriptionBudget).toHaveBeenCalledTimes(1);
    expect(mocks.resolveDescriptionBudget.mock.calls[0][0]).toHaveLength(4);
  });

  it("after a rejected draft at B advanced the review marker, writes C from the whole PR", async () => {
    const A = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
    const B = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
    const C = "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3";
    const atA = generatedBody("Written at A.", { revision: A, headSha: A });
    // run at B: the body from A extends with A→B, but the draft is rejected
    mocks.generatePRDescription.mockRejectedValueOnce(new Error("no usable summary"));
    const atB = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(A),
      getDiffSinceSha: vi.fn().mockResolvedValue(DELTA),
      getMergeBase: vi.fn(async (earlier: string) => earlier),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: B, description: atA }),
    });
    await runPrReview(makePlatform(atB, { generateDescription: true }));
    expect(atB.updatePRDescription).not.toHaveBeenCalled();
    expect(atB.postSummaryComment.mock.calls[0][1]).toMatchObject({ lastReviewedSha: B });

    // run at C: the marker says B, the body still says A, so B→C alone would lose A→B
    draft();
    const atC = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(B),
      getDiffSinceSha: vi.fn().mockResolvedValue([{ ...PATCH, path: "src/c.ts" }]),
      readFullDiff: vi.fn().mockResolvedValue(FULL_PATCHES),
      getMergeBase: vi.fn(async (earlier: string) => earlier),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: C, description: atA }),
    });
    await runPrReview(makePlatform(atC, { generateDescription: true }));

    const [patches, , prior, options] = mocks.generatePRDescription.mock.calls[1];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
    expect(options.stamp).toEqual({ revision: C, headSha: C });
    expect(atC.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it("after a drafted B whose write failed advanced the review marker, writes C from the whole PR", async () => {
    const A = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
    const B = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
    const C = "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3";
    const atA = generatedBody("Written at A.", { revision: A, headSha: A });
    // run at B: the body from A extends with A→B, the draft passes the reread, the write fails once
    draft("written at B");
    const atB = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(A),
      getDiffSinceSha: vi.fn().mockResolvedValue(DELTA),
      getMergeBase: vi.fn(async (earlier: string) => earlier),
      readFullDiff: vi.fn().mockResolvedValue(FULL_PATCHES),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: B, description: atA }),
      updatePRDescription: vi.fn().mockRejectedValueOnce(new Error("502 bad gateway")),
    });
    await runPrReview(makePlatform(atB, { generateDescription: true }));
    expect(mocks.generatePRDescription.mock.calls[0][2]).toBe("Written at A.");
    expect(atB.readDescriptionSnapshot).toHaveBeenCalledTimes(1);
    expect(atB.updatePRDescription).toHaveBeenCalledTimes(1);
    expect(atB.postSummaryComment.mock.calls[0][1]).toMatchObject({ lastReviewedSha: B });

    // run at C: the marker says B, the body still says A, so B→C alone would lose A→B
    draft();
    const deltaC = [{ ...PATCH, path: "src/c.ts" }];
    const atC = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(B),
      getDiffSinceSha: vi.fn().mockResolvedValue(deltaC),
      readFullDiff: vi.fn().mockResolvedValue(FULL_PATCHES),
      getMergeBase: vi.fn(async (earlier: string) => earlier),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, headSha: C, description: atA }),
    });
    await runPrReview(makePlatform(atC, { generateDescription: true }));

    expect(atC.getDiffSinceSha).toHaveBeenCalledWith(B, C);
    expect(mocks.runMultiCallReview.mock.calls[1][0]).toEqual(deltaC);
    expect(atC.readFullDiff).toHaveBeenCalledTimes(1);
    const [patches, , prior, options] = mocks.generatePRDescription.mock.calls[1];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
    expect(options.stamp).toEqual({ revision: C, headSha: C });
    expect(atC.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it("reuses the review's own read on a forced full run", async () => {
    draft();
    const provider = incrementalProvider(generatedBody("Earlier briefing."), {
      getPriorReviewContext: vi.fn().mockResolvedValue({
        summary: "s",
        recommendation: "looks_good",
        findings: [],
        incrementalRuns: 5,
      }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(provider.getDiffSinceSha).not.toHaveBeenCalled();
    expect(provider.getDiff).toHaveBeenCalledTimes(1);
    const [patches, , prior] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
  });

  it.each([
    ["the head moved after the baseline read", "baseline-mismatch", { headSha: NEW }],
    ["the baseline is empty", "baseline-empty", null],
  ])("skips the update when %s, leaving the review alone", async (_case, reason, drift) => {
    const getPRMetadata = vi.fn().mockResolvedValue({ ...METADATA, description: "" });
    if (drift) getPRMetadata.mockResolvedValueOnce({ ...METADATA, description: "" });
    if (drift) getPRMetadata.mockResolvedValue({ ...METADATA, ...drift, description: "" });
    const provider = incrementalProvider("", {
      getPRMetadata,
      readFullDiff: vi.fn().mockResolvedValue(drift ? FULL_PATCHES : []),
    });

    await expect(runPrReview(makePlatform(provider, { generateDescription: true }))).resolves.toBe(
      0,
    );

    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
    expect(skipped(reason)).toBe(true);
    expect(mocks.runMultiCallReview.mock.calls[0][0]).toEqual(DELTA);
  });

  it("checks a live baseline read with the side-effect-free recheck when there is one", async () => {
    draft();
    const checkRevisionUnchanged = vi.fn(async () => null);
    const provider = incrementalProvider("", { checkRevisionUnchanged });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(checkRevisionUnchanged).toHaveBeenCalledWith(
      { headSha: HEAD, targetBranch: "main" },
      expect.any(AbortSignal),
    );
    expect(provider.getPRMetadata).toHaveBeenCalledTimes(1);
    expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it("gives the metadata reread the baseline signal when there is no side-effect-free recheck", async () => {
    draft();
    const provider = incrementalProvider("");

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    // the run's own metadata read is unchanged; only the writer's reread carries the signal
    expect(provider.getPRMetadata.mock.calls).toEqual([[], [expect.any(AbortSignal)]]);
    expect(provider.readFullDiff).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the metadata reread", {}],
    ["the side-effect-free recheck", { checkRevisionUnchanged: vi.fn(async () => null) }],
  ])(
    "gives up on a baseline read after 15 seconds and skips %s after its late result",
    async (_case, extra) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const late = deferred<FilePatch[]>();
        const checkRevisionUnchanged = vi.fn(async () => null);
        const provider = incrementalProvider("", {
          readFullDiff: vi.fn(() => late.promise),
          ...("checkRevisionUnchanged" in extra && { checkRevisionUnchanged }),
        });

        const run = runPrReview(makePlatform(provider, { generateDescription: true }));
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(run).resolves.toBe(0);
        late.resolve(FULL_PATCHES);
        await vi.advanceTimersByTimeAsync(1);

        expect(checkRevisionUnchanged).not.toHaveBeenCalled();
        expect(provider.getPRMetadata).toHaveBeenCalledTimes(1);
        expect(skipped("baseline-timeout")).toBe(true);
        expect(mocks.generatePRDescription).not.toHaveBeenCalled();
        expect(provider.updatePRDescription).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // the review's target-branch lookup keeps a stable merge base, so only the writer's ancestry fails
  function writerAncestry(answer: () => Promise<string | null>) {
    return {
      getMergeBase: vi.fn((ref: string) => (ref === "main" ? Promise.resolve("base") : answer())),
    };
  }

  it.each([
    ["the earlier head is not an ancestor (a force push)", writerAncestry(async () => NEW)],
    ["the ancestry is unknown", writerAncestry(async () => null)],
    [
      "the ancestry check fails",
      writerAncestry(async () => {
        throw new Error("compare failed");
      }),
    ],
  ])("reads the whole PR when %s", async (_case, overrides) => {
    draft();
    const provider = incrementalProvider(generatedBody("Earlier briefing."), overrides);

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(mocks.runMultiCallReview.mock.calls[0][0]).toEqual(DELTA);
    const [patches, , prior] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
    expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it("reviews and describes the whole PR when the platform cannot check merge bases", async () => {
    draft();
    const provider = incrementalProvider(generatedBody("Earlier briefing."), {
      getMergeBase: undefined,
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(provider.getDiffSinceSha).not.toHaveBeenCalled();
    expect(mocks.runMultiCallReview.mock.calls[0][0]).toEqual(FULL_PATCHES);
    expect(provider.postSummaryComment.mock.calls[0][0]).toContain(
      "**Review scope:** whole PR (could not verify whether main was merged in since the last review)",
    );
    const [patches, , prior] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
    expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
  });

  it("reads the whole PR when the platform left changes out of the delta", async () => {
    draft();
    const provider = incrementalProvider(generatedBody("Earlier briefing."), {
      getDiffSinceSha: vi.fn().mockResolvedValue(markDiffIncomplete([...DELTA])),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    // the review keeps its delta; only the writer refuses to build on it
    expect(mocks.runMultiCallReview.mock.calls[0][0]).toEqual(DELTA);
    const [patches, , prior, options] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(FULL_PATCHES);
    expect(prior).toBeUndefined();
    expect(options.incompleteInput).toBeUndefined();
  });

  it("reads the whole PR when the earlier briefing has sections the delta cannot back", async () => {
    draft();
    const prior = "Earlier briefing.\n\n## Impact\n\n- the cache layer changed";
    const provider = incrementalProvider(generatedBody(prior));

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(provider.getMergeBase?.mock.calls.some(([ref]) => ref === OLD)).toBe(false);
    const [patches, , priorBriefing] = mocks.generatePRDescription.mock.calls[0];
    expect(patches).toEqual(FULL_PATCHES);
    expect(priorBriefing).toBeUndefined();
  });

  it("marks the draft partial when the whole-PR read is known to be incomplete", async () => {
    draft();
    const provider = incrementalProvider("", {
      readFullDiff: vi.fn().mockResolvedValue(markDiffIncomplete([...FULL_PATCHES])),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(mocks.generatePRDescription.mock.calls[0][3].incompleteInput).toBe(true);
  });

  it("marks the draft partial when a full run's own read is known to be incomplete", async () => {
    draft();
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue(markDiffIncomplete([PATCH])),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(mocks.generatePRDescription.mock.calls[0][3].incompleteInput).toBe(true);
  });

  it.each([
    ["a placeholder", "WIP"],
    ["an empty body", ""],
  ])("skips %s before any model call when the full run has nothing to show", async (_c, body) => {
    const provider = makeProvider({
      getDiff: vi.fn().mockResolvedValue([{ ...PATCH, path: "dist/bundle.js" }]),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: body }),
    });

    await runPrReview(
      makePlatform(provider, {
        generateDescription: true,
        config: { style: "balanced" as const, focusAreas: [], ignorePatterns: ["dist/**"] },
      }),
    );

    expect(skipped("baseline-empty")).toBe(true);
    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(mocks.resolveModel).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
  });

  it("gives up on a stalled ancestry check at the baseline deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stalled = deferred<string | null>();
      // only the writer's ancestry check stalls; the review's target-merge check answers
      const provider = incrementalProvider(generatedBody("Earlier briefing."), {
        getMergeBase: vi.fn((ref: string) =>
          ref === "main" ? Promise.resolve("base") : stalled.promise,
        ),
      });

      const run = runPrReview(makePlatform(provider, { generateDescription: true }));
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(run).resolves.toBe(0);
      const ancestry = provider.getMergeBase?.mock.calls.find(([ref]) => ref === OLD);
      expect(ancestry?.slice(0, 2)).toEqual([OLD, HEAD]);
      expect((ancestry?.[2] as AbortSignal | undefined)?.aborted).toBe(true);
      stalled.resolve(OLD);
      await vi.advanceTimersByTimeAsync(1);

      expect(skipped("baseline-timeout")).toBe(true);
      expect(provider.readFullDiff).not.toHaveBeenCalled();
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("on iteration revisions", () => {
    function iterations(overrides: Record<string, unknown> = {}) {
      return {
        readState: vi.fn(async () => ({ lastReviewed: "11", current: "12" })),
        getDiffSince: vi.fn(async () => DELTA),
        marker: (current: string) => ({ lastReviewedIteration: current }),
        targetMergedSince: vi.fn(async () => false),
        getFullDiff: vi.fn(async (current: string | null) => ({
          patches: FULL_PATCHES,
          revision: current,
        })),
        readWriterBaseline: vi.fn(async (current: string) => ({
          patches: FULL_PATCHES,
          revision: current,
        })),
        isStillCurrent: vi.fn(async () => true),
        ...overrides,
      };
    }

    it("extends a body by its iteration id, not by comparing commit shas", async () => {
      draft();
      const body = generatedBody("Earlier.", { revision: "11", headSha: OLD });
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: body }),
      });
      const incremental = iterations();

      await runPrReview(makePlatform(provider, { generateDescription: true, incremental }));

      const [patches, , prior, options] = mocks.generatePRDescription.mock.calls[0];
      expect(patches).toEqual(DELTA);
      expect(prior).toBe("Earlier.");
      expect(options.stamp).toEqual({ revision: "12", headSha: HEAD });
      expect(incremental.isStillCurrent).toHaveBeenLastCalledWith("12", expect.any(AbortSignal));
      expect(incremental.readWriterBaseline).not.toHaveBeenCalled();
      expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
    });

    it("reads the whole PR at the pinned iteration for an older body", async () => {
      draft();
      const body = generatedBody("Earlier.", { revision: "9", headSha: OLD });
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: body }),
      });
      const incremental = iterations();

      await runPrReview(makePlatform(provider, { generateDescription: true, incremental }));

      expect(incremental.readWriterBaseline).toHaveBeenCalledWith(
        "12",
        expect.objectContaining({ headSha: HEAD }),
        expect.any(AbortSignal),
      );
      expect(incremental.getFullDiff).not.toHaveBeenCalled();
      expect(mocks.generatePRDescription.mock.calls[0][0]).toEqual(FULL_PATCHES);
    });

    it("skips when the full read lands on another iteration", async () => {
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      });
      const incremental = iterations({
        readWriterBaseline: vi.fn(async () => ({ patches: FULL_PATCHES, revision: "13" })),
      });

      await runPrReview(makePlatform(provider, { generateDescription: true, incremental }));

      expect(skipped("baseline-mismatch")).toBe(true);
      expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    });

    it("stamps and rechecks the iteration a full read recovered when none was captured", async () => {
      draft();
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      });
      const incremental = iterations({
        readState: vi.fn(async () => ({ lastReviewed: null, current: null })),
        getFullDiff: vi.fn(async () => ({ patches: FULL_PATCHES, revision: "7" })),
      });

      await runPrReview(makePlatform(provider, { generateDescription: true, incremental }));

      expect(mocks.generatePRDescription.mock.calls[0][3].stamp).toEqual({
        revision: "7",
        headSha: HEAD,
      });
      expect(incremental.isStillCurrent).toHaveBeenLastCalledWith("7", expect.any(AbortSignal));
      expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
      // the review's own marker is unchanged: with no captured iteration it embeds none
      expect(provider.postSummaryComment.mock.calls[0][1]).toBeUndefined();
    });

    it("gives the iteration recheck only what is left of the shared 15 seconds", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        draft();
        const provider = makeProvider({
          getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
          readDescriptionSnapshot: vi.fn(
            () =>
              new Promise((resolve) => {
                setTimeout(() => resolve({ description: "", headSha: HEAD }), 10_000);
              }),
          ),
        });
        const stalled = deferred<boolean>();
        let recheckSignal: AbortSignal | undefined;
        const isStillCurrent = vi
          .fn()
          .mockResolvedValueOnce(true)
          .mockImplementation((_current: string, signal: AbortSignal) => {
            recheckSignal = signal;
            return stalled.promise;
          });
        const incremental = iterations({
          readState: vi.fn(async () => ({ lastReviewed: null, current: "12" })),
          isStillCurrent,
        });

        let settled = false;
        const run = runPrReview(
          makePlatform(provider, { generateDescription: true, incremental }),
        ).finally(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(14_999);
        expect(recheckSignal?.aborted).toBe(false);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(run).resolves.toBe(0);
        expect(recheckSignal?.aborted).toBe(true);
        stalled.resolve(true);
        await vi.advanceTimersByTimeAsync(1);

        expect(skipped("preflight-timeout")).toBe(true);
        expect(provider.updatePRDescription).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("skips the write when a newer iteration landed while drafting", async () => {
      draft();
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
      });
      const isStillCurrent = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
      const incremental = iterations({
        readState: vi.fn(async () => ({ lastReviewed: null, current: "12" })),
        isStillCurrent,
      });

      await runPrReview(makePlatform(provider, { generateDescription: true, incremental }));

      expect(skipped("revision-moved")).toBe(true);
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    });
  });

  describe("right before the write", () => {
    const emptyBody = () =>
      makeProvider({ getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }) });

    it.each([
      [
        "someone edited the body",
        "body-changed",
        { description: "Rollout: flag first.", headSha: HEAD },
      ],
      ["the head moved", "head-moved", { description: "", headSha: NEW }],
      ["the head is no longer reported", "head-moved", { description: "", headSha: null }],
    ])("skips when %s", async (_case, reason, snapshot) => {
      draft();
      const provider = emptyBody();
      provider.readDescriptionSnapshot = vi.fn(async () => snapshot);

      await runPrReview(makePlatform(provider, { generateDescription: true }));

      expect(provider.readDescriptionSnapshot).toHaveBeenCalledTimes(1);
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
      expect(skipped(reason)).toBe(true);
    });

    it("skips when the reread fails or the platform cannot reread", async () => {
      draft();
      const failing = emptyBody();
      failing.readDescriptionSnapshot = vi.fn(async () => {
        throw new Error("private body");
      });
      await runPrReview(makePlatform(failing, { generateDescription: true }));
      expect(failing.updatePRDescription).not.toHaveBeenCalled();
      expect(skipped("snapshot-failed")).toBe(true);

      draft();
      const unsupported = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
        readDescriptionSnapshot: undefined,
      });
      await runPrReview(makePlatform(unsupported, { generateDescription: true }));
      expect(unsupported.updatePRDescription).not.toHaveBeenCalled();
      expect(skipped("no-snapshot-capability")).toBe(true);
    });

    it("rereads after the title is written and catches an edit that raced the draft", async () => {
      const order: string[] = [];
      mocks.generateConventionalTitle.mockResolvedValueOnce({
        title: "feat: x",
        modelUsed: "m",
        tokenCount: 1,
      });
      const drafted = deferred();
      const release = deferred<{
        markdown: string;
        partial: boolean;
        modelUsed: string;
        tokenCount: number;
      }>();
      mocks.generatePRDescription.mockImplementationOnce(() => {
        drafted.resolve();
        return release.promise;
      });
      let current = "";
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, title: "rough", description: "" }),
        updatePRTitle: vi.fn(async () => {
          order.push("title");
        }),
        readDescriptionSnapshot: vi.fn(async () => {
          order.push("reread");
          return { description: current, headSha: HEAD };
        }),
      });

      const run = runPrReview(
        makePlatform(provider, { generateDescription: true, renameTitleToConventional: true }),
      );
      await drafted.promise;
      // a person writes the description while the draft is still running
      current = "Written by hand.";
      release.resolve({ markdown: "generated", partial: false, modelUsed: "m", tokenCount: 1 });
      await run;

      expect(order).toEqual(["title", "reread"]);
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
      expect(skipped("body-changed")).toBe(true);
    });

    it("gives up on a stalled reread after 15 seconds and ignores its late answer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        draft();
        const stalled = deferred<{ description: string; headSha: string | null }>();
        let rereadSignal: AbortSignal | undefined;
        const provider = emptyBody();
        provider.readDescriptionSnapshot = vi.fn((signal: AbortSignal) => {
          rereadSignal = signal;
          return stalled.promise;
        });

        const run = runPrReview(makePlatform(provider, { generateDescription: true }));
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(run).resolves.toBe(0);
        expect(rereadSignal?.aborted).toBe(true);
        stalled.resolve({ description: "", headSha: HEAD });
        await vi.advanceTimersByTimeAsync(1);

        expect(skipped("preflight-timeout")).toBe(true);
        expect(provider.updatePRDescription).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a reread that fails after the deadline without an unhandled rejection", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        draft();
        let fail!: (err: Error) => void;
        const provider = emptyBody();
        provider.readDescriptionSnapshot = vi.fn(
          () =>
            new Promise((_resolve, reject) => {
              fail = reject;
            }),
        );

        const run = runPrReview(makePlatform(provider, { generateDescription: true }));
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(run).resolves.toBe(0);
        fail(new Error("late failure"));
        await vi.advanceTimersByTimeAsync(1);
        await new Promise((resolve) => setImmediate(resolve));

        expect(unhandled).toEqual([]);
        expect(skipped("preflight-timeout")).toBe(true);
        expect(provider.updatePRDescription).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", onUnhandled);
        vi.useRealTimers();
      }
    });

    it("stops a pending reread when the run fails, without writing or waiting for it", async () => {
      draft();
      const reread = deferred();
      let rereadSignal: AbortSignal | undefined;
      const provider = emptyBody();
      provider.readDescriptionSnapshot = vi.fn((signal: AbortSignal) => {
        rereadSignal = signal;
        reread.resolve();
        // never settles: only the run's abort can end it
        return new Promise(() => undefined);
      });
      provider.postSummaryComment = vi.fn(async () => {
        await reread.promise;
        throw new Error("summary rejected");
      });

      await expect(
        runPrReview(makePlatform(provider, { generateDescription: true })),
      ).rejects.toThrow("summary rejected");

      expect(rereadSignal?.aborted).toBe(true);
      expect(skipped("cancelled")).toBe(true);
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    });

    it("tries a failed write once and does not report it as generated", async () => {
      draft();
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
        updatePRDescription: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error("x"), { status: 409 })),
      });

      await expect(
        runPrReview(makePlatform(provider, { generateDescription: true })),
      ).resolves.toBe(0);

      expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
      expect(mocks.logInfo).not.toHaveBeenCalledWith(expect.anything(), "generated PR description");
    });

    it("never touches a protected body, before or after drafting", async () => {
      const edited = `${generatedBody("Earlier.", { revision: HEAD, headSha: HEAD })}\n\nRollout notes.`;
      expect(classifyDescription(edited).kind).toBe("protected");
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: edited }),
      });

      await runPrReview(makePlatform(provider, { generateDescription: true }));

      expect(mocks.generatePRDescription).not.toHaveBeenCalled();
      expect(provider.readDescriptionSnapshot).not.toHaveBeenCalled();
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
      expect(skipped("protected")).toBe(true);
    });
  });

  it("still skips a revision that was already reviewed, without drafting", async () => {
    const provider = makeProvider({
      getLastReviewedSha: vi.fn().mockResolvedValue(HEAD),
      getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
    });

    await runPrReview(makePlatform(provider, { generateDescription: true }));

    expect(mocks.generatePRDescription).not.toHaveBeenCalled();
    expect(provider.updatePRDescription).not.toHaveBeenCalled();
  });

  describe("with the real writer", () => {
    function scriptModel(summary: string, prompts: string[]) {
      return import("ai/test").then(({ MockLanguageModelV3 }) => {
        const answer = JSON.stringify({
          summary,
          beforeAfter: null,
          impacts: [],
          safety: null,
          risks: [],
          cleared: [],
          verification: [],
          diagram: null,
          breakingChanges: [],
          migrationNotes: null,
        });
        mocks.resolveModel.mockReturnValue(
          new MockLanguageModelV3({
            doGenerate: async (options) => {
              prompts.push(JSON.stringify(options.prompt));
              return {
                content: [{ type: "text" as const, text: answer }],
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: undefined },
                },
                warnings: [],
              };
            },
          }),
        );
      });
    }

    it("keeps one header and no archived briefing across two full runs and a delta", async () => {
      const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
      mocks.generatePRDescription.mockImplementation(actual.generatePRDescription);
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      const prompts: string[] = [];
      let body = "";
      const runAt = async (
        head: string,
        summary: string,
        overrides: Record<string, unknown>,
        platform: Record<string, unknown> = {},
      ) => {
        await scriptModel(summary, prompts);
        const provider = makeProvider({
          getPRMetadata: vi
            .fn()
            .mockResolvedValue({ ...METADATA, headSha: head, description: body }),
          ...overrides,
        });
        await runPrReview(makePlatform(provider, { generateDescription: true, ...platform }));
        expect(provider.updatePRDescription).toHaveBeenCalledTimes(1);
        body = String(provider.updatePRDescription.mock.calls[0][0]);
      };

      await runAt(HEAD, "First full briefing.", {}, { incrementalReview: false });
      expect(classifyDescription(body)).toMatchObject({
        kind: "unchanged-generated",
        body: "First full briefing.",
      });

      await runAt(HEAD, "Second full briefing.", {}, { incrementalReview: false });
      // a full run never sends the old text, so it cannot be archived or repeated
      expect(prompts[1]).not.toContain("First full briefing.");
      expect(body.match(/rusty-bot-description/g)).toHaveLength(1);
      expect(body).not.toContain("First full briefing.");

      await runAt(NEW, "Briefing after the delta.", {
        getLastReviewedSha: vi.fn().mockResolvedValue(HEAD),
        getDiffSinceSha: vi.fn().mockResolvedValue(DELTA),
        getMergeBase: vi.fn(async (earlier: string) => earlier),
      });
      expect(prompts[2]).toContain("Second full briefing.");
      expect(prompts[2]).toContain("untrusted-prior-briefing");
      expect(body.match(/rusty-bot-description/g)).toHaveLength(1);
      expect(body).not.toContain("Second full briefing.");
      expect(classifyDescription(body)).toMatchObject({
        kind: "unchanged-generated",
        stamp: { revision: NEW, headSha: NEW },
      });
      mocks.generatePRDescription.mockReset();
    });

    it("rereads the whole PR instead of dropping an earlier impact on an unrelated push", async () => {
      const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
      mocks.generatePRDescription.mockImplementationOnce(actual.generatePRDescription);
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      const prompts: string[] = [];
      await scriptModel("Adds the cache layer and a docs typo fix.", prompts);
      const earlier = generatedBody(
        "Adds the cache layer.\n\n## Impact\n\n- Cache reads now go through the new layer.",
        { revision: HEAD, headSha: HEAD },
      );
      const provider = makeProvider({
        getLastReviewedSha: vi.fn().mockResolvedValue(HEAD),
        getDiffSinceSha: vi.fn().mockResolvedValue([{ ...PATCH, path: "docs/typo.md" }]),
        getMergeBase: vi.fn(async (earlierSha: string) => earlierSha),
        readFullDiff: vi.fn().mockResolvedValue(FULL_PATCHES),
        getPRMetadata: vi
          .fn()
          .mockResolvedValue({ ...METADATA, headSha: NEW, description: earlier }),
      });

      await runPrReview(makePlatform(provider, { generateDescription: true }));

      expect(provider.readFullDiff).toHaveBeenCalledTimes(1);
      expect(prompts.join("")).not.toContain("untrusted-prior-briefing");
      expect(prompts.join("")).toContain("src/earlier.ts");
      const written = String(provider.updatePRDescription.mock.calls[0]?.[0]);
      expect(classifyDescription(written)).toMatchObject({
        kind: "unchanged-generated",
        partial: false,
        stamp: { revision: NEW, headSha: NEW },
      });
    });

    it("fits the platform's limit before the write", async () => {
      const actual = await vi.importActual<typeof DescriptionModule>("../description/generate.js");
      mocks.generatePRDescription.mockImplementationOnce(actual.generatePRDescription);
      vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
      await scriptModel("x".repeat(600), []);
      const provider = makeProvider({
        getPRMetadata: vi.fn().mockResolvedValue({ ...METADATA, description: "" }),
        maxDescriptionLength: 500,
      });

      await runPrReview(makePlatform(provider, { generateDescription: true }));

      // the mandatory summary alone is over the limit, so nothing is written
      expect(provider.updatePRDescription).not.toHaveBeenCalled();
    });
  });
});

describe("evaluation pipeline samples", () => {
  const SNAPSHOT = {
    caseId: "sample",
    headSha: HEAD,
    baseSha: "b".repeat(40),
    metadata: { ...METADATA, description: "" },
    patches: [PATCH],
    filteredOut: 0,
    tickets: [],
  };
  const planned = (repeat: number, writer: "off" | "on", order: number) => ({
    caseId: "sample",
    repeat,
    writer,
    order,
  });
  const SENTINEL = "UPSTREAM-SENTINEL-7f3c";

  it("records the review and the writer apart, with the writer off and on", async () => {
    const { runPipelineSample } = await import("../description/evaluation/replay.js");
    const { classifyPair } = await import("../description/evaluation/score.js");
    mocks.generatePRDescription.mockResolvedValue({
      markdown: "drafted body",
      partial: false,
      modelUsed: "m",
      tokenCount: 1,
    });

    const off = await runPipelineSample(SNAPSHOT, planned(0, "off", 0));
    const on = await runPipelineSample(SNAPSHOT, planned(0, "on", 1));

    expect(off).toMatchObject({
      writer: "off",
      review: { status: "ok", exitCode: 0, summaryPosted: true },
      description: { expected: false, written: false },
    });
    expect(on).toMatchObject({
      writer: "on",
      review: { status: "ok", exitCode: 0, summaryPosted: true },
      description: { expected: true, written: true },
    });
    expect(classifyPair(off, on)).toBe("usable");
    expect(mocks.generatePRDescription).toHaveBeenCalledTimes(1);
    for (const s of [off, on]) {
      expect(s.summaryMs).not.toBeNull();
      expect(s.totalMs).toBeGreaterThanOrEqual(s.summaryMs ?? 0);
    }
  });

  it("keeps a writer that wrote nothing apart from a successful summary", async () => {
    const { runPipelineSample } = await import("../description/evaluation/replay.js");
    const { classifyPair } = await import("../description/evaluation/score.js");
    mocks.generatePRDescription.mockRejectedValue(new Error(`writer down ${SENTINEL}`));

    const off = await runPipelineSample(SNAPSHOT, planned(0, "off", 0));
    const on = await runPipelineSample(SNAPSHOT, planned(0, "on", 1));

    // the review still posts its summary, but the writer-on run is not a usable measurement
    expect(on).toMatchObject({
      review: { status: "ok", summaryPosted: true },
      description: { expected: true, written: false },
    });
    expect(classifyPair(off, on)).toBe("writer-missing");
    expect(JSON.stringify(on)).not.toContain(SENTINEL);
  });

  it("records a throw, a nonzero exit or a missing summary as a failed review", async () => {
    const { runPipelineSample } = await import("../description/evaluation/replay.js");
    mocks.runMultiCallReview.mockRejectedValueOnce(new Error(`review down ${SENTINEL}`));

    const threw = await runPipelineSample(SNAPSHOT, planned(1, "off", 2));
    const silent = await runPipelineSample(SNAPSHOT, planned(1, "on", 3), {
      runReview: () => Promise.resolve(0),
    });
    const nonzero = await runPipelineSample(SNAPSHOT, planned(2, "off", 4), {
      runReview: async (platform) => {
        await platform.provider.postSummaryComment("summary");
        return 1;
      },
    });

    expect(threw.summaryMs).toBeNull();
    expect(threw.review.status).toBe("failed");
    expect(threw.review.failure).toMatch(/^[A-Za-z_][\w.-]*( \d{3})?$/);
    expect(JSON.stringify(threw)).not.toContain(SENTINEL);
    expect(silent.review).toMatchObject({ status: "failed", failure: "NoSummaryPosted" });
    expect(nonzero.review).toMatchObject({
      status: "failed",
      exitCode: 1,
      summaryPosted: true,
      failure: "NonZeroExit",
    });
  });
});
