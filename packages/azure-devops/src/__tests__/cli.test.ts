import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PRMetadata } from "@rusty-bot/core";
import { AzureDevOpsProvider } from "../provider.js";
import type * as ProviderModule from "../provider.js";
import { classifyDescription, isDiffIncomplete, runPrReview } from "@rusty-bot/core";
import { buildPlatform, parseConfig } from "../cli.js";

vi.mock("../provider.js", () => ({ AzureDevOpsProvider: vi.fn() }));

const METADATA = {} as PRMetadata;

function useProvider(methods: Record<string, unknown> = {}) {
  vi.mocked(AzureDevOpsProvider).mockImplementation(function (this: AzureDevOpsProvider) {
    return Object.assign(this, methods) as unknown as AzureDevOpsProvider;
  });
}

describe("buildPlatform", () => {
  beforeEach(() => {
    vi.stubEnv("SYSTEM_PULLREQUEST_PULLREQUESTID", "7");
    vi.stubEnv("SYSTEM_TEAMFOUNDATIONCOLLECTIONURI", "https://dev.azure.com/acme/");
    vi.stubEnv("SYSTEM_TEAMPROJECT", "proj");
    vi.stubEnv("BUILD_REPOSITORY_NAME", "repo");
    vi.stubEnv("SYSTEM_ACCESSTOKEN", "ado-token");
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  const platform = () => buildPlatform(parseConfig());

  it("uses BUILD_SOURCESDIRECTORY, and System.AccessToken as a bearer header, for the checkout", () => {
    useProvider();
    vi.stubEnv("BUILD_SOURCESDIRECTORY", "/__w/1/s");

    expect(platform().workspacePath).toBe("/__w/1/s");
    expect(platform().fetchAuthHeader).toBe("bearer ado-token");
  });

  it("has no workspace when BUILD_SOURCESDIRECTORY is unset", () => {
    useProvider();
    vi.stubEnv("BUILD_SOURCESDIRECTORY", undefined);

    expect(platform().workspacePath).toBeUndefined();
  });

  it("reads the title and description switches and allows the larger diff budget", () => {
    useProvider();
    vi.stubEnv("RUSTY_RENAME_TITLE_TO_CONVENTIONAL", "true");
    vi.stubEnv("RUSTY_GENERATE_DESCRIPTION", "1");

    expect(platform()).toMatchObject({
      label: "PR",
      renameTitleToConventional: true,
      generateDescription: false,
      maxTokens: 120_000,
      ticketSource: "azure-devops",
    });
  });

  it("only offers the work item provider when a ref needs it", () => {
    useProvider();

    expect(platform().buildTicketProviders([]).size).toBe(0);
    expect([
      ...platform()
        .buildTicketProviders([{ id: "1", source: "azure-devops" }])
        .keys(),
    ]).toEqual(["azure-devops"]);
  });

  describe("iteration tracking", () => {
    it("reads the last reviewed and latest iterations", async () => {
      useProvider({
        getLastReviewedIteration: vi.fn().mockResolvedValue("6"),
        getLatestIterationId: vi.fn().mockResolvedValue("7"),
      });

      await expect(platform().incremental.readState(METADATA, true)).resolves.toEqual({
        lastReviewed: "6",
        current: "7",
      });
    });

    it("falls back to a full review of the latest iteration when the marker lookup throws", async () => {
      useProvider({
        getLastReviewedIteration: vi.fn().mockRejectedValue(new Error("api down")),
        getLatestIterationId: vi.fn().mockResolvedValue("7"),
      });

      await expect(platform().incremental.readState(METADATA, true)).resolves.toEqual({
        lastReviewed: null,
        current: "7",
      });
    });

    it("falls back to a full review, with no marker, when the latest iteration cannot be read", async () => {
      useProvider({
        getLastReviewedIteration: vi.fn().mockResolvedValue("6"),
        getLatestIterationId: vi.fn().mockRejectedValue(new Error("api down")),
      });

      await expect(platform().incremental.readState(METADATA, true)).resolves.toEqual({
        lastReviewed: null,
        current: null,
      });
    });

    it("still reads the latest iteration when incremental review is off, so a marker is embedded", async () => {
      const getLastReviewedIteration = vi.fn();
      useProvider({
        getLastReviewedIteration,
        getLatestIterationId: vi.fn().mockResolvedValue("7"),
      });

      await expect(platform().incremental.readState(METADATA, false)).resolves.toEqual({
        lastReviewed: null,
        current: "7",
      });
      expect(getLastReviewedIteration).not.toHaveBeenCalled();
    });

    it("embeds no marker when the latest iteration cannot be read and incremental is off", async () => {
      useProvider({ getLatestIterationId: vi.fn().mockRejectedValue(new Error("api down")) });

      await expect(platform().incremental.readState(METADATA, false)).resolves.toEqual({
        lastReviewed: null,
        current: null,
      });
    });

    it("refuses a delta with no captured iteration and marks the iteration as reviewed", async () => {
      const getDiffSinceIteration = vi.fn().mockResolvedValue([]);
      useProvider({ getDiffSinceIteration });
      const { incremental } = platform();

      await expect(incremental.getDiffSince("6", null, METADATA)).rejects.toThrow(
        /no iteration to pin/,
      );

      expect(getDiffSinceIteration).not.toHaveBeenCalled();
      expect(incremental.marker("7")).toEqual({ lastReviewedIteration: "7" });
    });

    it("diffs only up to the captured iteration", async () => {
      const getDiffSinceIteration = vi.fn().mockResolvedValue([]);
      useProvider({ getDiffSinceIteration });

      await platform().incremental.getDiffSince("6", "7", { ...METADATA, headSha: "abc" });

      expect(getDiffSinceIteration).toHaveBeenCalledWith("6", "7", "abc");
    });

    it("reads the full diff at the captured iteration and head", async () => {
      const getDiffAtIteration = vi.fn().mockResolvedValue([]);
      const getLatestIterationId = vi.fn().mockResolvedValueOnce("9").mockResolvedValueOnce(null);
      useProvider({ getDiffAtIteration, getLatestIterationId });
      const { incremental } = platform();

      await expect(
        incremental.getFullDiff?.("7", { ...METADATA, headSha: "abc" }),
      ).resolves.toEqual({ patches: [], revision: "7" });
      await expect(incremental.getFullDiff?.(null, METADATA)).resolves.toEqual({
        patches: [],
        revision: "9",
      });
      await expect(incremental.getFullDiff?.(null, METADATA)).rejects.toThrow(
        /no iteration to pin/,
      );

      expect(getDiffAtIteration).toHaveBeenNthCalledWith(1, { iterationId: "7", headSha: "abc" });
      expect(getDiffAtIteration).toHaveBeenNthCalledWith(2, { iterationId: "9" });
      expect(getDiffAtIteration).toHaveBeenCalledTimes(2);
    });

    it("is still current only while the captured iteration is the latest", async () => {
      const getLatestIterationId = vi
        .fn()
        .mockResolvedValueOnce("7")
        .mockResolvedValueOnce("8")
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("api down"));
      useProvider({ getLatestIterationId });
      const { incremental } = platform();

      await expect(incremental.isStillCurrent?.("7")).resolves.toBe(true);
      await expect(incremental.isStillCurrent?.("7")).resolves.toBe(false);
      await expect(incremental.isStillCurrent?.("7")).resolves.toBe(false);
      await expect(incremental.isStillCurrent?.("7")).rejects.toThrow("api down");
    });

    it("passes the description deadline's signal to the latest-iteration read", async () => {
      const getLatestIterationId = vi.fn().mockResolvedValue("7");
      useProvider({ getLatestIterationId });
      const signal = new AbortController().signal;

      await expect(platform().incremental.isStillCurrent?.("7", signal)).resolves.toBe(true);
      expect(getLatestIterationId).toHaveBeenCalledWith(signal);
    });

    it("checks for a target merge between the two iterations", async () => {
      const targetMergedSinceIteration = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("api down"));
      useProvider({ targetMergedSinceIteration });
      const { incremental } = platform();

      await expect(incremental.targetMergedSince?.("6", "9", METADATA)).resolves.toBe(true);
      await expect(incremental.targetMergedSince?.("6", "9", METADATA)).resolves.toBe(false);
      await expect(incremental.targetMergedSince?.("6", "9", METADATA)).resolves.toBeNull();
      await expect(incremental.targetMergedSince?.("6", "9", METADATA)).rejects.toThrow("api down");
      expect(targetMergedSinceIteration).toHaveBeenCalledWith("6", "9");
    });
  });
});

describe("risk policy env fallback", () => {
  beforeEach(() => {
    vi.stubEnv("SYSTEM_PULLREQUEST_PULLREQUESTID", "7");
    vi.stubEnv("SYSTEM_TEAMFOUNDATIONCOLLECTIONURI", "https://dev.azure.com/acme/");
    vi.stubEnv("SYSTEM_TEAMPROJECT", "proj");
    vi.stubEnv("BUILD_REPOSITORY_NAME", "repo");
    vi.stubEnv("SYSTEM_ACCESSTOKEN", "ado-token");
    useProvider();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("is off by default with the standard prefix and enforcement on", () => {
    expect(buildPlatform(parseConfig()).riskPolicy).toEqual({
      enabled: false,
      labelPrefix: "risk:",
      requireLabel: true,
    });
  });

  it("reads the three env switches", () => {
    vi.stubEnv("RUSTY_RISK_ASSESSMENT", "true");
    vi.stubEnv("RUSTY_RISK_LABEL_PREFIX", "Risk/");
    vi.stubEnv("RUSTY_RISK_REQUIRE_LABEL", "false");
    expect(buildPlatform(parseConfig()).riskPolicy).toEqual({
      enabled: true,
      labelPrefix: "Risk/",
      requireLabel: false,
    });
  });
});

describe("iteration revision checks through the real adapter", () => {
  const PR_URL = "https://dev.azure.com/acme/proj/_apis/git/repositories/repo/pullRequests/42";
  const BOT = "<!-- rusty-bot-review -->";
  const MARKED_THREAD = {
    id: 1,
    status: 1,
    comments: [{ id: 1, content: `${BOT}\n<!-- rusty-bot:last-iteration:5 -->` }],
  };
  const EDIT = [{ changeType: "edit", item: { path: "/src/a.ts", gitObjectType: "blob" } }];
  // one answer every model call accepts: the review's fields and the description writer's, each
  // schema keeping its own and dropping the rest
  const MODEL_ANSWER = {
    summary: "Changes the a module.",
    recommendation: "looks_good",
    findings: [],
    observations: [],
    ticketCompliance: [],
    missingTests: [],
    filesReviewed: ["src/a.ts"],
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

  interface Iteration {
    id: number;
    sourceRefCommit?: { commitId: string };
    commonRefCommit?: { commitId: string };
  }

  const at = (id: number, sha: string): Iteration => ({
    id,
    sourceRefCommit: { commitId: sha },
    commonRefCommit: { commitId: "base" },
  });

  let world: {
    head: string;
    iterations: Iteration[];
    changes: unknown[];
    failIterationReads: number;
    // iteration reads that see an empty list before the real one appears
    emptyIterationReads: number;
    marked: boolean;
    failThreadReads: number;
    onChanges?: () => void;
    allowWrites: boolean;
    // the change list says more entries follow, so the read is known to be incomplete
    continuation?: boolean;
    description?: string;
  };
  let modelRequests: string[];
  let writes: { method: string; url: string; body: string }[];

  const ok = (body: unknown, text = JSON.stringify(body)) =>
    ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(text),
      headers: new Headers(),
    }) as Response;
  const fail = (status: number) =>
    ({
      ok: false,
      status,
      statusText: "Error",
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(""),
      headers: new Headers(),
    }) as Response;

  function route(url: string, init?: RequestInit): Response {
    const method = init?.method ?? "GET";
    // the description writer's model, answered offline with a fixed briefing
    if (url.startsWith("https://openrouter.ai/")) {
      modelRequests.push(typeof init?.body === "string" ? init.body : "");
      return new Response(
        JSON.stringify({
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "m",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: JSON.stringify(MODEL_ANSWER) },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (method !== "GET") {
      writes.push({ method, url, body: typeof init?.body === "string" ? init.body : "" });
      if (!world.allowWrites) throw new Error(`unexpected ${method} ${url}`);
      return ok({});
    }
    if (url.startsWith(`${PR_URL}?`)) {
      return ok({
        pullRequestId: 42,
        title: "feat: change",
        description: world.description ?? "body",
        sourceRefName: "refs/heads/feature",
        targetRefName: "refs/heads/main",
        lastMergeSourceCommit: { commitId: world.head },
      });
    }
    if (url.startsWith(`${PR_URL}/iterations?`)) {
      if (world.failIterationReads > 0) {
        world.failIterationReads--;
        return fail(500);
      }
      if (world.emptyIterationReads > 0) {
        world.emptyIterationReads--;
        return ok({ value: [] });
      }
      return ok({ value: [...world.iterations] });
    }
    if (url.includes("/changes?")) {
      const changes = ok({
        changeEntries: world.changes,
        ...(world.continuation && { nextSkip: 100, nextTop: 100 }),
      });
      world.onChanges?.();
      return changes;
    }
    if (url.startsWith(`${PR_URL}/threads?`)) {
      if (world.failThreadReads > 0) {
        world.failThreadReads--;
        return fail(500);
      }
      return ok({ value: world.marked ? [MARKED_THREAD] : [] });
    }
    const version = /versionDescriptor\.version=([^&]+)/.exec(url)?.[1];
    // only the PR's own file exists; config and convention reads find nothing
    if (url.includes("/items?") && url.includes("src%2Fa.ts") && version) {
      return ok(null, `line from ${version}\n`);
    }
    return fail(404);
  }

  let RealProvider: typeof AzureDevOpsProvider;

  beforeEach(async () => {
    ({ AzureDevOpsProvider: RealProvider } =
      await vi.importActual<typeof ProviderModule>("../provider.js"));
    vi.mocked(AzureDevOpsProvider).mockImplementation(function (
      this: AzureDevOpsProvider,
      config: ConstructorParameters<typeof AzureDevOpsProvider>[0],
    ) {
      return new RealProvider(config);
    });
    vi.stubEnv("SYSTEM_PULLREQUEST_PULLREQUESTID", "42");
    vi.stubEnv("SYSTEM_TEAMFOUNDATIONCOLLECTIONURI", "https://dev.azure.com/acme/");
    vi.stubEnv("SYSTEM_TEAMPROJECT", "proj");
    vi.stubEnv("BUILD_REPOSITORY_NAME", "repo");
    vi.stubEnv("SYSTEM_ACCESSTOKEN", "ado-token");
    vi.stubEnv("BUILD_SOURCESDIRECTORY", undefined);
    world = {
      head: "shaA",
      iterations: [at(5, "sha5"), at(7, "shaA")],
      changes: EDIT,
      failIterationReads: 0,
      emptyIterationReads: 0,
      marked: true,
      failThreadReads: 0,
      allowWrites: false,
    };
    writes = [];
    modelRequests = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => route(url, init)),
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const platform = () => buildPlatform(parseConfig());
  const metadata = (headSha: string) => ({ ...METADATA, headSha });
  const itemReads = () =>
    vi
      .mocked(fetch)
      .mock.calls.map(([url]) => url as string)
      .filter((u) => u.includes("/items?"));

  describe("the description writer's baseline read", () => {
    it("reads the captured iteration with the caller's signal", async () => {
      const signal = new AbortController().signal;
      const read = await platform().incremental.readWriterBaseline?.("7", metadata("shaA"), signal);

      expect(read?.revision).toBe("7");
      expect(read?.patches.map((p) => p.path)).toEqual(["src/a.ts"]);
      const inits = vi.mocked(fetch).mock.calls.map(([, init]) => init);
      expect(inits.length).toBeGreaterThan(0);
      for (const init of inits) expect(init?.signal).toBe(signal);
    });

    it("marks a file it could not read without changing what the review reads", async () => {
      // only src/a.ts exists in this world, so the second edit's content cannot be read
      world.changes = [
        ...EDIT,
        { changeType: "edit", item: { path: "/src/gone.ts", gitObjectType: "blob" } },
      ];

      const writer = await platform().incremental.readWriterBaseline?.(
        "7",
        metadata("shaA"),
        new AbortController().signal,
      );
      const review = await platform().incremental.getFullDiff?.("7", metadata("shaA"));

      expect(isDiffIncomplete(writer?.patches ?? [])).toBe(true);
      expect(writer?.patches.map((p) => p.path)).toEqual(["src/a.ts", "src/gone.ts"]);
      expect(review?.patches.map((p) => p.path)).toEqual(["src/a.ts", "src/gone.ts"]);
    });

    it("refuses an iteration that is no longer the captured head", async () => {
      world.iterations = [at(5, "sha5"), at(7, "shaB")];

      await expect(
        platform().incremental.readWriterBaseline?.(
          "7",
          metadata("shaA"),
          new AbortController().signal,
        ),
      ).rejects.toThrow(/captured head shaA/);
      expect(itemReads()).toEqual([]);
    });
  });

  describe("a description written by the production pipeline", () => {
    const HEAD = "ab12".repeat(10);
    // model routing and switches the host may carry; the fixture owns every one of them
    const AMBIENT = /^(RUSTY_|AZURE_|OPENROUTER_|OPENAI_|ANTHROPIC_|OLLAMA_|GOOGLE_|REQUESTY_)/;

    function ownTheModelEnv() {
      for (const key of Object.keys(process.env)) {
        if (AMBIENT.test(key)) vi.stubEnv(key, undefined);
      }
      vi.stubEnv("RUSTY_LLM_MODEL", "openrouter/test/model");
      vi.stubEnv("OPENROUTER_API_KEY", "offline");
      vi.stubEnv("RUSTY_GENERATE_DESCRIPTION", "true");
      vi.stubEnv("RUSTY_MCP_CONFIG", "/nonexistent/mcp-servers.json");
      // no opengrep binary can be found, so the pre-scan never reaches for remote rules
      vi.stubEnv("PATH", "/nonexistent");
    }

    it("stamps a continued change list partial while the review keeps its iteration and file", async () => {
      ownTheModelEnv();
      world.head = HEAD;
      world.iterations = [at(5, "sha5"), at(7, HEAD)];
      world.marked = false;
      world.description = "";
      world.continuation = true;
      world.allowWrites = true;

      await expect(runPrReview(platform())).resolves.toBe(0);

      const patch = writes.find((w) => w.method === "PATCH" && w.url.startsWith(`${PR_URL}?`));
      const written = (JSON.parse(patch?.body ?? "{}") as { description?: string }).description;
      expect(written?.split("\n")[0]).toMatch(/ rev=7 head=ab12\S* partial=1 /);
      expect(written).toContain("the diff available to the writer did not show every change");
      expect(classifyDescription(written ?? "")).toMatchObject({
        kind: "unchanged-generated",
        partial: true,
        stamp: { revision: "7", headSha: HEAD },
      });
      // the readable edit had a real hunk, so nothing but the continuation made it partial
      expect(itemReads().some((u) => u.includes("src%2Fa.ts"))).toBe(true);
      // the required review saw the file and recorded the iteration it reviewed
      const summary = writes.find((w) => w.method === "POST" && w.body.includes(BOT));
      expect(summary?.body).toContain("rusty-bot:last-iteration:7");
      // the review is told apart by its own contract, not by call order: it asks for the review
      // output's fields and offers the review tools, while the writer asks for neither
      const reviewDiffs = modelRequests.flatMap((raw) => {
        const body = JSON.parse(raw) as {
          messages: { role: string; content: unknown }[];
          tools?: { function: { name: string } }[];
        };
        const system = body.messages.find((m) => m.role === "system")?.content;
        const isReview =
          typeof system === "string" &&
          system.includes("filesReviewed") &&
          system.includes("recommendation") &&
          (body.tools ?? []).some((t) => t.function.name === "getFileContext");
        if (!isReview) return [];
        return body.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
      });
      expect(reviewDiffs.length).toBeGreaterThan(0);
      expect(
        reviewDiffs.some((d) => d.includes("## src/a.ts") && d.includes(`+line from ${HEAD}`)),
      ).toBe(true);
    });

    describe("a marked run whose current iteration has no merge base", () => {
      const ADD = [{ changeType: "add", item: { path: "/src/a.ts", gitObjectType: "blob" } }];
      // the marker's iteration knows its base; the current one, pinned at HEAD, does not
      const noBaseAt = (id: number, sha: string): Iteration => ({
        id,
        sourceRefCommit: { commitId: sha },
      });
      const changeReads = () =>
        vi
          .mocked(fetch)
          .mock.calls.map(([url]) => url as string)
          .filter((u) => u.includes("/changes?"));

      beforeEach(() => {
        ownTheModelEnv();
        vi.stubEnv("RUSTY_GENERATE_DESCRIPTION", "false");
        world.head = HEAD;
        world.iterations = [at(5, "sha5"), noBaseAt(7, HEAD)];
      });

      it("reviews the whole additions-only PR pinned at the captured iteration", async () => {
        world.changes = ADD;
        world.allowWrites = true;

        await expect(runPrReview(platform())).resolves.toBe(0);

        // the unknown merge base sends the run to a whole-PR read, never the marker's delta
        expect(changeReads().some((u) => u.includes("$compareTo"))).toBe(false);
        expect(changeReads().every((u) => u.includes("/iterations/7/changes?"))).toBe(true);
        // the addition is read at the pinned commit alone: no moving branch, no target tip
        const reads = itemReads().filter((u) => u.includes("src%2Fa.ts"));
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.every((u) => u.includes(`version=${HEAD}`))).toBe(true);
        expect(
          itemReads().some((u) => u.includes("versionType=branch") && u.includes("src%2Fa.ts")),
        ).toBe(false);
        const summary = writes.find((w) => w.method === "POST" && w.body.includes(BOT));
        expect(summary?.body).toContain("rusty-bot:last-iteration:7");
        expect(summary?.body).toContain(
          "could not verify whether main was merged in since the last review",
        );
      });

      it.each([
        ["an edit", EDIT],
        [
          "an edit beside an addition",
          [...ADD, { changeType: "edit", item: { path: "/src/b.ts", gitObjectType: "blob" } }],
        ],
      ])(
        "stops before any write on %s, which needs the missing old side",
        async (_case, changes) => {
          world.changes = changes;

          await expect(runPrReview(platform())).rejects.toThrow(/iteration 7 has no merge base/);
          expect(itemReads().some((u) => u.includes("src%2Fa.ts"))).toBe(false);
          expect(writes).toEqual([]);
        },
      );
    });
  });

  describe("incremental delta at the captured head", () => {
    it("refuses a delta whose iteration is past the captured head, before reading any file", async () => {
      world.iterations = [at(5, "sha5"), at(7, "shaB")];

      await expect(platform().incremental.getDiffSince("5", "7", metadata("shaA"))).rejects.toThrow(
        /iteration 7 .*shaB.* captured head shaA/,
      );
      expect(itemReads()).toEqual([]);
    });

    it("reads a delta whose iteration is the captured head at that commit", async () => {
      world.head = "shaB";
      world.iterations = [at(5, "sha5"), at(7, "shaB")];

      const patches = await platform().incremental.getDiffSince("5", "7", metadata("shaB"));

      expect(patches?.map((p) => p.path)).toEqual(["src/a.ts"]);
      expect(patches?.[0]?.hunks.flatMap((h) => h.content.split("\n"))).toContain(
        "+line from shaB",
      );
      expect(itemReads().every((u) => !u.includes("version=feature"))).toBe(true);
    });

    it("stops the run before any write when the delta's iteration is not the captured head", async () => {
      world.iterations = [at(5, "sha5"), at(7, "shaB")];

      await expect(runPrReview(platform())).rejects.toThrow(/captured head shaA/);
      expect(writes).toEqual([]);
    });

    it("records the matched iteration as reviewed when the delta is at the captured head", async () => {
      world.head = "shaB";
      world.iterations = [at(5, "sha5"), at(7, "shaB")];
      world.changes = [];
      world.allowWrites = true;

      await expect(runPrReview(platform())).resolves.toBe(0);
      expect(writes.map((w) => w.method)).toEqual(["PATCH", "POST"]);
      expect(writes[1]?.body).toContain("rusty-bot:last-iteration:7");
    });
  });

  describe("full-review fallback after a failed marker lookup", () => {
    it("keeps the independently read latest iteration when only the marker lookup fails", async () => {
      world.failThreadReads = 1;

      await expect(platform().incremental.readState(metadata("shaA"), true)).resolves.toEqual({
        lastReviewed: null,
        current: "7",
      });
    });

    it("stops before any write when iteration 8 lands during the fallback read", async () => {
      world.failThreadReads = 1;
      world.iterations = [at(7, "shaA")];
      world.onChanges = () => world.iterations.push(at(8, "shaB"));

      await expect(runPrReview(platform())).rejects.toThrow(/revision 7 is no longer the latest/);
      expect(writes).toEqual([]);
    });

    it("rechecks the iteration the fallback read selected when no iteration was captured", async () => {
      world.failThreadReads = 1;
      world.failIterationReads = 1;
      world.iterations = [at(7, "shaA")];
      world.onChanges = () => world.iterations.push(at(8, "shaB"));

      await expect(runPrReview(platform())).rejects.toThrow(/revision 7 is no longer the latest/);
      expect(writes).toEqual([]);
    });

    it("reports the iteration a fallback full read selected", async () => {
      const full = await platform().incremental.getFullDiff?.(null, metadata("shaA"));

      expect(full?.revision).toBe("7");
      expect(full?.patches.map((p) => p.path)).toEqual(["src/a.ts"]);
    });
  });

  describe("an iteration that cannot be pinned", () => {
    const changeReads = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => url as string)
        .filter((u) => u.includes("/changes?"));

    it("refuses a full read when the latest iteration cannot be pinned, before reading the diff", async () => {
      world.emptyIterationReads = 1;
      world.iterations = [at(7, "shaA")];

      await expect(platform().incremental.getFullDiff?.(null, metadata("shaA"))).rejects.toThrow(
        /no iteration to pin/,
      );
      expect(changeReads()).toEqual([]);
    });

    it("stops the run before any write when iterations appear only after an empty read", async () => {
      world.marked = false;
      world.emptyIterationReads = 2;
      world.iterations = [at(7, "shaA")];
      world.onChanges = () => world.iterations.push(at(8, "shaB"));

      await expect(runPrReview(platform())).rejects.toThrow(/no iteration to pin/);
      expect(changeReads()).toEqual([]);
      expect(writes).toEqual([]);
    });

    it("refuses an unpinned delta from a marker when the latest iteration read is empty", async () => {
      world.emptyIterationReads = 1;
      world.iterations = [at(5, "sha5"), at(7, "shaA")];

      await expect(
        platform().incremental.getDiffSince("5", null, metadata("shaA")),
      ).rejects.toThrow(/no iteration to pin/);
      expect(changeReads()).toEqual([]);
    });

    // without a captured iteration the merge base cannot be verified, so the run reviews the
    // whole PR at an iteration it pins itself and rechecks, and never reads an unpinned delta
    it("stops the run before any write when a marker meets an empty latest read", async () => {
      world.emptyIterationReads = 1;
      world.iterations = [at(5, "sha5"), at(7, "shaA")];
      world.onChanges = () => world.iterations.push(at(8, "shaB"));

      await expect(runPrReview(platform())).rejects.toThrow(/revision 7 is no longer the latest/);
      expect(changeReads().some((u) => u.includes("$compareTo"))).toBe(false);
      expect(changeReads().every((u) => u.includes("/iterations/7/changes?"))).toBe(true);
      expect(writes).toEqual([]);
    });
  });
});
