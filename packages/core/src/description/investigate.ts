import {
  APICallError,
  RetryError,
  UnsupportedFunctionalityError,
  type Tool,
  type ToolExecutionOptions,
  type ToolSet,
} from "ai";
import { OllamaError } from "ai-sdk-ollama";
import { posix } from "node:path";
import type { InvestigationContext } from "../agent/investigation-context.js";
import type { CodeSearch, SearchScope, ToolCache } from "../agent/tool-cache.js";
import {
  createGetFileContextTool,
  createGitHistoryTool,
  createSearchCodeTool,
} from "../agent/tools.js";
import { wrapUntrusted } from "../agent/untrusted.js";
import { createIgnoreMatcher } from "../diff/filter.js";
import { runGit } from "../repo/checkout.js";
import type { RepoCheckout } from "../repo/checkout.js";
import type { GitHistory } from "../repo/history.js";
import type { EmittedHunk } from "../diff/compress.js";
import type { FilePatch } from "../types.js";

export const MAX_DESCRIPTION_TOOL_CALLS = 12;
export const MAX_CONCURRENT_DESCRIPTION_TOOLS = 3;
export const MAX_DESCRIPTION_TOOL_CHARS = 48_000;

export const MAX_COMMIT_SUBJECTS = 10;
export const MAX_COMMIT_SUBJECT_CHARS = 200;
const COMMIT_LOG_TIMEOUT_MS = 2_000;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * the tools the writer may use, each built on demand from resources the run owns.
 * the writer never sees the owner, the provider, the checkout or the graph handle.
 */
export interface DescriptionToolFactories {
  /** where searchCode looks; "remote" is the default branch, not the PR head */
  readonly searchScope: SearchScope;
  /** true only when file reads come from the PR head commit itself */
  readonly pinned: boolean;
  /** null when there is no search that reflects this PR, e.g. on an approximate checkout */
  searchCode(): Tool | null;
  getFileContext(): Tool | null;
  gitHistory(): Tool | null;
}

// a name the evidence could misread: line terminators split or forge prompt lines, and U+FFFD is
// what undecodable bytes become, so it cannot tell two different names apart
const AMBIGUOUS_NAME = /[\n\r\v\f\u0085\u2028\u2029\uFFFD]/;

// no empty or dot segments, never above the repository root; "" names the root itself
function foldSegments(path: string): string {
  return posix.normalize(`/${path}`).replace(/^\/+|\/+$/g, "");
}

/**
 * the path a lookup names with its aliases folded: forward slashes, no empty or dot segments, and
 * never above the repository root. "" names the root itself. used to spot aliases, never to pick
 * what is read: a read takes the exact name or nothing
 */
export function normalizeLookupPath(path: string): string {
  return foldSegments(path.replace(/\\/g, "/"));
}

/**
 * the writer's one decision on a path, for the initial inventory and every tool alike: hidden
 * when the exact name or its folded alias matches the review's ignore rules, case ignored so a
 * differently cased alias on a case-insensitive filesystem is hidden too, when it names the root,
 * or when the name itself is ambiguous
 */
export function descriptionPathGuard(ignorePatterns: string[]): (path: string) => boolean {
  const isIgnored = createIgnoreMatcher(ignorePatterns, { nocase: true });
  return (path) => {
    if (AMBIGUOUS_NAME.test(path)) return true;
    const folded = normalizeLookupPath(path);
    return folded === "" || isIgnored(path) || isIgnored(folded);
  };
}

function guardSearch(search: CodeSearch, isIgnored: (path: string) => boolean): CodeSearch {
  return {
    scope: search.scope,
    approximate: search.approximate,
    // counts are taken after the filter so they say nothing about ignored files either
    searchCode: async (query) => {
      const { results } = await search.searchCode(query);
      const kept = results.filter((r) => !isIgnored(r.file));
      return { results: kept, count: kept.length };
    },
  };
}

// only an exact, already-canonical name is read; an alias such as `./a`, `a//b` or `../a` is
// refused rather than resolved, so a lookup can never land on a file other than the one it named.
// a backslash is an ordinary character in a git name, so `a\b` is read as itself
function guardReads(
  cache: ToolCache,
  isIgnored: (path: string) => boolean,
): Pick<ToolCache, "scope" | "approximate" | "getFileContent"> {
  return {
    scope: cache.scope,
    approximate: cache.approximate,
    getFileContent: (path) =>
      isIgnored(path) || foldSegments(path) !== path
        ? Promise.resolve({ content: null })
        : cache.getBlobContent(path),
  };
}

// query lookups only: a path-scoped log diffs just the paths in scope, so a rename from an ignored
// file shows up as a plain addition that no filter could recognise
function guardHistory(
  history: GitHistory,
  isIgnored: (path: string) => boolean,
): Pick<GitHistory, "targetBranch" | "log"> {
  return {
    targetBranch: history.targetBranch,
    log: (input) => history.log({ query: input.query }, isIgnored),
  };
}

/**
 * the writer's tools over the run's shared resources, holding to the review's ignore rules:
 * ignored or ambiguous paths are never read, such search hits and history files never returned,
 * history is searched by content only, and the graph tools are never offered: their answers are
 * opaque text that cannot be checked for ignored or ambiguous names, with or without patterns.
 * file reads are offered only from a source that returns exact blobs; a hosted read may resolve
 * a link to another, possibly ignored, file, so it is withheld.
 * hosted search shares the review's quota, so it answers from the cache until the review is
 * done; an approximate checkout is the merge commit, not the PR head, so it is not searched
 */
export function createDescriptionToolFactories(
  investigation: Pick<InvestigationContext, "toolCache" | "gitHistory">,
  options: { requiredReviewDone: () => boolean; ignorePatterns: string[] },
): DescriptionToolFactories {
  const { toolCache, gitHistory } = investigation;
  const isIgnored = descriptionPathGuard(options.ignorePatterns);
  const pinned = !toolCache.approximate;
  const search: CodeSearch | null =
    toolCache.scope === "remote"
      ? toolCache.cacheOnlyHostedSearch(options.requiredReviewDone)
      : toolCache.approximate
        ? null
        : toolCache;
  return {
    searchScope: toolCache.scope,
    pinned,
    searchCode: () => (search ? createSearchCodeTool(guardSearch(search, isIgnored)) : null),
    getFileContext: () =>
      pinned && toolCache.exactBlobs
        ? createGetFileContextTool(guardReads(toolCache, isIgnored))
        : null,
    gitHistory: () =>
      gitHistory
        ? createGitHistoryTool(guardHistory(gitHistory, isIgnored), { pathLookups: false })
        : null,
  };
}

/** validated input for the one fixed `git log` over this PR's own commits */
export interface DescriptionCommitRange {
  readonly repoPath: string;
  readonly targetSha: string;
  readonly headSha: string;
}

/**
 * only an exact checkout with full history can answer "which commits does this PR add";
 * anything else gets no commit list rather than the target branch's history.
 */
export function describeCommitRange(input: {
  checkout: Pick<RepoCheckout, "approximate"> | undefined;
  gitHistory: Pick<GitHistory, "repoPath" | "ref"> | undefined;
  headSha: string | undefined;
}): DescriptionCommitRange | undefined {
  const { checkout, gitHistory, headSha } = input;
  if (!checkout || checkout.approximate || !gitHistory || !headSha) return undefined;
  if (!FULL_SHA.test(gitHistory.ref) || !FULL_SHA.test(headSha)) return undefined;
  return { repoPath: gitHistory.repoPath, targetSha: gitHistory.ref, headSha };
}

/**
 * subjects of up to ten non-merge commits reachable from the head but not the local target ref,
 * newest first; null when history cannot say. the local ref can lag, so this is not proof of
 * which commits belong to the PR.
 */
export async function readPrCommitSubjects(
  range: DescriptionCommitRange,
): Promise<string[] | null> {
  if (!FULL_SHA.test(range.targetSha) || !FULL_SHA.test(range.headSha)) return null;
  try {
    const out = await runGit(
      range.repoPath,
      [
        "log",
        "--no-merges",
        `-${MAX_COMMIT_SUBJECTS}`,
        "--format=%s",
        `${range.targetSha}..${range.headSha}`,
        "--",
      ],
      { timeoutMs: COMMIT_LOG_TIMEOUT_MS },
    );
    return out
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(0, MAX_COMMIT_SUBJECTS)
      .map((s) =>
        s.length > MAX_COMMIT_SUBJECT_CHARS ? s.slice(0, MAX_COMMIT_SUBJECT_CHARS - 1) + "…" : s,
      );
  } catch {
    return null;
  }
}

/**
 * the applicable tools only; reads need a pinned source. only the named slots are read, so a graph
 * lookup, whose opaque answer cannot be checked for withheld names, never reaches the writer
 */
export function selectDescriptionTools(
  factories: DescriptionToolFactories | undefined,
): Record<string, Tool> {
  if (!factories) return {};
  const tools: Record<string, Tool> = {};
  const optional: [string, Tool | null][] = [
    ["searchCode", factories.searchCode()],
    ["gitHistory", factories.gitHistory()],
    ...(factories.pinned
      ? ([["getFileContext", factories.getFileContext()]] as [string, Tool | null][])
      : []),
  ];
  for (const [name, t] of optional) if (t) tools[name] = t;
  return tools;
}

export interface DescriptionToolStats {
  /** calls let in under the call cap, counted before anything is awaited */
  admitted: number;
  /** calls whose tool actually ran, repeats served from the shared cache included */
  started: number;
  /** calls answered without running their tool because a cap was already reached */
  rejected: number;
  failed: number;
  aborted: number;
  /** length of every string handed back to the model, wrappers and notices included */
  returnedChars: number;
  byTool: Record<string, number>;
}

const BUDGET_SPENT = JSON.stringify({
  error:
    "the investigation budget for this description is spent; answer from the evidence you already have",
});
const LOOKUP_FAILED = JSON.stringify({
  error: "the lookup failed; this is not evidence that nothing matched",
});
const OUTPUT_CUT = "\n… [investigation output budget reached]";
const WRAP_OVERHEAD = wrapUntrusted("tool-output", "").length;
// below this there is no room for even a cut-short wrapped answer
const MIN_USEFUL_ROOM = WRAP_OVERHEAD + OUTPUT_CUT.length + 1;

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException("aborted", "AbortError");
}

/** stops waiting on abort; the work itself keeps going for anyone else sharing it */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(abortError(signal));
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * caps the writer's tools as one budget. calls are admitted before anything is awaited and
 * surplus calls never run their tool; at most three run at once; and every string returned,
 * wrappers, notices, failures and refusals included, adds up to at most the shared limit.
 * a call that gets a slot only after the room is gone or its run was aborted does not run.
 */
export function limitDescriptionTools(
  tools: Record<string, Tool>,
  evidence?: DescriptionEvidenceMap,
  /** told of each result the model was handed whole, never of a cut, failed or refused one */
  onDelivered?: (output: unknown) => void,
): {
  tools: ToolSet;
  stats: DescriptionToolStats;
} {
  const stats: DescriptionToolStats = {
    admitted: 0,
    started: 0,
    rejected: 0,
    failed: 0,
    aborted: 0,
    returnedChars: 0,
    byTool: {},
  };
  let active = 0;
  const waiting: (() => void)[] = [];
  const room = () => MAX_DESCRIPTION_TOOL_CHARS - stats.returnedChars;

  // a plain notice goes back whole or not at all
  const emit = (text: string): string => {
    if (text.length > room()) return "";
    stats.returnedChars += text.length;
    return text;
  };
  // tool output is cut to fit inside a complete wrapper, or dropped when even that cannot fit
  // a result that found something is labelled with the evidence id it can cite
  const emitWrapped = (pointer: string | null, body: string, output: unknown): string => {
    const wrapped = wrapUntrusted("tool-output", body);
    // only an answer handed back whole can back a claim; a cut-off one stays unlabelled context
    if (evidence && pointer) {
      const labelled = `[${evidence.nextLookupId()}]\n${wrapped}`;
      if (labelled.length <= room()) {
        evidence.addLookup(pointer);
        onDelivered?.(output);
        return emit(labelled);
      }
    }
    if (wrapped.length <= room()) {
      onDelivered?.(output);
      return emit(wrapped);
    }
    const keep = room() - WRAP_OVERHEAD - OUTPUT_CUT.length;
    if (keep <= 0) return "";
    return emit(wrapUntrusted("tool-output", body.slice(0, keep) + OUTPUT_CUT));
  };

  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  const acquire = async (signal: AbortSignal | undefined): Promise<void> => {
    if (active < MAX_CONCURRENT_DESCRIPTION_TOOLS) {
      active++;
      return;
    }
    let grant!: () => void;
    const granted = new Promise<void>((resolve) => {
      grant = resolve;
    });
    waiting.push(grant);
    try {
      await untilAborted(granted, signal);
    } catch (err) {
      const i = waiting.indexOf(grant);
      if (i !== -1) waiting.splice(i, 1);
      // the slot was handed over just as the abort landed, so pass it on
      else release();
      throw err;
    }
  };

  const limited: ToolSet = {};
  for (const [name, original] of Object.entries(tools)) {
    const execute = original.execute;
    if (!execute) continue;
    limited[name] = {
      description: original.description,
      inputSchema: original.inputSchema,
      execute: async (input: unknown, options: ToolExecutionOptions): Promise<string> => {
        const signal = options.abortSignal;
        if (signal?.aborted) {
          stats.aborted++;
          throw abortError(signal);
        }
        if (stats.admitted >= MAX_DESCRIPTION_TOOL_CALLS || room() < MIN_USEFUL_ROOM) {
          stats.rejected++;
          return emit(BUDGET_SPENT);
        }
        stats.admitted++;
        stats.byTool[name] = (stats.byTool[name] ?? 0) + 1;
        try {
          await acquire(signal);
        } catch (err) {
          stats.aborted++;
          throw err;
        }
        try {
          if (signal?.aborted) {
            stats.aborted++;
            throw abortError(signal);
          }
          if (room() < MIN_USEFUL_ROOM) {
            stats.rejected++;
            return emit(BUDGET_SPENT);
          }
          stats.started++;
          let output: unknown;
          try {
            output = await untilAborted(
              new Promise((resolve) => resolve(execute(input as never, options))),
              signal,
            );
          } catch (err) {
            if (signal?.aborted) {
              stats.aborted++;
              throw err;
            }
            stats.failed++;
            return emit(LOOKUP_FAILED);
          }
          return emitWrapped(
            evidence ? lookupPointer(name, input, output) : null,
            JSON.stringify(output ?? null),
            output,
          );
        } finally {
          release();
        }
      },
    };
  }
  return { tools: limited, stats };
}

const UNSUPPORTED_TOOLS_TEXT =
  /(?:does not|doesn't|do not) support (?:tools|tool use|tool calling|function calling)|no endpoints found that support tool use|(?:tools|tool use|tool calling|function calling) (?:is|are) not supported/i;

// ollama's client rejects with a ResponseError carrying the http status; ai-sdk-ollama wraps it
function ollamaRejection(err: unknown): { status: number; text: string } | undefined {
  if (!OllamaError.isOllamaError(err)) return undefined;
  const cause: unknown = err.cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const { name, status_code, error } = cause as {
    name?: unknown;
    status_code?: unknown;
    error?: unknown;
  };
  if (name !== "ResponseError" || typeof status_code !== "number") return undefined;
  return { status: status_code, text: typeof error === "string" ? error : err.message };
}

/** true only for an explicit "this model cannot take tools" answer, never for other failures */
export function isUnsupportedToolError(err: unknown): boolean {
  const cause = RetryError.isInstance(err) ? err.lastError : err;
  if (UnsupportedFunctionalityError.isInstance(cause)) {
    return /tool|function/i.test(cause.functionality);
  }
  if (APICallError.isInstance(cause)) {
    const status = cause.statusCode ?? 0;
    if (status < 400 || status >= 500) return false;
    return UNSUPPORTED_TOOLS_TEXT.test(`${cause.message}\n${cause.responseBody ?? ""}`);
  }
  const ollama = ollamaRejection(cause);
  if (ollama) return ollama.status === 400 && UNSUPPORTED_TOOLS_TEXT.test(ollama.text);
  return false;
}

export type EvidenceKind = "hunk" | "test-hunk" | "ticket" | "lookup";

export interface EvidenceSource {
  kind: EvidenceKind;
  /** where a reviewer can look: a path and line range, a ticket id, or a lookup target */
  pointer: string;
}

// a pointer is shown to reviewers, so only plain repository paths make it through
const SAFE_PATH = /^[\w@+-][\w./@+-]{0,159}$/;
const FULL_OR_SHORT_SHA = /^[0-9a-f]{7,64}$/;

function hunkPointer(path: string, hunk: FilePatch["hunks"][number]): string {
  if (hunk.newLines > 0) {
    const end = hunk.newStart + hunk.newLines - 1;
    return end > hunk.newStart ? `${path}:${hunk.newStart}-${end}` : `${path}:${hunk.newStart}`;
  }
  return `${path}:${hunk.oldStart} (removed)`;
}

function safePath(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_PATH.test(value) && normalizeLookupPath(value) === value
    ? value
    : undefined;
}

function nonEmpty(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * where a lookup's answer came from, or null when it found nothing a claim could rest on: an
 * error, an unavailable or empty search, a missing file or an empty history. a search or history
 * with several hits is context only, since no one of them is the location a claim rests on. the
 * pointer is taken from the answer itself; free-text queries the model wrote are never shown
 */
export function lookupPointer(tool: string, input: unknown, output: unknown): string | null {
  if (typeof output !== "object" || output === null) return null;
  const o = output as Record<string, unknown>;
  if (o.error !== undefined || o.unavailable === true) return null;
  switch (tool) {
    case "searchCode": {
      const results = Array.isArray(o.results) ? (o.results as Record<string, unknown>[]) : [];
      // several hits are context: citing one of them would claim a location the model never chose
      if (results.length !== 1) return null;
      const file = safePath(results[0].file);
      if (!file) return "code search result";
      const line = results[0].line;
      return typeof line === "number" && Number.isInteger(line) && line > 0
        ? `${file}:${line}`
        : file;
    }
    case "getFileContext":
      if (!nonEmpty(o.content)) return null;
      // a read returns the exact path asked for or nothing, so a hit names a real file
      return safePath((input as { path?: unknown } | null)?.path) ?? "file read";
    case "gitHistory": {
      const commits = Array.isArray(o.commits) ? (o.commits as Record<string, unknown>[]) : [];
      if (commits.length !== 1) return null;
      const sha = commits[0].sha;
      return typeof sha === "string" && FULL_OR_SHORT_SHA.test(sha)
        ? `commit ${sha.slice(0, 12)}`
        : "history result";
    }
    default:
      return null;
  }
}

/**
 * the ids a writer may cite, each naming something this run actually put in front of it: a diff
 * hunk that made it into the prompt, a linked ticket that fit, or a lookup result it was handed.
 * claims are checked against this map after the answer is parsed, so an id the model invents,
 * or one carried over from an earlier description, supports nothing.
 */
export class DescriptionEvidenceMap {
  private readonly sources = new Map<string, EvidenceSource>();
  private hunks = 0;
  private tickets = 0;
  private lookups = 0;

  get(id: string): EvidenceSource | undefined {
    return this.sources.get(id);
  }

  get size(): number {
    return this.sources.size;
  }

  private readonly hunkIds = new WeakMap<FilePatch, Map<number, string>>();

  /**
   * the compressor's label for a hunk: one id per hunk however often it is compressed. an id
   * means nothing until addEmittedHunks confirms the hunk was actually shown
   */
  readonly hunkLabel = (patch: FilePatch, hunkIndex: number): string => {
    let ids = this.hunkIds.get(patch);
    if (!ids) {
      ids = new Map();
      this.hunkIds.set(patch, ids);
    }
    let id = ids.get(hunkIndex);
    if (!id) {
      id = `H${++this.hunks}`;
      ids.set(hunkIndex, id);
    }
    return id;
  };

  addEmittedHunks(emitted: EmittedHunk[], kind: "hunk" | "test-hunk"): void {
    for (const { patch, hunkIndex } of emitted) {
      this.sources.set(this.hunkLabel(patch, hunkIndex), {
        kind,
        pointer: hunkPointer(patch.path, patch.hunks[hunkIndex]),
      });
    }
  }

  addTicket(ticketId: string): string {
    const id = `T${++this.tickets}`;
    this.sources.set(id, { kind: "ticket", pointer: ticketId });
    return id;
  }

  /** the id the next lookup will get; nothing is recorded until addLookup */
  nextLookupId(): string {
    return `R${this.lookups + 1}`;
  }

  addLookup(pointer: string): string {
    const id = `R${++this.lookups}`;
    this.sources.set(id, { kind: "lookup", pointer });
    return id;
  }

  private readonly lookupHunks = new Set<string>();

  /** hunks a lookup handed back; one the prompt already showed stays citable without the lookup */
  addLookupHunks(shown: EmittedHunk[], kind: "hunk" | "test-hunk"): void {
    const added = shown.filter((h) => !this.sources.has(this.hunkLabel(h.patch, h.hunkIndex)));
    for (const h of added) this.lookupHunks.add(this.hunkLabel(h.patch, h.hunkIndex));
    this.addEmittedHunks(added, kind);
  }

  /** forgets every lookup: an answer from a request that never saw them cannot cite them */
  dropLookups(): void {
    for (const id of this.lookupHunks) this.sources.delete(id);
    this.lookupHunks.clear();
    for (const id of [...this.sources.keys()]) {
      if (id.startsWith("R")) this.sources.delete(id);
    }
  }
}
