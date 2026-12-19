import { logger } from "../logger.js";
import { runGit, safeRunFailure } from "./checkout.js";

const log = logger.child({ module: "git-history" });

export const HISTORY_COMMIT_LIMIT = 20;
export const HISTORY_FILES_PER_COMMIT = 10;
const HISTORY_SUBJECT_CHARS = 200;
const HISTORY_TIMEOUT_MS = 20_000;
// characters of git output one history may keep across lookups once their runs are done
export const HISTORY_RETAINED_PATH_CHARS = 2_000_000;
const SHA_PATTERN = /^[0-9a-f]{40,64}$/;
// a branch name is only ever interpolated into a ref we verify; this keeps it
// from being read as an option or a revision expression
const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)[\w./-]+$/;

export interface HistoryCommit {
  sha: string;
  /** committer date, YYYY-MM-DD */
  date: string;
  subject: string;
  /** `<status> <path>` per changed file, e.g. `A alembic/versions/abc_add.py`, `D …` */
  files: string[];
  /** files the commit changed beyond those listed */
  moreFiles: number;
}

export interface HistoryResult {
  commits: HistoryCommit[];
  /** more commits matched than were returned */
  truncated: boolean;
}

/** one changed-file record; a rename or copy names both its old and its new path */
interface HistoryChange {
  status: string;
  paths: string[];
}

interface ParsedCommit {
  sha: string;
  date: string;
  subject: string;
  changes: HistoryChange[];
}

interface ParsedLog {
  commits: ParsedCommit[];
  truncated: boolean;
  /** length of git's whole output; parsed names are slices of it and keep all of it alive */
  rawChars: number;
}

// read-only `git log` over the target branch of a checkout that has its full
// history. a shallow clone would answer "no commits" for anything older than
// its boundary, which reads as "never existed", so those get no history at all.
export class GitHistory {
  private parsed = new Map<string, Promise<ParsedLog>>();
  private rendered = new Map<string, Promise<HistoryResult>>();
  private retainedChars = 0;
  private readonly retainLimit: number;

  constructor(
    readonly repoPath: string,
    readonly targetBranch: string,
    readonly ref: string,
    options: { retainedPathChars?: number } = {},
  ) {
    this.retainLimit = options.retainedPathChars ?? HISTORY_RETAINED_PATH_CHARS;
  }

  /** never throws: null means this checkout cannot answer history questions. */
  static async resolve(repoPath: string, targetBranch: string): Promise<GitHistory | null> {
    if (!BRANCH_PATTERN.test(targetBranch)) return null;
    try {
      const shallow = await runGit(repoPath, ["rev-parse", "--is-shallow-repository"]);
      if (shallow.trim() !== "false") {
        log.info({ repoPath }, "checkout is shallow; git history tool not offered");
        return null;
      }
    } catch {
      return null;
    }
    for (const candidate of [`refs/remotes/origin/${targetBranch}`, `refs/heads/${targetBranch}`]) {
      try {
        const sha = (
          await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`])
        ).trim();
        if (SHA_PATTERN.test(sha)) return new GitHistory(repoPath, targetBranch, sha);
      } catch {
        // try the next candidate
      }
    }
    log.info(
      { repoPath, targetBranch },
      "target branch not in checkout; git history tool not offered",
    );
    return null;
  }

  /**
   * `isHidden` drops a changed file when any of its paths matches, before files are listed or
   * counted, and drops a commit whose every change was hidden. filtered and unfiltered answers
   * share one git run
   */
  log(
    options: { path?: string; query?: string },
    isHidden?: (path: string) => boolean,
  ): Promise<HistoryResult> {
    const key = JSON.stringify([options.path ?? "", options.query ?? ""]);
    // an unfiltered answer is kept whole, so it never needs the parse again
    const rendered = isHidden ? undefined : this.rendered.get(key);
    if (rendered) return rendered;
    let parsed = this.parsed.get(key);
    if (!parsed) {
      const p = this.run(options);
      parsed = p;
      this.parsed.set(key, p);
      p.then(
        (result) => this.retain(key, p, result),
        () => undefined,
      );
    }
    if (isHidden) return parsed.then((result) => render(result, isHidden));
    const p = parsed.then((result) => render(result));
    this.rendered.set(key, p);
    return p;
  }

  // every caller sharing the run still gets the whole parse; only the cache lets go of it, so a
  // commit touching thousands of files cannot pin git's output for the rest of the run. the charge
  // is the whole output, lookahead commit included, since every kept slice holds all of it
  private retain(key: string, p: Promise<ParsedLog>, result: ParsedLog) {
    if (this.parsed.get(key) !== p) return;
    const size = result.rawChars;
    if (this.retainedChars + size > this.retainLimit) {
      this.parsed.delete(key);
      return;
    }
    this.retainedChars += size;
  }

  private async run({ path, query }: { path?: string; query?: string }): Promise<ParsedLog> {
    // -z ends every name with a NUL instead of quoting it, so names stay exact
    const args = [
      "log",
      `--max-count=${HISTORY_COMMIT_LIMIT + 1}`,
      "--name-status",
      "-z",
      "--format=%x1e%H%x1f%cs%x1f%s",
    ];
    // one argv element, so the query cannot be read as a separate option
    if (query) args.push(`-S${query}`);
    args.push(this.ref, "--");
    if (path) args.push(path);
    try {
      return parseLog(await runGit(this.repoPath, args, { timeoutMs: HISTORY_TIMEOUT_MS }));
    } catch (err) {
      log.warn(safeRunFailure(err), "git log failed");
      throw new Error("git history lookup failed");
    }
  }
}

const HEADER = /^\n?\x1e([0-9a-f]{40,64})\x1f([^\x1f]*)\x1f([\s\S]*)$/;
// statuses that name an old and a new path
const TWO_PATHS = /^[RC]/;

// with -z a commit is `RS sha US date US subject NUL`, then per file `status NUL path NUL`, with
// a second path for a rename or copy. names may hold any byte but NUL, so they are only ever
// taken by position, never searched for a header
function parseLog(stdout: string): ParsedLog {
  const fields = stdout.split("\0");
  const commits: ParsedCommit[] = [];
  let current: ParsedCommit | undefined;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const header = HEADER.exec(field);
    if (header) {
      current = { sha: header[1], date: header[2], subject: header[3], changes: [] };
      commits.push(current);
      continue;
    }
    const status = field.replace(/^\n/, "");
    if (!current || !/^[A-Z]\d*$/.test(status)) continue;
    const count = TWO_PATHS.test(status) ? 2 : 1;
    const paths = fields.slice(i + 1, i + 1 + count);
    i += count;
    if (paths.length === count) current.changes.push({ status, paths });
  }
  return {
    commits: commits.slice(0, HISTORY_COMMIT_LIMIT),
    truncated: commits.length > HISTORY_COMMIT_LIMIT,
    rawChars: stdout.length,
  };
}

// a fresh copy of the characters: slices and concatenations of a parsed name can keep git's whole
// output alive, so a rendered answer that outlives the parse holds only what it shows
function ownCopy(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function render(log: ParsedLog, isHidden?: (path: string) => boolean): HistoryResult {
  const commits = log.commits.flatMap((c) => {
    const changes = isHidden
      ? c.changes.filter((change) => !change.paths.some(isHidden))
      : c.changes;
    // a commit that only touched hidden files is left out rather than shown empty
    if (isHidden && c.changes.length > 0 && changes.length === 0) return [];
    // only the files shown are formatted; the rest are counted
    const files = changes
      .slice(0, HISTORY_FILES_PER_COMMIT)
      .map((change) => ownCopy(`${change.status} ${change.paths.join(" ")}`));
    return [
      {
        sha: ownCopy(c.sha.slice(0, 12)),
        date: ownCopy(c.date),
        subject: ownCopy(
          c.subject.length > HISTORY_SUBJECT_CHARS
            ? c.subject.slice(0, HISTORY_SUBJECT_CHARS) + "…"
            : c.subject,
        ),
        files,
        moreFiles: changes.length - files.length,
      },
    ];
  });
  return { commits, truncated: log.truncated };
}
