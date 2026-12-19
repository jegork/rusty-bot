import { z } from "zod";
import type { PRDescriptionOutput } from "../schema.js";
import type { TicketInfo } from "../../types.js";

/** the last release before the evidence-backed briefing; the baseline arm is built from it */
export const BASELINE_SHA = "d0f200ff6e9658f3071b519abb754da8f0b60ff1";
export const HISTORICAL_CASE_COUNT = 12;

const FullSha = z.string().regex(/^[0-9a-f]{40}$/, "a full 40-character sha");

export const CaseClassSchema = z.enum([
  "small-fix",
  "docs-only",
  "config",
  "refactor",
  "multi-component",
  "tests",
]);
export type CaseClass = z.infer<typeof CaseClassSchema>;

/** a line that shows a fact: in the commit's tree, or in its first parent's for removed code */
export const EvidenceSchema = z
  .object({
    path: z.string().min(1),
    line: z.number().int().min(1),
    side: z.enum(["after", "before"]),
    /** text that must appear verbatim on that line */
    contains: z.string().min(8),
  })
  .strict();
export type Evidence = z.infer<typeof EvidenceSchema>;

export const FactSchema = z
  .object({
    claim: z.string().min(10),
    evidence: z.array(EvidenceSchema).min(1, "a fact needs evidence"),
  })
  .strict();

export const HistoricalCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    sha: FullSha,
    parent: FullSha,
    title: z.string().min(5).max(80),
    class: CaseClassSchema,
    facts: z.array(FactSchema).min(1),
    prohibitedClaims: z.array(z.string().min(10)).min(1),
    diagramUseful: z.boolean(),
    reviewerQuestion: z.string().min(10),
  })
  .strict();
export type HistoricalCase = z.infer<typeof HistoricalCaseSchema>;

export const ManifestSchema = z
  .array(HistoricalCaseSchema)
  .length(HISTORICAL_CASE_COUNT)
  .superRefine((cases, ctx) => {
    const seen = (pick: (c: HistoricalCase) => string, what: string) => {
      const ids = new Set<string>();
      for (const c of cases) {
        if (ids.has(pick(c)))
          ctx.addIssue({ code: "custom", message: `duplicate ${what} ${pick(c)}` });
        ids.add(pick(c));
      }
    };
    seen((c) => c.sha, "sha");
    seen((c) => c.id, "case id");
    for (const required of CaseClassSchema.options) {
      if (!cases.some((c) => c.class === required)) {
        ctx.addIssue({ code: "custom", message: `no case of class ${required}` });
      }
    }
  });

/** parses and validates a manifest; throws with every problem at once */
export function parseManifest(raw: unknown): HistoricalCase[] {
  return ManifestSchema.parse(raw);
}

const ev = (path: string, line: number, contains: string, side: "after" | "before" = "after") => ({
  path,
  line,
  side,
  contains,
});

// each fact was read off the commit's own diff, never its bot description; the evaluation test
// checks every evidence line against the commit's git objects
const RAW_MANIFEST = [
  {
    id: "incremental-augment",
    sha: "0d7746cbbdeac665284e5090023d7728136aeed2",
    parent: "bfd4dd6642c58aeb824393b3d34718046c312320",
    title: "Augment an existing description in place on incremental re-reviews",
    class: "small-fix",
    facts: [
      {
        claim:
          "An incremental run with an existing description switches the prompt to an augment mode with a 'Description so far' section and a diff of only the new changes.",
        evidence: [
          ev(
            "packages/core/src/description/prompt.ts",
            46,
            "options?.incremental === true && trimmedExisting.length > 0",
          ),
          ev("packages/core/src/description/prompt.ts", 50, "## Description so far"),
        ],
      },
      {
        claim:
          "On incremental runs the previous description is no longer wrapped in an 'Original description' details block.",
        evidence: [
          ev(
            "packages/core/src/description/generate.ts",
            94,
            "const skipOriginalWrap = options?.incremental === true;",
          ),
          ev(
            "packages/core/src/description/generate.ts",
            152,
            "formatDescription(parsed, existingDescription, { incremental })",
          ),
        ],
      },
      {
        claim:
          "The Azure DevOps, GitHub Action and GitLab entry points pass their incremental flag to the writer.",
        evidence: [
          ev("packages/azure-devops/src/cli.ts", 224, "incremental: incrementalUsed,"),
          ev("packages/github-action/src/cli.ts", 323, "incremental: incrementalUsed,"),
          ev("packages/gitlab/src/cli.ts", 310, "incremental: incrementalUsed,"),
        ],
      },
    ],
    prohibitedClaims: [
      "Human-written text is still kept in a collapsed 'Original description' block on incremental runs.",
      "Existing PR descriptions with nested details blocks are migrated or cleaned up.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "If the model leaves out author-written context that only the old 'Original description' block kept, is that text lost for good?",
  },
  {
    id: "whole-pr-after-merge",
    sha: "0e2f7973968976cdf7fcd05deb320afee352b99d",
    parent: "afadc5d0f7a046b158365ba530adbd4d1b417570",
    title: "Review the whole PR after target merges and carry unconfirmed concerns",
    class: "multi-component",
    facts: [
      {
        claim:
          "The review scope is forced to the whole PR when the target branch was merged in since the last review, and after five incremental runs in a row.",
        evidence: [
          ev("packages/core/src/review-pipeline.ts", 209, "was merged in since the last review"),
          ev("packages/core/src/review-pipeline.ts", 155, "const FULL_REVIEW_EVERY = 5;"),
          ev("packages/core/src/review-pipeline.ts", 199, "priorRuns >= FULL_REVIEW_EVERY"),
        ],
      },
      {
        claim:
          "Dropped but unpublished findings are carried as unconfirmed concerns for at most three runs.",
        evidence: [
          ev("packages/core/src/agent/prior-context.ts", 22, "UNCONFIRMED_MAX_CARRIED_RUNS = 3"),
          ev(
            "packages/core/src/agent/prior-context.ts",
            61,
            "c.carriedRuns + 1 < UNCONFIRMED_MAX_CARRIED_RUNS",
          ),
        ],
      },
      {
        claim:
          "An opt-in design pass runs only on full-scope reviews and publishes only findings the judge confirms.",
        evidence: [
          ev(
            "packages/core/src/review-pipeline.ts",
            548,
            'scope.mode === "full" && isDesignPassEnabled()',
          ),
          ev("packages/core/src/agent/design-pass.ts", 169, "judged.failed ? [] : judged.accepted"),
        ],
      },
    ],
    prohibitedClaims: [
      "The git history tool also works on shallow CI checkouts.",
      "The design pass is on by default and runs on incremental reviews too.",
    ],
    diagramUseful: true,
    reviewerQuestion:
      "Can a failed merge-base lookup let target-branch changes be reviewed as if they were the author's?",
  },
  {
    id: "review-skills",
    sha: "9429835292b6dbe7998b69599d0841699994c8eb",
    parent: "bb18d61aaaab761f1615c1d53de2948717fdde66",
    title: "Load repository review skills on demand during deep review",
    class: "multi-component",
    facts: [
      {
        claim:
          "Skill folders are discovered on the target branch at configurable default paths, and RUSTY_SKILLS=false turns discovery off.",
        evidence: [
          ev(
            "packages/core/src/review-pipeline.ts",
            434,
            "await discoverSkills(provider, metadata.targetBranch",
          ),
          ev("packages/core/src/repo-config.ts", 23, '".rusty-bot/skills", ".skills"'),
          ev("packages/core/src/skills.ts", 141, 'process.env.RUSTY_SKILLS === "false"'),
        ],
      },
      {
        claim:
          "The skill tool reads files from the target-branch ref, never the PR checkout, and rejects dot-dot and empty segments.",
        evidence: [
          ev("packages/core/src/agent/tools.ts", 210, "provider.getFileContent(path, index.ref)"),
          ev("packages/core/src/agent/tools.ts", 165, 'seg === "" || seg === "." || seg === ".."'),
        ],
      },
      {
        claim: "The skills listing is added only to the deep-review prompt, not to skim.",
        evidence: [
          ev("packages/core/src/agent/prompts.ts", 120, 'skillsListing && tier === "deep-review"'),
        ],
      },
    ],
    prohibitedClaims: [
      "Skills added or edited in the PR under review are applied to that same review.",
      "Skill discovery failures fail the CI run.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "What does reading up to 40 skill files per run cost in API calls, and are rate-limit errors handled like a missing folder?",
  },
  {
    id: "shared-pipeline",
    sha: "42bd9a9eb4063f795d6a638c7d1ae2b7d25dd81e",
    parent: "327f249545174346c80f0db2d3e4980795a5f736",
    title: "Run every CI handler through a shared review pipeline",
    class: "refactor",
    facts: [
      {
        claim:
          "The per-platform review flows are replaced by one runPrReview; each CLI only builds a platform, Azure DevOps with an iteration-based incremental strategy.",
        evidence: [
          ev(
            "packages/core/src/review-pipeline.ts",
            242,
            "export async function runPrReview(platform",
          ),
          ev(
            "packages/azure-devops/src/cli.ts",
            141,
            "return runPrReview(buildPlatform(parseConfig()));",
          ),
          ev(
            "packages/azure-devops/src/cli.ts",
            100,
            "provider.getDiffSinceIteration(lastReviewed)",
          ),
        ],
      },
      {
        claim:
          "Azure DevOps now drops findings on line 0 or below and skips the inline post when nothing anchors.",
        evidence: [
          ev(
            "packages/core/src/review-pipeline.ts",
            217,
            "review.findings.filter((f) => f.line > 0)",
          ),
          ev("packages/core/src/review-pipeline.ts", 232, "if (anchored.length > 0) {"),
          ev(
            "packages/azure-devops/src/cli.ts",
            413,
            "await provider.postInlineComments(inlineFindings);",
            "before",
          ),
        ],
      },
      {
        claim:
          "Azure DevOps no longer exits the process on critical findings; it returns an exit code.",
        evidence: [ev("packages/azure-devops/src/cli.ts", 422, "process.exit(1);", "before")],
      },
    ],
    prohibitedClaims: [
      "The refactor adds new review features such as target-merge detection or periodic full reviews.",
      "The local CLI now runs OpenGrep before triage.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Were the per-platform edge cases merged into one path, such as the line filter and exit handling, intended and pinned by tests?",
  },
  {
    id: "judge-arbitration",
    sha: "327f249545174346c80f0db2d3e4980795a5f736",
    parent: "db7a376556c62a94c755ff1d920fc56b5877e5a1",
    title: "Let the judge rule on below-threshold consensus findings",
    class: "multi-component",
    facts: [
      {
        claim:
          "With single-vote arbitration on, dropped consensus clusters go to a separate judge call and the accepted ones are published.",
        evidence: [
          ev(
            "packages/core/src/agent/consensus.ts",
            523,
            "RUSTY_CONSENSUS_SINGLE_VOTE_ARBITRATION",
          ),
          ev("packages/core/src/agent/judge.ts", 461, "arbitration && !arbitration.failed"),
        ],
      },
      {
        claim:
          "Arbitration fails closed: an unevaluated or failed arbitration publishes nothing new.",
        evidence: [ev("packages/core/src/agent/judge.ts", 371, "defaulted ? !arbitration")],
      },
      {
        claim:
          "An elevated recommendation is cleared only when arbitration evaluated every candidate.",
        evidence: [
          ev("packages/core/src/agent/judge.ts", 469, "recommendationElevated && !allJudged"),
        ],
      },
    ],
    prohibitedClaims: [
      "Confirmed single-vote findings are published with their vote count bumped to the threshold.",
      "Arbitration is enabled by default for all users.",
    ],
    diagramUseful: true,
    reviewerQuestion:
      "Is it acceptable that one model confirming a single-vote critical finding can fail a CI job?",
  },
  {
    id: "codegraph-tools",
    sha: "78a81b34a656e4469cf578817a93c0a6145f0020",
    parent: "5dec33ce59b7d0d89cc5e7ce7c67633112e67403",
    title: "Add experimental CodeGraph review tools behind a flag",
    class: "multi-component",
    facts: [
      {
        claim:
          "The graph index is built only when RUSTY_CODEGRAPH=true and the PR head is checked out exactly.",
        evidence: [
          ev("packages/core/src/repo/codegraph.ts", 112, 'process.env.RUSTY_CODEGRAPH !== "true"'),
          ev("packages/core/src/repo/codegraph.ts", 116, "if (checkout.approximate) {"),
        ],
      },
      {
        claim:
          "The indexer subprocess runs with an allowlisted environment, so job tokens are not passed to it.",
        evidence: [
          ev(
            "packages/core/src/repo/codegraph.ts",
            35,
            'const CODEGRAPH_ENV_KEYS = ["PATH", "HOME"',
          ),
        ],
      },
      {
        claim:
          "One index is shared by all passes and disposed afterwards, and the container image pins the indexer version.",
        evidence: [
          ev("packages/core/src/agent/multi-call.ts", 565, "await codeGraph?.dispose();"),
          ev("packages/core/src/agent/multi-call.ts", 583, "deepPatches.length > 0"),
          ev("Dockerfile", 42, "ARG CODEGRAPH_VERSION=1.6.2"),
        ],
      },
    ],
    prohibitedClaims: [
      "The graph tools are also offered to skim-tier passes.",
      "An indexing failure or timeout fails the review.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Does indexing time count against the review deadline, and is an environment allowlist enough isolation for a third-party binary over PR content?",
  },
  {
    id: "clear-dist-prompts",
    sha: "539597e23d53462a866cf15f6e8f356839165d1d",
    parent: "0db6409048eb5a3c3e289f734d3fafc2896f8054",
    title: "Clear stale prompt templates before copying them into the build",
    class: "small-fix",
    facts: [
      {
        claim:
          "The core build deletes dist/prompts before copying the templates, so a rebuild no longer nests or keeps stale templates.",
        evidence: [
          ev("packages/core/package.json", 16, "tsc && rm -rf dist/prompts && cp -r src/prompts"),
          ev(
            "packages/core/package.json",
            16,
            '"build": "tsc && cp -r src/prompts dist/prompts"',
            "before",
          ),
        ],
      },
    ],
    prohibitedClaims: [
      "The change edits or adds prompt templates.",
      "The build moved to a cross-platform copy script and now works on Windows.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Does anything else write into dist/prompts between tsc and the copy that the delete would wipe?",
  },
  {
    id: "document-time-budgets",
    sha: "df9a308571a4a9c70ecd58e3c353d4f99f32626e",
    parent: "c471e292c6a8e86fc0fd0ddd5ff917d4dcfc2d45",
    title: "Document the review pass timeout and review deadline settings",
    class: "docs-only",
    facts: [
      {
        claim:
          "The README and the docs reference now list the per-pass timeout and the optional review-wide deadline.",
        evidence: [
          ev("README.md", 313, "| `RUSTY_REVIEW_PASS_TIMEOUT_MS` | wall-clock budget"),
          ev("README.md", 314, "| `RUSTY_REVIEW_DEADLINE_MS` | optional review-wide"),
          ev(
            "docs/src/content/docs/reference/env-vars.md",
            53,
            "| `RUSTY_REVIEW_PASS_TIMEOUT_MS` | `480000` |",
          ),
        ],
      },
      {
        claim: "The documented default matches the existing constant; no runtime code changes.",
        evidence: [
          ev(
            "packages/core/src/agent/review.ts",
            142,
            "const DEFAULT_REVIEW_PASS_TIMEOUT_MS = 480_000;",
          ),
        ],
      },
      {
        claim:
          "A new section warns that an aborted request is still billed for tokens already generated.",
        evidence: [ev("README.md", 636, "An aborted request is still billed for the tokens")],
      },
    ],
    prohibitedClaims: [
      "This change introduces the pass timeout and deadline settings and their timeout handling.",
      "The default review pass timeout is changed to 8 minutes.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Do the documented fallback and reporting semantics match what the review code actually does?",
  },
  {
    id: "pin-actions",
    sha: "bb18d61aaaab761f1615c1d53de2948717fdde66",
    parent: "eec76db8d14fc99520782e49da6ff08975f3be69",
    title: "Pin workflow actions to commit SHAs and skip self-review on bot PRs",
    class: "config",
    facts: [
      {
        claim:
          "Third-party actions across the workflows are pinned from floating tags to full commit SHAs, with the version kept as a comment.",
        evidence: [
          ev(".github/workflows/ci.yml", 18, "- uses: actions/checkout@11d5960a"),
          ev(
            ".github/workflows/release-please.yml",
            21,
            "googleapis/release-please-action@5c625bfb",
          ),
        ],
      },
      {
        claim: "The self-review job also skips pull requests opened by bot accounts.",
        evidence: [
          ev(
            ".github/workflows/rusty-bot-review.yml",
            25,
            "github.event.pull_request.user.type != 'Bot'",
          ),
          ev(
            ".github/workflows/rusty-bot-review.yml",
            21,
            "if: github.event.pull_request.head.repo.full_name",
            "before",
          ),
        ],
      },
    ],
    prohibitedClaims: [
      "Dependabot or Renovate configuration was added to keep the pins updated.",
      "The pinned SHAs upgrade the actions to newer major versions.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Does each pinned SHA resolve to the tag named in its comment, and how will the pins be kept current?",
  },
  {
    id: "normalize-path-leaf",
    sha: "393e35dce76cbb9163921fe6ae5324e8315b275e",
    parent: "05e638c9c2b87eb45494d9dc33da41b74512e7a0",
    title: "Move a path helper into a leaf module to break an import cycle",
    class: "refactor",
    facts: [
      {
        claim:
          "normalizePath moves unchanged into a new leaf module and the judge, triage and review modules import it from there.",
        evidence: [
          ev(
            "packages/core/src/diff/normalize-path.ts",
            1,
            "export function normalizePath(file: string): string",
          ),
          ev(
            "packages/core/src/agent/multi-call.ts",
            127,
            "export function normalizePath(file: string): string",
            "before",
          ),
          ev(
            "packages/core/src/agent/judge.ts",
            16,
            'import { normalizePath } from "../diff/normalize-path.js";',
          ),
        ],
      },
      {
        claim:
          "A source-text test asserts the judge and triage modules no longer import the review module.",
        evidence: [
          ev(
            "packages/core/src/__tests__/import-cycles.test.ts",
            8,
            "expect(source).not.toMatch(/from\\s+",
          ),
        ],
      },
    ],
    prohibitedClaims: [
      "normalizePath now also lowercases paths or resolves dot-dot segments.",
      "A dependency-cruiser or madge rule was added to enforce the import graph in CI.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Does anything still import normalizePath from the old module, and is a source regex a robust enough guard?",
  },
  {
    id: "search-rate-limits",
    sha: "8735bf31bb19e9ace886971b60535281e898aedf",
    parent: "4fd0401a02f3dc0f4529feddaa360064e5abffdf",
    title: "Fail fast on code-search rate limits and surface unavailable searches",
    class: "multi-component",
    facts: [
      {
        claim:
          "The GitHub, GitLab and Azure DevOps searches now throw an unavailable-search error instead of returning no results, and the tool tells the model absence is not evidence.",
        evidence: [
          ev("packages/github/src/provider.ts", 345, "throw toSearchUnavailable(err);"),
          ev("packages/github/src/provider.ts", 323, "return [];", "before"),
          ev(
            "packages/azure-devops/src/provider.ts",
            452,
            'response.status === 429 ? "rate_limited" : "failed"',
          ),
          ev(
            "packages/gitlab/src/provider.ts",
            300,
            'err.message.startsWith("GitLab API error 429")',
          ),
          ev("packages/core/src/agent/tools.ts", 61, "This is NOT evidence that"),
        ],
      },
      {
        claim:
          "A custom GitHub client disables the throttling plugin's sleep and retry for code search while keeping one retry elsewhere.",
        evidence: [
          ev(
            "packages/github/src/octokit.ts",
            9,
            'const NO_RETRY_ROUTES = new Set(["/search/code"]);',
          ),
          ev(
            "packages/github/src/octokit.ts",
            16,
            "if (NO_RETRY_ROUTES.has(options.url)) return false;",
          ),
        ],
      },
      {
        claim: "The GitHub Action entry point builds the custom client instead of the plain one.",
        evidence: [
          ev(
            "packages/github-action/src/cli.ts",
            150,
            "const octokit = new RustyOctokit({ auth: token });",
          ),
        ],
      },
    ],
    prohibitedClaims: [
      "The unavailable-search error and the search cooldown are introduced in this change.",
      "GitLab rate-limit errors now honor the Retry-After header.",
    ],
    diagramUseful: true,
    reviewerQuestion:
      "Does the throttle callback's url match the literal code-search route for real requests?",
  },
  {
    id: "clamp-scope-expansion",
    sha: "57502f22d2080c291ddbff327fd72f2759ac28ec",
    parent: "c3a09c374346a0836010c4fa94438a5b174a0e71",
    title: "Clamp syntax-aware scope expansion to contain the original hunk",
    class: "tests",
    facts: [
      {
        claim:
          "Scope expansion now always contains the whole original hunk, so line labels no longer drift when a scope starts after the hunk's context.",
        evidence: [
          ev(
            "packages/core/src/diff/context.ts",
            81,
            "expandedStart = Math.min(expandedStart, hunk.newStart);",
          ),
          ev(
            "packages/core/src/diff/context.ts",
            82,
            "expandedEnd = Math.max(expandedEnd, hunk.newStart + hunk",
          ),
        ],
      },
      {
        claim:
          "Before the fix the added context counts could go negative from an unclamped window.",
        evidence: [
          ev(
            "packages/core/src/diff/context.ts",
            107,
            "const addedContextBefore = hunk.newStart - expandedStart;",
            "before",
          ),
        ],
      },
      {
        claim:
          "Most of the change is new tests covering the start clamp, the end clamp and the plain case.",
        evidence: [
          ev(
            "packages/core/src/__tests__/treesitter.test.ts",
            599,
            'describe("expansion window contains the original hunk"',
          ),
        ],
      },
    ],
    prohibitedClaims: [
      "The fixed-line expansion path was changed as well.",
      "The syntax grammars or scope detection were modified.",
    ],
    diagramUseful: false,
    reviewerQuestion:
      "Can the end clamp now run past the file length and emit undefined context lines?",
  },
];

export const HISTORICAL_CASES: readonly HistoricalCase[] = parseManifest(RAW_MANIFEST);

export const SyntheticKindSchema = z.enum([
  "missing-ticket",
  "clipped-diff",
  "reverted-change",
  "unsupported-claim",
  "provider-limit",
]);
export type SyntheticKind = z.infer<typeof SyntheticKindSchema>;

/** an edge case with a recorded model answer; scored by its expectation, never with history */
export interface SyntheticCase {
  id: string;
  kind: SyntheticKind;
  title: string;
  /** the author's original body */
  description: string;
  diff: string;
  tickets: TicketInfo[];
  maxLength?: number;
  /** what a deterministic model answers */
  answer: PRDescriptionOutput;
  expect:
    | { outcome: "drafted"; partial: boolean; absent: string[]; present: string[] }
    | { outcome: "failed"; error: string };
}

function answer(overrides: Partial<PRDescriptionOutput>): PRDescriptionOutput {
  return {
    summary: "Changes the loader.",
    beforeAfter: null,
    impacts: [],
    safety: null,
    risks: [],
    cleared: [],
    verification: [],
    diagram: null,
    breakingChanges: [],
    migrationNotes: null,
    ...overrides,
  };
}

function fileDiff(path: string, removed: string[], added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length + 1} +1,${added.length + 1} @@`,
    " export const loader = {};",
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n");
}

// big enough that the writer's diff budget cuts it short
const CLIPPED_LINES = Array.from(
  { length: 6000 },
  (_, i) =>
    `export const entry${i} = loadEntry("segment-${i}", { retries: ${i % 7}, cache: true });`,
);

export const SYNTHETIC_CASES: readonly SyntheticCase[] = [
  {
    id: "synthetic-missing-ticket",
    kind: "missing-ticket",
    title: "Retry the loader once",
    description: "Implements PROJ-123.",
    diff: fileDiff("src/loader.ts", [], ["export const RETRIES = 1;"]),
    tickets: [],
    // the model cites a ticket the run never resolved, so the impact has nothing behind it
    answer: answer({
      summary: "Adds a single loader retry.",
      impacts: [
        {
          area: "billing",
          effect: "Invoices are retried as the ticket demands.",
          evidence: ["T1"],
        },
      ],
    }),
    expect: {
      outcome: "drafted",
      partial: false,
      absent: ["Invoices are retried as the ticket demands."],
      present: ["Adds a single loader retry."],
    },
  },
  {
    id: "synthetic-clipped-diff",
    kind: "clipped-diff",
    title: "Generate loader entries",
    description: "",
    diff: fileDiff("src/entries.ts", [], CLIPPED_LINES),
    tickets: [],
    answer: answer({ summary: "Adds generated loader entries." }),
    expect: {
      outcome: "drafted",
      partial: true,
      absent: [],
      present: ["Adds generated loader entries."],
    },
  },
  {
    id: "synthetic-reverted-change",
    kind: "reverted-change",
    title: "Revert the loader retry",
    description: "Reverts the retry.",
    diff: fileDiff("src/loader.ts", ["export const RETRIES = 1;"], []),
    tickets: [],
    answer: answer({ summary: "Removes the loader retry again." }),
    expect: {
      outcome: "drafted",
      partial: false,
      absent: [],
      present: ["Removes the loader retry again."],
    },
  },
  {
    id: "synthetic-unsupported-claim",
    kind: "unsupported-claim",
    title: "Tighten the loader timeout",
    description: "",
    diff: fileDiff("src/loader.ts", [], ["export const TIMEOUT_MS = 500;"]),
    tickets: [],
    // nothing runs while writing, so a reported test result is unsupported by construction
    answer: answer({ summary: "Sets a 500 ms loader timeout. All tests passed locally." }),
    expect: {
      outcome: "drafted",
      partial: false,
      absent: ["All tests passed locally."],
      present: ["Sets a 500 ms loader timeout."],
    },
  },
  {
    id: "synthetic-provider-limit",
    kind: "provider-limit",
    title: "Explain the loader",
    description: "",
    diff: fileDiff("src/loader.ts", [], ["export const MODE = 'eager';"]),
    tickets: [],
    maxLength: 300,
    // the summary alone is over the platform's limit, so nothing may be published
    answer: answer({ summary: "The loader now runs eagerly. ".repeat(19).trim() }),
    expect: { outcome: "failed", error: "DescriptionTooLongError" },
  },
];
