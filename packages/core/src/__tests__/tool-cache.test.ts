import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { ToolCache, checkoutCodeSource, providerCodeSource } from "../agent/tool-cache.js";
import { RepoCheckout } from "../repo/checkout.js";
import { gitEnv } from "../repo/git-env.js";
import { SearchUnavailableError } from "../agent/search-errors.js";

function makeProvider() {
  return {
    searchCode: vi.fn(async (query: string) => [
      { file: `${query}.ts`, line: 1, content: `const ${query} = 1` },
    ]),
    getFileContent: vi.fn(async (path: string) => `content of ${path}`),
  };
}

describe("ToolCache", () => {
  it("deduplicates concurrent searchCode calls with the same query", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    const [a, b] = await Promise.all([cache.searchCode("foo"), cache.searchCode("foo")]);

    expect(a).toEqual(b);
    expect(provider.searchCode).toHaveBeenCalledTimes(1);
    expect(provider.searchCode).toHaveBeenCalledWith("foo");
  });

  it("deduplicates sequential searchCode calls with the same query", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    const a = await cache.searchCode("foo");
    const b = await cache.searchCode("foo");

    expect(a).toEqual(b);
    expect(provider.searchCode).toHaveBeenCalledTimes(1);
  });

  it("does not deduplicate different searchCode queries", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await Promise.all([cache.searchCode("foo"), cache.searchCode("bar")]);

    expect(provider.searchCode).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent getFileContent calls with the same path", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    const [a, b] = await Promise.all([
      cache.getFileContent("src/index.ts"),
      cache.getFileContent("src/index.ts"),
    ]);

    expect(a).toEqual(b);
    expect(provider.getFileContent).toHaveBeenCalledTimes(1);
    expect(provider.getFileContent).toHaveBeenCalledWith("src/index.ts", "main");
  });

  it("does not deduplicate different getFileContent paths", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await Promise.all([cache.getFileContent("src/a.ts"), cache.getFileContent("src/b.ts")]);

    expect(provider.getFileContent).toHaveBeenCalledTimes(2);
  });

  it("caches search and file calls independently", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await cache.searchCode("query");
    await cache.getFileContent("path");

    expect(provider.searchCode).toHaveBeenCalledTimes(1);
    expect(provider.getFileContent).toHaveBeenCalledTimes(1);
  });
});

describe("ToolCache search unavailability", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeRateLimitedProvider(retryAfterMs?: number) {
    return {
      searchCode: vi.fn(async () => {
        throw new SearchUnavailableError("rate_limited", retryAfterMs);
      }),
      getFileContent: vi.fn(),
    };
  }

  it("short-circuits every query during the cooldown without calling the provider", async () => {
    const provider = makeRateLimitedProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);
    await expect(cache.searchCode("bar")).rejects.toMatchObject({ reason: "rate_limited" });
    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);

    expect(provider.searchCode).toHaveBeenCalledTimes(1);
  });

  it("calls the provider again once the cooldown has passed", async () => {
    vi.useFakeTimers();
    const provider = makeRateLimitedProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);
    vi.advanceTimersByTime(59_000);
    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);
    expect(provider.searchCode).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);
    expect(provider.searchCode).toHaveBeenCalledTimes(2);
  });

  it("honours retryAfterMs from the error for the cooldown", async () => {
    vi.useFakeTimers();
    const provider = makeRateLimitedProvider(5_000);
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);
    vi.advanceTimersByTime(6_000);
    await expect(cache.searchCode("foo")).rejects.toBeInstanceOf(SearchUnavailableError);

    expect(provider.searchCode).toHaveBeenCalledTimes(2);
  });

  it("does not memoize a failed search forever", async () => {
    const provider = {
      searchCode: vi
        .fn()
        .mockRejectedValueOnce(new SearchUnavailableError("failed"))
        .mockResolvedValueOnce([{ file: "a.ts", line: 1, content: "x" }]),
      getFileContent: vi.fn(),
    };
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await expect(cache.searchCode("foo")).rejects.toMatchObject({ reason: "failed" });
    const retry = await cache.searchCode("foo");

    expect(retry.count).toBe(1);
    expect(provider.searchCode).toHaveBeenCalledTimes(2);
  });

  it("still memoizes normal results per query", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await cache.searchCode("foo");
    await cache.searchCode("foo");
    await cache.searchCode("bar");

    expect(provider.searchCode).toHaveBeenCalledTimes(2);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeGraph() {
  return {
    dir: "/tmp/graph",
    explore: vi.fn<(query: string) => Promise<string | null>>(),
    node: vi.fn<(symbol: string) => Promise<string | null>>(),
    dispose: vi.fn(async () => undefined),
  };
}

describe("ToolCache in-flight reads", () => {
  it("shares one pending file read between callers that arrive before it settles", async () => {
    const pending = deferred<string | null>();
    const getFileContent = vi.fn(() => pending.promise);
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    const first = cache.getFileContent("a.ts");
    const second = cache.getFileContent("a.ts");
    expect(second).toBe(first);
    expect(getFileContent).toHaveBeenCalledTimes(1);

    pending.resolve("body");
    await expect(Promise.all([first, second])).resolves.toEqual([
      { content: "body" },
      { content: "body" },
    ]);
  });

  it("retries a file read after a rejection instead of replaying it", async () => {
    const getFileContent = vi
      .fn<(path: string, ref: string) => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("502"))
      .mockResolvedValueOnce("body");
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    await expect(cache.getFileContent("a.ts")).rejects.toThrow("502");
    await expect(cache.getFileContent("a.ts")).resolves.toEqual({ content: "body" });
    await expect(cache.getFileContent("a.ts")).resolves.toEqual({ content: "body" });
    expect(getFileContent).toHaveBeenCalledTimes(2);
  });

  it("rejects every caller of a failed shared read and keeps a later replacement", async () => {
    const failing = deferred<string | null>();
    const getFileContent = vi
      .fn<(path: string, ref: string) => Promise<string | null>>()
      .mockReturnValueOnce(failing.promise)
      .mockResolvedValueOnce("fresh");
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    const first = cache.getFileContent("a.ts");
    const second = cache.getFileContent("a.ts");
    failing.reject(new Error("timeout"));
    await expect(first).rejects.toThrow("timeout");
    await expect(second).rejects.toThrow("timeout");

    const retry = cache.getFileContent("a.ts");
    await expect(retry).resolves.toEqual({ content: "fresh" });
    expect(cache.getFileContent("a.ts")).toBe(retry);
    expect(getFileContent).toHaveBeenCalledTimes(2);
  });

  it("keeps a resolved null rather than reading a missing file again", async () => {
    const getFileContent = vi.fn(async () => null);
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    await cache.getFileContent("gone.ts");
    await expect(cache.getFileContent("gone.ts")).resolves.toEqual({ content: null });
    expect(getFileContent).toHaveBeenCalledTimes(1);
  });

  it("shares pending graph queries and evicts failed ones for exploreCode and findSymbol", async () => {
    const graph = makeGraph();
    const explore = deferred<string | null>();
    graph.explore.mockReturnValueOnce(explore.promise).mockResolvedValueOnce("explored");
    graph.node.mockRejectedValueOnce(new Error("killed")).mockResolvedValueOnce("symbol");
    const cache = new ToolCache(providerCodeSource(makeProvider() as any, "main"));

    const a = cache.exploreCode(graph, "q");
    const b = cache.exploreCode(graph, "q");
    expect(b).toBe(a);
    explore.reject(new Error("codegraph crashed"));
    await expect(a).rejects.toThrow("codegraph crashed");
    await expect(cache.exploreCode(graph, "q")).resolves.toEqual({ content: "explored" });
    expect(graph.explore).toHaveBeenCalledTimes(2);

    const [x, y] = [cache.findSymbol(graph, "Foo"), cache.findSymbol(graph, "Foo")];
    expect(y).toBe(x);
    await expect(x).rejects.toThrow("killed");
    await expect(cache.findSymbol(graph, "Foo")).resolves.toEqual({ content: "symbol" });
    expect(graph.node).toHaveBeenCalledTimes(2);
  });

  it("keeps the search cooldown and rate-limit eviction alongside file retries", async () => {
    const searchCode = vi
      .fn()
      .mockRejectedValueOnce(new SearchUnavailableError("rate_limited", 60_000));
    const getFileContent = vi.fn(async () => "body");
    const cache = new ToolCache(providerCodeSource({ searchCode, getFileContent } as any, "main"));

    await expect(cache.searchCode("q")).rejects.toThrow(SearchUnavailableError);
    await expect(cache.searchCode("q")).rejects.toThrow(SearchUnavailableError);
    expect(searchCode).toHaveBeenCalledTimes(1);
    await expect(cache.getFileContent("a.ts")).resolves.toEqual({ content: "body" });
  });

  it("caches a target-branch skill read apart from a same-path source read", async () => {
    const getFileContent = vi.fn(async () => "source body");
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    await expect(cache.loadSkillFile("a.md", async () => "skill body")).resolves.toBe("skill body");
    await expect(cache.getFileContent("a.md")).resolves.toEqual({ content: "source body" });
  });
});

describe("ToolCache retained file bodies", () => {
  const MI = 1024 * 1024;

  function sizedProvider(sizes: Record<string, number>) {
    return {
      searchCode: vi.fn(async () => []),
      getFileContent: vi.fn(async (path: string) =>
        path in sizes ? "x".repeat(sizes[path]) : null,
      ),
    };
  }

  it("retains exactly 8 Mi UTF-16 code units and lets go one unit past it", async () => {
    // astral characters are two code units each, so the budget counts string.length, not characters
    const bodies: Record<string, string> = { "astral.ts": "😀".repeat(4 * MI), "one.ts": "x" };
    const getFileContent = vi.fn(async (path: string) => bodies[path] ?? null);
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    const astral = await cache.getFileContent("astral.ts");
    expect(astral.content).toHaveLength(8 * MI);
    await cache.getFileContent("astral.ts");
    expect(getFileContent).toHaveBeenCalledTimes(1);

    await expect(cache.getFileContent("one.ts")).resolves.toEqual({ content: "x" });
    await cache.getFileContent("one.ts");
    await cache.getFileContent("astral.ts");
    expect(getFileContent.mock.calls.map(([path]) => path)).toEqual([
      "astral.ts",
      "one.ts",
      "one.ts",
    ]);
  });

  it("does not retain a single body one unit over the budget", async () => {
    const getFileContent = vi.fn(async () => "😀".repeat(4 * MI) + "x");
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));

    await expect(cache.getFileContent("big.ts")).resolves.toEqual({
      content: "😀".repeat(4 * MI) + "x",
    });
    await cache.getFileContent("big.ts");
    expect(getFileContent).toHaveBeenCalledTimes(2);
  });

  it("caps completed skill bodies within the same allowance, apart from source reads", async () => {
    const getFileContent = vi.fn(async () => "x".repeat(5 * MI));
    const cache = new ToolCache(providerCodeSource({ getFileContent } as any, "main"));
    const readSkill = vi.fn(async () => "s".repeat(4 * MI));

    await cache.getFileContent("SKILL.md");
    await expect(cache.loadSkillFile("SKILL.md", readSkill)).resolves.toHaveLength(4 * MI);
    await cache.loadSkillFile("SKILL.md", readSkill);
    expect(readSkill).toHaveBeenCalledTimes(2);

    // the source read is still retained and never served from the skill map
    await cache.getFileContent("SKILL.md");
    expect(getFileContent).toHaveBeenCalledTimes(1);
  });

  it("retains a skill body that fits and keeps resolved null skills", async () => {
    const cache = new ToolCache(providerCodeSource(makeProvider() as any, "main"));
    const readSkill = vi.fn(async () => "skill");
    const readMissing = vi.fn(async () => null);

    await cache.loadSkillFile("a.md", readSkill);
    await cache.loadSkillFile("a.md", readSkill);
    await cache.loadSkillFile("gone.md", readMissing);
    await cache.loadSkillFile("gone.md", readMissing);

    expect(readSkill).toHaveBeenCalledTimes(1);
    expect(readMissing).toHaveBeenCalledTimes(1);
  });

  it("returns an entry that overflows the aggregate budget, then reads it again", async () => {
    const provider = sizedProvider({ "a.ts": 5 * MI, "b.ts": 4 * MI });
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await cache.getFileContent("a.ts");
    const b = await cache.getFileContent("b.ts");
    expect(b.content).toHaveLength(4 * MI);

    await cache.getFileContent("b.ts");
    await cache.getFileContent("a.ts");
    expect(provider.getFileContent.mock.calls.map(([path]) => path)).toEqual([
      "a.ts",
      "b.ts",
      "b.ts",
    ]);
  });

  it("returns one oversized body in full without spending the budget on it", async () => {
    const provider = sizedProvider({ "huge.ts": 9 * MI, "big.ts": 7 * MI });
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    const huge = await cache.getFileContent("huge.ts");
    expect(huge.content).toHaveLength(9 * MI);
    await cache.getFileContent("big.ts");
    await cache.getFileContent("big.ts");
    await cache.getFileContent("huge.ts");

    expect(provider.getFileContent.mock.calls.map(([path]) => path)).toEqual([
      "huge.ts",
      "big.ts",
      "huge.ts",
    ]);
  });

  it("gives simultaneous callers of an oversized read one full shared result", async () => {
    const provider = sizedProvider({ "huge.ts": 9 * MI });
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    const [a, b] = await Promise.all([
      cache.getFileContent("huge.ts"),
      cache.getFileContent("huge.ts"),
    ]);

    expect(a.content).toHaveLength(9 * MI);
    expect(b).toBe(a);
    expect(provider.getFileContent).toHaveBeenCalledTimes(1);
    await cache.getFileContent("huge.ts");
    expect(provider.getFileContent).toHaveBeenCalledTimes(2);
  });

  it("keeps resolved nulls once the budget is spent", async () => {
    const provider = sizedProvider({ "full.ts": 8 * MI });
    const cache = new ToolCache(providerCodeSource(provider as any, "main"));

    await cache.getFileContent("full.ts");
    await cache.getFileContent("missing.ts");
    await cache.getFileContent("missing.ts");
    await cache.getFileContent("full.ts");

    expect(provider.getFileContent).toHaveBeenCalledTimes(2);
  });
});

describe("ToolCache over a checkout source", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function setupCheckout(): Promise<RepoCheckout> {
    const path = await mkdtemp(join(tmpdir(), "rusty-tool-cache-"));
    dirs.push(path);
    const env = gitEnv({
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    });
    const git = (args: string[]) => execFileSync("git", args, { cwd: path, env }).toString().trim();
    git(["init", "--initial-branch=main", "--quiet"]);
    git(["config", "commit.gpgsign", "false"]);
    await writeFile(join(path, "a.ts"), "export const headOnly = 1;\n");
    git(["add", "."]);
    git(["commit", "-m", "head", "--quiet"]);
    return new RepoCheckout({
      repoPath: path,
      tree: git(["rev-parse", "HEAD"]),
      approximate: false,
    });
  }

  it("exposes the pr-head scope and the checkout's approximate flag", async () => {
    const checkout = await setupCheckout();
    const exact = new ToolCache(checkoutCodeSource(checkout));
    const approx = new ToolCache(
      checkoutCodeSource(
        new RepoCheckout({ repoPath: checkout.repoPath, tree: "HEAD", approximate: true }),
      ),
    );

    expect(exact.scope).toBe("pr-head");
    expect(exact.approximate).toBe(false);
    expect(approx.approximate).toBe(true);
  });

  it("memoises grep and readFile against the real checkout", async () => {
    const checkout = await setupCheckout();
    const grep = vi.spyOn(checkout, "grep");
    const readFile = vi.spyOn(checkout, "readFile");
    const cache = new ToolCache(checkoutCodeSource(checkout));

    const [a, b] = await Promise.all([cache.searchCode("headOnly"), cache.searchCode("headOnly")]);
    await cache.getFileContent("a.ts");
    const file = await cache.getFileContent("a.ts");

    expect(a).toEqual({
      results: [{ file: "a.ts", line: 1, content: "export const headOnly = 1;" }],
      count: 1,
    });
    expect(b).toEqual(a);
    expect(grep).toHaveBeenCalledTimes(1);
    expect(file.content).toBe("export const headOnly = 1;\n");
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("never enters the rate-limit cooldown, however many queries run", async () => {
    const checkout = await setupCheckout();
    const cache = new ToolCache(checkoutCodeSource(checkout));

    for (let i = 0; i < 15; i++) {
      await expect(cache.searchCode(`missing${i}`)).resolves.toEqual({ results: [], count: 0 });
    }
    await expect(cache.searchCode("headOnly")).resolves.toMatchObject({ count: 1 });
  });

  it("offers exact blob reads from a checkout, shared and never a directory listing", async () => {
    const checkout = await setupCheckout();
    const readBlob = vi.spyOn(checkout, "readBlob");
    const cache = new ToolCache(checkoutCodeSource(checkout));

    expect(cache.exactBlobs).toBe(true);
    const [a, b] = await Promise.all([cache.getBlobContent("a.ts"), cache.getBlobContent("a.ts")]);
    expect(a).toEqual({ content: "export const headOnly = 1;\n" });
    expect(b).toEqual(a);
    expect(readBlob).toHaveBeenCalledTimes(1);
    await expect(cache.getBlobContent("")).resolves.toEqual({ content: null });
  });

  it("returns null for a path outside the tree instead of throwing", async () => {
    const cache = new ToolCache(checkoutCodeSource(await setupCheckout()));

    await expect(cache.getFileContent("nope.ts")).resolves.toEqual({ content: null });
    await expect(cache.getFileContent("--output=/tmp/x")).resolves.toEqual({ content: null });
  });
});

describe("providerCodeSource", () => {
  it("reports the remote scope and passes the ref to the provider", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "feature"));

    await cache.getFileContent("x.ts");

    expect(cache.scope).toBe("remote");
    // a branch can move mid-run, so an unpinned read is not exact head evidence
    expect(cache.approximate).toBe(true);
    expect(provider.getFileContent).toHaveBeenCalledWith("x.ts", "feature");
    expect(provider.getFileContent.mock.calls[0]).toHaveLength(2);
  });

  it("never claims exact blob reads, since a hosted read can resolve a link", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "abc123", "commit"));

    expect(cache.exactBlobs).toBe(false);
    await expect(cache.getBlobContent("x.ts")).resolves.toEqual({ content: null });
    expect(provider.getFileContent).not.toHaveBeenCalled();
  });

  it("pins file reads to a commit but leaves search on the default-branch index", async () => {
    const provider = makeProvider();
    const cache = new ToolCache(providerCodeSource(provider as any, "abc123", "commit"));

    await cache.getFileContent("x.ts");
    await cache.searchCode("q");

    expect(cache.approximate).toBe(false);
    expect(provider.getFileContent).toHaveBeenCalledWith("x.ts", "abc123", "commit");
    expect(provider.searchCode).toHaveBeenCalledWith("q");
  });
});

describe("ToolCache cache-only hosted search", () => {
  function remoteCache() {
    const provider = makeProvider();
    const cache = new ToolCache({
      scope: "remote",
      approximate: false,
      searchCode: provider.searchCode,
      getFileContent: provider.getFileContent,
    });
    return { provider, cache };
  }

  it("answers from what the review already searched and never spends quota on a miss", async () => {
    const { provider, cache } = remoteCache();
    let live = false;
    const view = cache.cacheOnlyHostedSearch(() => live);
    await cache.searchCode("cached");

    await expect(view.searchCode("cached")).resolves.toEqual({
      results: [{ file: "cached.ts", line: 1, content: "const cached = 1" }],
      count: 1,
    });
    // a deliberate miss, not the platform limiting us: no cooldown for the review
    await expect(view.searchCode("miss")).rejects.toMatchObject({
      constructor: SearchUnavailableError,
      reason: "unavailable",
    });
    expect(provider.searchCode).toHaveBeenCalledTimes(1);

    live = true;
    await view.searchCode("miss");
    expect(provider.searchCode).toHaveBeenCalledTimes(2);
    // the live search landed in the shared cache, so the review reuses it
    await cache.searchCode("miss");
    expect(provider.searchCode).toHaveBeenCalledTimes(2);
  });

  it("joins a search the review still has in flight instead of starting another", async () => {
    let release!: () => void;
    const searchCode = vi.fn(
      () =>
        new Promise<{ file: string; line: number; content: string }[]>((resolve) => {
          release = () => resolve([]);
        }),
    );
    const cache = new ToolCache({
      scope: "remote",
      approximate: false,
      searchCode,
      getFileContent: async () => null,
    });
    const view = cache.cacheOnlyHostedSearch(() => false);
    const reviewSearch = cache.searchCode("q");
    const viewSearch = view.searchCode("q");
    release();
    await expect(viewSearch).resolves.toEqual(await reviewSearch);
    expect(searchCode).toHaveBeenCalledTimes(1);
  });

  it("is search only and leaves local search live", async () => {
    const provider = makeProvider();
    const local = new ToolCache({
      scope: "pr-head",
      approximate: false,
      searchCode: provider.searchCode,
      getFileContent: provider.getFileContent,
    });
    const view = local.cacheOnlyHostedSearch(() => false);
    // @ts-expect-error the view searches and nothing else
    expect(view.getFileContent).toBeUndefined();
    await view.searchCode("q");
    await local.searchCode("q");
    expect(provider.searchCode).toHaveBeenCalledTimes(1);
  });
});
