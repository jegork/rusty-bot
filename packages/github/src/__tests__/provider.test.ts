import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { GitHubProvider } from "../provider.js";
import { RustyOctokit } from "../octokit.js";
import type { Octokit } from "octokit";
import type { Finding, GitProvider, PriorReviewContext } from "@rusty-bot/core";
import {
  classifyDescription,
  encodePriorReviewContext,
  extractPriorReviewContext,
  isDiffIncomplete,
  renderDescription,
} from "@rusty-bot/core";

/**
 * the environment for a git fixture, reading nothing from the host: a hook exports GIT_DIR and
 * GIT_INDEX_FILE, and user or system config, ignores and attributes change what add and diff
 * see. home and xdg config point inside the fixture's own scratch directory, and the default
 * ignore and attributes files are turned off explicitly as well
 */
function isolatedGitEnv(scratch: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return {
    ...env,
    HOME: join(scratch, "home"),
    XDG_CONFIG_HOME: join(scratch, "xdg"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.attributesFile",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
}

/** a fresh scratch root holding the fixture's repository and nothing else of the host's */
function scratchRepo(prefix: string): { scratch: string; repo: string; env: NodeJS.ProcessEnv } {
  const scratch = mkdtempSync(join(tmpdir(), prefix));
  const repo = join(scratch, "repo");
  mkdirSync(repo);
  return { scratch, repo, env: isolatedGitEnv(scratch) };
}

function createMockOctokit() {
  return {
    request: vi.fn(),
    graphql: vi.fn(),
  } as unknown as Octokit & {
    request: ReturnType<typeof vi.fn>;
    graphql: ReturnType<typeof vi.fn>;
  };
}

const OWNER = "test-owner";
const REPO = "test-repo";
const PULL_NUMBER = 42;

describe("GitHubProvider", () => {
  let octokit: ReturnType<typeof createMockOctokit>;
  let provider: GitHubProvider;

  beforeEach(() => {
    octokit = createMockOctokit();
    provider = new GitHubProvider({
      octokit,
      owner: OWNER,
      repo: REPO,
      pullNumber: PULL_NUMBER,
    });
  });

  describe("searchCode", () => {
    function requestError(status: number, message: string, headers: Record<string, string> = {}) {
      return Object.assign(new Error(message), { status, response: { headers } });
    }

    it("returns mapped results for a successful search", async () => {
      octokit.request.mockResolvedValueOnce({
        data: {
          items: [
            {
              path: "a.ts",
              repository: { full_name: `${OWNER}/${REPO}` },
              text_matches: [{ fragment: "foo()" }],
            },
          ],
        },
      });

      expect(await provider.searchCode("foo")).toEqual([
        { file: "a.ts", line: 0, content: "foo()" },
      ]);
    });

    it("keeps only results from the configured repository, matched case-insensitively", async () => {
      octokit.request.mockResolvedValueOnce({
        data: {
          items: [
            { path: "mine.ts", repository: { full_name: "Test-Owner/TEST-repo" } },
            { path: "fork.ts", repository: { full_name: "someone-else/test-repo" } },
            { path: "prefix.ts", repository: { full_name: "test-owner/test-repo-extra" } },
            { path: "orphan.ts" },
            { path: "nameless.ts", repository: {} },
          ],
        },
      });

      expect((await provider.searchCode("foo")).map((r) => r.file)).toEqual(["mine.ts"]);
    });

    it("drops qualifiers that would move the search off this repository", async () => {
      octokit.request.mockResolvedValueOnce({ data: { items: [] } });

      await provider.searchCode("foo repo:evil/x ORG:evil user:me -repo:y is:fork fork:true bar");

      const [, params] = octokit.request.mock.calls[0] as [string, { q: string }];
      // fork:true only widens the search to this repository's forks of itself; it stays
      expect(params.q).toBe(`foo fork:true bar repo:${OWNER}/${REPO}`);
    });

    it("treats a query that was only qualifiers as unavailable, not as no match", async () => {
      await expect(provider.searchCode("repo:evil/x org:evil")).rejects.toMatchObject({
        name: "SearchUnavailableError",
        reason: "failed",
      });
      expect(octokit.request).not.toHaveBeenCalled();
    });

    it("returns [] when the search ran and matched nothing", async () => {
      octokit.request.mockResolvedValueOnce({ data: { items: [] } });

      expect(await provider.searchCode("foo")).toEqual([]);
    });

    it("throws rate_limited for a 403 rate-limit response with retry-after", async () => {
      octokit.request.mockRejectedValueOnce(
        requestError(403, "API rate limit exceeded", { "retry-after": "30" }),
      );

      await expect(provider.searchCode("foo")).rejects.toMatchObject({
        name: "SearchUnavailableError",
        reason: "rate_limited",
        retryAfterMs: 30_000,
      });
    });

    it("throws rate_limited for a 403 with x-ratelimit-remaining 0 and derives the reset delay", async () => {
      const resetAt = Math.floor(Date.now() / 1000) + 20;
      octokit.request.mockRejectedValueOnce(
        requestError(403, "Forbidden", {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetAt),
        }),
      );

      const err = await provider.searchCode("foo").catch((e: unknown) => e);

      expect(err).toMatchObject({ reason: "rate_limited" });
      expect((err as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
      expect((err as { retryAfterMs: number }).retryAfterMs).toBeLessThanOrEqual(20_000);
    });

    it("throws rate_limited for a 429", async () => {
      octokit.request.mockRejectedValueOnce(requestError(429, "Too Many Requests"));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "rate_limited" });
    });

    it("throws failed for a 403 that is not a rate limit", async () => {
      octokit.request.mockRejectedValueOnce(requestError(403, "Resource not accessible"));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    });

    it("throws failed for other request errors", async () => {
      octokit.request.mockRejectedValueOnce(requestError(503, "Service Unavailable"));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({
        name: "SearchUnavailableError",
        reason: "failed",
      });
    });

    it("throws failed for a network error without a status", async () => {
      octokit.request.mockRejectedValueOnce(new Error("socket hang up"));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    });
  });

  describe("listDirectory", () => {
    function contentsEntry(name: string, type: string) {
      const path = `.skills/${name}`;
      return {
        type,
        size: type === "file" ? 120 : 0,
        name,
        path,
        sha: "3be22be77da4887e869c981806d8452f034dd014",
        url: `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=main`,
        git_url: `https://api.github.com/repos/${OWNER}/${REPO}/git/trees/3be22be7`,
        html_url: `https://github.com/${OWNER}/${REPO}/tree/main/${path}`,
        download_url: type === "file" ? `https://raw.githubusercontent.com/${path}` : null,
        _links: { self: "", git: "", html: "" },
      };
    }

    function requestError(status: number) {
      return Object.assign(new Error(`HTTP ${status}`), { status });
    }

    it("returns child dirs and files of a folder on the given ref", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          contentsEntry("migrations", "dir"),
          contentsEntry("README.md", "file"),
          contentsEntry("vendored", "submodule"),
        ],
      });

      expect(await provider.listDirectory(".skills", "main")).toEqual([
        { name: "migrations", type: "dir" },
        { name: "README.md", type: "file" },
      ]);
      expect(octokit.request).toHaveBeenCalledWith(
        "GET /repos/{owner}/{repo}/contents/{path}",
        expect.objectContaining({ owner: OWNER, repo: REPO, path: ".skills", ref: "main" }),
      );
    });

    it("returns null when the path does not exist", async () => {
      octokit.request.mockRejectedValueOnce(requestError(404));

      expect(await provider.listDirectory(".skills", "main")).toBeNull();
    });

    it("returns null when the path is a file, not a folder", async () => {
      octokit.request.mockResolvedValueOnce({ data: contentsEntry("SKILL.md", "file") });

      expect(await provider.listDirectory(".skills/SKILL.md", "main")).toBeNull();
    });

    it("throws on a transport error", async () => {
      octokit.request.mockRejectedValueOnce(requestError(500));

      await expect(provider.listDirectory(".skills", "main")).rejects.toMatchObject({
        status: 500,
      });
    });
  });

  describe("getPRMetadata", () => {
    it("maps github response to PRMetadata", async () => {
      octokit.request.mockResolvedValueOnce({
        data: {
          number: 42,
          title: "feat: add feature",
          body: "some description",
          user: { login: "octocat" },
          head: { ref: "feature-branch", sha: "deadbeef0000000000000000000000000000beef" },
          base: { ref: "main" },
          html_url: "https://github.com/test-owner/test-repo/pull/42",
        },
      });

      const metadata = await provider.getPRMetadata();

      expect(metadata).toEqual({
        id: "42",
        title: "feat: add feature",
        description: "some description",
        author: "octocat",
        sourceBranch: "feature-branch",
        targetBranch: "main",
        url: "https://github.com/test-owner/test-repo/pull/42",
        headSha: "deadbeef0000000000000000000000000000beef",
      });

      expect(octokit.request).toHaveBeenCalledWith(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          pull_number: PULL_NUMBER,
        }),
      );
    });

    it("handles null body and missing user", async () => {
      octokit.request.mockResolvedValueOnce({
        data: {
          number: 1,
          title: "pr",
          body: null,
          user: null,
          head: { ref: "src", sha: "0".repeat(40) },
          base: { ref: "dst" },
          html_url: "https://example.com",
        },
      });

      const metadata = await provider.getPRMetadata();

      expect(metadata.description).toBe("");
      expect(metadata.author).toBe("");
    });
  });

  describe("postSummaryComment", () => {
    it("posts comment with bot marker prepended", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });

      await provider.postSummaryComment("## Review\nLooks good!");

      expect(octokit.request).toHaveBeenCalledWith(
        "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          issue_number: PULL_NUMBER,
          body: "<!-- rusty-bot-review -->\n## Review\nLooks good!",
        }),
      );
    });

    it("embeds the last-reviewed-sha marker when provided", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });

      await provider.postSummaryComment("## Review\nLooks good!", {
        lastReviewedSha: "abc123def4560000000000000000000000000000",
      });

      const call = octokit.request.mock.calls[0][1] as { body: string };
      expect(call.body).toContain("<!-- rusty-bot-review -->");
      expect(call.body).toContain(
        "<!-- rusty-bot:last-sha:abc123def4560000000000000000000000000000 -->",
      );
      expect(call.body).toContain("## Review\nLooks good!");
    });

    it("embeds the prior-context marker when provided", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });

      const priorContext: PriorReviewContext = {
        summary: "earlier review summary",
        recommendation: "address_before_merge",
        findings: [{ file: "src/a.ts", line: 1, severity: "warning", message: "issue" }],
      };

      await provider.postSummaryComment("## Review\nLooks good!", {
        lastReviewedSha: "abc123def4560000000000000000000000000000",
        priorContext,
      });

      const call = octokit.request.mock.calls[0][1] as { body: string };
      expect(call.body).toContain("<!-- rusty-bot:last-sha:");
      expect(call.body).toMatch(/<!--\s*rusty-bot:context:/);
      const decoded = extractPriorReviewContext(call.body);
      expect(decoded).toEqual(priorContext);
    });

    it("does not embed the prior-context marker when omitted", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });
      await provider.postSummaryComment("## Review\nLooks good!", {
        lastReviewedSha: "abc123def4560000000000000000000000000000",
      });
      const call = octokit.request.mock.calls[0][1] as { body: string };
      expect(call.body).not.toContain("rusty-bot:context:");
    });
  });

  describe("getPriorReviewContext", () => {
    const priorContext: PriorReviewContext = {
      summary: "earlier review",
      recommendation: "looks_good",
      findings: [{ file: "x.ts", line: 1, severity: "suggestion", message: "ok" }],
    };

    it("returns null when no comments exist", async () => {
      octokit.request.mockResolvedValueOnce({ data: [] });
      expect(await provider.getPriorReviewContext()).toBeNull();
    });

    it("returns null when bot comments exist but lack the context marker", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [{ id: 1, body: "<!-- rusty-bot-review -->\nold review, no context marker" }],
      });
      expect(await provider.getPriorReviewContext()).toBeNull();
    });

    it("returns null when the context marker is malformed", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          {
            id: 1,
            body: "<!-- rusty-bot-review -->\n<!-- rusty-bot:context:!!!notbase64!!! -->",
          },
        ],
      });
      expect(await provider.getPriorReviewContext()).toBeNull();
    });

    it("extracts the most recent prior context when multiple bot comments exist", async () => {
      const olderCtx: PriorReviewContext = {
        summary: "OLDER review",
        recommendation: "critical_issues",
        findings: [],
      };
      octokit.request.mockResolvedValueOnce({
        data: [
          {
            id: 1,
            body: `<!-- rusty-bot-review -->\n${encodePriorReviewContext(olderCtx)}`,
          },
          { id: 2, body: "human comment" },
          {
            id: 3,
            body: `<!-- rusty-bot-review -->\n${encodePriorReviewContext(priorContext)}`,
          },
        ],
      });
      expect(await provider.getPriorReviewContext()).toEqual(priorContext);
    });

    it("ignores a context marker outside a bot comment", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [{ id: 1, body: encodePriorReviewContext(priorContext) }],
      });
      expect(await provider.getPriorReviewContext()).toBeNull();
    });
  });

  describe("getLastReviewedSha", () => {
    it("returns null when no comments exist", async () => {
      octokit.request.mockResolvedValueOnce({ data: [] });
      const sha = await provider.getLastReviewedSha();
      expect(sha).toBeNull();
    });

    it("returns null when no bot comment carries the marker", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          { id: 1, body: "<!-- rusty-bot-review -->\nold review without marker" },
          { id: 2, body: "human comment" },
        ],
      });
      const sha = await provider.getLastReviewedSha();
      expect(sha).toBeNull();
    });

    it("extracts the sha when a bot comment carries the marker", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          {
            id: 1,
            body:
              "<!-- rusty-bot-review -->\n" +
              "<!-- rusty-bot:last-sha:abc123def4560000000000000000000000000000 -->\n" +
              "## Review",
          },
        ],
      });
      const sha = await provider.getLastReviewedSha();
      expect(sha).toBe("abc123def4560000000000000000000000000000");
    });

    it("prefers the newest matching comment when multiple bot comments exist", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          {
            id: 1,
            body:
              "<!-- rusty-bot-review -->\n" +
              "<!-- rusty-bot:last-sha:1111111111111111111111111111111111111111 -->",
          },
          { id: 2, body: "an unrelated human comment" },
          {
            id: 3,
            body:
              "<!-- rusty-bot-review -->\n" +
              "<!-- rusty-bot:last-sha:2222222222222222222222222222222222222222 -->",
          },
        ],
      });
      const sha = await provider.getLastReviewedSha();
      expect(sha).toBe("2222222222222222222222222222222222222222");
    });

    it("ignores the marker when it isn't inside a bot comment", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          {
            id: 1,
            body: "<!-- rusty-bot:last-sha:abc123def4560000000000000000000000000000 -->",
          },
        ],
      });
      const sha = await provider.getLastReviewedSha();
      expect(sha).toBeNull();
    });
  });

  describe("comment-fetch memoization", () => {
    const ctx: PriorReviewContext = {
      summary: "earlier review",
      recommendation: "looks_good",
      findings: [],
    };

    it("calls the comments API once even when both getLastReviewedSha and getPriorReviewContext are invoked", async () => {
      // single mock response — if the second method were uncached it would
      // hit a fresh `request` slot and get `undefined`, breaking the test
      octokit.request.mockResolvedValueOnce({
        data: [
          {
            id: 1,
            body:
              "<!-- rusty-bot-review -->\n" +
              "<!-- rusty-bot:last-sha:abc123def4560000000000000000000000000000 -->\n" +
              encodePriorReviewContext(ctx),
          },
        ],
      });

      const sha = await provider.getLastReviewedSha();
      const decoded = await provider.getPriorReviewContext();

      expect(sha).toBe("abc123def4560000000000000000000000000000");
      expect(decoded).toEqual(ctx);

      const commentFetchCalls = octokit.request.mock.calls.filter(
        (call) => call[0] === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
      );
      expect(commentFetchCalls).toHaveLength(1);
    });

    it("dedupes concurrent in-flight fetches into one API call", async () => {
      // both calls fire before the request resolves; both must await the same
      // in-flight promise so we still hit the API only once
      let resolveFetch!: (value: { data: unknown[] }) => void;
      octokit.request.mockReturnValueOnce(
        new Promise((r) => {
          resolveFetch = r;
        }),
      );

      const shaPromise = provider.getLastReviewedSha();
      const ctxPromise = provider.getPriorReviewContext();

      resolveFetch({ data: [] });

      await Promise.all([shaPromise, ctxPromise]);

      const commentFetchCalls = octokit.request.mock.calls.filter(
        (call) => call[0] === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
      );
      expect(commentFetchCalls).toHaveLength(1);
    });

    it("re-fetches when a fresh provider instance is constructed (cache is per-instance)", async () => {
      octokit.request.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [] });

      await provider.getLastReviewedSha();
      const provider2 = new GitHubProvider({
        octokit,
        owner: OWNER,
        repo: REPO,
        pullNumber: PULL_NUMBER,
      });
      await provider2.getLastReviewedSha();

      const commentFetchCalls = octokit.request.mock.calls.filter(
        (call) => call[0] === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
      );
      expect(commentFetchCalls).toHaveLength(2);
    });
  });

  describe("getDiffSinceSha", () => {
    const HEAD_SHA = "feedface0000000000000000000000000000face";
    const SINCE_SHA = "deadbeef0000000000000000000000000000beef";

    it("returns an empty array when sinceSha equals headSha without calling the API", async () => {
      const patches = await provider.getDiffSinceSha(HEAD_SHA, HEAD_SHA);
      expect(patches).toEqual([]);
      expect(octokit.request).not.toHaveBeenCalled();
    });

    it("calls the compare API with basehead and parses the resulting diff", async () => {
      const rawDiff = [
        "diff --git a/file.ts b/file.ts",
        "--- a/file.ts",
        "+++ b/file.ts",
        "@@ -1,2 +1,2 @@",
        "-old",
        "+new",
        " keep",
      ].join("\n");
      octokit.request.mockResolvedValueOnce({ data: rawDiff });

      const patches = await provider.getDiffSinceSha(SINCE_SHA, HEAD_SHA);

      expect(patches).not.toBeNull();
      expect(patches).toHaveLength(1);
      expect(patches?.[0].path).toBe("file.ts");
      expect(octokit.request).toHaveBeenCalledWith(
        "GET /repos/{owner}/{repo}/compare/{basehead}",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          basehead: `${SINCE_SHA}...${HEAD_SHA}`,
        }),
      );
    });

    it("returns null when the compare API errors (force-push or unreachable sha)", async () => {
      octokit.request.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));

      const patches = await provider.getDiffSinceSha(SINCE_SHA, HEAD_SHA);
      expect(patches).toBeNull();
    });
  });

  describe("getMergeBase", () => {
    it("reads the merge base from a compare of the two refs, with a minimal commit page", async () => {
      octokit.request.mockResolvedValueOnce({ data: { merge_base_commit: { sha: "base123" } } });

      await expect(provider.getMergeBase("main", "abc")).resolves.toBe("base123");
      expect(octokit.request).toHaveBeenCalledWith(
        "GET /repos/{owner}/{repo}/compare/{basehead}",
        expect.objectContaining({ basehead: "main...abc", per_page: 1 }),
      );
    });

    it("is null when the response has no merge base or an empty sha", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });
      await expect(provider.getMergeBase("main", "abc")).resolves.toBeNull();

      octokit.request.mockResolvedValueOnce({ data: { merge_base_commit: { sha: "" } } });
      await expect(provider.getMergeBase("main", "abc")).resolves.toBeNull();
    });

    it("is null when the compare fails (unknown sha after a force-push)", async () => {
      octokit.request.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
      await expect(provider.getMergeBase("main", "abc")).resolves.toBeNull();
    });
  });

  describe("deleteExistingBotComments", () => {
    it("deletes only comments containing the bot marker", async () => {
      octokit.request.mockImplementation((route: string) => {
        if (route.startsWith("GET")) {
          return {
            data: [
              { id: 1, body: "<!-- rusty-bot-review -->\nold review" },
              { id: 2, body: "human comment" },
              { id: 3, body: "another <!-- rusty-bot-review --> comment" },
            ],
          };
        }
        return { data: {} };
      });

      await provider.deleteExistingBotComments();

      const deleteCalls = octokit.request.mock.calls.filter(
        (args: unknown[]) => typeof args[0] === "string" && args[0].startsWith("DELETE"),
      );

      expect(deleteCalls).toHaveLength(2);
      expect(deleteCalls[0][1]).toMatchObject({ comment_id: 1 });
      expect(deleteCalls[1][1]).toMatchObject({ comment_id: 3 });
    });

    it("does nothing when there are no bot comments", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [{ id: 1, body: "normal comment" }],
      });

      await provider.deleteExistingBotComments();

      const deleteCalls = octokit.request.mock.calls.filter(
        (args: unknown[]) => typeof args[0] === "string" && args[0].startsWith("DELETE"),
      );
      expect(deleteCalls).toHaveLength(0);
    });

    it("handles comments with undefined body", async () => {
      octokit.request.mockResolvedValueOnce({
        data: [
          { id: 1, body: undefined },
          { id: 2, body: "<!-- rusty-bot-review -->\nreview" },
        ],
      });

      await provider.deleteExistingBotComments();

      const deleteCalls = octokit.request.mock.calls.filter(
        (args: unknown[]) => typeof args[0] === "string" && args[0].startsWith("DELETE"),
      );
      expect(deleteCalls).toHaveLength(1);
      expect(deleteCalls[0][1]).toMatchObject({ comment_id: 2 });
    });
  });

  describe("postInlineComments", () => {
    it("creates a review with mapped comments", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });

      const findings: Finding[] = [
        {
          file: "src/index.ts",
          line: 10,
          endLine: null,
          severity: "critical",
          category: "security",
          message: "SQL injection risk",
          suggestedFix: "use parameterized queries",
        },
        {
          file: "src/utils.ts",
          line: 25,
          endLine: null,
          severity: "suggestion",
          category: "style",
          message: "prefer const",
          suggestedFix: null,
        },
      ];

      await provider.postInlineComments(findings);

      expect(octokit.request).toHaveBeenCalledWith(
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          pull_number: PULL_NUMBER,
          event: "COMMENT",
          body: "",
          comments: expect.arrayContaining([
            expect.objectContaining({
              path: "src/index.ts",
              line: 10,
              side: "RIGHT",
            }),
            expect.objectContaining({
              path: "src/utils.ts",
              line: 25,
              side: "RIGHT",
            }),
          ]),
        }),
      );

      const call = octokit.request.mock.calls[0][1];
      expect(call.comments[0].body).toContain("SQL injection risk");
      expect(call.comments[0].body).toContain("```suggestion");
      expect(call.comments[1].body).not.toContain("```suggestion");
    });

    it("skips API call when findings array is empty", async () => {
      await provider.postInlineComments([]);

      expect(octokit.request).not.toHaveBeenCalled();
    });

    function makeFinding(overrides: Partial<Finding> = {}): Finding {
      return {
        file: "src/index.ts",
        line: 10,
        endLine: null,
        severity: "warning",
        category: "bugs",
        message: "issue",
        suggestedFix: null,
        ...overrides,
      };
    }

    function makePathResolutionError(): Error {
      const err = new Error("Unprocessable Entity") as Error & {
        status?: number;
        response?: unknown;
      };
      err.status = 422;
      err.response = {
        data: {
          message: "Unprocessable Entity",
          errors: ["Path could not be resolved"],
          status: "422",
        },
      };
      return err;
    }

    it("falls back to per-comment posts when batch returns 422 path-resolution", async () => {
      // batch fails, then 3 individual posts: 2 succeed, 1 fails (still 422)
      octokit.request
        .mockRejectedValueOnce(makePathResolutionError()) // batch
        .mockResolvedValueOnce({ data: {} }) // individual 1
        .mockRejectedValueOnce(makePathResolutionError()) // individual 2 (bad anchor)
        .mockResolvedValueOnce({ data: {} }); // individual 3

      await provider.postInlineComments([
        makeFinding({ file: "good-a.ts" }),
        makeFinding({ file: "bad.ts" }),
        makeFinding({ file: "good-b.ts" }),
      ]);

      // batch (1) + 3 individual = 4 calls total
      expect(octokit.request).toHaveBeenCalledTimes(4);
      // each individual call uses the same endpoint with a 1-comment batch
      const individualCalls = octokit.request.mock.calls.slice(1);
      for (const [, args] of individualCalls) {
        expect((args as { comments: unknown[] }).comments).toHaveLength(1);
      }
    });

    it("silently drops a single bad comment when batch fails with 1 finding", async () => {
      // batch with 1 comment fails — no fallback to attempt, just drop and log
      octokit.request.mockRejectedValueOnce(makePathResolutionError());

      await provider.postInlineComments([makeFinding({ file: "bad.ts" })]);

      // only the failed batch attempt happens; no retry
      expect(octokit.request).toHaveBeenCalledTimes(1);
    });

    it("propagates non-422 errors from the batch post", async () => {
      const err = Object.assign(new Error("network"), { status: 503 });
      octokit.request.mockRejectedValueOnce(err);

      await expect(
        provider.postInlineComments([makeFinding(), makeFinding({ file: "b.ts" })]),
      ).rejects.toThrow("network");
      expect(octokit.request).toHaveBeenCalledTimes(1);
    });

    it("propagates non-422 errors during per-comment fallback", async () => {
      // batch fails 422, first individual succeeds, second hits a network error
      const networkErr = Object.assign(new Error("network"), { status: 500 });
      octokit.request
        .mockRejectedValueOnce(makePathResolutionError())
        .mockResolvedValueOnce({ data: {} })
        .mockRejectedValueOnce(networkErr);

      await expect(
        provider.postInlineComments([makeFinding({ file: "a.ts" }), makeFinding({ file: "b.ts" })]),
      ).rejects.toThrow("network");
      // batch + 2 individuals (the second threw)
      expect(octokit.request).toHaveBeenCalledTimes(3);
    });

    it("does not attempt fallback when error is 422 with non-path-resolution body", async () => {
      // a 422 that isn't path-resolution (e.g., body too long) should NOT fallback
      const otherErr = Object.assign(new Error("Unprocessable Entity"), {
        status: 422,
        response: { data: { errors: ["body is too long"] } },
      });
      octokit.request.mockRejectedValueOnce(otherErr);

      await expect(
        provider.postInlineComments([makeFinding(), makeFinding({ file: "b.ts" })]),
      ).rejects.toThrow("Unprocessable Entity");
      // batch attempt only — no retry on a different 422 class
      expect(octokit.request).toHaveBeenCalledTimes(1);
    });

    it("drops every comment when the fallback loop also fails for all of them", async () => {
      // batch 422, then every individual post 422s too. each one path-resolution.
      // expected behavior: log every drop, post nothing, do NOT throw — summary
      // comment is already up and the action shouldn't go red for an inline-only
      // failure class.
      octokit.request
        .mockRejectedValueOnce(makePathResolutionError()) // batch
        .mockRejectedValueOnce(makePathResolutionError()) // individual 1
        .mockRejectedValueOnce(makePathResolutionError()) // individual 2
        .mockRejectedValueOnce(makePathResolutionError()); // individual 3

      await provider.postInlineComments([
        makeFinding({ file: "bad-a.ts" }),
        makeFinding({ file: "bad-b.ts" }),
        makeFinding({ file: "bad-c.ts" }),
      ]);

      // 1 batch + 3 individual = 4 requests
      expect(octokit.request).toHaveBeenCalledTimes(4);
      // none of the individuals succeeded — the function returns normally
      // without throwing. (no assertion on rejection)
    });

    it("emits a single-line payload (no start_line/start_side) when endLine is null", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });

      await provider.postInlineComments([
        makeFinding({ file: "src/single.ts", line: 42, endLine: null }),
      ]);

      const call = octokit.request.mock.calls[0][1] as {
        comments: {
          path: string;
          line: number;
          side: string;
          start_line?: number;
          start_side?: string;
        }[];
      };
      expect(call.comments).toHaveLength(1);
      expect(call.comments[0]).toEqual(
        expect.objectContaining({
          path: "src/single.ts",
          line: 42,
          side: "RIGHT",
        }),
      );
      expect(call.comments[0].start_line).toBeUndefined();
      expect(call.comments[0].start_side).toBeUndefined();
    });

    it("treats endLine: 0 as single-line (falsy guard, no start_line/start_side)", async () => {
      // 0 is a degenerate value — could come from a model that emitted a bare
      // zero instead of null. The multi-line gate
      // (`finding.endLine && finding.endLine !== finding.line`) treats 0 as
      // falsy and correctly omits start_line/start_side, so we don't emit a
      // bogus multi-line payload that github would reject.
      // (Note: the `line` field uses `endLine ?? line` so endLine=0 *does*
      // land in `line`. That's tangential to the single-line property and
      // would be caught upstream by filterAnchorableFindings; not asserted
      // here to keep the test focused on the multi-line gating behavior.)
      octokit.request.mockResolvedValueOnce({ data: {} });

      await provider.postInlineComments([
        makeFinding({ file: "src/deg.ts", line: 7, endLine: 0 as unknown as null }),
      ]);

      const call = octokit.request.mock.calls[0][1] as {
        comments: { start_line?: number; start_side?: string }[];
      };
      expect(call.comments).toHaveLength(1);
      expect(call.comments[0].start_line).toBeUndefined();
      expect(call.comments[0].start_side).toBeUndefined();
    });
  });

  describe("getLinkedIssueNumbers", () => {
    it("returns issue numbers from closingIssuesReferences", async () => {
      octokit.graphql.mockResolvedValueOnce({
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: [{ number: 16 }, { number: 42 }],
            },
          },
        },
      });

      const numbers = await provider.getLinkedIssueNumbers();

      expect(numbers).toEqual([16, 42]);
      expect(octokit.graphql).toHaveBeenCalledWith(
        expect.stringContaining("closingIssuesReferences"),
        { owner: OWNER, repo: REPO, pr: PULL_NUMBER },
      );
    });

    it("returns empty array when no issues are linked", async () => {
      octokit.graphql.mockResolvedValueOnce({
        repository: {
          pullRequest: {
            closingIssuesReferences: { nodes: [] },
          },
        },
      });

      const numbers = await provider.getLinkedIssueNumbers();
      expect(numbers).toEqual([]);
    });

    it("returns empty array when pullRequest is null", async () => {
      octokit.graphql.mockResolvedValueOnce({
        repository: { pullRequest: null },
      });

      const numbers = await provider.getLinkedIssueNumbers();
      expect(numbers).toEqual([]);
    });

    it("returns empty array when repository is null", async () => {
      octokit.graphql.mockResolvedValueOnce({ repository: null });

      const numbers = await provider.getLinkedIssueNumbers();
      expect(numbers).toEqual([]);
    });

    it("returns empty array when closingIssuesReferences is missing", async () => {
      octokit.graphql.mockResolvedValueOnce({
        repository: { pullRequest: {} },
      });

      const numbers = await provider.getLinkedIssueNumbers();
      expect(numbers).toEqual([]);
    });
  });

  describe("getDiff", () => {
    it("parses a unified diff into FilePatch objects", async () => {
      const rawDiff = [
        "diff --git a/file.ts b/file.ts",
        "index abc..def 100644",
        "--- a/file.ts",
        "+++ b/file.ts",
        "@@ -1,3 +1,4 @@",
        " line1",
        "-old line",
        "+new line",
        "+added line",
        " line3",
      ].join("\n");

      octokit.request.mockResolvedValueOnce({ data: rawDiff });

      const patches = await provider.getDiff();

      expect(patches).toHaveLength(1);
      expect(patches[0].path).toBe("file.ts");
      expect(patches[0].additions).toBe(2);
      expect(patches[0].deletions).toBe(1);
      expect(patches[0].isBinary).toBe(false);
      expect(patches[0].hunks).toHaveLength(1);
      expect(patches[0].hunks[0].oldStart).toBe(1);
      expect(patches[0].hunks[0].newStart).toBe(1);
      expect(patches[0].hunks[0].newLines).toBe(4);
    });

    it("handles multiple files in a single diff", async () => {
      const rawDiff = [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "diff --git a/b.ts b/b.ts",
        "--- a/b.ts",
        "+++ b/b.ts",
        "@@ -1 +1,2 @@",
        " keep",
        "+added",
      ].join("\n");

      octokit.request.mockResolvedValueOnce({ data: rawDiff });

      const patches = await provider.getDiff();

      expect(patches).toHaveLength(2);
      expect(patches[0].path).toBe("a.ts");
      expect(patches[1].path).toBe("b.ts");
      expect(patches[1].additions).toBe(1);
      expect(patches[1].deletions).toBe(0);
    });

    it("marks binary files correctly", async () => {
      const rawDiff = [
        "diff --git a/image.png b/image.png",
        "Binary files /dev/null and b/image.png differ",
      ].join("\n");

      octokit.request.mockResolvedValueOnce({ data: rawDiff });

      const patches = await provider.getDiff();

      expect(patches).toHaveLength(1);
      expect(patches[0].isBinary).toBe(true);
      expect(patches[0].hunks).toHaveLength(0);
    });

    it("handles multiple hunks in one file", async () => {
      const rawDiff = [
        "diff --git a/file.ts b/file.ts",
        "--- a/file.ts",
        "+++ b/file.ts",
        "@@ -1,3 +1,3 @@",
        " a",
        "-b",
        "+c",
        " d",
        "@@ -10,3 +10,4 @@",
        " x",
        " y",
        "+z",
        " w",
      ].join("\n");

      octokit.request.mockResolvedValueOnce({ data: rawDiff });

      const patches = await provider.getDiff();

      expect(patches).toHaveLength(1);
      expect(patches[0].hunks).toHaveLength(2);
      expect(patches[0].hunks[0].oldStart).toBe(1);
      expect(patches[0].hunks[1].oldStart).toBe(10);
      expect(patches[0].hunks[1].newLines).toBe(4);
    });

    it("returns empty array for empty diff", async () => {
      octokit.request.mockResolvedValueOnce({ data: "" });

      const patches = await provider.getDiff();

      expect(patches).toHaveLength(0);
    });
  });

  describe("readDescriptionSnapshot", () => {
    it("rereads the body and head with the metadata request, without other state", async () => {
      octokit.request.mockResolvedValueOnce({
        data: {
          number: 42,
          title: "t",
          body: "<!-- header -->\r\nBody",
          user: null,
          head: { ref: "src", sha: "a".repeat(40) },
          base: { ref: "main" },
          html_url: "https://example.com",
        },
      });

      await expect(provider.readDescriptionSnapshot()).resolves.toEqual({
        description: "<!-- header -->\r\nBody",
        headSha: "a".repeat(40),
      });
      expect(octokit.request).toHaveBeenCalledTimes(1);
      expect(octokit.request).toHaveBeenCalledWith(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}",
        { owner: OWNER, repo: REPO, pull_number: PULL_NUMBER },
      );
    });

    it("reads a missing body as empty", async () => {
      octokit.request.mockResolvedValueOnce({
        data: {
          number: 1,
          body: null,
          head: { ref: "s", sha: "0".repeat(40) },
          base: { ref: "m" },
        },
      });

      await expect(provider.readDescriptionSnapshot()).resolves.toMatchObject({ description: "" });
    });
  });

  describe("updatePRDescription", () => {
    it("PATCHes the body exactly as given, once, with no version check", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });
      const description = "<!-- rusty-bot-description:v2 -->\nBody 😀";

      await provider.updatePRDescription(description);

      expect(octokit.request).toHaveBeenCalledWith(
        "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
        {
          owner: OWNER,
          repo: REPO,
          pull_number: PULL_NUMBER,
          body: description,
          request: { retries: 0, singleAttempt: true },
        },
      );
    });

    it("leaves the length to the caller: no limit is declared", () => {
      const asProvider: GitProvider = provider;
      expect(asProvider.maxDescriptionLength).toBeUndefined();
    });
  });

  describe("updatePRTitle", () => {
    it("PATCHes the pull request with the new title", async () => {
      octokit.request.mockResolvedValueOnce({ data: {} });

      await provider.updatePRTitle("feat: new feature");

      expect(octokit.request).toHaveBeenCalledWith(
        "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
        {
          owner: OWNER,
          repo: REPO,
          pull_number: PULL_NUMBER,
          title: "feat: new feature",
        },
      );
    });
  });
});

describe("GitHubProvider searchCode over HTTP", () => {
  it("sends the scoped query and filters the fixture response by repository", async () => {
    const { Octokit } = await import("octokit");
    const requests: URL[] = [];
    const fixture = {
      total_count: 3,
      incomplete_results: false,
      items: [
        {
          name: "a.ts",
          path: "src/a.ts",
          sha: "1",
          url: "https://api.github.com/x",
          git_url: "https://api.github.com/x",
          html_url: "https://github.com/x",
          score: 1,
          repository: { full_name: "Test-Owner/Test-Repo" },
          text_matches: [{ fragment: "loadConfig()" }],
        },
        {
          name: "b.ts",
          path: "src/b.ts",
          sha: "2",
          url: "https://api.github.com/x",
          git_url: "https://api.github.com/x",
          html_url: "https://github.com/x",
          score: 1,
          repository: { full_name: "other/test-repo" },
          text_matches: [{ fragment: "loadConfig()" }],
        },
        {
          name: "c.ts",
          path: "src/c.ts",
          sha: "3",
          url: "https://api.github.com/x",
          git_url: "https://api.github.com/x",
          html_url: "https://github.com/x",
          score: 1,
          text_matches: [{ fragment: "loadConfig()" }],
        },
      ],
    };
    const fetch = vi.fn(async (input: string | URL | Request) => {
      requests.push(
        new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url),
      );
      return new Response(JSON.stringify(fixture), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: "test-owner",
      repo: "test-repo",
      pullNumber: 1,
    });

    const results = await provider.searchCode("loadConfig repo:other/test-repo");

    expect(results).toEqual([{ file: "src/a.ts", line: 0, content: "loadConfig()" }]);
    expect(requests).toHaveLength(1);
    expect(requests[0].pathname).toBe("/search/code");
    expect(requests[0].searchParams.get("q")).toBe("loadConfig repo:test-owner/test-repo");
  });

  it.each([
    [
      "a quoted literal that looks like a qualifier",
      '"repo:evil/x is here" foo',
      '"repo:evil/x is here" foo',
    ],
    [
      "escaped quotes inside a literal",
      '"say \\"hi\\" repo:evil/x" org:evil',
      '"say \\"hi\\" repo:evil/x"',
    ],
    ["fork filters", "foo fork:true bar fork:only", "foo fork:true bar fork:only"],
    ["scope qualifiers with quoted values", 'foo repo:"evil/x y" -org:"evil" bar', "foo bar"],
    ["a scope qualifier inside parentheses", "(repo:evil/x) foo", "foo"],
    ["an unclosed quote", '"unclosed repo:evil/x', '"unclosed repo:evil/x"'],
    ["a trailing escape", "foo\\", "foo"],
  ])("keeps %s in the request query while scoping it here", async (_case, query, terms) => {
    const { Octokit } = await import("octokit");
    const requests: URL[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      requests.push(
        new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url),
      );
      return new Response(
        JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: "test-owner",
      repo: "test-repo",
      pullNumber: 1,
    });

    await provider.searchCode(query);

    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get("q")).toBe(`${terms} repo:test-owner/test-repo`);
  });
});

describe("GitHubProvider getDiff over HTTP with a real git diff", () => {
  async function realBinaryDiff(): Promise<string> {
    const { dirname } = await import("node:path");
    const { scratch, repo: dir, env } = scratchRepo("rusty-gh-diff-");
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: dir, env, encoding: "utf8", maxBuffer: 1 << 24 });
      const write = (name: string, body: string | Buffer) => {
        mkdirSync(join(dir, dirname(name)), { recursive: true });
        writeFileSync(join(dir, name), body);
      };
      const binary = (tag: string) => Buffer.from([0, 1, 2, 0, ...Buffer.from(tag), 0, 255]);
      git(["init", "--initial-branch=main", "--quiet"]);
      git(["config", "commit.gpgsign", "false"]);
      write("src/a.ts", "export const a = 1;\n");
      write("old/ünï.bin", binary("old"));
      git(["add", "."]);
      git(["commit", "-m", "base", "--quiet"]);
      write("src/a.ts", "export const a = 2;\n");
      write("assets/café.png", binary("cafe"));
      write("images/café.png", binary("allowed"));
      write("assets/logo.png", binary("logo"));
      write("assets/a b/c d.png", binary("spaced"));
      write("assets/a\nb.png", binary("newline"));
      git(["rm", "--quiet", "--", "old/ünï.bin"]);
      git(["add", "."]);
      git(["commit", "-m", "head", "--quiet"]);
      // quoted names, as on the platform that renders the diff, whatever the local config says
      return git(["-c", "core.quotePath=true", "diff", "HEAD~1", "HEAD"]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  it("decodes quoted binary paths and never lists a name it could not read", async () => {
    const raw = await realBinaryDiff();
    expect(raw).toContain('"b/assets/caf\\303\\251.png"');
    expect(raw).toContain('"b/assets/a\\nb.png"');
    const { Octokit } = await import("octokit");
    const fetch = vi.fn(
      async () => new Response(raw, { status: 200, headers: { "content-type": "text/plain" } }),
    );
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: OWNER,
      repo: REPO,
      pullNumber: PULL_NUMBER,
    });

    const patches = await provider.getDiff();

    expect(patches.map((p) => [p.path, p.isBinary]).sort()).toEqual(
      [
        ["assets/a b/c d.png", true],
        ["assets/a\nb.png", true],
        ["assets/café.png", true],
        ["assets/logo.png", true],
        ["images/café.png", true],
        ["old/ünï.bin", true],
        ["src/a.ts", false],
      ].sort(),
    );
    for (const p of patches.filter((x) => x.isBinary)) expect(p.hunks).toEqual([]);
  });

  // a real `git diff` that adds one binary per name; each gets its own bytes
  async function byteNamesDiff(names: Buffer[]): Promise<string> {
    const { scratch, repo: dir, env } = scratchRepo("rusty-gh-bytes-");
    try {
      const run = (args: string[], input?: Buffer | string) =>
        execFileSync("git", args, { cwd: dir, env, input }).toString();
      run(["init", "--initial-branch=main", "--quiet"]);
      const entry = (name: Buffer, i: number) => {
        const blob = run(["hash-object", "-w", "--stdin"], Buffer.from([0, 1, 0, 255, i])).trim();
        return Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]);
      };
      const base = run(["mktree", "-z"], Buffer.alloc(0)).trim();
      const head = run(["mktree", "-z"], Buffer.concat(names.map(entry))).trim();
      return run(["-c", "core.quotePath=true", "diff", base, head]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async function diffThroughAdapter(raw: string) {
    const { Octokit } = await import("octokit");
    const fetch = vi.fn(async () => new Response(raw, { status: 200 }));
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: OWNER,
      repo: REPO,
      pullNumber: PULL_NUMBER,
    });
    return provider.getDiff();
  }

  // the same name around one invalid byte, and around a real U+FFFD
  const INVALID_PNG = Buffer.concat([Buffer.from("x"), Buffer.from([0xff]), Buffer.from(".png")]);
  const REAL_FFFD_PNG = Buffer.from("x\uFFFD.png");

  it("drops a binary whose quoted name is not valid UTF-8, keeping a real U+FFFD name", async () => {
    const raw = await byteNamesDiff([INVALID_PNG, REAL_FFFD_PNG]);
    expect(raw).toContain('"b/x\\377.png"');
    expect(raw).toContain('"b/x\\357\\277\\275.png"');
    expect(new Set(raw.match(/index 0+\.\.[0-9a-f]+/g)).size).toBe(2);

    expect(await diffThroughAdapter(raw)).toEqual([
      { path: "x\uFFFD.png", hunks: [], additions: 0, deletions: 0, isBinary: true },
    ]);
  });

  it("lists no patch at all for a binary whose only name is not valid UTF-8", async () => {
    const raw = await byteNamesDiff([INVALID_PNG]);
    expect(raw).toContain('"b/x\\377.png"');

    expect(await diffThroughAdapter(raw)).toEqual([]);
  });

  it("drops a binary section whose path cannot be read rather than inventing one", async () => {
    const { Octokit } = await import("octokit");
    const raw = ['diff --git "a/broken', "Binary files differ", ""].join("\n");
    const fetch = vi.fn(async () => new Response(raw, { status: 200 }));
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: OWNER,
      repo: REPO,
      pullNumber: PULL_NUMBER,
    });

    expect(await provider.getDiff()).toEqual([]);
  });

  it("keeps a leading byte order mark as part of a quoted binary name", async () => {
    const raw = [
      'diff --git "a/\\357\\273\\277x.png" "b/\\357\\273\\277x.png"',
      'Binary files /dev/null and "b/\\357\\273\\277x.png" differ',
      "",
    ].join("\n");
    const { Octokit } = await import("octokit");
    const fetch = vi.fn(async () => new Response(raw, { status: 200 }));
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: OWNER,
      repo: REPO,
      pullNumber: PULL_NUMBER,
    });

    expect((await provider.getDiff()).map((p) => p.path)).toEqual(["\uFEFFx.png"]);
  });

  it("takes a renamed binary's new path", async () => {
    const raw = [
      'diff --git "a/assets/\\303\\244.png" "b/assets/\\303\\266 new.png"',
      "similarity index 90%",
      'rename from "assets/\\303\\244.png"',
      'rename to "assets/\\303\\266 new.png"',
      'Binary files "a/assets/\\303\\244.png" and "b/assets/\\303\\266 new.png" differ',
      "",
    ].join("\n");
    const { Octokit } = await import("octokit");
    const fetch = vi.fn(async () => new Response(raw, { status: 200 }));
    const provider = new GitHubProvider({
      octokit: new Octokit({ request: { fetch } }),
      owner: OWNER,
      repo: REPO,
      pullNumber: PULL_NUMBER,
    });

    expect((await provider.getDiff()).map((p) => p.path)).toEqual(["assets/ö new.png"]);
  });
});

describe("GitHubProvider diff completeness on real git diffs", () => {
  let scratch: string;
  let env: NodeJS.ProcessEnv;
  let repo: string;
  let base: string;
  const commits: Record<string, string> = {};

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  // what github serves for a pull request or a compare in the diff media type
  const diff = (from: string, to: string) =>
    execFileSync(
      "git",
      ["-c", "core.quotePath=true", "diff", "--no-color", "--find-renames", from, to],
      { cwd: repo, env, encoding: "utf8" },
    );

  function scenario(name: string, change: () => void, afterStaging?: () => void) {
    git("checkout", "-q", "-B", name, base);
    writeFileSync(join(repo, "visible.ts"), "export const v = 2;\n");
    change();
    git("add", "-A");
    afterStaging?.();
    git("commit", "-q", "-m", name);
    commits[name] = git("rev-parse", "HEAD");
  }

  beforeAll(() => {
    ({ scratch, repo, env } = scratchRepo("rusty-gh-diff-"));
    git("init", "-q");
    // the executable bit is set in the index below, so a host that ignores modes changes nothing
    git("config", "core.fileMode", "false");
    writeFileSync(join(repo, "visible.ts"), "export const v = 1;\n");
    writeFileSync(join(repo, "old.ts"), "export const old = 1;\n");
    writeFileSync(join(repo, "moved.ts"), "export const moved = 1;\n");
    writeFileSync(join(repo, "script.sh"), "echo hi\n");
    writeFileSync(join(repo, "café.txt"), "one\n");
    writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = git("rev-parse", "HEAD");
    scenario("edit-only", () => {
      writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9]));
    });
    scenario("add", () => writeFileSync(join(repo, "ownership.ts"), "export const o = 1;\n"));
    scenario("delete", () => rmSync(join(repo, "old.ts")));
    scenario("bare-rename", () => git("mv", "moved.ts", "renamed.ts"));
    scenario(
      "mode",
      () => undefined,
      () => git("update-index", "--chmod=+x", "script.sh"),
    );
    scenario("quoted-name", () => writeFileSync(join(repo, "café.txt"), "two\n"));
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  // the real client, with github's transport replaced by the diff the scenario produced
  function providerServing(raw: string) {
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(raw, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      ),
    );
    const octokit = new RustyOctokit({ auth: "token", request: { fetch } });
    return new GitHubProvider({ octokit, owner: "o", repo: "r", pullNumber: 1 });
  }

  async function reads(raw: string) {
    return {
      getDiff: await providerServing(raw).getDiff(),
      readFullDiff: await providerServing(raw).readFullDiff(),
      delta: (await providerServing(raw).getDiffSinceSha("a".repeat(40), "b".repeat(40))) ?? [],
    };
  }

  it("leaves a diff whose every section was parsed unmarked", async () => {
    for (const patches of Object.values(await reads(diff(base, commits["edit-only"])))) {
      expect(patches.map((p) => p.path)).toEqual(["logo.png", "visible.ts"]);
      expect(isDiffIncomplete(patches)).toBe(false);
    }
  });

  it.each(["add", "delete", "bare-rename", "mode", "quoted-name"])(
    "marks every read incomplete when a %s section is dropped, keeping the review's patches",
    async (name) => {
      const raw = diff(base, commits[name]);
      for (const [read, patches] of Object.entries(await reads(raw))) {
        expect(
          patches.map((p) => p.path),
          read,
        ).toEqual(["visible.ts"]);
        expect(isDiffIncomplete(patches), read).toBe(true);
      }
    },
  );

  it("marks the reverse of an added file, a deletion, too", async () => {
    for (const [read, patches] of Object.entries(await reads(diff(commits.add, base)))) {
      expect(
        patches.map((p) => p.path),
        read,
      ).toEqual(["visible.ts"]);
      expect(isDiffIncomplete(patches), read).toBe(true);
    }
  });

  it("marks a read that drops a binary whose name is not valid utf-8", async () => {
    const raw =
      diff(base, commits["edit-only"]) +
      'diff --git "a/\\377.png" "b/\\377.png"\nindex 1..2 100644\nBinary files "a/\\377.png" and "b/\\377.png" differ\n';
    for (const [read, patches] of Object.entries(await reads(raw))) {
      expect(
        patches.map((p) => p.path),
        read,
      ).toEqual(["logo.png", "visible.ts"]);
      expect(isDiffIncomplete(patches), read).toBe(true);
    }
  });
});

describe("GitHubProvider optional rechecks carry the caller's signal", () => {
  function providerRecording() {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = vi.fn((_url: string, init: RequestInit) => {
      signals.push(init.signal);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            merge_base_commit: { sha: "m" },
            number: 1,
            title: "t",
            body: "",
            user: { login: "u" },
            head: { ref: "f", sha: "h" },
            base: { ref: "main" },
            html_url: "https://example.invalid/pr/1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });
    const octokit = new RustyOctokit({ auth: "token", request: { fetch } });
    return {
      provider: new GitHubProvider({ octokit, owner: "o", repo: "r", pullNumber: 1 }),
      signals,
    };
  }

  it("hands the signal to the merge-base and metadata requests", async () => {
    const { provider, signals } = providerRecording();
    const signal = new AbortController().signal;

    await expect(provider.getMergeBase("a", "b", signal)).resolves.toBe("m");
    await expect(provider.getPRMetadata(signal)).resolves.toMatchObject({ headSha: "h" });

    expect(signals).toEqual([signal, signal]);
  });

  it("keeps the required metadata read without a signal", async () => {
    const { provider, signals } = providerRecording();

    await provider.getPRMetadata();

    expect(signals).toEqual([undefined]);
  });
});

describe("GitHubProvider across a failed description write", () => {
  const A = "a1".repeat(20);
  const B = "b2".repeat(20);
  const C = "c3".repeat(20);
  // a body as the bot renders it for one revision
  const generated = (sha: string, summary: string) =>
    renderDescription(
      {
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
      },
      { stamp: { revision: sha, headSha: sha } },
    ).markdown;

  // one pull request whose state outlives each run's client: the body, the head and its comments
  function statefulPullRequest(body: string) {
    const state = { body, head: B, comments: [] as { id: number; body: string }[], failPatches: 1 };
    const sent: string[] = [];
    const json = (data: unknown, status = 200) =>
      Promise.resolve(
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    const fetch = vi.fn((url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      const path = new URL(url).pathname;
      sent.push(`${method} ${path}`);
      if (path === "/repos/o/r/pulls/1" && method === "PATCH") {
        if (state.failPatches-- > 0) return json({ message: "bad gateway" }, 502);
        state.body = (JSON.parse(init.body as string) as { body: string }).body;
        return json({});
      }
      if (path === "/repos/o/r/pulls/1") {
        return json({
          number: 1,
          title: "feat: x",
          body: state.body,
          user: { login: "dev" },
          head: { ref: "feature", sha: state.head },
          base: { ref: "main" },
          html_url: "https://example.invalid/pr/1",
        });
      }
      if (path === "/repos/o/r/issues/1/comments" && method === "POST") {
        const comment = {
          id: state.comments.length + 1,
          body: (JSON.parse(init.body as string) as { body: string }).body,
        };
        state.comments.push(comment);
        return json(comment, 201);
      }
      if (path === "/repos/o/r/issues/1/comments") return json(state.comments);
      return json({ message: "Not Found" }, 404);
    });
    // each run builds its own client, as each CI job does
    const run = () =>
      new GitHubProvider({
        octokit: new RustyOctokit({ auth: "token", request: { fetch } }),
        owner: "o",
        repo: "r",
        pullNumber: 1,
      });
    return { state, sent, run };
  }

  it(
    "keeps body A when B's write fails while the summary records B, so C reads B and A",
    { timeout: 15_000 },
    async () => {
      const atA = generated(A, "Written at A.");
      const { state, sent, run } = statefulPullRequest(atA);

      const atB = run();
      const drafted = generated(B, "Written at B.");
      await expect(atB.updatePRDescription(drafted)).rejects.toMatchObject({ status: 502 });
      await atB.postSummaryComment("review", { lastReviewedSha: B });

      expect(sent.filter((s) => s.startsWith("PATCH"))).toHaveLength(1);
      expect(state.body).toBe(atA);

      state.head = C;
      const atC = run();
      await expect(atC.getLastReviewedSha()).resolves.toBe(B);
      const metadata = await atC.getPRMetadata();
      expect(metadata.headSha).toBe(C);
      expect(classifyDescription(metadata.description)).toMatchObject({
        kind: "unchanged-generated",
        stamp: { revision: A, headSha: A },
      });
    },
  );
});
