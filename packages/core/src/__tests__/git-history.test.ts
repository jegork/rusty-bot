import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createIgnoreMatcher } from "../diff/filter.js";
import { gitEnv } from "../repo/git-env.js";
import { GitHistory, HISTORY_COMMIT_LIMIT, HISTORY_FILES_PER_COMMIT } from "../repo/history.js";

// real child_process, only wrapped so git runs can be counted
vi.mock("node:child_process", { spy: true });

const logMock = vi.hoisted(() => {
  const m: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) m[level] = vi.fn();
  m.child = () => m;
  return m as Record<"info" | "warn", ReturnType<typeof vi.fn>> & { child: () => unknown };
});
vi.mock("../logger.js", () => ({ logger: logMock, flushLogger: vi.fn() }));

const execFileAsync = promisify(execFile);

// git hooks export GIT_DIR and friends when the suite runs from pre-commit;
// the fixtures must not land on the repository being committed
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key);
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test User",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: gitEnv(IDENTITY) });
  return stdout.trim();
}

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rusty-history-"));
  tempDirs.push(dir);
  return dir;
}

const MIGRATION = "alembic/versions/abc123_add_documents.py";

async function commitFile(repo: string, path: string, content: string, message: string) {
  await mkdir(join(repo, path, ".."), { recursive: true });
  await writeFile(join(repo, path), content);
  await git(repo, ["add", "--", path]);
  await git(repo, ["commit", "--quiet", "-m", message]);
}

// main: unrelated, migration added in "PR 4536", reverted in "PR 4568", unrelated
async function migrationRepo(): Promise<string> {
  const repo = await tempDir();
  await git(repo, ["init", "--initial-branch=main", "--quiet"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await commitFile(repo, "README.md", "hello\n", "chore: init");
  await commitFile(repo, MIGRATION, 'revision = "abc123"\n', "feat: add documents table (#4536)");
  await git(repo, ["rm", "--quiet", "--", MIGRATION]);
  await git(repo, [
    "commit",
    "--quiet",
    "-m",
    'Revert "feat: add documents table (#4536)" (#4568)',
  ]);
  await commitFile(repo, "src/app.py", "print(1)\n", "fix: unrelated");
  return repo;
}

describe("GitHistory.resolve", () => {
  let repo: string;
  beforeAll(async () => {
    repo = await migrationRepo();
  });

  it("offers history for a full clone with the target branch", async () => {
    const history = await GitHistory.resolve(repo, "main");
    expect(history?.ref).toBe(await git(repo, ["rev-parse", "main"]));
    expect(history?.targetBranch).toBe("main");
  });

  it("prefers the remote-tracking branch over a local one that moved on", async () => {
    const clone = await tempDir();
    await git(clone, ["clone", "--quiet", `file://${repo}`, "."]);
    await git(clone, ["config", "commit.gpgsign", "false"]);
    await commitFile(clone, "local.txt", "x\n", "local only");

    const history = await GitHistory.resolve(clone, "main");

    expect(history?.ref).toBe(await git(clone, ["rev-parse", "origin/main"]));
  });

  it("offers nothing for a shallow clone, whose history would read as 'never existed'", async () => {
    const clone = await tempDir();
    await git(clone, ["clone", "--quiet", "--depth=1", `file://${repo}`, "."]);
    expect(await GitHistory.resolve(clone, "main")).toBeNull();
  });

  it("offers nothing when the target branch is not in the checkout", async () => {
    expect(await GitHistory.resolve(repo, "release")).toBeNull();
  });

  it.each(["--all", "-main", "main..HEAD", "main with space", ""])(
    "rejects the branch name %j without running git on it",
    async (branch) => {
      expect(await GitHistory.resolve(repo, branch)).toBeNull();
    },
  );

  it("offers nothing outside a git repository", async () => {
    expect(await GitHistory.resolve(await tempDir(), "main")).toBeNull();
  });
});

describe("GitHistory.log", () => {
  let repo: string;
  let history: GitHistory;
  beforeAll(async () => {
    repo = await migrationRepo();
    history = (await GitHistory.resolve(repo, "main"))!;
  });

  it("finds a revision id that shipped and was reverted, revert first", async () => {
    const { commits, truncated } = await history.log({ query: "abc123" });

    expect(truncated).toBe(false);
    expect(commits.map((c) => c.subject)).toEqual([
      'Revert "feat: add documents table (#4536)" (#4568)',
      "feat: add documents table (#4536)",
    ]);
    expect(commits[0].files).toEqual([`D ${MIGRATION}`]);
    expect(commits[1].files).toEqual([`A ${MIGRATION}`]);
    expect(commits[0].sha).toMatch(/^[0-9a-f]{12}$/);
    expect(commits[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("lists the commits that touched a path, even one that no longer exists", async () => {
    const { commits } = await history.log({ path: "alembic/versions" });
    expect(commits).toHaveLength(2);
  });

  it("narrows a query to a path", async () => {
    expect((await history.log({ path: "src", query: "abc123" })).commits).toEqual([]);
    expect((await history.log({ path: "src", query: "print" })).commits).toHaveLength(1);
  });

  it("treats a query that looks like an option as a plain string", async () => {
    expect((await history.log({ query: "--all" })).commits).toEqual([]);
  });

  it("does not see commits outside the target branch", async () => {
    await git(repo, ["checkout", "--quiet", "-b", "feature"]);
    await commitFile(repo, "feature.py", 'revision = "zzz999"\n', "feat: on the PR branch");
    await git(repo, ["checkout", "--quiet", "main"]);
    const fresh = (await GitHistory.resolve(repo, "main"))!;
    expect((await fresh.log({ query: "zzz999" })).commits).toEqual([]);
  });

  it("returns the same answer for a repeated lookup without running git again", async () => {
    expect(history.log({ query: "abc123" })).toBe(history.log({ query: "abc123" }));
  });

  it("rejects when git fails, so the tool can say the lookup failed", async () => {
    const broken = new GitHistory(await tempDir(), "main", "0".repeat(40));
    await expect(broken.log({ query: "x" })).rejects.toThrow("git history lookup failed");
  });
});

describe("GitHistory.log caps", () => {
  it("caps commits and files per commit", async () => {
    const repo = await tempDir();
    await git(repo, ["init", "--initial-branch=main", "--quiet"]);
    await git(repo, ["config", "commit.gpgsign", "false"]);
    const wide = HISTORY_FILES_PER_COMMIT + 2;
    for (let i = 0; i < wide; i++) await writeFile(join(repo, `f${i}.txt`), "wide-marker\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "wide"]);
    for (let i = 0; i < HISTORY_COMMIT_LIMIT + 1; i++) {
      await commitFile(repo, "f0.txt", `${i}\n`, `edit ${i}`);
    }
    const history = (await GitHistory.resolve(repo, "main"))!;

    const all = await history.log({ path: "f0.txt" });
    expect(all.commits).toHaveLength(HISTORY_COMMIT_LIMIT);
    expect(all.truncated).toBe(true);

    // a path would also narrow the file list, so find the wide commit by content alone
    const { commits } = await history.log({ query: "wide-marker" });
    expect(commits.map((c) => c.subject)).toEqual(["edit 0", "wide"]);
    expect(commits[0].files).toEqual(["M f0.txt"]);
    expect(commits[1].files).toHaveLength(HISTORY_FILES_PER_COMMIT);
    expect(commits[1].moreFiles).toBe(2);
  }, 30_000);
});

describe("GitHistory paths", () => {
  const TAB_NAME = "docs/t\tab.md";
  let history: GitHistory;
  beforeAll(async () => {
    const repo = await tempDir();
    await git(repo, ["init", "--initial-branch=main", "--quiet"]);
    await git(repo, ["config", "commit.gpgsign", "false"]);
    await mkdir(join(repo, "docs"), { recursive: true });
    for (const name of ["private name.txt", "docs/a:b.md", TAB_NAME, "docs/go.sum notes.md"]) {
      await writeFile(join(repo, name), `${name}\n`);
    }
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "add"]);
    await git(repo, ["mv", "--", "private name.txt", "public.txt"]);
    await git(repo, ["commit", "--quiet", "-m", "rename out"]);
    await mkdir(join(repo, "vendor"), { recursive: true });
    for (let i = 0; i < 11; i++) await writeFile(join(repo, `vendor/v${i}.txt`), "v\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "vendor only"]);
    await mkdir(join(repo, "src"), { recursive: true });
    for (let i = 0; i < 11; i++) await writeFile(join(repo, `vendor/v${i}.txt`), "w\n");
    await writeFile(join(repo, "src/kept.ts"), "k\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "mixed"]);
    history = (await GitHistory.resolve(repo, "main"))!;
  });

  it("lists every name exactly as committed, renames with both endpoints", async () => {
    const { commits } = await history.log({ path: "." });
    const bySubject = Object.fromEntries(commits.map((c) => [c.subject, c]));

    expect(bySubject.add.files).toEqual(
      expect.arrayContaining([
        "A docs/a:b.md",
        `A ${TAB_NAME}`,
        "A docs/go.sum notes.md",
        "A private name.txt",
      ]),
    );
    expect(bySubject["rename out"].files).toEqual(["R100 private name.txt public.txt"]);
  });

  it("filters both ends of a rename, before files are counted, and drops ignored-only commits", async () => {
    const isHidden = (p: string) => p === "private name.txt" || p.startsWith("vendor/");

    const { commits } = await history.log({ path: "." }, isHidden);

    expect(commits.map((c) => c.subject)).toEqual(["mixed", "add"]);
    expect(commits[0]).toMatchObject({ files: ["A src/kept.ts"], moreFiles: 0 });
    expect(JSON.stringify(commits)).not.toMatch(/private name|vendor/);
  });

  it("does not read a space in a name as a second path", async () => {
    const { commits } = await history.log({ path: "docs" }, createIgnoreMatcher([]));

    expect(commits[0].files).toContain("A docs/go.sum notes.md");
  });

  it("answers filtered and unfiltered lookups from one git run", async () => {
    const first = history.log({ query: "nothing-matches-this" });
    expect(history.log({ query: "nothing-matches-this" })).toBe(first);
    await expect(history.log({ query: "nothing-matches-this" }, () => true)).resolves.toEqual(
      await first,
    );
  });
});

describe("GitHistory parse retention", () => {
  const logRuns = () =>
    vi
      .mocked(execFile)
      .mock.calls.filter(([file, args]) => file === "git" && (args as string[])[0] === "log")
      .length;

  async function wideRepo(files: number): Promise<string> {
    const repo = await tempDir();
    await git(repo, ["init", "--initial-branch=main", "--quiet"]);
    await git(repo, ["config", "commit.gpgsign", "false"]);
    await mkdir(join(repo, "d"), { recursive: true });
    for (let i = 0; i < files; i++) {
      await writeFile(join(repo, `d/a-fairly-long-file-name-number-${i}.txt`), "wide-token\n");
    }
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "wide"]);
    return repo;
  }

  it("keeps a completed parse that fits, so filtered lookups share one git run", async () => {
    const repo = await wideRepo(5);
    const history = (await GitHistory.resolve(repo, "main"))!;
    vi.mocked(execFile).mockClear();

    const [a, b] = await Promise.all([
      history.log({ query: "wide-token" }, () => false),
      history.log({ query: "wide-token" }, () => false),
    ]);
    await history.log({ query: "wide-token" }, () => false);

    expect(a).toEqual(b);
    expect(logRuns()).toBe(1);
  });

  it("answers a repeated unfiltered lookup from its rendered answer without running git again", async () => {
    const repo = await wideRepo(5);
    const sharp = (await GitHistory.resolve(repo, "main"))!;
    const history = new GitHistory(sharp.repoPath, sharp.targetBranch, sharp.ref, {
      retainedPathChars: 1,
    });
    vi.mocked(execFile).mockClear();

    const first = await history.log({ query: "wide-token" });
    const second = await history.log({ query: "wide-token" });

    expect(second).toBe(first);
    expect(logRuns()).toBe(1);
  });

  it("charges a kept parse for git's whole output, not just the names it shows", async () => {
    const repo = await wideRepo(5);
    const sharp = (await GitHistory.resolve(repo, "main"))!;
    // room for the five names and the subject, but not the hashes, dates and statuses around them
    const names = 5 * "d/a-fairly-long-file-name-number-0.txt".length + "wide".length;
    const history = new GitHistory(sharp.repoPath, sharp.targetBranch, sharp.ref, {
      retainedPathChars: names + 10,
    });
    vi.mocked(execFile).mockClear();

    await history.log({ query: "wide-token" }, () => false);
    await history.log({ query: "wide-token" }, () => false);

    expect(logRuns()).toBe(2);
  });

  it("lets go of a completed parse over the retention budget, still sharing it in flight", async () => {
    const repo = await wideRepo(200);
    const sharp = (await GitHistory.resolve(repo, "main"))!;
    const history = new GitHistory(sharp.repoPath, sharp.targetBranch, sharp.ref, {
      retainedPathChars: 1_000,
    });
    vi.mocked(execFile).mockClear();

    const [a, b] = await Promise.all([
      history.log({ query: "wide-token" }, () => false),
      history.log({ query: "wide-token" }, () => false),
    ]);
    expect(logRuns()).toBe(1);
    const again = await history.log({ query: "wide-token" }, () => false);

    expect(logRuns()).toBe(2);
    expect(a).toEqual(b);
    expect(again).toEqual(a);
    expect(a.commits[0]).toMatchObject({ files: expect.any(Array), moreFiles: 190 });
    expect(a.commits[0].files).toHaveLength(HISTORY_FILES_PER_COMMIT);
  }, 30_000);
});

afterAll(async () => {
  await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe("GitHistory failure logging", () => {
  it("logs no message, stderr, path, query or argv when a lookup fails", async () => {
    logMock.warn.mockClear();
    const history = new GitHistory(
      join(tmpdir(), "rusty-missing-SENTINEL_REPO_DIR"),
      "main",
      "a".repeat(40),
    );

    await expect(history.log({ path: "SENTINEL_PATH", query: "SENTINEL_QUERY" })).rejects.toThrow(
      "git history lookup failed",
    );

    const logged = JSON.stringify(logMock.warn.mock.calls);
    expect(logged).not.toMatch(/SENTINEL|stderr|--max-count/);
    expect(logMock.warn.mock.calls[0][0]).toEqual({ errorCode: "ENOENT" });
  });
});
