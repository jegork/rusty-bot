import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import type * as Core from "@rusty-bot/core";
import type { Finding } from "@rusty-bot/core";

const providerLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@rusty-bot/core", async (importOriginal) => {
  const core = await importOriginal<typeof Core>();
  return { ...core, logger: { ...core.logger, child: () => providerLog } };
});

const { GitLabProvider } = await import("../provider.js");
const { isDiffIncomplete } = await import("@rusty-bot/core");

const API_BASE = "https://gitlab.example.com/api/v4";
const PROJECT = "group/sub/project";
const MR_IID = 42;
const TOKEN = "test-token";

const PROJECT_ENC = encodeURIComponent(PROJECT);
const MR_BASE = `${API_BASE}/projects/${PROJECT_ENC}/merge_requests/${MR_IID}`;

function createProvider(): InstanceType<typeof GitLabProvider> {
  return new GitLabProvider({
    apiBaseUrl: API_BASE,
    projectId: PROJECT,
    mergeRequestIid: MR_IID,
    token: TOKEN,
  });
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Bad Request",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Headers(),
  } as Response;
}

function textResponse(body: string, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 404,
    statusText: ok ? "OK" : "Not Found",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(body),
    headers: new Headers(),
  } as Response;
}

describe("GitLabProvider", () => {
  let provider: InstanceType<typeof GitLabProvider>;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    provider = createProvider();
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("getPRMetadata", () => {
    it("maps the GitLab MR payload to PRMetadata", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 42,
          title: "feat: add widget",
          description: "adds a widget",
          source_branch: "feature/widget",
          target_branch: "main",
          sha: "abc123def456",
          web_url: "https://gitlab.example.com/group/sub/project/-/merge_requests/42",
          author: { username: "alice", name: "Alice" },
          diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" },
        }),
      );

      const md = await provider.getPRMetadata();
      expect(md).toEqual({
        id: "42",
        title: "feat: add widget",
        description: "adds a widget",
        author: "alice",
        sourceBranch: "feature/widget",
        targetBranch: "main",
        url: "https://gitlab.example.com/group/sub/project/-/merge_requests/42",
        headSha: "abc123def456",
      });

      expect(fetchSpy).toHaveBeenCalledWith(
        MR_BASE,
        expect.objectContaining({
          headers: expect.objectContaining({ "PRIVATE-TOKEN": TOKEN }),
        }),
      );
    });

    it("uses JOB-TOKEN header when isJobToken is set", async () => {
      const jobProvider = new GitLabProvider({
        apiBaseUrl: API_BASE,
        projectId: PROJECT,
        mergeRequestIid: MR_IID,
        token: "job-tok",
        isJobToken: true,
      });
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 1,
          title: "t",
          description: null,
          source_branch: "s",
          target_branch: "t",
        }),
      );
      await jobProvider.getPRMetadata();
      const call = fetchSpy.mock.calls[0]?.[1] as { headers: Record<string, string> };
      expect(call.headers).toMatchObject({ "JOB-TOKEN": "job-tok" });
      expect(call.headers).not.toHaveProperty("PRIVATE-TOKEN");
    });
  });

  describe("getDiff", () => {
    it("parses paginated /diffs response into FilePatch[] with hunk content", async () => {
      // page 1 with 2 entries (less than per_page → no follow-up page expected)
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          {
            old_path: "src/a.ts",
            new_path: "src/a.ts",
            diff: "@@ -1,2 +1,3 @@\n line1\n+added\n line2\n",
          },
          {
            old_path: "src/gone.ts",
            new_path: "src/gone.ts",
            deleted_file: true,
            diff: "",
          },
        ]),
      );
      // diff_refs lookup (ensureDiffRefs) — single MR endpoint
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 42,
          title: "t",
          description: null,
          source_branch: "s",
          target_branch: "main",
          diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" },
        }),
      );

      const patches = await provider.getDiff();
      expect(patches).toHaveLength(1);
      expect(patches[0]).toMatchObject({
        path: "src/a.ts",
        additions: 1,
        deletions: 0,
        isBinary: false,
      });
      expect(patches[0].hunks[0].newStart).toBe(1);
      expect(patches[0].hunks[0].newLines).toBe(3);

      const firstUrl = fetchSpy.mock.calls[0]?.[0] as string;
      expect(firstUrl).toBe(`${MR_BASE}/diffs?per_page=50&page=1&unidiff=true`);
    });

    it("loops pagination until a short page is returned", async () => {
      // page 1: full page (per_page=50) → keep going
      const page1 = Array.from({ length: 50 }, (_, i) => ({
        old_path: `src/f${i}.ts`,
        new_path: `src/f${i}.ts`,
        diff: `@@ -1 +1,2 @@\n line\n+added${i}\n`,
      }));
      fetchSpy.mockResolvedValueOnce(jsonResponse(page1));
      // page 2: short page → stop after this
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          {
            old_path: "src/last.ts",
            new_path: "src/last.ts",
            diff: "@@ -1 +1,2 @@\n x\n+y\n",
          },
        ]),
      );
      // ensureDiffRefs
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 42,
          title: "t",
          description: null,
          source_branch: "s",
          target_branch: "main",
        }),
      );

      const patches = await provider.getDiff();
      expect(patches).toHaveLength(51);
      const page2Url = fetchSpy.mock.calls[1]?.[0] as string;
      expect(page2Url).toBe(`${MR_BASE}/diffs?per_page=50&page=2&unidiff=true`);
    });

    it("flags binary files instead of trying to parse the diff", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          {
            old_path: "image.png",
            new_path: "image.png",
            diff: "Binary files a/image.png and b/image.png differ\n",
          },
        ]),
      );
      // ensureDiffRefs
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 42,
          title: "t",
          description: null,
          source_branch: "s",
          target_branch: "main",
        }),
      );
      const patches = await provider.getDiff();
      expect(patches[0]).toMatchObject({ path: "image.png", isBinary: true, hunks: [] });
    });
  });

  describe("getDiffSinceSha", () => {
    it("calls /repository/compare with unidiff=true and parses .diffs[]", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          diffs: [
            {
              old_path: "src/a.ts",
              new_path: "src/a.ts",
              diff: "@@ -1 +1,2 @@\n line\n+added\n",
            },
            {
              old_path: "src/removed.ts",
              new_path: "src/removed.ts",
              deleted_file: true,
              diff: "",
            },
          ],
        }),
      );

      const patches = await provider.getDiffSinceSha("aaa1111", "bbb2222");
      expect(patches).not.toBeNull();
      expect(patches).toHaveLength(1);
      expect(patches?.[0].path).toBe("src/a.ts");
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toContain("/repository/compare?from=aaa1111&to=bbb2222&unidiff=true");
    });

    it("returns [] when from === to without making a request", async () => {
      const patches = await provider.getDiffSinceSha("same", "same");
      expect(patches).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
    const changed = { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" };

    it("marks a comparison gitlab cut short or withheld as incomplete", async () => {
      const cases = [
        { compare_timeout: true, diffs: [changed] },
        { diffs: [changed, { old_path: "b.ts", new_path: "b.ts", deleted_file: true, diff: "" }] },
        { diffs: [changed, { old_path: "c.ts", new_path: "c.ts", too_large: true, diff: "" }] },
        { diffs: [changed, { old_path: "d.ts", new_path: "d.ts", collapsed: true, diff: "" }] },
        { diffs: [changed, { old_path: "e.ts", new_path: "e.ts", diff: "" }] },
      ];
      for (const body of cases) {
        fetchSpy.mockResolvedValueOnce(jsonResponse(body));
        const patches = await provider.getDiffSinceSha("a", "b");
        expect(
          patches?.map((p) => p.path),
          JSON.stringify(body),
        ).toEqual(["a.ts"]);
        expect(isDiffIncomplete(patches ?? []), JSON.stringify(body)).toBe(true);
      }
    });

    it("marks a bare rename or mode change the comparison drops as incomplete", async () => {
      const cases = [
        { old_path: "old.ts", new_path: "new.ts", renamed_file: true, diff: "" },
        { old_path: "x.sh", new_path: "x.sh", a_mode: "100644", b_mode: "100755", diff: "" },
      ];
      for (const entry of cases) {
        fetchSpy.mockResolvedValueOnce(jsonResponse({ diffs: [changed, entry] }));
        const patches = await provider.getDiffSinceSha("a", "b");
        expect(
          patches?.map((p) => p.path),
          entry.new_path,
        ).toEqual(["a.ts"]);
        expect(isDiffIncomplete(patches ?? []), entry.new_path).toBe(true);
      }
    });

    it("keeps a comparison whose every entry has a diff unmarked", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          compare_timeout: false,
          diffs: [
            changed,
            { old_path: "old.ts", new_path: "new.ts", renamed_file: true, diff: changed.diff },
          ],
        }),
      );
      const patches = await provider.getDiffSinceSha("a", "b");
      expect(patches?.map((p) => p.path)).toEqual(["a.ts", "new.ts"]);
      expect(isDiffIncomplete(patches ?? [])).toBe(false);
    });
  });

  describe("getMergeBase", () => {
    it("asks the merge_base endpoint with both refs encoded", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: "base123", title: "x" }));

      await expect(provider.getMergeBase("release/1.0", "abc")).resolves.toBe("base123");
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toContain(
        `/projects/${PROJECT_ENC}/repository/merge_base?refs[]=release%2F1.0&refs[]=abc`,
      );
    });

    it("is null when the endpoint fails", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: "404 Not found" }, false, 404));
      await expect(provider.getMergeBase("main", "abc")).resolves.toBeNull();
    });

    it("is null when the response has no commit id or an empty id", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));
      await expect(provider.getMergeBase("main", "abc")).resolves.toBeNull();

      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: "" }));
      await expect(provider.getMergeBase("main", "abc")).resolves.toBeNull();
    });
  });

  describe("getLastReviewedSha", () => {
    it("walks notes newest-first and returns the embedded sha", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          {
            id: 3,
            body: "<!-- rusty-bot-review -->\n<!-- rusty-bot:last-sha:fee1baadf00d1234567890abcdef1234567890ab -->\nsummary",
          },
          {
            id: 2,
            body: "<!-- rusty-bot-review -->\n<!-- rusty-bot:last-sha:0123456789abcdef0123456789abcdef01234567 -->\nold summary",
          },
          { id: 1, body: "human comment", system: false },
        ]),
      );

      const sha = await provider.getLastReviewedSha();
      expect(sha).toBe("fee1baadf00d1234567890abcdef1234567890ab");
    });

    it("ignores system notes and returns null when none have a marker", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          { id: 1, body: "<!-- rusty-bot-review -->\nno sha here" },
          { id: 2, system: true, body: "<!-- rusty-bot:last-sha:abc1234 -->" },
        ]),
      );
      const sha = await provider.getLastReviewedSha();
      expect(sha).toBeNull();
    });
  });

  describe("postSummaryComment", () => {
    it("posts a note with the bot marker and last-sha marker", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: 99 }));
      await provider.postSummaryComment("hello", { lastReviewedSha: "abc1234" });

      const url = fetchSpy.mock.calls[0]?.[0] as string;
      const init = fetchSpy.mock.calls[0]?.[1] as { method: string; body: string };
      expect(url).toBe(`${MR_BASE}/notes`);
      expect(init.method).toBe("POST");
      const body = JSON.parse(init.body) as { body: string };
      expect(body.body).toContain("<!-- rusty-bot-review -->");
      expect(body.body).toContain("<!-- rusty-bot:last-sha:abc1234 -->");
      expect(body.body).toContain("hello");
    });
  });

  describe("checkRevisionUnchanged", () => {
    const MR = {
      iid: 42,
      title: "t",
      description: null,
      source_branch: "feature",
      target_branch: "main",
      sha: "H1",
      diff_refs: { base_sha: "B1", start_sha: "S1", head_sha: "H1" },
    };
    const CAPTURED = { headSha: "H1", targetBranch: "main" };
    const finding: Finding = {
      file: "src/a.ts",
      line: 5,
      endLine: null,
      severity: "warning",
      category: "bugs",
      message: "be careful",
      suggestedFix: null,
    };

    async function captured() {
      fetchSpy.mockResolvedValueOnce(jsonResponse(MR));
      await provider.getPRMetadata();
    }

    it("reports no drift when head, target and diff refs are unchanged", async () => {
      await captured();
      fetchSpy.mockResolvedValueOnce(jsonResponse(MR));

      await expect(provider.checkRevisionUnchanged(CAPTURED)).resolves.toBeNull();
      expect(fetchSpy).toHaveBeenLastCalledWith(MR_BASE, expect.any(Object));
    });

    it("detects changed diff refs under the same head and keeps the captured anchors", async () => {
      await captured();
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({ ...MR, diff_refs: { base_sha: "B2", start_sha: "S2", head_sha: "H1" } }),
      );

      await expect(provider.checkRevisionUnchanged(CAPTURED)).resolves.toMatch(/diff refs changed/);

      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: "discussion-1" }));
      await provider.postInlineComments([finding]);
      const body = JSON.parse((fetchSpy.mock.calls[2]?.[1] as { body: string }).body) as {
        position: Record<string, unknown>;
      };
      expect(body.position).toMatchObject({ base_sha: "B1", start_sha: "S1", head_sha: "H1" });
    });

    it("detects a retargeted MR under the same head", async () => {
      await captured();
      fetchSpy.mockResolvedValueOnce(jsonResponse({ ...MR, target_branch: "release" }));

      await expect(provider.checkRevisionUnchanged(CAPTURED)).resolves.toMatch(
        /target changed from main to release/,
      );
    });

    it("detects a moved or vanished head", async () => {
      await captured();
      fetchSpy.mockResolvedValueOnce(jsonResponse({ ...MR, sha: "H2" }));
      await expect(provider.checkRevisionUnchanged(CAPTURED)).resolves.toMatch(
        /head moved from H1 to H2/,
      );

      const { sha: _omitted, ...withoutSha } = MR;
      fetchSpy.mockResolvedValueOnce(jsonResponse(withoutSha));
      await expect(provider.checkRevisionUnchanged(CAPTURED)).resolves.toMatch(
        /head sha disappeared/,
      );
    });

    it("detects diff refs that appeared after a capture without any", async () => {
      const { diff_refs: _omitted, ...withoutRefs } = MR;
      fetchSpy.mockResolvedValueOnce(jsonResponse(withoutRefs));
      await provider.getPRMetadata();
      fetchSpy.mockResolvedValueOnce(jsonResponse(MR));

      await expect(provider.checkRevisionUnchanged(CAPTURED)).resolves.toMatch(/diff refs changed/);
    });
  });

  describe("readDescriptionSnapshot", () => {
    const MR = {
      iid: 42,
      title: "t",
      description: "<!-- header -->\r\nBody",
      source_branch: "feature",
      target_branch: "main",
      sha: "H1",
      diff_refs: { base_sha: "B1", start_sha: "S1", head_sha: "H1" },
    };
    const finding: Finding = {
      file: "src/a.ts",
      line: 5,
      endLine: null,
      severity: "warning",
      category: "bugs",
      message: "be careful",
      suggestedFix: null,
    };

    it("returns the raw body and head without moving the captured anchors", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse(MR));
      await provider.getPRMetadata();
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          ...MR,
          sha: "H2",
          diff_refs: { base_sha: "B2", start_sha: "S2", head_sha: "H2" },
        }),
      );

      await expect(provider.readDescriptionSnapshot()).resolves.toEqual({
        description: "<!-- header -->\r\nBody",
        headSha: "H2",
      });
      expect(fetchSpy).toHaveBeenLastCalledWith(MR_BASE, expect.any(Object));

      // the drift check still compares against what getPRMetadata captured
      fetchSpy.mockResolvedValueOnce(jsonResponse(MR));
      await expect(
        provider.checkRevisionUnchanged({ headSha: "H1", targetBranch: "main" }),
      ).resolves.toBeNull();
      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: "discussion-1" }));
      await provider.postInlineComments([finding]);
      const body = JSON.parse((fetchSpy.mock.calls[3]?.[1] as { body: string }).body) as {
        position: Record<string, unknown>;
      };
      expect(body.position).toMatchObject({ base_sha: "B1", start_sha: "S1", head_sha: "H1" });
    });

    it("reads a missing body as empty and a missing head as unknown", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ ...MR, description: null, sha: null }));

      await expect(provider.readDescriptionSnapshot()).resolves.toEqual({
        description: "",
        headSha: null,
      });
    });

    it("writes the description exactly as given, so its checksum still verifies", async () => {
      const description = "<!-- rusty-bot-description:v2 -->\nBody 😀";
      fetchSpy.mockResolvedValueOnce(jsonResponse({}));

      await provider.updatePRDescription(description);

      const [url, init] = fetchSpy.mock.calls[0] as [string, { method: string; body: string }];
      expect(url).toBe(MR_BASE);
      expect(init.method).toBe("PUT");
      expect((JSON.parse(init.body) as { description: string }).description).toBe(description);
    });
  });

  describe("the description writer's whole-MR read", () => {
    it("marks a whole-MR read with a withheld or deleted file as incomplete", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
          { old_path: "gone.ts", new_path: "gone.ts", deleted_file: true, diff: "" },
        ]),
      );
      const patches = await provider.readFullDiff();
      expect(patches.map((p) => p.path)).toEqual(["a.ts"]);
      expect(isDiffIncomplete(patches)).toBe(true);
    });

    it("passes the caller's signal to the ancestry and drift rechecks", async () => {
      const signal = new AbortController().signal;
      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: "m" }));
      fetchSpy.mockResolvedValueOnce(jsonResponse(mr("HA", A)));
      await expect(provider.getMergeBase("a", "b", signal)).resolves.toBe("m");
      await expect(
        provider.checkRevisionUnchanged({ headSha: "HA", targetBranch: "main" }, signal),
      ).resolves.toBeTypeOf("string");
      for (const [, init] of fetchSpy.mock.calls as [string, RequestInit][]) {
        expect(init.signal).toBe(signal);
      }
    });

    it("passes the caller's signal to the snapshot and diff requests", async () => {
      const signal = new AbortController().signal;
      fetchSpy.mockResolvedValueOnce(jsonResponse({ ...mr("HA"), description: "x" }));
      fetchSpy.mockResolvedValueOnce(jsonResponse([]));
      await provider.readDescriptionSnapshot(signal);
      await provider.readFullDiff(signal);
      for (const [, init] of fetchSpy.mock.calls as [string, RequestInit][]) {
        expect(init.signal).toBe(signal);
      }
    });

    const A = { base_sha: "BA", start_sha: "SA", head_sha: "HA" };
    const B = { base_sha: "BB", start_sha: "SB", head_sha: "HB" };
    const mr = (sha: string, diffRefs?: unknown) => ({
      iid: 42,
      title: "t",
      description: null,
      source_branch: "feature",
      target_branch: "main",
      sha,
      ...(diffRefs === undefined ? {} : { diff_refs: diffRefs }),
    });
    const finding: Finding = {
      file: "src/a.ts",
      line: 5,
      endLine: null,
      severity: "warning",
      category: "bugs",
      message: "be careful",
      suggestedFix: null,
    };
    const postedPosition = () => {
      const post = fetchSpy.mock.calls.find(
        ([url, init]) => String(url).endsWith("/discussions") && init?.method === "POST",
      );
      return (
        JSON.parse((post?.[1] as { body: string }).body) as {
          position: Record<string, unknown>;
        }
      ).position;
    };

    // metadata at A without refs, the writer's read while the MR is at B, then back at A
    function route(diffs: () => Response | Promise<Response>) {
      const reads = [mr("HA"), mr("HB", B), mr("HA", A)];
      const typedFetch = fetchSpy as Mock<
        (url: string, init?: RequestInit) => Response | Promise<Response>
      >;
      typedFetch.mockImplementation((url, init) => {
        if (url.includes("/diffs?")) return diffs();
        if (url === MR_BASE && (init?.method ?? "GET") === "GET") {
          return jsonResponse(reads.length > 1 ? reads.shift() : reads[0]);
        }
        return jsonResponse({ id: "discussion-1" });
      });
    }

    it("never fills the review's anchors, so inline comments anchor where the review read", async () => {
      route(() => jsonResponse([]));
      await provider.getPRMetadata();
      await provider.readFullDiff();
      // the drift check reports the move and leaves both caches alone
      await expect(
        provider.checkRevisionUnchanged({ headSha: "HA", targetBranch: "main" }),
      ).resolves.not.toBeNull();

      await provider.postInlineComments([finding]);
      expect(postedPosition()).toMatchObject(A);
    });

    it("leaves the anchors alone when the read fails or settles late", async () => {
      let release!: () => void;
      const late = new Promise<Response>((resolve) => {
        release = () => resolve(jsonResponse([]));
      });
      let calls = 0;
      route(() => (++calls === 1 ? jsonResponse({ message: "boom" }, false, 500) : late));
      await provider.getPRMetadata();
      await expect(provider.readFullDiff()).rejects.toThrow();
      const pending = provider.readFullDiff();
      release();
      await pending;
      await expect(
        provider.checkRevisionUnchanged({ headSha: "HA", targetBranch: "main" }),
      ).resolves.not.toBeNull();

      await provider.postInlineComments([finding]);
      expect(postedPosition()).toMatchObject(A);
    });
  });

  describe("metadata, diff and revision check lifecycle", () => {
    const COMPLETE = { base_sha: "B1", start_sha: "S1", head_sha: "H1" };
    const PARTIAL = { base_sha: "B1", start_sha: null, head_sha: "H1" };
    const mr = (diffRefs: unknown) => ({
      iid: 42,
      title: "t",
      description: null,
      source_branch: "feature",
      target_branch: "main",
      sha: "H1",
      ...(diffRefs === undefined ? {} : { diff_refs: diffRefs }),
    });
    const CAPTURED = { headSha: "H1", targetBranch: "main" };

    // every MR read takes the next payload, the last one repeating; /diffs is always empty
    function route(mrReads: unknown[]) {
      const queue = [...mrReads];
      fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes("/diffs?")) return jsonResponse([]);
        if (url === MR_BASE && (init?.method ?? "GET") === "GET") {
          return jsonResponse(queue.length > 1 ? queue.shift() : queue[0]);
        }
        return jsonResponse({ id: "discussion-1" });
      });
    }

    async function lifecycle(mrReads: unknown[]) {
      route(mrReads);
      await provider.getPRMetadata();
      await provider.getDiff();
      return provider.checkRevisionUnchanged(CAPTURED);
    }

    it.each([
      ["absent", undefined],
      ["partial", PARTIAL],
    ])(
      "detects drift when metadata had %s refs and the diff read then found complete ones",
      async (_label, atMetadata) => {
        await expect(lifecycle([mr(atMetadata), mr(COMPLETE), mr(COMPLETE)])).resolves.toEqual(
          expect.stringMatching(/diff refs changed/),
        );
      },
    );

    it.each([
      ["absent", undefined],
      ["partial", PARTIAL],
    ])("reports no drift when %s refs stay the same through the check", async (_label, refs) => {
      await expect(lifecycle([mr(refs), mr(refs), mr(refs)])).resolves.toBeNull();
    });

    it("detects partial refs that changed shape under the same head", async () => {
      await expect(
        lifecycle([mr(PARTIAL), mr(PARTIAL), mr({ ...PARTIAL, start_sha: "S1", head_sha: null })]),
      ).resolves.toEqual(expect.stringMatching(/diff refs changed/));
    });

    it("keeps the metadata anchors for posting when complete refs stay stable", async () => {
      await expect(lifecycle([mr(COMPLETE), mr(COMPLETE)])).resolves.toBeNull();

      await provider.postInlineComments([
        {
          file: "src/a.ts",
          line: 5,
          endLine: null,
          severity: "warning",
          category: "bugs",
          message: "be careful",
          suggestedFix: null,
        },
      ]);
      const post = fetchSpy.mock.calls.find(
        ([url, init]) => String(url).endsWith("/discussions") && init?.method === "POST",
      );
      const body = JSON.parse((post?.[1] as { body: string }).body) as {
        position: Record<string, unknown>;
      };
      expect(body.position).toMatchObject(COMPLETE);
    });
  });

  describe("postInlineComments", () => {
    it("posts a discussion with diff position when refs are cached", async () => {
      // first call: getPRMetadata to populate diff_refs
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 42,
          title: "t",
          description: null,
          source_branch: "s",
          target_branch: "main",
          diff_refs: { base_sha: "B", start_sha: "S", head_sha: "H" },
        }),
      );
      await provider.getPRMetadata();

      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: "discussion-1" }));

      const finding: Finding = {
        file: "src/a.ts",
        line: 5,
        endLine: null,
        severity: "warning",
        category: "bugs",
        message: "be careful",
        suggestedFix: null,
      };
      await provider.postInlineComments([finding]);

      const lastCall = fetchSpy.mock.calls[1];
      expect(lastCall?.[0]).toBe(`${MR_BASE}/discussions`);
      const body = JSON.parse((lastCall?.[1] as { body: string }).body) as {
        body: string;
        position: Record<string, unknown>;
      };
      expect(body.position).toMatchObject({
        position_type: "text",
        base_sha: "B",
        start_sha: "S",
        head_sha: "H",
        new_path: "src/a.ts",
        new_line: 5,
      });
      expect(body.body).toContain("<!-- rusty-bot-review -->");
    });

    it("falls back to a top-level note when diff_refs are unavailable", async () => {
      // metadata fetch (called by ensureDiffRefs) — no diff_refs
      fetchSpy.mockResolvedValueOnce(
        jsonResponse({
          iid: 42,
          title: "t",
          description: null,
          source_branch: "s",
          target_branch: "main",
        }),
      );
      // fallback note POST
      fetchSpy.mockResolvedValueOnce(jsonResponse({ id: 1 }));

      const finding: Finding = {
        file: "src/a.ts",
        line: 5,
        endLine: null,
        severity: "warning",
        category: "bugs",
        message: "be careful",
        suggestedFix: null,
      };
      await provider.postInlineComments([finding]);

      const lastUrl = fetchSpy.mock.calls.at(-1)?.[0] as string;
      expect(lastUrl).toBe(`${MR_BASE}/notes`);
    });
  });

  describe("deleteExistingBotComments", () => {
    it("deletes bot-authored notes from each discussion", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([
          {
            id: "d1",
            notes: [
              { id: 10, body: "<!-- rusty-bot-review -->\nsummary" },
              { id: 11, body: "human reply" },
            ],
          },
          {
            id: "d2",
            notes: [{ id: 20, body: "<!-- rusty-bot-review -->\ninline", system: false }],
          },
        ]),
      );
      // delete responses
      fetchSpy.mockResolvedValue(jsonResponse({}));

      await provider.deleteExistingBotComments();
      const deleteCalls = fetchSpy.mock.calls.filter(
        (c) => (c[1] as { method?: string } | undefined)?.method === "DELETE",
      );
      expect(deleteCalls).toHaveLength(2);
      expect(deleteCalls[0]?.[0]).toBe(`${MR_BASE}/notes/10`);
      expect(deleteCalls[1]?.[0]).toBe(`${MR_BASE}/notes/20`);
    });
  });

  describe("getFileContent", () => {
    it("fetches raw file content for a ref", async () => {
      fetchSpy.mockResolvedValueOnce(textResponse("file body"));
      const content = await provider.getFileContent("src/a.ts", "feature/x");
      expect(content).toBe("file body");
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toContain(`/repository/files/${encodeURIComponent("src/a.ts")}/raw`);
      expect(url).toContain(`ref=${encodeURIComponent("feature/x")}`);
    });

    it("returns null on non-200", async () => {
      fetchSpy.mockResolvedValueOnce(textResponse("nope", false));
      const content = await provider.getFileContent("missing.ts", "main");
      expect(content).toBeNull();
    });
  });

  describe("listDirectory", () => {
    function treeEntry(name: string, type: "tree" | "blob" | "commit") {
      return {
        id: "a1e8f8d745cc87e3a9248358d9352bb7f9a0aeba",
        name,
        type,
        path: `.skills/${name}`,
        mode: type === "tree" ? "040000" : "100644",
      };
    }

    function treeResponse(body: unknown, nextPage = ""): Response {
      const res = jsonResponse(body);
      res.headers.set("x-next-page", nextPage);
      return res;
    }

    it("returns child dirs and files of a folder on the given ref", async () => {
      fetchSpy.mockResolvedValueOnce(
        treeResponse([
          treeEntry("migrations", "tree"),
          treeEntry("README.md", "blob"),
          treeEntry("vendored", "commit"),
        ]),
      );

      expect(await provider.listDirectory?.(".skills", "feature/x")).toEqual([
        { name: "migrations", type: "dir" },
        { name: "README.md", type: "file" },
      ]);
      const url = fetchSpy.mock.calls[0]?.[0] as string;
      expect(url).toBe(
        `${API_BASE}/projects/${PROJECT_ENC}/repository/tree?path=.skills&ref=feature%2Fx&per_page=100`,
      );
    });

    it("returns null for a 404 Tree Not Found", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: "404 Tree Not Found" }, false, 404));

      expect(await provider.listDirectory?.(".skills", "main")).toBeNull();
    });

    it("returns null for an empty tree, which is what a file path or a missing path can give", async () => {
      fetchSpy.mockResolvedValueOnce(treeResponse([]));

      expect(await provider.listDirectory?.(".skills/SKILL.md", "main")).toBeNull();
    });

    it("throws on a 500 and the error carries the numeric status", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: "boom" }, false, 500));

      const err = await provider.listDirectory?.(".skills", "main").catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err).toMatchObject({ status: 500 });
      expect((err as Error).message).toContain("GitLab API error 500");
    });

    it("throws on a network error", async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));

      await expect(provider.listDirectory?.(".skills", "main")).rejects.toThrow("fetch failed");
    });

    it("caps at the first 100 entries and warns when there are more pages", async () => {
      const entries = Array.from({ length: 100 }, (_, i) => treeEntry(`skill-${i}`, "tree"));
      fetchSpy.mockResolvedValueOnce(treeResponse(entries, "2"));

      const result = await provider.listDirectory?.(".skills", "main");

      expect(result).toHaveLength(100);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(providerLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ path: ".skills", ref: "main", shown: 100 }),
        expect.stringContaining("100"),
      );
    });

    it("is not offered with a CI job token, which cannot call repository/tree", async () => {
      const jobTokenProvider = new GitLabProvider({
        apiBaseUrl: API_BASE,
        projectId: PROJECT,
        mergeRequestIid: MR_IID,
        token: TOKEN,
        isJobToken: true,
      });

      expect(jobTokenProvider.listDirectory).toBeUndefined();
      expect(jobTokenProvider.listDirectoryUnavailable).toBe(
        "job token cannot list folders; set RUSTY_GITLAB_TOKEN",
      );
      expect(provider.listDirectoryUnavailable).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("fetchApi errors", () => {
    it("carry the numeric status on the thrown error", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: "nope" }, false, 403));

      await expect(provider.getPRMetadata()).rejects.toMatchObject({ status: 403 });
    });
  });

  describe("searchCode", () => {
    it("maps blob results", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse([{ path: "a.ts", startline: 3, data: "foo()" }]));

      expect(await provider.searchCode("foo")).toEqual([
        { file: "a.ts", line: 3, content: "foo()" },
      ]);
    });

    it("returns [] for a valid empty response", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse([]));

      expect(await provider.searchCode("foo")).toEqual([]);
    });

    it("throws failed for a non-ok response", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: "boom" }, false, 500));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({
        name: "SearchUnavailableError",
        reason: "failed",
      });
    });

    it("throws rate_limited for a 429", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ message: "slow down" }, false, 429));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "rate_limited" });
    });

    it("throws failed on a network error", async () => {
      fetchSpy.mockRejectedValueOnce(new Error("ECONNRESET"));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    });

    it("throws failed on a schema mismatch", async () => {
      fetchSpy.mockResolvedValueOnce(jsonResponse({ not: "an array" }));

      await expect(provider.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    });
  });

  describe("getLinkedIssueIids", () => {
    it("returns full references when present, else iid as string", async () => {
      fetchSpy.mockResolvedValueOnce(
        jsonResponse([{ iid: 5, references: { full: "group/proj#5" } }, { iid: 6 }]),
      );
      const ids = await provider.getLinkedIssueIids();
      expect(ids).toEqual(["group/proj#5", "6"]);
    });

    it("returns empty array on error", async () => {
      fetchSpy.mockRejectedValueOnce(new Error("boom"));
      expect(await provider.getLinkedIssueIids()).toEqual([]);
    });
  });
});
