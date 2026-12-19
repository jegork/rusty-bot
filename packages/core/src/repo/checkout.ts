import { execFile } from "node:child_process";
import { logger } from "../logger.js";
import type { CodeSearchResult } from "../types.js";
import { gitEnv, type GitEnvOptions } from "./git-env.js";

const log = logger.child({ module: "repo-checkout" });

const SEARCH_RESULT_LIMIT = 50;
const MAX_BUFFER = 16 * 1024 * 1024;

export interface GitRunOptions extends GitEnvOptions {
  timeoutMs?: number;
}

export interface GitRunError extends Error {
  code?: number | string;
  stdout?: string;
  stderr?: string;
}

/**
 * what a failed git or codegraph run may log: exit status and node's error code only. the error
 * message, stderr and argv can carry paths, queries and repository content, so they never do.
 */
export function safeRunFailure(err: unknown): {
  exitCode?: number;
  errorCode?: string;
  signal?: string;
  killed?: boolean;
} {
  if (typeof err !== "object" || err === null) return {};
  const { code, signal, killed } = err as { code?: unknown; signal?: unknown; killed?: unknown };
  return {
    ...(typeof code === "number" && { exitCode: code }),
    ...(typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) && { errorCode: code }),
    ...(typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/.test(signal) && { signal }),
    ...(killed === true && { killed: true }),
  };
}

// callback form rather than promisify so a test spy on execFile still behaves
// like the real thing (promisify relies on execFile's custom symbol).
export function runGit(
  repoPath: string,
  args: string[],
  options: GitRunOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd: repoPath,
        env: gitEnv({}, { extraConfig: options.extraConfig }),
        maxBuffer: MAX_BUFFER,
        timeout: options.timeoutMs,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          const runError: GitRunError = Object.assign(err, { stdout, stderr });
          reject(runError);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

// read-only view of one commit tree. exposes grep and file reads only — no shell,
// no writes. every user-controlled value sits behind `-e` or `--`, or inside the
// `<tree>:<path>` object name, so it can never be parsed as an option.
export class RepoCheckout {
  readonly repoPath: string;
  readonly tree: string;
  readonly approximate: boolean;

  constructor(opts: { repoPath: string; tree: string; approximate: boolean }) {
    this.repoPath = opts.repoPath;
    this.tree = opts.tree;
    this.approximate = opts.approximate;
  }

  async grep(query: string): Promise<CodeSearchResult[]> {
    if (!query.trim()) return [];
    // -z ends each name with a NUL instead of quoting it, so names reach the caller exactly
    const args = [
      "grep",
      "--no-color",
      "-z",
      "-n",
      "-I",
      "--fixed-strings",
      "--max-count=5",
      "-e",
      query,
      this.tree,
      "--",
    ];
    try {
      return parseGrepLines(await runGit(this.repoPath, args), `${this.tree}:`);
    } catch (err) {
      const e = err as GitRunError;
      // exit 1 is "no matches", not a failure
      if (e.code === 1) return [];
      // a very common query can overflow the buffer; the head of it is still usable
      if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && e.stdout) {
        return parseGrepLines(e.stdout, `${this.tree}:`);
      }
      log.warn(safeRunFailure(e), "git grep failed, returning no results");
      return [];
    }
  }

  async readFile(path: string): Promise<string | null> {
    if (!path || path.startsWith("-") || path.includes("\0")) return null;
    try {
      return await runGit(this.repoPath, ["show", `${this.tree}:${path}`]);
    } catch (err) {
      const e = err as GitRunError;
      // 128 is git's "no such path in tree"
      if (e.code !== 128) {
        log.warn(safeRunFailure(e), "git show failed, treating file as missing");
      }
      return null;
    }
  }

  /**
   * a regular file's content at exactly `path`, or null. never a directory listing, a link's
   * target name or a nearby name: the one tree entry with this exact name must be a plain blob.
   * pathspecs are literal and follow `--`, so globs, `:(magic)` prefixes and a leading dash are
   * just characters in a name
   */
  async readBlob(path: string): Promise<string | null> {
    if (!path || path.includes("\0")) return null;
    try {
      const listing = await runGit(this.repoPath, [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        "--full-tree",
        this.tree,
        "--",
        path,
      ]);
      const oid = exactBlobEntry(listing, path);
      return oid ? await runGit(this.repoPath, ["cat-file", "blob", oid]) : null;
    } catch (err) {
      const e = err as GitRunError;
      if (e.code !== 128) {
        log.warn(safeRunFailure(e), "git ls-tree failed, treating file as missing");
      }
      return null;
    }
  }
}

const BLOB_MODES = new Set(["100644", "100755"]);
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

// `ls-tree -z` records are `<mode> SP <type> SP <oid> TAB <name> NUL`, the name unquoted
function exactBlobEntry(listing: string, path: string): string | null {
  for (const record of listing.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1 || record.slice(tab + 1) !== path) continue;
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    return BLOB_MODES.has(mode) && type === "blob" && OBJECT_ID.test(oid) ? oid : null;
  }
  return null;
}

// `git grep -z -n <tree>` records are `<tree>:<path> NUL <line> NUL <content> LF`. the path is
// raw and may hold any byte but NUL, a newline included, so records are read field by field
function parseGrepLines(stdout: string, prefix = ""): CodeSearchResult[] {
  const results: CodeSearchResult[] = [];
  let at = 0;
  while (at < stdout.length && results.length < SEARCH_RESULT_LIMIT) {
    const pathEnd = stdout.indexOf("\0", at);
    if (pathEnd === -1) break;
    const lineEnd = stdout.indexOf("\0", pathEnd + 1);
    if (lineEnd === -1) break;
    const contentEnd = stdout.indexOf("\n", lineEnd + 1);
    // a record cut short by the buffer limit is dropped, not guessed at
    if (contentEnd === -1) break;
    const raw = stdout.slice(at, pathEnd);
    const file = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const lineText = stdout.slice(pathEnd + 1, lineEnd);
    at = contentEnd + 1;
    if (!/^\d+$/.test(lineText)) continue;
    results.push({
      file,
      line: Number.parseInt(lineText, 10),
      content: stdout.slice(lineEnd + 1, contentEnd),
    });
  }
  return results;
}
