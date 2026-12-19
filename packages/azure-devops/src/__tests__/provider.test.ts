import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { AzureDevOpsProvider, identitiesBaseUrl, truncatePRDescription } from "../provider.js";
import type { Finding } from "@rusty-bot/core";
import { classifyDescription, isDiffIncomplete, renderDescription } from "@rusty-bot/core";

const ORG_URL = "https://dev.azure.com/test-org";
const PROJECT = "test-project";
const REPO_NAME = "test-repo";
const PULL_REQUEST_ID = 42;
const ACCESS_TOKEN = "test-token";

const BASE_URL = `${ORG_URL}/${PROJECT}/_apis/git/repositories/${REPO_NAME}`;
const API_VERSION = "api-version=7.0";

function createProvider(): AzureDevOpsProvider {
  return new AzureDevOpsProvider({
    orgUrl: ORG_URL,
    project: PROJECT,
    repoName: REPO_NAME,
    pullRequestId: PULL_REQUEST_ID,
    accessToken: ACCESS_TOKEN,
  });
}

function mockFetchResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Bad Request",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Headers(),
  } as Response;
}

function mockFileContentResponse(body: string, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 400,
    statusText: ok ? "OK" : "Bad Request",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(body),
    headers: new Headers(),
  } as Response;
}

describe("AzureDevOpsProvider", () => {
  let provider: AzureDevOpsProvider;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    provider = createProvider();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("listDirectory", () => {
    function item(path: string, gitObjectType: "tree" | "blob" | "commit") {
      return {
        objectId: "61780798228d17af2d34fce4cfbdf35556832472",
        gitObjectType,
        commitId: "3be22be77da4887e869c981806d8452f034dd014",
        path,
        ...(gitObjectType === "tree" ? { isFolder: true } : {}),
        url: `${BASE_URL}/items?path=${encodeURIComponent(path)}&versionType=Branch&version=main`,
      };
    }

    it("returns child dirs and files and drops the folder's own entry", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          count: 4,
          value: [
            item("/.skills", "tree"),
            item("/.skills/migrations", "tree"),
            item("/.skills/README.md", "blob"),
            item("/.skills/vendored", "commit"),
          ],
        }),
      );

      expect(await provider.listDirectory(".skills", "main")).toEqual([
        { name: "migrations", type: "dir" },
        { name: "README.md", type: "file" },
      ]);
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toBe(
        `${BASE_URL}/items?scopePath=${encodeURIComponent("/.skills")}&recursionLevel=OneLevel` +
          `&versionDescriptor.version=main&versionDescriptor.versionType=branch&${API_VERSION}`,
      );
    });

    it("returns null for a 404 on a missing folder", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse(
          {
            message: "TF401174: The item '.skills' could not be found in the repository.",
            typeKey: "GitItemNotFoundException",
          },
          false,
          404,
        ),
      );

      expect(await provider.listDirectory(".skills", "main")).toBeNull();
    });

    it("returns null when the path is a file, not a folder", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({ count: 1, value: [item("/.skills/SKILL.md", "blob")] }),
      );

      expect(await provider.listDirectory(".skills/SKILL.md", "main")).toBeNull();
    });

    it("throws on a 500 and the error carries the numeric status", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ message: "boom" }, false, 500));

      const err = await provider.listDirectory(".skills", "main").catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err).toMatchObject({ status: 500 });
      expect((err as Error).message).toContain("Azure DevOps API error 500");
    });

    it("throws on a network error", async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));

      await expect(provider.listDirectory(".skills", "main")).rejects.toThrow("fetch failed");
    });
  });

  describe("fetchApi errors", () => {
    it("carry the numeric status on the thrown error", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ message: "nope" }, false, 401));

      await expect(provider.getPRMetadata()).rejects.toMatchObject({ status: 401 });
    });
  });

  describe("getPRMetadata", () => {
    it("maps ado response to PRMetadata", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "feat: add widget",
          description: "adds a new widget component",
          createdBy: { displayName: "Test User", uniqueName: "test@example.com" },
          sourceRefName: "refs/heads/feature/widget",
          targetRefName: "refs/heads/main",
          url: "https://dev.azure.com/test-org/_apis/git/repositories/test-repo/pullRequests/42",
          repository: { webUrl: "https://dev.azure.com/test-org/test-project/_git/test-repo" },
        }),
      );

      const metadata = await provider.getPRMetadata();

      expect(metadata).toEqual({
        id: "42",
        title: "feat: add widget",
        description: "adds a new widget component",
        author: "test@example.com",
        sourceBranch: "feature/widget",
        targetBranch: "main",
        url: `${ORG_URL}/${PROJECT}/_git/${REPO_NAME}/pullrequest/${PULL_REQUEST_ID}`,
      });

      expect(fetchSpy).toHaveBeenCalledWith(
        `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}?${API_VERSION}`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${ACCESS_TOKEN}`,
          }),
        }),
      );
    });

    it("handles null description", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 1,
          title: "pr",
          description: null,
          createdBy: { displayName: "User", uniqueName: "u@e.com" },
          sourceRefName: "refs/heads/src",
          targetRefName: "refs/heads/dst",
          url: "",
          repository: { webUrl: "" },
        }),
      );

      const metadata = await provider.getPRMetadata();
      expect(metadata.description).toBe("");
    });

    it("falls back to displayName when uniqueName is missing", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 1,
          title: "pr",
          description: "",
          createdBy: { displayName: "Some User" },
          sourceRefName: "refs/heads/src",
          targetRefName: "refs/heads/dst",
          url: "",
          repository: { webUrl: "" },
        }),
      );

      const metadata = await provider.getPRMetadata();
      expect(metadata.author).toBe("Some User");
    });

    it("handles missing createdBy entirely", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 1,
          title: "pr",
          description: "",
          createdBy: null,
          sourceRefName: "refs/heads/src",
          targetRefName: "refs/heads/dst",
          url: "",
          repository: { webUrl: "" },
        }),
      );

      const metadata = await provider.getPRMetadata();
      expect(metadata.author).toBe("");
    });

    it("throws on API error", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ message: "not found" }, false, 404));

      await expect(provider.getPRMetadata()).rejects.toThrow("Azure DevOps API error 404");
    });
  });

  describe("postSummaryComment", () => {
    it("sends correct payload with bot marker", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      await provider.postSummaryComment("## Review\nLooks good!");

      expect(fetchSpy).toHaveBeenCalledWith(
        `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}/threads?${API_VERSION}`,
        expect.objectContaining({
          method: "POST",
        }),
      );

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.comments[0].content).toBe("<!-- rusty-bot-review -->\n## Review\nLooks good!");
      expect(body.comments[0].parentCommentId).toBe(0);
      expect(body.comments[0].commentType).toBe(1);
      expect(body.status).toBe(1);
    });

    it("handles empty markdown", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      await provider.postSummaryComment("");

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.comments[0].content).toBe("<!-- rusty-bot-review -->\n");
    });

    it("embeds the last-iteration marker when provided", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      await provider.postSummaryComment("## Review", { lastReviewedIteration: "7" });

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.comments[0].content).toContain("<!-- rusty-bot-review -->");
      expect(body.comments[0].content).toContain("<!-- rusty-bot:last-iteration:7 -->");
      expect(body.comments[0].content).toContain("## Review");
    });
  });

  describe("getLastReviewedIteration", () => {
    it("returns null when no threads have the marker", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            {
              id: 1,
              comments: [{ id: 1, content: "<!-- rusty-bot-review -->\nold review" }],
            },
            { id: 2, comments: [{ id: 2, content: "human comment" }] },
          ],
        }),
      );
      const id = await provider.getLastReviewedIteration();
      expect(id).toBeNull();
    });

    it("extracts the iteration id from the newest bot thread", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            {
              id: 1,
              comments: [
                {
                  id: 1,
                  content:
                    "<!-- rusty-bot-review -->\n<!-- rusty-bot:last-iteration:3 -->\nReview 1",
                },
              ],
            },
            { id: 2, comments: [{ id: 2, content: "intermediate human comment" }] },
            {
              id: 3,
              comments: [
                {
                  id: 3,
                  content:
                    "<!-- rusty-bot-review -->\n<!-- rusty-bot:last-iteration:7 -->\nReview 2",
                },
              ],
            },
          ],
        }),
      );
      const id = await provider.getLastReviewedIteration();
      expect(id).toBe("7");
    });

    it("ignores the marker when no comment in the thread carries the bot marker", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            {
              id: 1,
              comments: [
                {
                  id: 1,
                  content: "<!-- rusty-bot:last-iteration:7 -->",
                },
              ],
            },
          ],
        }),
      );
      const id = await provider.getLastReviewedIteration();
      expect(id).toBeNull();
    });
  });

  describe("getDiffSinceIteration", () => {
    it("returns null when sinceIterationId is not numeric", async () => {
      const patches = await provider.getDiffSinceIteration("not-a-number");
      expect(patches).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns an empty array when sinceIteration equals the latest iteration", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            { id: 5, sourceRefCommit: { commitId: "aaa" } },
            { id: 7, sourceRefCommit: { commitId: "bbb" } },
          ],
        }),
      );
      const patches = await provider.getDiffSinceIteration("7");
      expect(patches).toEqual([]);
    });

    it("returns null when the since iteration is missing or has no source commit", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            { id: 5, sourceRefCommit: { commitId: "aaa" } },
            { id: 7, sourceRefCommit: { commitId: "bbb" } },
          ],
        }),
      );
      const missing = await provider.getDiffSinceIteration("99");
      expect(missing).toBeNull();

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            { id: 5, sourceRefCommit: null },
            { id: 7, sourceRefCommit: { commitId: "bbb" } },
          ],
        }),
      );
      const noCommit = await provider.getDiffSinceIteration("5");
      expect(noCommit).toBeNull();
    });

    it("queries the changes endpoint with $compareTo and builds patches from commit-pinned content", async () => {
      // call 1: list iterations
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            { id: 5, sourceRefCommit: { commitId: "old-sha" } },
            { id: 7, sourceRefCommit: { commitId: "new-sha" } },
          ],
        }),
      );
      // call 2: changes since iteration 5
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            {
              changeType: "edit",
              item: { path: "/src/foo.ts", gitObjectType: "blob" },
            },
          ],
        }),
      );
      // call 3: new content at new-sha
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("line1\nline2 changed\nline3\n"));
      // call 4: old content at old-sha
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("line1\nline2\nline3\n"));

      const patches = await provider.getDiffSinceIteration("5");

      expect(patches).not.toBeNull();
      expect(patches).toHaveLength(1);
      expect(patches?.[0].path).toBe("src/foo.ts");
      expect(patches?.[0].hunks.length).toBeGreaterThan(0);

      const changesUrl = fetchSpy.mock.calls[1][0] as string;
      expect(changesUrl).toContain(`/iterations/7/changes`);
      expect(changesUrl).toContain("$compareTo=5");

      const newContentUrl = fetchSpy.mock.calls[2][0] as string;
      expect(newContentUrl).toContain("versionDescriptor.versionType=commit");
      expect(newContentUrl).toContain("versionDescriptor.version=new-sha");

      const oldContentUrl = fetchSpy.mock.calls[3][0] as string;
      expect(oldContentUrl).toContain("versionDescriptor.versionType=commit");
      expect(oldContentUrl).toContain("versionDescriptor.version=old-sha");
    });

    it("returns null when the iterations request errors", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ message: "boom" }, false, 500));
      const patches = await provider.getDiffSinceIteration("5");
      expect(patches).toBeNull();
    });
  });

  describe("postInlineComments", () => {
    it("creates threads with correct threadContext for each finding", async () => {
      fetchSpy.mockResolvedValue(mockFetchResponse({}));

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

      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const firstBody = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(firstBody.threadContext.filePath).toBe("/src/index.ts");
      expect(firstBody.threadContext.rightFileStart).toEqual({ line: 10, offset: 1 });
      expect(firstBody.threadContext.rightFileEnd).toEqual({ line: 11, offset: 1 });
      expect(firstBody.comments[0].content).toContain("<!-- rusty-bot-review -->");
      expect(firstBody.comments[0].content).toContain("SQL injection risk");
      expect(firstBody.comments[0].content).toContain("```suggestion");

      const secondBody = JSON.parse(fetchSpy.mock.calls[1][1].body);
      expect(secondBody.threadContext.filePath).toBe("/src/utils.ts");
      expect(secondBody.threadContext.rightFileStart.line).toBe(25);
      expect(secondBody.comments[0].content).not.toContain("```suggestion");
    });

    it("uses endLine for rightFileEnd when finding spans multiple lines", async () => {
      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      const findings: Finding[] = [
        {
          file: "src/config.ts",
          line: 5,
          endLine: 12,
          severity: "warning",
          category: "bugs",
          message: "duplicate entries",
          suggestedFix: "const plugins = [\n  'react',\n  'vitest',\n];",
        },
      ];

      await provider.postInlineComments(findings);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.threadContext.rightFileStart).toEqual({ line: 5, offset: 1 });
      expect(body.threadContext.rightFileEnd).toEqual({ line: 13, offset: 1 });
    });

    it("falls back to line when endLine is null", async () => {
      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      const findings: Finding[] = [
        {
          file: "src/index.ts",
          line: 42,
          endLine: null,
          severity: "warning",
          category: "bugs",
          message: "issue",
          suggestedFix: null,
        },
      ];

      await provider.postInlineComments(findings);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.threadContext.rightFileStart).toEqual({ line: 42, offset: 1 });
      expect(body.threadContext.rightFileEnd).toEqual({ line: 43, offset: 1 });
    });

    it("anchors single-line suggestion so the full line is replaced, not inserted", async () => {
      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.postInlineComments([
        {
          file: "pyproject.toml",
          line: 58,
          endLine: null,
          severity: "warning",
          category: "security",
          message: "wildcard version pinning",
          suggestedFix: 'cryptography = "^43.0.3"',
        },
      ]);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const { rightFileStart, rightFileEnd } = body.threadContext;
      // a zero-width range (start == end) makes ado insert the suggestion at col 1
      // instead of replacing the line, concatenating the fix with the original content
      expect(rightFileStart).not.toEqual(rightFileEnd);
    });

    it("anchors multi-line suggestion to the end of the last line when content is cached", async () => {
      const fileContent = [
        "const plugins = [",
        "  'react',",
        "  'vitest',",
        "  'unused',",
        "];",
      ].join("\n");

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "",
          description: "",
          createdBy: { displayName: "U", uniqueName: "u@e.com" },
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          repository: { webUrl: "" },
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [{ id: 1 }] }));
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: "/src/config.ts", gitObjectType: "blob" } },
          ],
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse(fileContent));
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("old"));

      await provider.getDiff();

      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.postInlineComments([
        {
          file: "src/config.ts",
          line: 2,
          endLine: 4,
          severity: "warning",
          category: "bugs",
          message: "drop unused plugin entry",
          suggestedFix: "  'react',\n  'vitest',",
        },
      ]);

      const threadCall = fetchSpy.mock.calls.find((args: unknown[]) => {
        const init = args[1] as RequestInit | undefined;
        return init?.method === "POST" && (args[0] as string).includes("/threads?");
      });
      expect(threadCall).toBeDefined();

      const body = JSON.parse((threadCall![1] as RequestInit & { body: string }).body);
      expect(body.threadContext.rightFileStart).toEqual({ line: 2, offset: 1 });
      expect(body.threadContext.rightFileEnd).toEqual({
        line: 4,
        offset: "  'unused',".length,
      });
    });

    it("falls back to next-line anchor for empty target lines to avoid a zero-width range", async () => {
      const fileContent = ["first", "", "third"].join("\n");

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "",
          description: "",
          createdBy: { displayName: "U", uniqueName: "u@e.com" },
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          repository: { webUrl: "" },
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [{ id: 1 }] }));
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: "/src/file.ts", gitObjectType: "blob" } },
          ],
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse(fileContent));
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("old"));

      await provider.getDiff();

      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.postInlineComments([
        {
          file: "src/file.ts",
          line: 2,
          endLine: null,
          severity: "suggestion",
          category: "style",
          message: "add content here",
          suggestedFix: "// new content",
        },
      ]);

      const threadCall = fetchSpy.mock.calls.find((args: unknown[]) => {
        const init = args[1] as RequestInit | undefined;
        return init?.method === "POST" && (args[0] as string).includes("/threads?");
      });
      expect(threadCall).toBeDefined();

      const body = JSON.parse((threadCall![1] as RequestInit & { body: string }).body);
      expect(body.threadContext.rightFileEnd).toEqual({ line: 3, offset: 1 });
    });

    it("anchors single-line suggestion within the target line so the trailing newline is preserved", async () => {
      const fileContent = [
        "{",
        '  "rules": {',
        '    "typescript/no-floating-promises": "off",',
        '    "@typescript-eslint/ban-ts-comment": "error",',
        "  }",
        "}",
      ].join("\n");

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "",
          description: "",
          createdBy: { displayName: "U", uniqueName: "u@e.com" },
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          repository: { webUrl: "" },
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [{ id: 1 }] }));
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: "/.oxlintrc.json", gitObjectType: "blob" } },
          ],
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse(fileContent));
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("old"));

      await provider.getDiff();

      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.postInlineComments([
        {
          file: ".oxlintrc.json",
          line: 3,
          endLine: null,
          severity: "warning",
          category: "bugs",
          message: "disabling this rule removes protection",
          suggestedFix: '    "typescript/no-floating-promises": "error",',
        },
      ]);

      const threadCall = fetchSpy.mock.calls.find((args: unknown[]) => {
        const init = args[1] as RequestInit | undefined;
        if (init?.method !== "POST") return false;
        const url = args[0] as string;
        return url.includes("/threads?");
      });
      expect(threadCall).toBeDefined();

      const body = JSON.parse((threadCall![1] as RequestInit & { body: string }).body);
      const targetLineLength = '    "typescript/no-floating-promises": "off",'.length;
      expect(body.threadContext.rightFileStart).toEqual({ line: 3, offset: 1 });
      expect(body.threadContext.rightFileEnd).toEqual({ line: 3, offset: targetLineLength });
    });

    it("excludes trailing carriage returns from offsets when file uses crlf line endings", async () => {
      const targetLine = '    "typescript/no-floating-promises": "off",';
      const fileContent = ["{", '  "rules": {', targetLine, "  }", "}"].join("\r\n");

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "",
          description: "",
          createdBy: { displayName: "U", uniqueName: "u@e.com" },
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          repository: { webUrl: "" },
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [{ id: 1 }] }));
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: "/.oxlintrc.json", gitObjectType: "blob" } },
          ],
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse(fileContent));
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("old"));

      await provider.getDiff();

      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.postInlineComments([
        {
          file: ".oxlintrc.json",
          line: 3,
          endLine: null,
          severity: "warning",
          category: "bugs",
          message: "disabling this rule removes protection",
          suggestedFix: '    "typescript/no-floating-promises": "error",',
        },
      ]);

      const threadCall = fetchSpy.mock.calls.find((args: unknown[]) => {
        const init = args[1] as RequestInit | undefined;
        return init?.method === "POST" && (args[0] as string).includes("/threads?");
      });
      expect(threadCall).toBeDefined();

      const body = JSON.parse((threadCall![1] as RequestInit & { body: string }).body);
      // offset must equal raw line length without the trailing \r; otherwise ado
      // extends the anchor past the visible content and the suggestion leaves behind a cr
      expect(body.threadContext.rightFileEnd).toEqual({ line: 3, offset: targetLine.length });
    });

    it("skips API call when findings array is empty", async () => {
      await provider.postInlineComments([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("prepends leading slash to file paths", async () => {
      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.postInlineComments([
        {
          file: "deep/nested/file.ts",
          line: 1,
          endLine: null,
          severity: "warning",
          category: "bugs",
          message: "bug",
          suggestedFix: null,
        },
      ]);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.threadContext.filePath).toBe("/deep/nested/file.ts");
    });
  });

  describe("deleteExistingBotComments", () => {
    it("closes only threads containing the bot marker", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            {
              id: 1,
              comments: [{ id: 1, content: "<!-- rusty-bot-review -->\nold review" }],
              status: 1,
            },
            { id: 2, comments: [{ id: 2, content: "human comment" }], status: 1 },
            {
              id: 3,
              comments: [{ id: 3, content: "another <!-- rusty-bot-review --> comment" }],
              status: 1,
            },
          ],
        }),
      );

      // patch responses
      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.deleteExistingBotComments();

      const patchCalls = fetchSpy.mock.calls.filter(
        (args: unknown[]) => (args[1] as RequestInit)?.method === "PATCH",
      );

      expect(patchCalls).toHaveLength(2);
      expect(patchCalls[0][0]).toContain("/threads/1?");
      expect(patchCalls[1][0]).toContain("/threads/3?");

      const patchBody = JSON.parse(patchCalls[0][1].body);
      expect(patchBody.status).toBe(4);
    });

    it("does nothing when there are no bot threads", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [{ id: 1, comments: [{ id: 1, content: "normal comment" }], status: 1 }],
        }),
      );

      await provider.deleteExistingBotComments();

      const patchCalls = fetchSpy.mock.calls.filter(
        (args: unknown[]) => (args[1] as RequestInit)?.method === "PATCH",
      );
      expect(patchCalls).toHaveLength(0);
    });

    it("handles threads with empty comments array", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            { id: 1, comments: [], status: 1 },
            {
              id: 2,
              comments: [{ id: 1, content: "<!-- rusty-bot-review -->\nreview" }],
              status: 1,
            },
          ],
        }),
      );

      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.deleteExistingBotComments();

      const patchCalls = fetchSpy.mock.calls.filter(
        (args: unknown[]) => (args[1] as RequestInit)?.method === "PATCH",
      );
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0][0]).toContain("/threads/2?");
    });

    it("handles empty thread list", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [] }));

      await provider.deleteExistingBotComments();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("handles threads with missing status field", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            {
              id: 1,
              comments: [{ id: 1, content: "<!-- rusty-bot-review -->\nold" }],
            },
            { id: 2, comments: [{ id: 2, content: "system thread" }] },
          ],
        }),
      );

      fetchSpy.mockResolvedValue(mockFetchResponse({}));

      await provider.deleteExistingBotComments();

      const patchCalls = fetchSpy.mock.calls.filter(
        (args: unknown[]) => (args[1] as RequestInit)?.method === "PATCH",
      );
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0][0]).toContain("/threads/1?");
    });
  });

  describe("searchCode", () => {
    it("maps search results", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ results: [{ path: "/src/a.ts" }] }));

      expect(await provider.searchCode("foo")).toEqual([
        { file: "src/a.ts", line: 0, content: "" },
      ]);
    });

    it("returns [] for a valid empty response", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ results: [] }));

      expect(await provider.searchCode("foo")).toEqual([]);
    });

    it("throws failed for a non-ok response", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}, false, 500));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({
        name: "SearchUnavailableError",
        reason: "failed",
      });
    });

    it("throws rate_limited for a 429 and reads retry-after", async () => {
      const res = mockFetchResponse({}, false, 429);
      (res as { headers: Headers }).headers = new Headers({ "retry-after": "7" });
      fetchSpy.mockResolvedValueOnce(res);

      await expect(provider.searchCode("foo")).rejects.toMatchObject({
        reason: "rate_limited",
        retryAfterMs: 7_000,
      });
    });

    it("throws failed on a network error", async () => {
      fetchSpy.mockRejectedValueOnce(new Error("ECONNRESET"));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    });

    it("throws failed on a schema mismatch", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ results: "nope" }));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    });
  });

  describe("getLinkedWorkItemIds", () => {
    it("returns work item ids from the PR work items endpoint", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [
            { id: "9952", url: "https://dev.azure.com/org/proj/_apis/wit/workItems/9952" },
            { id: "1001", url: "https://dev.azure.com/org/proj/_apis/wit/workItems/1001" },
          ],
        }),
      );

      const ids = await provider.getLinkedWorkItemIds();

      expect(ids).toEqual(["9952", "1001"]);
      expect(fetchSpy).toHaveBeenCalledWith(
        `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}/workitems?${API_VERSION}`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${ACCESS_TOKEN}`,
          }),
        }),
      );
    });

    it("returns empty array when no work items are linked", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [] }));

      const ids = await provider.getLinkedWorkItemIds();
      expect(ids).toEqual([]);
    });

    it("throws on API error", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ message: "forbidden" }, false, 403));

      await expect(provider.getLinkedWorkItemIds()).rejects.toThrow("Azure DevOps API error 403");
    });
  });

  describe("getDiff old side", () => {
    function routeFetch(iteration: Record<string, unknown>) {
      const route = (url: string): Response => {
        if (url.includes("/iterations/1/changes")) {
          return mockFetchResponse({
            changeEntries: [
              { changeType: "edit", item: { path: "/src/a.ts", gitObjectType: "blob" } },
            ],
          });
        }
        if (url.includes("/iterations?")) return mockFetchResponse({ value: [iteration] });
        if (url.includes("/items?")) {
          return mockFileContentResponse(url.includes("feature") ? "new\n" : "old\n");
        }
        return mockFetchResponse({
          pullRequestId: 42,
          title: "t",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
        });
      };
      // awaiting a plain value yields it, so the route can answer synchronously
      fetchSpy.mockImplementation(route);
    }

    function itemUrls(): string[] {
      return fetchSpy.mock.calls.map((c) => c[0] as string).filter((u) => u.includes("/items?"));
    }

    it("reads the old side at the iteration's merge base, not the target tip", async () => {
      routeFetch({ id: 1, commonRefCommit: { commitId: "base123" } });

      const patches = await provider.getDiff();

      expect(patches.map((p) => p.path)).toEqual(["src/a.ts"]);
      const oldSide = itemUrls().find((u) => !u.includes("feature"));
      expect(oldSide).toContain("versionDescriptor.version=base123");
      expect(oldSide).toContain("versionDescriptor.versionType=commit");
    });

    it("falls back to the target branch when the iteration has no merge base", async () => {
      routeFetch({ id: 1, commonRefCommit: null });

      await provider.getDiff();

      const oldSide = itemUrls().find((u) => !u.includes("feature"));
      expect(oldSide).toContain("versionDescriptor.version=main");
      expect(oldSide).toContain("versionDescriptor.versionType=branch");
    });
  });

  describe("getDiffAtIteration", () => {
    const ITERATIONS = [
      { id: 1, sourceRefCommit: { commitId: "c1" }, commonRefCommit: { commitId: "base1" } },
      { id: 2, sourceRefCommit: { commitId: "c2" }, commonRefCommit: { commitId: "base2" } },
    ];

    const EDIT_ENTRY = { changeType: "edit", item: { path: "/src/a.ts", gitObjectType: "blob" } };
    const ADD_ENTRY = { changeType: "add", item: { path: "/src/new.ts", gitObjectType: "blob" } };

    function routeFetch(
      iterations: unknown[],
      changes: { changeEntries: unknown[]; nextSkip?: number } = { changeEntries: [EDIT_ENTRY] },
    ) {
      fetchSpy.mockImplementation((url: string) => {
        if (/\/iterations\/\d+\/changes/.test(url)) return mockFetchResponse(changes);
        if (url.includes("/iterations?")) return mockFetchResponse({ value: iterations });
        if (url.includes("/items?")) {
          return mockFileContentResponse(
            url.includes("base") || url.includes("main") ? "old\n" : "new\n",
          );
        }
        return mockFetchResponse({
          pullRequestId: 42,
          title: "t",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
        });
      });
    }

    const urls = () => fetchSpy.mock.calls.map((c) => c[0] as string);
    const itemUrls = () => urls().filter((u) => u.includes("/items?"));

    it("reads the captured iteration at its source commit, not the latest one or the branch", async () => {
      routeFetch(ITERATIONS);

      const patches = await provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" });

      expect(patches.map((p) => p.path)).toEqual(["src/a.ts"]);
      expect(urls().some((u) => u.includes("/iterations/1/changes"))).toBe(true);
      expect(urls().some((u) => u.includes("/iterations/2/changes"))).toBe(false);
      const newSide = itemUrls().find((u) => u.includes("version=c1"));
      expect(newSide).toContain("versionDescriptor.versionType=commit");
      expect(itemUrls().some((u) => u.includes("version=feature"))).toBe(false);
      expect(itemUrls().some((u) => u.includes("version=base1"))).toBe(true);
    });

    it("pins a plain getDiff to the latest iteration's source commit", async () => {
      routeFetch(ITERATIONS);

      await provider.getDiff();

      expect(urls().some((u) => u.includes("/iterations/2/changes"))).toBe(true);
      expect(
        itemUrls().some((u) => u.includes("version=c2") && u.includes("versionType=commit")),
      ).toBe(true);
      expect(itemUrls().some((u) => u.includes("version=feature"))).toBe(false);
    });

    it("fails closed when the iteration's source commit is not the captured head", async () => {
      routeFetch(ITERATIONS);

      await expect(
        provider.getDiffAtIteration({ iterationId: "2", headSha: "c1" }),
      ).rejects.toThrow(/iteration 2 .*c2.* captured head c1/);
      expect(itemUrls()).toEqual([]);
    });

    it("fails closed when a known head cannot be associated with the iteration", async () => {
      routeFetch([{ id: 1, commonRefCommit: { commitId: "base1" } }]);

      await expect(
        provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" }),
      ).rejects.toThrow(/no source commit/);
      expect(itemUrls()).toEqual([]);
    });

    it("fails closed when the captured iteration is gone", async () => {
      routeFetch(ITERATIONS);

      await expect(provider.getDiffAtIteration({ iterationId: "9" })).rejects.toThrow(
        /iteration 9/,
      );
    });

    it("fails closed on a pinned read whose iteration has no merge base, never the target tip", async () => {
      routeFetch([{ id: 1, sourceRefCommit: { commitId: "c1" } }]);

      await expect(
        provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" }),
      ).rejects.toThrow(/iteration 1 has no merge base/);
      expect(itemUrls().some((u) => u.includes("version=main"))).toBe(false);
    });

    it("reads a pinned additions-only iteration without a merge base at its source commit alone", async () => {
      routeFetch([{ id: 1, sourceRefCommit: { commitId: "c1" } }], {
        changeEntries: [
          ADD_ENTRY,
          { changeType: "edit", item: { path: "/src", gitObjectType: "tree" } },
        ],
      });

      const patches = await provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" });

      expect(patches.map((p) => [p.path, p.additions, p.deletions])).toEqual([
        ["src/new.ts", 1, 0],
      ]);
      expect(isDiffIncomplete(patches)).toBe(false);
      expect(itemUrls()).toHaveLength(1);
      expect(itemUrls()[0]).toContain("version=c1");
      expect(itemUrls()[0]).toContain("versionDescriptor.versionType=commit");
    });

    it.each([
      ["an edit beside an addition", { changeEntries: [ADD_ENTRY, EDIT_ENTRY] }],
      [
        "a rename",
        {
          changeEntries: [
            {
              changeType: "rename, edit",
              originalPath: "/src/old.ts",
              item: { path: "/src/a.ts", gitObjectType: "blob" },
            },
          ],
        },
      ],
      [
        "an add reported as a rename",
        {
          changeEntries: [
            {
              changeType: "add, rename",
              originalPath: "/src/old.ts",
              item: { path: "/src/a.ts", gitObjectType: "blob" },
            },
          ],
        },
      ],
      [
        "a deletion beside an addition",
        {
          changeEntries: [
            ADD_ENTRY,
            { changeType: "delete", item: { path: "/src/gone.ts", gitObjectType: "blob" } },
          ],
        },
      ],
      ["an addition whose listing continues", { changeEntries: [ADD_ENTRY], nextSkip: 100 }],
    ])(
      "fails closed without a merge base on %s, before reading any file",
      async (_case, changes) => {
        routeFetch([{ id: 1, sourceRefCommit: { commitId: "c1" } }], changes);

        await expect(
          provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" }),
        ).rejects.toThrow(/iteration 1 has no merge base/);
        expect(itemUrls()).toEqual([]);
      },
    );

    it("leaves the review's inline anchors alone during and after a writer read", async () => {
      const target = "    const value = compute();";
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const typedFetch = fetchSpy as Mock<(url: string, init?: RequestInit) => Promise<Response>>;
      typedFetch.mockImplementation(async (url, init) => {
        if (init?.method === "POST") return mockFetchResponse({});
        if (/\/iterations\/\d+\/changes/.test(url)) {
          return mockFetchResponse({
            changeEntries: [
              { changeType: "edit", item: { path: "/src/a.ts", gitObjectType: "blob" } },
            ],
          });
        }
        if (url.includes("/iterations?")) return mockFetchResponse({ value: ITERATIONS });
        if (url.includes("/items?")) {
          if (url.includes("base")) return mockFileContentResponse("a\nb\nc\n");
          if (url.includes("version=c1")) {
            return mockFileContentResponse(["a", "b", target, "d"].join("\n"));
          }
          // the writer's read of a newer iteration, slow like a whole-PR baseline
          await held;
          return mockFileContentResponse(["x", "y", "z", "w"].join("\n"));
        }
        return mockFetchResponse({
          pullRequestId: 42,
          title: "t",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
        });
      });
      const finding: Finding = {
        file: "src/a.ts",
        line: 3,
        endLine: null,
        severity: "warning",
        category: "bugs",
        message: "m",
        suggestedFix: "    const value = computeSafely();",
      };
      const anchor = () => {
        const post = fetchSpy.mock.calls.filter(
          (c) => (c[1] as RequestInit | undefined)?.method === "POST",
        );
        return JSON.parse((post.at(-1)![1] as { body: string }).body).threadContext.rightFileEnd;
      };

      await provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" });
      const writer = provider.getDiffAtIteration({
        iterationId: "2",
        headSha: "c2",
        recordAnchors: false,
      });
      await provider.postInlineComments([finding]);
      expect(anchor()).toEqual({ line: 3, offset: target.length });

      release();
      await writer;
      await provider.postInlineComments([finding]);
      expect(anchor()).toEqual({ line: 3, offset: target.length });
    });

    it("marks a read with more pages or a deleted file as incomplete", async () => {
      const cases = [
        { nextSkip: 100, nextTop: 100, changeEntries: [] },
        {
          changeEntries: [
            { changeType: "delete", item: { path: "/src/gone.ts", gitObjectType: "blob" } },
          ],
        },
      ];
      for (const changes of cases) {
        fetchSpy.mockImplementation((url: string) => {
          if (/\/iterations\/\d+\/changes/.test(url)) {
            return mockFetchResponse({
              ...changes,
              changeEntries: [
                ...changes.changeEntries,
                { changeType: "edit", item: { path: "/src/a.ts", gitObjectType: "blob" } },
              ],
            });
          }
          if (url.includes("/iterations?")) return mockFetchResponse({ value: ITERATIONS });
          if (url.includes("/items?")) return mockFileContentResponse("x\n");
          return mockFetchResponse({
            pullRequestId: 42,
            title: "t",
            sourceRefName: "refs/heads/feature",
            targetRefName: "refs/heads/main",
          });
        });
        const patches = await provider.getDiffAtIteration({
          iterationId: "1",
          headSha: "c1",
          recordAnchors: false,
        });
        expect(
          patches.map((p) => p.path),
          JSON.stringify(changes),
        ).toEqual(["src/a.ts"]);
        expect(isDiffIncomplete(patches), JSON.stringify(changes)).toBe(true);
      }

      routeFetch(ITERATIONS);
      const complete = await provider.getDiffAtIteration({ iterationId: "1", headSha: "c1" });
      expect(isDiffIncomplete(complete)).toBe(false);
    });

    it("passes the caller's signal to every request of a writer read", async () => {
      routeFetch(ITERATIONS);
      const signal = new AbortController().signal;

      await provider.getDiffAtIteration({
        iterationId: "1",
        headSha: "c1",
        recordAnchors: false,
        signal,
      });

      const inits = fetchSpy.mock.calls.map((c) => c[1] as RequestInit | undefined);
      expect(inits.length).toBeGreaterThan(0);
      for (const init of inits) expect(init?.signal).toBe(signal);
    });

    it("keeps the branch read when no head sha was ever available", async () => {
      routeFetch([{ id: 1, commonRefCommit: { commitId: "base1" } }]);

      await provider.getDiffAtIteration({ iterationId: "1" });

      expect(
        itemUrls().some((u) => u.includes("version=feature") && u.includes("versionType=branch")),
      ).toBe(true);
    });
  });

  describe("getDiffSinceIteration at the captured iteration", () => {
    const ITERATIONS = [
      { id: 5, sourceRefCommit: { commitId: "sha5" } },
      { id: 7, sourceRefCommit: { commitId: "sha7" } },
      { id: 9, sourceRefCommit: { commitId: "sha9" } },
    ];

    it("diffs up to the captured iteration even when a newer one exists", async () => {
      fetchSpy.mockImplementation((url: string) => {
        if (url.includes("/changes")) {
          return mockFetchResponse({
            changeEntries: [
              { changeType: "edit", item: { path: "/src/foo.ts", gitObjectType: "blob" } },
            ],
          });
        }
        if (url.includes("/iterations?")) return mockFetchResponse({ value: ITERATIONS });
        return mockFileContentResponse(url.includes("sha7") ? "a\nb2\n" : "a\nb\n");
      });

      const patches = await provider.getDiffSinceIteration("5", "7");

      expect(patches).toHaveLength(1);
      const calls = fetchSpy.mock.calls.map((c) => c[0] as string);
      expect(calls.some((u) => u.includes("/iterations/7/changes?$compareTo=5"))).toBe(true);
      expect(calls.some((u) => u.includes("sha9") || u.includes("/iterations/9/"))).toBe(false);
    });

    it("is empty when the captured iteration is the reviewed one, whatever is latest", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: ITERATIONS }));

      await expect(provider.getDiffSinceIteration("7", "7")).resolves.toEqual([]);
    });

    it("throws instead of falling back when the captured iteration is not at the captured head", async () => {
      fetchSpy.mockImplementation((url: string) =>
        url.includes("/iterations?")
          ? mockFetchResponse({ value: ITERATIONS })
          : mockFileContentResponse("x\n"),
      );

      await expect(provider.getDiffSinceIteration("5", "7", "sha9")).rejects.toThrow(
        /iteration 7 .*sha7.* captured head sha9/,
      );
      const calls = fetchSpy.mock.calls.map((c) => c[0] as string);
      expect(calls.some((u) => u.includes("/changes") || u.includes("/items?"))).toBe(false);
    });

    it("diffs to the captured iteration when it is at the captured head", async () => {
      fetchSpy.mockImplementation((url: string) => {
        if (url.includes("/changes")) {
          return mockFetchResponse({
            changeEntries: [
              { changeType: "edit", item: { path: "/src/foo.ts", gitObjectType: "blob" } },
            ],
          });
        }
        if (url.includes("/iterations?")) return mockFetchResponse({ value: ITERATIONS });
        return mockFileContentResponse(url.includes("sha7") ? "a\nb2\n" : "a\nb\n");
      });

      await expect(provider.getDiffSinceIteration("5", "7", "sha7")).resolves.toHaveLength(1);
    });

    it("cannot compute a delta to a captured iteration that is gone", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: ITERATIONS }));

      await expect(provider.getDiffSinceIteration("5", "11")).resolves.toBeNull();
    });
  });

  describe("targetMergedSinceIteration", () => {
    function iterations(value: unknown[]) {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value }));
    }

    it("is true when the merge base moved between the iterations", async () => {
      iterations([
        { id: 3, commonRefCommit: { commitId: "fork" } },
        { id: 4, commonRefCommit: { commitId: "fork" } },
        { id: 5, commonRefCommit: { commitId: "merged" } },
      ]);
      await expect(provider.targetMergedSinceIteration("3", "5")).resolves.toBe(true);
    });

    it("is false when the merge base stayed put, even if the target moved on", async () => {
      iterations([
        { id: 3, commonRefCommit: { commitId: "fork" } },
        { id: 5, commonRefCommit: { commitId: "fork" } },
      ]);
      await expect(provider.targetMergedSinceIteration("3", "5")).resolves.toBe(false);
    });

    it.each([
      ["prior iteration is missing", [{ id: 5, commonRefCommit: { commitId: "x" } }]],
      ["current iteration is missing", [{ id: 3, commonRefCommit: { commitId: "x" } }]],
      ["a merge base is missing", [{ id: 3 }, { id: 5, commonRefCommit: { commitId: "x" } }]],
      ["a merge base is null", [{ id: 3, commonRefCommit: null }, { id: 5 }]],
      [
        "a merge base commitId is empty",
        [
          { id: 3, commonRefCommit: { commitId: "" } },
          { id: 5, commonRefCommit: { commitId: "x" } },
        ],
      ],
    ])("is null when %s", async (_label, value) => {
      iterations(value);
      await expect(provider.targetMergedSinceIteration("3", "5")).resolves.toBeNull();
    });

    it("throws when the iterations cannot be read, so the caller decides", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ message: "boom" }, false, 500));
      await expect(provider.targetMergedSinceIteration("3", "5")).rejects.toThrow();
    });
  });

  describe("getDiff", () => {
    function mockPRAndIterations() {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "feat: stuff",
          description: "",
          createdBy: { displayName: "User", uniqueName: "u@e.com" },
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          repository: { webUrl: "" },
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [{ id: 1 }] }));
    }

    it("skips change entries where item.path is null", async () => {
      mockPRAndIterations();

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: "/src/real.ts", gitObjectType: "blob" } },
            { changeType: "edit", item: { path: null, gitObjectType: "blob" } },
          ],
        }),
      );

      // file content fetches for the one valid entry
      fetchSpy.mockResolvedValueOnce(mockFetchResponse("const a = 1;", true));
      fetchSpy.mockResolvedValueOnce(mockFetchResponse("const a = 2;", true));

      const patches = await provider.getDiff();

      const paths = patches.map((p) => p.path);
      expect(paths).not.toContain(null);
      expect(paths).toContain("src/real.ts");
    });

    it("handles response where all entries have null paths", async () => {
      mockPRAndIterations();

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: null } },
            { changeType: "add", item: { path: null } },
          ],
        }),
      );

      const patches = await provider.getDiff();
      expect(patches).toEqual([]);
    });

    it("skips entries where item itself is null", async () => {
      mockPRAndIterations();

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "sourceRename", item: null },
            { changeType: "edit", item: { path: "/src/valid.ts", gitObjectType: "blob" } },
          ],
        }),
      );

      fetchSpy.mockResolvedValueOnce(mockFetchResponse("new", true));
      fetchSpy.mockResolvedValueOnce(mockFetchResponse("old", true));

      const patches = await provider.getDiff();
      expect(patches).toHaveLength(1);
      expect(patches[0].path).toBe("src/valid.ts");
    });

    it("skips sourceRename entries", async () => {
      mockPRAndIterations();

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            { changeType: "sourceRename", item: { path: "/old/name.ts", gitObjectType: "blob" } },
            {
              changeType: "rename",
              item: { path: "/new/name.ts", gitObjectType: "blob" },
              originalPath: "/old/name.ts",
            },
          ],
        }),
      );

      // rename entry fetches: new content at new path, old content at original path
      fetchSpy.mockResolvedValueOnce(mockFetchResponse("renamed content", true));
      fetchSpy.mockResolvedValueOnce(mockFetchResponse("original content", true));

      const patches = await provider.getDiff();
      expect(patches).toHaveLength(1);
      expect(patches[0].path).toBe("new/name.ts");
    });

    it("fetches old content from originalPath for renames", async () => {
      mockPRAndIterations();

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          changeEntries: [
            {
              changeType: "rename, edit",
              item: { path: "/src/renamed.ts", gitObjectType: "blob" },
              originalPath: "/src/original.ts",
            },
          ],
        }),
      );

      fetchSpy.mockResolvedValueOnce(mockFetchResponse("new code", true));
      fetchSpy.mockResolvedValueOnce(mockFetchResponse("old code", true));

      await provider.getDiff();

      // 3rd fetch = changes, 4th = new content at new path, 5th = old content at original path
      const oldContentUrl = decodeURIComponent(fetchSpy.mock.calls[4][0] as string);
      expect(oldContentUrl).toContain("src/original.ts");
      expect(oldContentUrl).not.toContain("src/renamed.ts");
    });
  });

  describe("readDescriptionSnapshot", () => {
    it("passes the caller's signal to the snapshot and latest-iteration requests", async () => {
      const signal = new AbortController().signal;
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "t",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
        }),
      );
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [{ id: 3 }] }));

      await provider.readDescriptionSnapshot(signal);
      await expect(provider.getLatestIterationId(signal)).resolves.toBe("3");

      for (const [, init] of fetchSpy.mock.calls as [string, RequestInit][]) {
        expect(init.signal).toBe(signal);
      }
    });

    it("rereads the raw body and the last merge source commit", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "t",
          description: "<!-- header -->\r\nBody",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
          lastMergeSourceCommit: { commitId: "c".repeat(40) },
        }),
      );

      await expect(provider.readDescriptionSnapshot()).resolves.toEqual({
        description: "<!-- header -->\r\nBody",
        headSha: "c".repeat(40),
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}?${API_VERSION}`,
        expect.anything(),
      );
    });

    it("reads a missing body as empty and a missing commit as unknown", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          pullRequestId: 42,
          title: "t",
          sourceRefName: "refs/heads/feature",
          targetRefName: "refs/heads/main",
        }),
      );

      await expect(provider.readDescriptionSnapshot()).resolves.toEqual({
        description: "",
        headSha: null,
      });
    });
  });

  describe("generated descriptions at the 4000-char limit", () => {
    const stamp = { revision: "12", headSha: "c".repeat(40) };
    const output = (summary: string) => ({
      summary,
      beforeAfter: null,
      impacts: [],
      safety: null,
      risks: [],
      cleared: [],
      verification: ["Run the migration twice and compare the schema."],
      breakingChanges: Array.from({ length: 12 }, (_, i) => `Change ${i} 😀 `.padEnd(280, "x")),
      migrationNotes: null,
      diagram: null,
    });

    it("declares the limit generated descriptions are fitted to", () => {
      expect(provider.maxDescriptionLength).toBe(4000);
    });

    it.each([3999, 4000, 4001])(
      "posts a fitted %i-character draft verbatim, so its checksum still verifies",
      async (total) => {
        const base = renderDescription(output("s"), { stamp }).markdown.length;
        const summary = "s".repeat(total - base + 1);
        expect(renderDescription(output(summary), { stamp }).markdown).toHaveLength(total);
        const fitted = renderDescription(output(summary), {
          stamp,
          maxLength: provider.maxDescriptionLength,
        }).markdown;
        fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

        await provider.updatePRDescription(fitted);

        const posted = JSON.parse(fetchSpy.mock.calls[0][1].body).description as string;
        expect(posted).toBe(fitted);
        expect(posted.length).toBeLessThanOrEqual(4000);
        expect(posted).not.toContain("…(truncated)");
        expect(classifyDescription(posted)).toMatchObject({
          kind: "unchanged-generated",
          partial: total > 4000,
        });
      },
    );

    it("leaves a body the guard truncated protected, never regenerated", () => {
      const long = renderDescription(output("s".repeat(600)), { stamp }).markdown;
      expect(long.length).toBeGreaterThan(4000);
      expect(classifyDescription(truncatePRDescription(long)).kind).toBe("protected");
    });
  });

  describe("updatePRDescription", () => {
    it("posts the description verbatim when within the 4000-char limit", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      const description = "## Summary\n\nA short description.";
      await provider.updatePRDescription(description);

      expect(fetchSpy).toHaveBeenCalledWith(
        `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}?${API_VERSION}`,
        expect.objectContaining({ method: "PATCH" }),
      );

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.description).toBe(description);
    });

    it("posts a description of exactly 4000 chars verbatim", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      const description = "x".repeat(4000);
      await provider.updatePRDescription(description);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.description).toBe(description);
      expect(body.description.length).toBe(4000);
    });

    it("truncates a description longer than 4000 chars and appends a marker", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      const description = "y".repeat(5000);
      await provider.updatePRDescription(description);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.description.length).toBe(4000);
      expect(body.description.endsWith("\n\n…(truncated)")).toBe(true);
    });

    it("truncates a 4001-char description to 4000 chars", async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

      const description = "z".repeat(4001);
      await provider.updatePRDescription(description);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.description.length).toBe(4000);
      expect(body.description.endsWith("\n\n…(truncated)")).toBe(true);
    });
  });

  describe("truncatePRDescription", () => {
    it("returns the input unchanged when shorter than the limit", () => {
      expect(truncatePRDescription("hello")).toBe("hello");
    });

    it("returns the input unchanged at exactly the limit", () => {
      const s = "a".repeat(4000);
      expect(truncatePRDescription(s)).toBe(s);
      expect(truncatePRDescription(s).length).toBe(4000);
    });

    it("truncates and appends the marker for inputs over the limit", () => {
      const result = truncatePRDescription("b".repeat(10_000));
      expect(result.length).toBe(4000);
      expect(result.endsWith("\n\n…(truncated)")).toBe(true);
      expect(result.startsWith("b".repeat(100))).toBe(true);
    });

    it("respects a custom maxLength", () => {
      const result = truncatePRDescription("c".repeat(500), 100);
      expect(result.length).toBe(100);
      expect(result.endsWith("\n\n…(truncated)")).toBe(true);
    });
  });

  describe("constructor", () => {
    it("strips trailing slash from orgUrl", async () => {
      const p = new AzureDevOpsProvider({
        orgUrl: "https://dev.azure.com/org/",
        project: PROJECT,
        repoName: REPO_NAME,
        pullRequestId: PULL_REQUEST_ID,
        accessToken: ACCESS_TOKEN,
      });

      fetchSpy.mockResolvedValueOnce(
        mockFetchResponse({
          value: [],
        }),
      );

      await p.deleteExistingBotComments();

      expect(
        (fetchSpy.mock.calls[0][0] as string).startsWith("https://dev.azure.com/org/test-project"),
      ).toBe(true);
    });
  });
});

describe("CLI config parsing", () => {
  const REQUIRED_ENV = {
    SYSTEM_PULLREQUEST_PULLREQUESTID: "42",
    SYSTEM_TEAMFOUNDATIONCOLLECTIONURI: "https://dev.azure.com/org",
    SYSTEM_TEAMPROJECT: "proj",
    BUILD_REPOSITORY_NAME: "repo",
    SYSTEM_ACCESSTOKEN: "token",
  };

  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  async function importParseConfig() {
    // re-import to get the function fresh
    const mod = await import("../cli.js");
    return mod.parseConfig;
  }

  it("throws when required env vars are missing", async () => {
    process.env = { ...originalEnv };
    delete process.env.SYSTEM_PULLREQUEST_PULLREQUESTID;
    delete process.env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI;
    delete process.env.SYSTEM_TEAMPROJECT;
    delete process.env.BUILD_REPOSITORY_NAME;
    delete process.env.SYSTEM_ACCESSTOKEN;

    const parseConfig = await importParseConfig();
    expect(() => parseConfig()).toThrow("missing required env vars");
  });

  it("throws when a single required env var is missing", async () => {
    process.env = { ...originalEnv, ...REQUIRED_ENV };
    delete process.env.SYSTEM_ACCESSTOKEN;

    const parseConfig = await importParseConfig();
    expect(() => parseConfig()).toThrow("SYSTEM_ACCESSTOKEN");
  });

  it("parses valid config from env vars", async () => {
    process.env = {
      ...originalEnv,
      ...REQUIRED_ENV,
      RUSTY_REVIEW_STYLE: "strict",
      RUSTY_FOCUS_AREAS: "security,performance",
      RUSTY_IGNORE_PATTERNS: "*.lock,dist/**",
    };

    const parseConfig = await importParseConfig();
    const { config, failOnCritical } = parseConfig();

    expect(config.style).toBe("strict");
    expect(config.focusAreas).toEqual(["security", "performance"]);
    expect(config.ignorePatterns).toEqual(["*.lock", "dist/**"]);
    expect(failOnCritical).toBe(true);
  });

  it("uses defaults when optional env vars are absent", async () => {
    process.env = { ...originalEnv, ...REQUIRED_ENV };

    const parseConfig = await importParseConfig();
    const { config, failOnCritical } = parseConfig();

    expect(config.style).toBe("balanced");
    expect(config.focusAreas).toEqual([]);
    expect(config.ignorePatterns).toEqual([]);
    expect(failOnCritical).toBe(true);
  });

  it("respects RUSTY_FAIL_ON_CRITICAL=false", async () => {
    process.env = { ...originalEnv, ...REQUIRED_ENV, RUSTY_FAIL_ON_CRITICAL: "false" };

    const parseConfig = await importParseConfig();
    const { failOnCritical } = parseConfig();

    expect(failOnCritical).toBe(false);
  });

  it("treats any non-false value of RUSTY_FAIL_ON_CRITICAL as true", async () => {
    process.env = { ...originalEnv, ...REQUIRED_ENV, RUSTY_FAIL_ON_CRITICAL: "no" };

    const parseConfig = await importParseConfig();
    const { failOnCritical } = parseConfig();

    expect(failOnCritical).toBe(true);
  });

  it("throws on invalid review style", async () => {
    process.env = { ...originalEnv, ...REQUIRED_ENV, RUSTY_REVIEW_STYLE: "invalid" };

    const parseConfig = await importParseConfig();
    expect(() => parseConfig()).toThrow("invalid review style: invalid");
  });

  it("filters empty strings from comma-separated lists", async () => {
    process.env = {
      ...originalEnv,
      ...REQUIRED_ENV,
      RUSTY_FOCUS_AREAS: "security,,performance,",
      RUSTY_IGNORE_PATTERNS: ",*.lock,,",
    };

    const parseConfig = await importParseConfig();
    const { config } = parseConfig();

    expect(config.focusAreas).toEqual(["security", "performance"]);
    expect(config.ignorePatterns).toEqual(["*.lock"]);
  });
});

describe("AzureDevOpsProvider risk label support", () => {
  let provider: AzureDevOpsProvider;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    provider = createProvider();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads PR label names from the labels endpoint", async () => {
    fetchSpy.mockResolvedValueOnce(
      mockFetchResponse({ value: [{ name: "risk:high" }, { name: "bug", id: "x" }] }),
    );

    await expect(provider.getLabels()).resolves.toEqual(["risk:high", "bug"]);
    expect(fetchSpy).toHaveBeenCalledWith(
      `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}/labels?${API_VERSION}`,
      expect.anything(),
    );
  });

  it("returns an empty list for a PR without labels", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({ value: [] }));
    await expect(provider.getLabels()).resolves.toEqual([]);
  });

  it("posts a standalone comment as an active bot-marked thread", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));

    await provider.postStandaloneComment("## Risk label disagreement");

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(`${BASE_URL}/pullRequests/${PULL_REQUEST_ID}/threads?${API_VERSION}`);
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.status).toBe(1);
    expect(body.threadContext).toBeUndefined();
    expect(body.comments[0].content).toContain("<!-- rusty-bot-review -->");
    expect(body.comments[0].content).not.toContain("rusty-bot:standalone");
    expect(body.comments[0].content).toContain("## Risk label disagreement");
  });

  it("adds a tag marker so the thread can be closed selectively", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({}));
    await provider.postStandaloneComment("## Risk label required", { tag: "risk-label" });
    const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    expect(body.comments[0].content).toContain("<!-- rusty-bot:standalone:risk-label -->");
  });

  it("closes only the open threads carrying the tag", async () => {
    fetchSpy.mockResolvedValueOnce(
      mockFetchResponse({
        value: [
          {
            id: 1,
            comments: [{ id: 1, content: "<!-- rusty-bot-review -->\nsummary" }],
            status: 1,
          },
          {
            id: 2,
            comments: [
              {
                id: 2,
                content:
                  "<!-- rusty-bot-review -->\n<!-- rusty-bot:standalone:risk-label -->\nrequired",
              },
            ],
            status: 1,
          },
          {
            id: 3,
            comments: [
              {
                id: 3,
                content: "<!-- rusty-bot-review -->\n<!-- rusty-bot:standalone:risk-label -->\nold",
              },
            ],
            status: 4,
          },
          {
            id: 4,
            comments: [
              {
                id: 4,
                content:
                  "<!-- rusty-bot-review -->\n<!-- rusty-bot:standalone:risk-disagreement -->\nhigher",
              },
            ],
            status: 1,
          },
        ],
      }),
    );
    fetchSpy.mockResolvedValue(mockFetchResponse({}));

    await provider.closeStandaloneComments("risk-label");

    const patches = fetchSpy.mock.calls
      .slice(1)
      .map(([url, init]) => [url, (init as RequestInit).method] as const);
    expect(patches).toEqual([
      [`${BASE_URL}/pullRequests/${PULL_REQUEST_ID}/threads/2?${API_VERSION}`, "PATCH"],
    ]);
    expect(JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      status: 4,
    });
  });

  describe("readFile", () => {
    it("returns the content on success", async () => {
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse('{"risk": {}}'));
      await expect(provider.readFile(".rusty-bot.json", "main")).resolves.toBe('{"risk": {}}');
      expect(fetchSpy.mock.calls[0][0]).toContain("versionDescriptor.version=main");
    });

    it("returns null only for a 404", async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: "Not Found",
        text: () => Promise.resolve(""),
        json: () => Promise.resolve({}),
        headers: new Headers(),
      });
      await expect(provider.readFile(".rusty-bot.json", "main")).resolves.toBeNull();
    });

    it("throws on any other failure, unlike getFileContent", async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        text: () => Promise.resolve(""),
        json: () => Promise.resolve({}),
        headers: new Headers(),
      });
      await expect(provider.readFile(".rusty-bot.json", "main")).rejects.toThrow(
        "Azure DevOps API error 503 reading .rusty-bot.json on main",
      );

      fetchSpy.mockRejectedValueOnce(new Error("ECONNRESET"));
      await expect(provider.readFile(".rusty-bot.json", "main")).rejects.toThrow("ECONNRESET");

      fetchSpy.mockRejectedValueOnce(new Error("ECONNRESET"));
      await expect(provider.getFileContent(".rusty-bot.json", "main")).resolves.toBeNull();
    });
  });

  describe("getFileContent", () => {
    const SHA_LIKE = "0123456789abcdef0123456789abcdef01234567";

    it("reads at a pinned commit when refKind is commit", async () => {
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("export const pinned = true;\n"));

      await expect(provider.getFileContent("src/a.ts", SHA_LIKE, "commit")).resolves.toBe(
        "export const pinned = true;\n",
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toContain(`path=${encodeURIComponent("/src/a.ts")}`);
      expect(url).toContain(`versionDescriptor.version=${SHA_LIKE}`);
      expect(url).toContain("versionDescriptor.versionType=commit");
    });

    it("keeps branch semantics when refKind is omitted even for a SHA-shaped ref", async () => {
      fetchSpy.mockResolvedValueOnce(mockFileContentResponse("branch content"));

      await expect(provider.getFileContent("src/a.ts", SHA_LIKE)).resolves.toBe("branch content");

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toContain(`versionDescriptor.version=${SHA_LIKE}`);
      expect(url).toContain("versionDescriptor.versionType=branch");
    });

    it("returns null on a missing commit read without retrying against a moving branch", async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: "Not Found",
        text: () => Promise.resolve(""),
        json: () => Promise.resolve({}),
        headers: new Headers(),
      });

      await expect(
        provider.getFileContent("src/missing.ts", SHA_LIKE, "commit"),
      ).resolves.toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toContain("versionDescriptor.versionType=commit");
    });
  });
});

describe("identitiesBaseUrl", () => {
  it("uses the vssps host for Azure DevOps Services and the collection for Server", () => {
    expect(identitiesBaseUrl("https://dev.azure.com/acme")).toBe(
      "https://vssps.dev.azure.com/acme",
    );
    expect(identitiesBaseUrl("https://acme.visualstudio.com")).toBe(
      "https://acme.vssps.visualstudio.com",
    );
    expect(identitiesBaseUrl("https://tfs.example.com/tfs/DefaultCollection")).toBe(
      "https://tfs.example.com/tfs/DefaultCollection",
    );
  });
});

describe("AzureDevOpsProvider addRequiredReviewers", () => {
  const PR_URL = `${BASE_URL}/pullRequests/${PULL_REQUEST_ID}`;
  const IDENTITIES = "https://vssps.dev.azure.com/test-org/_apis/identities";
  const AUTHOR_ID = "author-id";

  let provider: AzureDevOpsProvider;
  let fetchSpy: Mock<(url: string, init?: RequestInit) => Promise<Response>>;

  interface Setup {
    reviewers?: { id: string; vote?: number; isRequired?: boolean }[];
    identities?: Record<string, { id: string; isActive?: boolean }[] | number>;
    putStatus?: number;
  }

  // routes by URL, so the assertions do not depend on call order
  function route({ reviewers = [], identities = {}, putStatus = 200 }: Setup) {
    const respond = (url: string, init?: RequestInit): Response => {
      if (init?.method === "PUT") {
        return mockFetchResponse({}, putStatus < 400, putStatus);
      }
      if (url.startsWith(IDENTITIES)) {
        const address = new URL(url).searchParams.get("filterValue") ?? "";
        const match = identities[address] ?? [];
        return typeof match === "number"
          ? mockFetchResponse({ message: "denied" }, false, match)
          : mockFetchResponse({ count: match.length, value: match });
      }
      if (url === `${PR_URL}/reviewers?${API_VERSION}`) {
        return mockFetchResponse({ count: reviewers.length, value: reviewers });
      }
      if (url === `${PR_URL}?${API_VERSION}`) {
        return mockFetchResponse({
          pullRequestId: PULL_REQUEST_ID,
          title: "t",
          sourceRefName: "refs/heads/f",
          targetRefName: "refs/heads/main",
          createdBy: { id: AUTHOR_ID, uniqueName: "dev@example.com" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    fetchSpy.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(respond(url, init)),
    );
  }

  function puts() {
    return fetchSpy.mock.calls
      .filter(([, init]) => init?.method === "PUT")
      .map(([url, init]) => ({
        url,
        body: JSON.parse(init?.body as string) as unknown,
      }));
  }

  beforeEach(() => {
    provider = createProvider();
    fetchSpy = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves each address and adds it as a required reviewer with no vote", async () => {
    route({ identities: { "lead@example.com": [{ id: "lead-id", isActive: true }] } });

    await expect(provider.addRequiredReviewers(["lead@example.com"])).resolves.toEqual({
      added: ["lead@example.com"],
      unchanged: [],
      skippedAuthor: [],
    });
    expect(puts()).toEqual([
      {
        url: `${PR_URL}/reviewers/lead-id?${API_VERSION}`,
        body: { id: "lead-id", vote: 0, isRequired: true },
      },
    ]);
    const identityUrl = fetchSpy.mock.calls
      .map(([url]) => url)
      .find((url) => url.startsWith(IDENTITIES));
    expect(identityUrl).toBe(
      `${IDENTITIES}?searchFilter=General&filterValue=lead%40example.com&queryMembership=None&${API_VERSION}`,
    );
  });

  it("skips the PR author", async () => {
    route({ identities: { "dev@example.com": [{ id: AUTHOR_ID }] } });
    await expect(provider.addRequiredReviewers(["dev@example.com"])).resolves.toMatchObject({
      skippedAuthor: ["dev@example.com"],
      added: [],
    });
    expect(puts()).toEqual([]);
  });

  it("leaves an already-required reviewer and one who has voted untouched", async () => {
    route({
      reviewers: [
        { id: "lead-id", vote: 0, isRequired: true },
        { id: "sec-id", vote: 10 },
        { id: "rej-id", vote: -10, isRequired: false },
      ],
      identities: {
        "lead@example.com": [{ id: "lead-id" }],
        "sec@example.com": [{ id: "sec-id" }],
        "rej@example.com": [{ id: "rej-id" }],
      },
    });
    await expect(
      provider.addRequiredReviewers(["lead@example.com", "sec@example.com", "rej@example.com"]),
    ).resolves.toEqual({
      added: [],
      unchanged: ["lead@example.com", "sec@example.com", "rej@example.com"],
      skippedAuthor: [],
    });
    expect(puts()).toEqual([]);
  });

  it("upgrades an optional reviewer who has not voted to required", async () => {
    route({
      reviewers: [{ id: "lead-id", vote: 0 }],
      identities: { "lead@example.com": [{ id: "lead-id" }] },
    });
    await provider.addRequiredReviewers(["lead@example.com"]);
    expect(puts()).toEqual([
      {
        url: `${PR_URL}/reviewers/lead-id?${API_VERSION}`,
        body: { id: "lead-id", vote: 0, isRequired: true },
      },
    ]);
  });

  it("adds a reviewer listed twice, or under two spellings, only once", async () => {
    route({
      identities: {
        "lead@example.com": [{ id: "lead-id" }],
        "Lead@Example.com": [{ id: "lead-id" }],
      },
    });
    const result = await provider.addRequiredReviewers(["lead@example.com", "Lead@Example.com"]);
    expect(result).toEqual({
      added: ["lead@example.com"],
      unchanged: ["Lead@Example.com"],
      skippedAuthor: [],
    });
    expect(puts()).toHaveLength(1);
  });

  it("fails closed, naming the address, when no active identity matches", async () => {
    route({ identities: { "gone@example.com": [{ id: "gone-id", isActive: false }] } });
    await expect(provider.addRequiredReviewers(["gone@example.com"])).rejects.toThrow(
      'no active Azure DevOps identity matches required reviewer "gone@example.com"',
    );

    route({ identities: {} });
    await expect(provider.addRequiredReviewers(["typo@example.com"])).rejects.toThrow(
      '"typo@example.com"',
    );
    expect(puts()).toEqual([]);
  });

  it("fails closed when an address matches more than one identity", async () => {
    route({ identities: { Alex: [{ id: "a1" }, { id: "a2" }] } });
    await expect(provider.addRequiredReviewers(["Alex"])).rejects.toThrow(
      'required reviewer "Alex" matches 2 identities',
    );
  });

  it("names the address and the likely missing permission when the identity read is forbidden", async () => {
    route({ identities: { "lead@example.com": 403 } });
    await expect(provider.addRequiredReviewers(["lead@example.com"])).rejects.toThrow(
      /could not resolve required reviewer "lead@example\.com".*403.*cannot read organization identities/,
    );
  });

  it("names the address and Contribute to pull requests when adding is forbidden", async () => {
    route({ identities: { "lead@example.com": [{ id: "lead-id" }] }, putStatus: 403 });
    await expect(provider.addRequiredReviewers(["lead@example.com"])).rejects.toThrow(
      /could not add "lead@example\.com" as a required reviewer.*403.*Contribute to pull requests/,
    );
  });

  it("does not blame permissions for a server error", async () => {
    route({ identities: { "lead@example.com": [{ id: "lead-id" }] }, putStatus: 500 });
    const err: unknown = await provider
      .addRequiredReviewers(["lead@example.com"])
      .catch((e: unknown) => e);
    expect((err as Error).message).toContain("500");
    expect((err as Error).message).not.toContain("Contribute to pull requests");
  });
});

describe("AzureDevOpsProvider iteration reads with missing file content", () => {
  const ITERATIONS = [
    { id: 1, sourceRefCommit: { commitId: "c1" }, commonRefCommit: { commitId: "base1" } },
    { id: 2, sourceRefCommit: { commitId: "c2" }, commonRefCommit: { commitId: "base2" } },
  ];
  // a file read that answers 503 or fails outright; any other read returns content
  type Missing = 503 | "throw";

  // one visible edit beside `entry`; file reads answer from `files` by path and version
  function route(entry: unknown, files: Record<string, Missing>) {
    const typedFetch = vi.fn<(url: string) => Promise<Response>>(async (url) => {
      if (/\/iterations\/\d+\/changes/.test(url)) {
        return mockFetchResponse({
          changeEntries: [
            { changeType: "edit", item: { path: "/src/ok.ts", gitObjectType: "blob" } },
            entry,
          ],
        });
      }
      if (url.includes("/iterations?")) return mockFetchResponse({ value: ITERATIONS });
      if (url.includes("/items?")) {
        const path = decodeURIComponent(/path=([^&]+)/.exec(url)?.[1] ?? "").replace(/^\//, "");
        const version = /versionDescriptor\.version=([^&]+)/.exec(url)?.[1] ?? "";
        const missing = files[`${path}@${version}`] as Missing | undefined;
        if (missing === "throw") throw new TypeError("fetch failed");
        if (missing === 503) {
          return new Response("unavailable", { status: 503, statusText: "Service Unavailable" });
        }
        return mockFileContentResponse(`${path} at ${version}\n`);
      }
      return mockFetchResponse({
        pullRequestId: 42,
        title: "t",
        sourceRefName: "refs/heads/feature",
        targetRefName: "refs/heads/main",
      });
    });
    vi.stubGlobal("fetch", typedFetch);
  }

  const edit = { changeType: "edit", item: { path: "/src/b.ts", gitObjectType: "blob" } };
  const add = { changeType: "add", item: { path: "/src/b.ts", gitObjectType: "blob" } };
  // the full read's sides are the source commit and the merge base, the delta's the two commits
  const READS = [
    {
      name: "full",
      newSide: "c2",
      oldSide: "base2",
      read: (p: AzureDevOpsProvider) =>
        p.getDiffAtIteration({ iterationId: "2", headSha: "c2", recordAnchors: false }),
    },
    {
      name: "incremental",
      newSide: "c2",
      oldSide: "c1",
      read: async (p: AzureDevOpsProvider) => (await p.getDiffSinceIteration("1", "2", "c2")) ?? [],
    },
  ];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const { name, newSide, oldSide, read } of READS) {
    describe(`the ${name} read`, () => {
      it.each([
        [
          "an edit whose new side answers 503",
          edit,
          (n: string): Record<string, Missing> => ({ [`src/b.ts@${n}`]: 503 }),
        ],
        [
          "an edit whose old side answers 503",
          edit,
          (_n: string, o: string): Record<string, Missing> => ({ [`src/b.ts@${o}`]: 503 }),
        ],
        [
          "an edit whose new side read fails",
          edit,
          (n: string): Record<string, Missing> => ({ [`src/b.ts@${n}`]: "throw" }),
        ],
        [
          "an addition whose new side answers 503",
          add,
          (n: string): Record<string, Missing> => ({ [`src/b.ts@${n}`]: 503 }),
        ],
      ])("marks %s incomplete and keeps the review's entries", async (_case, entry, files) => {
        route(entry, files(newSide, oldSide));

        const patches = await read(createProvider());

        expect(patches.map((p) => p.path)).toEqual(["src/ok.ts", "src/b.ts"]);
        expect(isDiffIncomplete(patches)).toBe(true);
        // the fixture answers with a real 503, not a generic client error
        const answers = await Promise.all(
          (vi.mocked(fetch).mock.results as { value: Promise<Response> | undefined }[]).map(
            async (r) => (await r.value?.catch(() => undefined))?.status,
          ),
        );
        if (Object.values(files(newSide, oldSide)).includes(503)) expect(answers).toContain(503);
      });

      it("leaves an addition, which has no old side to read, unmarked", async () => {
        route(add, {});

        const patches = await read(createProvider());

        expect(patches.map((p) => p.path)).toEqual(["src/ok.ts", "src/b.ts"]);
        expect(patches[1]?.additions).toBe(1);
        expect(isDiffIncomplete(patches)).toBe(false);
      });
    });
  }
});
