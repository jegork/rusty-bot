import {
  APICallError,
  RetryError,
  UnsupportedFunctionalityError,
  type Tool,
  type ToolExecutionOptions,
  type ToolSet,
} from "ai";
import type { SearchScope } from "../agent/tool-cache.js";
import { wrapUntrusted } from "../agent/untrusted.js";
import { runGit } from "../repo/checkout.js";
import type { RepoCheckout } from "../repo/checkout.js";
import type { GitHistory } from "../repo/history.js";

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
  searchCode(): Tool;
  getFileContext(): Tool | null;
  exploreCode(): Tool | null;
  findSymbol(): Tool | null;
  gitHistory(): Tool | null;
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

/** subjects of up to ten non-merge PR commits, newest first; null when history cannot say */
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
        s.length > MAX_COMMIT_SUBJECT_CHARS ? s.slice(0, MAX_COMMIT_SUBJECT_CHARS) + "…" : s,
      );
  } catch {
    return null;
  }
}

/** the applicable tools only; reads need a pinned source, the graph must already exist */
export function selectDescriptionTools(
  factories: DescriptionToolFactories | undefined,
): Record<string, Tool> {
  if (!factories) return {};
  const tools: Record<string, Tool> = { searchCode: factories.searchCode() };
  const optional: [string, Tool | null][] = [
    ["gitHistory", factories.gitHistory()],
    ...(factories.pinned
      ? ([
          ["getFileContext", factories.getFileContext()],
          ["exploreCode", factories.exploreCode()],
          ["findSymbol", factories.findSymbol()],
        ] as [string, Tool | null][])
      : []),
  ];
  for (const [name, t] of optional) if (t) tools[name] = t;
  return tools;
}

export interface DescriptionToolStats {
  /** calls that ran, including repeats served from the shared cache */
  executed: number;
  /** calls refused without any read because a cap was already reached */
  rejected: number;
  failed: number;
  /** characters handed back to the model, capped at MAX_DESCRIPTION_TOOL_CHARS */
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
 * caps the writer's tools as one budget: calls are counted before anything is awaited, a
 * call over the cap is refused without touching its tool, at most three run at once, and
 * the characters returned across all calls never exceed the shared limit.
 */
export function limitDescriptionTools(tools: Record<string, Tool>): {
  tools: ToolSet;
  stats: DescriptionToolStats;
} {
  const stats: DescriptionToolStats = {
    executed: 0,
    rejected: 0,
    failed: 0,
    returnedChars: 0,
    byTool: {},
  };
  let active = 0;
  const waiting: (() => void)[] = [];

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
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  const limited: ToolSet = {};
  for (const [name, original] of Object.entries(tools)) {
    const execute = original.execute;
    if (!execute) continue;
    limited[name] = {
      description: original.description,
      inputSchema: original.inputSchema,
      execute: async (input: unknown, options: ToolExecutionOptions): Promise<string> => {
        if (
          stats.executed >= MAX_DESCRIPTION_TOOL_CALLS ||
          stats.returnedChars >= MAX_DESCRIPTION_TOOL_CHARS
        ) {
          stats.rejected++;
          return BUDGET_SPENT;
        }
        stats.executed++;
        stats.byTool[name] = (stats.byTool[name] ?? 0) + 1;
        await acquire(options.abortSignal);
        try {
          const output: unknown = await untilAborted(
            Promise.resolve(execute(input as never, options)),
            options.abortSignal,
          );
          const text = JSON.stringify(output ?? null);
          const room = Math.max(0, MAX_DESCRIPTION_TOOL_CHARS - stats.returnedChars);
          const delivered = text.length <= room ? text : text.slice(0, room) + OUTPUT_CUT;
          stats.returnedChars += Math.min(text.length, room);
          return wrapUntrusted("tool-output", delivered);
        } catch (err) {
          if (options.abortSignal?.aborted) throw err;
          stats.failed++;
          return LOOKUP_FAILED;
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
  return false;
}
