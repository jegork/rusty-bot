import type { RepoCheckout } from "../repo/checkout.js";
import type { CodeGraphIndex } from "../repo/codegraph.js";
import type { CodeSearchResult, GitProvider, GitRefKind } from "../types.js";
import { SearchUnavailableError } from "./search-errors.js";

const DEFAULT_SEARCH_COOLDOWN_MS = 60_000;
// completed file and skill bodies one cache may retain, in UTF-16 code units (string.length)
const MAX_RETAINED_FILE_CHARS = 8 * 1024 * 1024;

// "pr-head" searches the PR's own code on disk; "remote" goes through the
// platform API, whose search only indexes the default branch.
export type SearchScope = "pr-head" | "remote";

export interface CodeSource {
  scope: SearchScope;
  /** true when a pr-head source is the merge commit rather than the PR head itself */
  approximate: boolean;
  searchCode(query: string): Promise<CodeSearchResult[]>;
  getFileContent(path: string): Promise<string | null>;
  /**
   * a regular file at exactly this path, or null; never a directory, a link or another name.
   * absent when the source cannot promise that, as a hosted contents API that resolves links
   */
  readBlob?(path: string): Promise<string | null>;
}

// file reads follow `ref`; search always hits the platform's default-branch index
export function providerCodeSource(
  provider: GitProvider,
  ref: string,
  refKind?: GitRefKind,
): CodeSource {
  const pinned = refKind === "commit";
  return {
    scope: "remote",
    // a branch can move mid-run, so only reads pinned to a commit are exact head evidence
    approximate: !pinned,
    searchCode: (query) => provider.searchCode(query),
    getFileContent: pinned
      ? (path) => provider.getFileContent(path, ref, "commit")
      : (path) => provider.getFileContent(path, ref),
  };
}

/**
 * whether files read through `cache` are this PR's code: a checkout, a remote read pinned to a
 * commit, or an explicit source ref. the implicit HEAD fallback stays search-only
 */
export function readsPrFiles(cache: ToolCache, sourceRef: string | undefined): boolean {
  return cache.scope === "pr-head" || !cache.approximate || Boolean(sourceRef);
}

/** the one capability the search tool needs; a ToolCache is one */
export interface CodeSearch {
  readonly scope: SearchScope;
  readonly approximate: boolean;
  searchCode(query: string): Promise<{
    results: { file: string; line: number; content: string }[];
    count: number;
  }>;
}

export function checkoutCodeSource(checkout: RepoCheckout): CodeSource {
  return {
    scope: "pr-head",
    approximate: checkout.approximate,
    searchCode: (query) => checkout.grep(query),
    getFileContent: (path) => checkout.readFile(path),
    readBlob: (path) => checkout.readBlob(path),
  };
}

export class ToolCache {
  private searchCache = new Map<
    string,
    Promise<{ results: { file: string; line: number; content: string }[]; count: number }>
  >();
  private fileCache = new Map<string, Promise<{ content: string | null }>>();
  private blobCache = new Map<string, Promise<{ content: string | null }>>();
  private exploreCache = new Map<string, Promise<{ content: string | null }>>();
  private symbolCache = new Map<string, Promise<{ content: string | null }>>();
  private skillCache = new Map<string, Promise<string | null>>();
  private searchUnavailableUntil = 0;
  private retainedFileChars = 0;

  readonly scope: SearchScope;
  readonly approximate: boolean;
  /** true when getBlobContent can answer: only a source that reads exact blobs */
  readonly exactBlobs: boolean;

  constructor(private source: CodeSource) {
    this.scope = source.scope;
    this.approximate = source.approximate;
    this.exactBlobs = source.readBlob !== undefined;
  }

  searchCode(query: string) {
    const remainingMs = this.searchUnavailableUntil - Date.now();
    if (remainingMs > 0) {
      return Promise.reject(new SearchUnavailableError("rate_limited", remainingMs));
    }
    const existing = this.searchCache.get(query);
    if (existing) return existing;
    const p = this.source
      .searchCode(query)
      .then((results) => ({ results, count: results.length }))
      .catch((err: unknown) => {
        // an unavailable search must not be replayed from the cache forever
        if (this.searchCache.get(query) === p) this.searchCache.delete(query);
        if (err instanceof SearchUnavailableError && err.reason === "rate_limited") {
          this.searchUnavailableUntil =
            Date.now() + (err.retryAfterMs ?? DEFAULT_SEARCH_COOLDOWN_MS);
        }
        throw err;
      });
    this.searchCache.set(query, p);
    return p;
  }

  getFileContent(path: string) {
    const existing = this.fileCache.get(path);
    if (existing) return existing;
    const p = shareRead(this.fileCache, path, () => this.source.getFileContent(path));
    p.then(
      ({ content }) => this.retainBody(this.fileCache, path, p, content),
      () => undefined,
    );
    return p;
  }

  /** a regular file at exactly `path`; null without an exact-blob source */
  getBlobContent(path: string) {
    const readBlob = this.source.readBlob?.bind(this.source);
    if (!readBlob) return Promise.resolve({ content: null });
    const existing = this.blobCache.get(path);
    if (existing) return existing;
    const p = shareRead(this.blobCache, path, () => readBlob(path));
    p.then(
      ({ content }) => this.retainBody(this.blobCache, path, p, content),
      () => undefined,
    );
    return p;
  }

  // every caller of the read still gets the whole body; only the cache lets go of it
  private retainBody<T>(
    cache: Map<string, Promise<T>>,
    key: string,
    p: Promise<T>,
    content: string | null,
  ) {
    if (cache.get(key) !== p) return;
    const size = content?.length ?? 0;
    if (this.retainedFileChars + size > MAX_RETAINED_FILE_CHARS) {
      cache.delete(key);
      return;
    }
    this.retainedFileChars += size;
  }

  exploreCode(graph: CodeGraphIndex, query: string) {
    return shareRead(this.exploreCache, query, () => graph.explore(query));
  }

  /** skill files come from the target branch, not this cache's source, so the caller supplies the read */
  loadSkillFile(path: string, read: () => Promise<string | null>) {
    const existing = this.skillCache.get(path);
    if (existing) return existing;
    const p = read();
    this.skillCache.set(path, p);
    p.then(
      (content) => this.retainBody(this.skillCache, path, p, content),
      () => undefined,
    );
    return p;
  }

  findSymbol(graph: CodeGraphIndex, name: string) {
    return shareRead(this.symbolCache, name, () => graph.node(name));
  }

  /** a search this cache already holds or has in flight; never starts one */
  peekSearch(query: string) {
    return this.searchCache.get(query);
  }

  /**
   * search only, answered from what this cache already holds until `live()` is true, so optional
   * work never spends the platform's search quota while required review still needs it. a miss
   * is reported as unavailable, not as no match. local searches are never held back
   */
  cacheOnlyHostedSearch(live: () => boolean): CodeSearch {
    return {
      scope: this.scope,
      approximate: this.approximate,
      searchCode: (query) =>
        this.scope !== "remote" || live()
          ? this.searchCode(query)
          : (this.peekSearch(query) ?? Promise.reject(new SearchUnavailableError("unavailable"))),
    };
  }
}

// one in-flight read per key, shared by every caller and never cancelled by any
// one of them; a resolved null is kept, a rejection is evicted so a retry can succeed
function shareRead(
  cache: Map<string, Promise<{ content: string | null }>>,
  key: string,
  read: () => Promise<string | null>,
): Promise<{ content: string | null }> {
  const existing = cache.get(key);
  if (existing) return existing;
  const p: Promise<{ content: string | null }> = read().then(
    (content) => ({ content }),
    (err: unknown) => {
      // a later caller may already have replaced this entry with a fresh read
      if (cache.get(key) === p) cache.delete(key);
      throw err;
    },
  );
  cache.set(key, p);
  return p;
}
