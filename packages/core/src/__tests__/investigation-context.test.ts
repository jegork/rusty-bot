import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeGraphIndex } from "../repo/codegraph.js";

const prepareCodeGraphMock = vi.hoisted(() =>
  vi.fn<(checkout: unknown) => Promise<CodeGraphIndex | null>>(),
);
vi.mock("../repo/codegraph.js", () => ({ prepareCodeGraph: prepareCodeGraphMock }));

const { createInvestigationContext } = await import("../agent/investigation-context.js");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProvider() {
  return {
    getFileContent: vi.fn(async (path: string, ref: string) => `${path}@${ref}`),
    searchCode: vi.fn(async () => []),
  } as any;
}

function makeGraph() {
  return {
    dir: "/tmp/graph",
    explore: vi.fn<(query: string) => Promise<string | null>>(async () => "explored"),
    node: vi.fn<(symbol: string) => Promise<string | null>>(async () => "node"),
    dispose: vi.fn(async () => undefined),
  };
}

const checkout = { approximate: false, grep: vi.fn(), readFile: vi.fn() } as any;

beforeEach(() => {
  prepareCodeGraphMock.mockReset();
});

describe("investigation context source", () => {
  it("pins provider file reads to the head sha as a commit", async () => {
    const provider = makeProvider();
    const ctx = createInvestigationContext({ provider, headSha: "abc123", sourceBranch: "feat" });

    await ctx.toolCache.getFileContent("a.ts");

    expect(ctx.sourceRef).toBe("abc123");
    expect(ctx.sourceRefKind).toBe("commit");
    expect(ctx.toolCache.scope).toBe("remote");
    expect(ctx.toolCache.approximate).toBe(false);
    expect(provider.getFileContent).toHaveBeenCalledWith("a.ts", "abc123", "commit");
  });

  it("falls back to an approximate two-argument branch read without a head sha", async () => {
    const provider = makeProvider();
    const ctx = createInvestigationContext({ provider, sourceBranch: "feat" });

    await ctx.toolCache.getFileContent("a.ts");

    expect(ctx.sourceRef).toBe("feat");
    expect(ctx.sourceRefKind).toBeUndefined();
    expect(ctx.toolCache.approximate).toBe(true);
    expect(provider.getFileContent).toHaveBeenCalledWith("a.ts", "feat");
    expect(provider.getFileContent.mock.calls[0]).toHaveLength(2);
  });

  it("reads from the checkout and exposes the resolved history when there is one", () => {
    const gitHistory = { targetBranch: "main" } as any;
    const ctx = createInvestigationContext({
      provider: makeProvider(),
      headSha: "abc123",
      sourceBranch: "feat",
      checkout,
      gitHistory,
    });

    expect(ctx.toolCache.scope).toBe("pr-head");
    expect(ctx.checkout).toBe(checkout);
    expect(ctx.gitHistory).toBe(gitHistory);
  });

  it("keeps two contexts for different shas apart", async () => {
    const provider = makeProvider();
    const first = createInvestigationContext({ provider, headSha: "sha1", sourceBranch: "feat" });
    const second = createInvestigationContext({ provider, headSha: "sha2", sourceBranch: "feat" });
    const graphs = [makeGraph(), makeGraph()];
    prepareCodeGraphMock.mockResolvedValueOnce(graphs[0]).mockResolvedValueOnce(graphs[1]);

    await expect(first.toolCache.getFileContent("a.ts")).resolves.toEqual({ content: "a.ts@sha1" });
    await expect(second.toolCache.getFileContent("a.ts")).resolves.toEqual({
      content: "a.ts@sha2",
    });
    expect(first.toolCache).not.toBe(second.toolCache);

    const firstWithCheckout = createInvestigationContext({
      provider,
      headSha: "sha1",
      sourceBranch: "feat",
      checkout,
    });
    const secondWithCheckout = createInvestigationContext({
      provider,
      headSha: "sha2",
      sourceBranch: "feat",
      checkout,
    });
    await firstWithCheckout.acquireGraph();
    await secondWithCheckout.acquireGraph();
    await firstWithCheckout.dispose();

    expect(graphs[0].dispose).toHaveBeenCalledTimes(1);
    expect(graphs[1].dispose).not.toHaveBeenCalled();
    expect(secondWithCheckout.peekGraph()).not.toBeNull();
    await secondWithCheckout.dispose();
    expect(graphs[1].dispose).toHaveBeenCalledTimes(1);
  });
});

describe("investigation context graph", () => {
  function makeContext(withCheckout = true) {
    return createInvestigationContext({
      provider: makeProvider(),
      headSha: "abc123",
      sourceBranch: "feat",
      checkout: withCheckout ? checkout : null,
    });
  }

  it("never starts indexing from peekGraph", () => {
    const ctx = makeContext();

    expect(ctx.peekGraph()).toBeNull();
    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
  });

  it("indexes once for concurrent acquirers and only peeks a ready graph", async () => {
    const pending = deferred<CodeGraphIndex | null>();
    prepareCodeGraphMock.mockReturnValueOnce(pending.promise);
    const ctx = makeContext();

    const a = ctx.acquireGraph();
    const b = ctx.acquireGraph();
    expect(prepareCodeGraphMock).toHaveBeenCalledTimes(1);
    expect(ctx.peekGraph()).toBeNull();

    pending.resolve(makeGraph());
    const [ga, gb] = await Promise.all([a, b]);
    expect(ga).not.toBeNull();
    expect(gb).toBe(ga);
    expect(ctx.peekGraph()).toBe(ga);
  });

  it("memoizes a null index without retrying", async () => {
    prepareCodeGraphMock.mockResolvedValue(null);
    const ctx = makeContext();

    await expect(ctx.acquireGraph()).resolves.toBeNull();
    await expect(ctx.acquireGraph()).resolves.toBeNull();
    expect(prepareCodeGraphMock).toHaveBeenCalledTimes(1);
    expect(ctx.peekGraph()).toBeNull();
    await expect(ctx.dispose()).resolves.toBeUndefined();
  });

  it("treats a failed acquisition as no index, once", async () => {
    prepareCodeGraphMock.mockRejectedValue(new Error("worktree add failed"));
    const ctx = makeContext();

    await expect(ctx.acquireGraph()).resolves.toBeNull();
    await expect(ctx.acquireGraph()).resolves.toBeNull();
    expect(prepareCodeGraphMock).toHaveBeenCalledTimes(1);
    await expect(ctx.dispose()).resolves.toBeUndefined();
  });

  it("does not index without a checkout", async () => {
    const ctx = makeContext(false);

    await expect(ctx.acquireGraph()).resolves.toBeNull();
    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
  });

  it("waits for two outstanding queries before releasing the index", async () => {
    const graph = makeGraph();
    const explore = deferred<string | null>();
    const node = deferred<string | null>();
    graph.explore.mockReturnValueOnce(explore.promise);
    graph.node.mockReturnValueOnce(node.promise);
    prepareCodeGraphMock.mockResolvedValueOnce(graph);
    const ctx = makeContext();
    const borrowed = (await ctx.acquireGraph())!;

    const q1 = borrowed.explore("flow");
    const q2 = borrowed.node("Foo");
    const disposed = ctx.dispose();
    await Promise.resolve();

    // refused during shutdown without touching the index
    await expect(borrowed.explore("late")).resolves.toBeNull();
    expect(graph.explore).toHaveBeenCalledTimes(1);
    expect(ctx.peekGraph()).toBeNull();

    explore.resolve("a");
    await q1;
    await new Promise((r) => setTimeout(r, 0));
    expect(graph.dispose).not.toHaveBeenCalled();

    node.reject(new Error("query killed by the pass timeout"));
    await expect(q2).rejects.toThrow("query killed");
    await disposed;
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });

  it("waits for a pending acquisition before disposing what it produced", async () => {
    const graph = makeGraph();
    const pending = deferred<CodeGraphIndex | null>();
    prepareCodeGraphMock.mockReturnValueOnce(pending.promise);
    const ctx = makeContext();

    const acquired = ctx.acquireGraph();
    const disposed = ctx.dispose();
    await new Promise((r) => setTimeout(r, 0));
    expect(graph.dispose).not.toHaveBeenCalled();

    pending.resolve(graph);
    await disposed;
    await acquired;
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });

  it("disposes exactly once however often dispose is called, and borrowers cannot close it", async () => {
    const graph = makeGraph();
    prepareCodeGraphMock.mockResolvedValueOnce(graph);
    const ctx = makeContext();
    const borrowed = (await ctx.acquireGraph())!;

    await borrowed.dispose();
    expect(graph.dispose).not.toHaveBeenCalled();

    const first = ctx.dispose();
    expect(ctx.dispose()).toBe(first);
    await Promise.all([first, ctx.dispose()]);
    expect(graph.dispose).toHaveBeenCalledTimes(1);
  });

  it("refuses to start indexing after dispose", async () => {
    const ctx = makeContext();
    await ctx.dispose();

    await expect(ctx.acquireGraph()).resolves.toBeNull();
    expect(prepareCodeGraphMock).not.toHaveBeenCalled();
  });
});
