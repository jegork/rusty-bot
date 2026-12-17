import { logger } from "../logger.js";
import type { RepoCheckout } from "../repo/checkout.js";
import { prepareCodeGraph, type CodeGraphIndex } from "../repo/codegraph.js";
import type { GitHistory } from "../repo/history.js";
import type { GitProvider, GitRefKind } from "../types.js";
import { createToolCache } from "./review.js";
import type { ToolCache } from "./tool-cache.js";

const log = logger.child({ module: "investigation-context" });

export interface InvestigationContextInput {
  provider: GitProvider;
  /** the PR head commit; file reads pin to it when present */
  headSha?: string;
  /** branch read when the head sha is unknown; such reads can drift, so they count as approximate */
  sourceBranch: string;
  checkout?: RepoCheckout | null;
  gitHistory?: GitHistory | null;
}

/**
 * the revision-scoped resources of one review run, shared by the review and the
 * optional writer. borrowers read through it and never close anything; only the
 * run that created it calls dispose, after every borrower has settled. members are
 * closures, so they can be handed out detached.
 */
export interface InvestigationContext {
  readonly toolCache: ToolCache;
  readonly checkout: RepoCheckout | undefined;
  readonly gitHistory: GitHistory | undefined;
  readonly sourceRef: string;
  /** "commit" when sourceRef is the pinned head sha, undefined for the branch fallback */
  readonly sourceRefKind: GitRefKind | undefined;
  /** builds the CodeGraph index on first call; later calls share that outcome, null included */
  readonly acquireGraph: () => Promise<CodeGraphIndex | null>;
  /** the index if it is already built; never starts or waits for indexing */
  readonly peekGraph: () => CodeGraphIndex | null;
  /** waits for indexing and in-flight graph queries, then releases the index once */
  readonly dispose: () => Promise<void>;
}

export function createInvestigationContext(input: InvestigationContextInput): InvestigationContext {
  const checkout = input.checkout ?? undefined;
  const gitHistory = input.gitHistory ?? undefined;
  const sourceRef = input.headSha ?? input.sourceBranch;
  const sourceRefKind: GitRefKind | undefined = input.headSha ? "commit" : undefined;
  const toolCache = createToolCache({
    provider: input.provider,
    checkout,
    sourceRef,
    sourceRefKind,
  });
  // unreachable: a provider is required, so createToolCache always has a source
  if (!toolCache) throw new Error("investigation context needs a code source");

  let acquisition: Promise<CodeGraphIndex | null> | undefined;
  let owned: CodeGraphIndex | null = null;
  let borrowed: CodeGraphIndex | null = null;
  let closing = false;
  let disposal: Promise<void> | undefined;
  const queries = new Set<Promise<string | null>>();

  const track = (run: () => Promise<string | null>): Promise<string | null> => {
    // a query started during shutdown could outlive the index it reads
    if (closing) return Promise.resolve(null);
    const query = run();
    queries.add(query);
    const forget = () => queries.delete(query);
    query.then(forget, forget);
    return query;
  };

  const lend = (graph: CodeGraphIndex): CodeGraphIndex => ({
    dir: graph.dir,
    explore: (q) => track(() => graph.explore(q)),
    node: (symbol) => track(() => graph.node(symbol)),
    // borrowers must not release the shared index; the owner does in dispose()
    dispose: () => Promise.resolve(),
  });

  const acquireGraph = (): Promise<CodeGraphIndex | null> => {
    if (acquisition) return acquisition;
    if (closing || !checkout) return Promise.resolve(null);
    acquisition = prepareCodeGraph(checkout).then(
      (graph) => {
        owned = graph;
        borrowed = graph ? lend(graph) : null;
        return borrowed;
      },
      (err: unknown) => {
        log.warn({ err }, "codegraph acquisition failed, continuing without the index");
        return null;
      },
    );
    return acquisition;
  };

  const dispose = (): Promise<void> =>
    (disposal ??= (async () => {
      closing = true;
      await acquisition;
      while (queries.size > 0) await Promise.allSettled([...queries]);
      await owned?.dispose();
    })());

  return {
    toolCache,
    checkout,
    gitHistory,
    sourceRef,
    sourceRefKind,
    acquireGraph,
    peekGraph: () => (closing ? null : borrowed),
    dispose,
  };
}
