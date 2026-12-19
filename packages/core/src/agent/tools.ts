import { tool } from "ai";
import { z } from "zod";
import type { CodeGraphIndex } from "../repo/codegraph.js";
import { HISTORY_COMMIT_LIMIT, type GitHistory } from "../repo/history.js";
import { parseSkillFile, type SkillIndex } from "../skills.js";
import type { GitProvider } from "../types.js";
import type { CodeSearch, ToolCache } from "./tool-cache.js";
import { SearchUnavailableError } from "./search-errors.js";

export const MAX_SEARCH_RESULTS = 5;
export const MAX_SEARCH_FRAGMENT_CHARS = 300;

export function capSearchResults(input: {
  results: { file: string; line: number; content: string }[];
  count: number;
}) {
  const results = input.results.slice(0, MAX_SEARCH_RESULTS).map((r) => ({
    ...r,
    content:
      r.content.length > MAX_SEARCH_FRAGMENT_CHARS
        ? r.content.slice(0, MAX_SEARCH_FRAGMENT_CHARS) + "…"
        : r.content,
  }));
  return { results, totalMatches: input.count, shown: results.length };
}

const APPROXIMATE_CHECKOUT_NOTE =
  " The checkout is the merge of this PR into its target branch, so line numbers in files " +
  "the target branch also changed may be offset.";

function approximateNote(cache: Pick<ToolCache, "scope" | "approximate">): string {
  return cache.scope === "pr-head" && cache.approximate ? APPROXIMATE_CHECKOUT_NOTE : "";
}

export function createSearchCodeTool(cache: CodeSearch) {
  const source =
    cache.scope === "pr-head"
      ? "Results come from this PR's head commit, so code added or renamed in this PR is included."
      : "Results come from the repository's default branch, so symbols added or renamed in this PR will not be found.";
  return tool({
    description:
      "Search the codebase for references to a symbol, function name, import, or string. " +
      "Use this to verify whether removed or renamed exports are still used elsewhere " +
      `before reporting them as issues. Returns up to ${MAX_SEARCH_RESULTS} matches with ` +
      `snippets truncated to ${MAX_SEARCH_FRAGMENT_CHARS} characters; if totalMatches ` +
      `exceeds shown, narrow the query to see more. ${source}` +
      approximateNote(cache) +
      " If the output has unavailable: true the search did not run; that is not evidence of absence.",
    inputSchema: z.object({
      query: z.string().describe("symbol name, function name, or search term to find usages of"),
    }),
    outputSchema: z.object({
      results: z.array(
        z.object({
          file: z.string(),
          line: z.number(),
          content: z.string(),
        }),
      ),
      totalMatches: z.number(),
      shown: z.number(),
      unavailable: z.boolean().optional(),
      note: z.string().optional(),
    }),
    execute: async ({ query }) => {
      try {
        return capSearchResults(await cache.searchCode(query));
      } catch (err) {
        if (!(err instanceof SearchUnavailableError)) throw err;
        return {
          results: [],
          totalMatches: 0,
          shown: 0,
          unavailable: true,
          note:
            `code search is unavailable right now (${err.reason}). This is NOT evidence that ` +
            "the symbol is unused — do not retry, and do not report unused/missing-reference " +
            "findings that depend on it.",
        };
      }
    },
  });
}

export const MAX_FILE_CONTEXT_CHARS = 12_000;

export function capFileContent(input: { content: string | null }) {
  if (input.content === null) {
    return { content: null, truncated: false, totalChars: 0 };
  }
  const totalChars = input.content.length;
  if (totalChars <= MAX_FILE_CONTEXT_CHARS) {
    return { content: input.content, truncated: false, totalChars };
  }
  const remaining = totalChars - MAX_FILE_CONTEXT_CHARS;
  return {
    content:
      input.content.slice(0, MAX_FILE_CONTEXT_CHARS) +
      `\n... [file truncated, ${remaining} more characters]`,
    truncated: true,
    totalChars,
  };
}

export function createGetFileContextTool(
  cache: Pick<ToolCache, "scope" | "approximate" | "getFileContent">,
) {
  const source = cache.scope === "pr-head" ? "the PR head" : "the PR's source branch";
  return tool({
    description:
      `Fetch the content of a file from ${source}. ` +
      "Use this when you need to see more context around a change than what the diff " +
      `provides. Returns up to ${MAX_FILE_CONTEXT_CHARS} characters; if truncated is ` +
      "true, narrow your investigation to a more specific path or accept the partial view." +
      approximateNote(cache),
    inputSchema: z.object({
      path: z.string().describe("file path relative to repo root"),
    }),
    outputSchema: z.object({
      content: z.string().nullable(),
      truncated: z.boolean(),
      totalChars: z.number(),
    }),
    execute: async ({ path }) => capFileContent(await cache.getFileContent(path)),
  });
}

const CODE_GRAPH_EMPTY_NOTE =
  " content is null when CodeGraph found nothing; fall back to searchCode, and do not treat it as evidence that the code does not exist.";

const codeGraphOutputSchema = z.object({ content: z.string().nullable() });

export function createExploreCodeTool(cache: ToolCache, graph: CodeGraphIndex) {
  return tool({
    description:
      "Show the source of the symbols most relevant to a query and how they call each other, " +
      "from this PR's head commit. Use it to understand an area or check what depends on a " +
      "changed symbol before reporting an impact finding. Matches symbol and file names " +
      `lexically, so query with code terms. Returns up to ${MAX_FILE_CONTEXT_CHARS} characters;` +
      CODE_GRAPH_EMPTY_NOTE,
    inputSchema: z.object({
      query: z.string().describe("symbol names, file names, or code terms for the area to explore"),
    }),
    outputSchema: codeGraphOutputSchema,
    execute: async ({ query }) => cache.exploreCode(graph, query),
  });
}

export function createFindSymbolTool(cache: ToolCache, graph: CodeGraphIndex) {
  return tool({
    description:
      "Show one symbol's source with its callers and callees, from this PR's head commit. " +
      "Use it to check whether a changed function's callers handle the new behaviour. " +
      `Returns up to ${MAX_FILE_CONTEXT_CHARS} characters;` +
      CODE_GRAPH_EMPTY_NOTE,
    inputSchema: z.object({
      name: z.string().describe("exact name of a function, class, method, type, or variable"),
    }),
    outputSchema: codeGraphOutputSchema,
    execute: async ({ name }) => cache.findSymbol(graph, name),
  });
}

function invalidSkillFile(file: string): string | null {
  if (file === "") return "file must not be empty";
  if (file.includes("\\")) return "file must use forward slashes";
  if (file.startsWith("/") || /^[A-Za-z]:/.test(file)) return "file must be relative";
  if (file.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return "file must be a normalised path inside the skill folder";
  }
  return null;
}

function skillError(error: string) {
  return { content: null, truncated: false, totalChars: 0, error };
}

export function createLoadSkillTool(cache: ToolCache, provider: GitProvider, index: SkillIndex) {
  return tool({
    description:
      "Load a repository review skill by name. The list of available skills and when to use " +
      "each is in your instructions. Load a skill before judging code in the area it covers. " +
      "Without file, returns the skill's instructions; with file, returns that file from the " +
      `skill's folder when the instructions refer to one. Returns up to ${MAX_FILE_CONTEXT_CHARS} characters.`,
    inputSchema: z.object({
      name: z.string().describe("skill name exactly as listed"),
      file: z
        .string()
        .optional()
        .describe("relative path of a file inside the skill's folder, e.g. examples/good.sql"),
    }),
    outputSchema: z.object({
      content: z.string().nullable(),
      truncated: z.boolean(),
      totalChars: z.number(),
      error: z.string().optional(),
    }),
    execute: async ({ name, file }) => {
      // the name is only ever an index key; paths come from discovery
      const skill = index.skills.find((s) => s.name === name);
      if (!skill) {
        return skillError(
          `unknown skill "${name}"; valid names: ${index.skills.map((s) => s.name).join(", ")}`,
        );
      }
      if (file !== undefined) {
        const invalid = invalidSkillFile(file);
        if (invalid) return skillError(invalid);
      }
      const path = `${skill.dir}/${file ?? "SKILL.md"}`;
      // the target branch, never the checkout: a PR must not rewrite the rules that review it
      const content = await cache.loadSkillFile(path, () =>
        provider.getFileContent(path, index.ref),
      );
      if (content !== null && file === undefined) {
        const parsed = parseSkillFile(content);
        return capFileContent({ content: "error" in parsed ? content : parsed.body });
      }
      return capFileContent({ content });
    },
  });
}

const HISTORY_INCOMPLETE_NOTE =
  "more commits matched than are listed; this list is incomplete, so a commit missing from it " +
  "is not evidence that no such commit exists";

/**
 * `pathLookups: false` offers content search only, for a caller that must filter every changed
 * path: a path-scoped log diffs only the paths in scope, so a rename's other side is not seen
 */
export function createGitHistoryTool(
  history: Pick<GitHistory, "targetBranch" | "log">,
  options: { pathLookups?: boolean } = {},
) {
  const pathLookups = options.pathLookups ?? true;
  const query = z.string().optional().describe("exact string whose addition or removal to find");
  const usage = pathLookups
    ? "Give path to list the commits that touched a file or directory, query to find the " +
      "commits that added or removed an exact string (a migration revision id, a function or " +
      `table name), or both. Returns up to ${HISTORY_COMMIT_LIMIT} commits, newest first, each ` +
      "with the files it changed under path, or all of them without one "
    : "Give query to find the commits that added or removed an exact string (a migration " +
      "revision id, a function or table name). " +
      `Returns up to ${HISTORY_COMMIT_LIMIT} commits, newest first, each with the files it changed `;
  return tool({
    description:
      `Search the commit history of the target branch (${history.targetBranch}), including ` +
      "commits that were later reverted and the reverts themselves. " +
      usage +
      "(A added, M modified, D deleted, R renamed). Use it to check whether something " +
      "this PR adds already existed, was removed, or was reverted. It does not see this PR's commits.",
    inputSchema: pathLookups
      ? z.object({
          path: z.string().optional().describe("file or directory path relative to the repo root"),
          query,
        })
      : z.object({ query }),
    outputSchema: z.object({
      commits: z.array(
        z.object({
          sha: z.string(),
          date: z.string(),
          subject: z.string(),
          files: z.array(z.string()),
          moreFiles: z.number(),
        }),
      ),
      truncated: z.boolean(),
      note: z.string().optional(),
      error: z.string().optional(),
    }),
    execute: async (input: { path?: string; query?: string }) => {
      const cleanPath = pathLookups ? input.path?.trim() || undefined : undefined;
      const cleanQuery = input.query?.trim() || undefined;
      if (!cleanPath && !cleanQuery) {
        return {
          commits: [],
          truncated: false,
          error: pathLookups ? "give path, query, or both" : "give query",
        };
      }
      try {
        const result = await history.log({ path: cleanPath, query: cleanQuery });
        return result.truncated ? { ...result, note: HISTORY_INCOMPLETE_NOTE } : result;
      } catch {
        return {
          commits: [],
          truncated: false,
          error: "the history lookup failed; this is not evidence that nothing matched",
        };
      }
    },
  });
}
