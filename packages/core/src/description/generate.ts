import { compressDiffDetailed } from "../diff/compress.js";
import {
  resolveModelConfig,
  getModelDisplayName,
  resolveModelSettings,
  applyModelConstraints,
} from "../agent/model.js";
import { generateStructured, type StructuredResult } from "../agent/generate.js";
import { logger } from "../logger.js";
import { PRDescriptionOutputSchema, type PRDescriptionOutput } from "./schema.js";
import {
  buildDescriptionSystemPrompt,
  buildDescriptionUserMessage,
  formatPathInventory,
  formatTickets,
  isTestPath,
  type InventoryEntry,
} from "./prompt.js";
import {
  isUnsupportedToolError,
  limitDescriptionTools,
  readPrCommitSubjects,
  selectDescriptionTools,
  untilAborted,
  type DescriptionCommitRange,
  type DescriptionToolFactories,
  type DescriptionToolStats,
} from "./investigate.js";
import { MAX_DESCRIPTION_STEPS } from "./budget.js";
import type { FilePatch, PRMetadata, TicketInfo } from "../types.js";
import type { CodeGraphIndex } from "../repo/codegraph.js";

const log = logger.child({ module: "description" });

const DESCRIPTION_MARKER = "<!-- rusty-bot-description -->";
const MAX_DESCRIPTION_TOKENS = 30_000;
/** carved out of MAX_DESCRIPTION_TOKENS for changed test files; what they leave unused goes back */
export const TEST_DIFF_RESERVE_TOKENS = 2_000;

/** what the writer saw, as counts a renderer can show without re-deriving them */
export interface DescriptionCoverage {
  files: number;
  /** files whose whole diff was in the prompt */
  fullyShown: number;
  clipped: number;
  /** files listed in the inventory but left out of the diff */
  omitted: number;
  testFiles: number;
  inventoryListed: number;
  inventoryOmitted: number;
  ticketsIncluded: number;
  ticketsOmitted: number;
  /** null when the PR's own commits could not be read */
  commitSubjects: number | null;
  priorBody: "none" | "replace" | "augment";
}

export type DescriptionStopReason = "single-call" | "answered" | "step-cap" | "tools-unsupported";

export interface GenerateDescriptionResult {
  markdown: string;
  modelUsed: string;
  tokenCount: number;
  coverage: DescriptionCoverage;
}

const PLACEHOLDER_PATTERNS = [
  /^\s*$/,
  /^(todo|wip|fixme|tbd|placeholder|fill\s*(this\s*)?in)\s*\.?$/i,
  /^(no\s+description|update|fix|changes?)\s*\.?$/i,
];

export function isBotGeneratedDescription(description: string): boolean {
  const firstLine = description.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine === DESCRIPTION_MARKER;
}

export function shouldGenerateDescription(currentDescription: string): boolean {
  const trimmed = currentDescription.trim();
  if (trimmed.length === 0) return true;
  if (isBotGeneratedDescription(trimmed)) return true;
  if (trimmed.length < 20 && PLACEHOLDER_PATTERNS.some((p) => p.test(trimmed))) return true;
  return false;
}

function stripBotMarker(description: string): string {
  return description.replace(DESCRIPTION_MARKER, "").trim();
}

export interface FormatDescriptionOptions {
  /** when true, the model has already folded the previous description into its
   * output → skip the <details>"Original description" wrap so we don't end up
   * with the same content rendered twice (and the wrap itself accumulating
   * one extra nesting level on every incremental re-review). */
  incremental?: boolean;
}

export function formatDescription(
  output: PRDescriptionOutput,
  originalDescription?: string,
  options?: FormatDescriptionOptions,
): string {
  const lines: string[] = [DESCRIPTION_MARKER, ""];

  lines.push("## Summary");
  lines.push("");
  lines.push(output.summary);
  lines.push("");

  if (output.fileChanges.length > 0) {
    lines.push("## Changes");
    lines.push("");
    lines.push("| File | Description |");
    lines.push("|------|-------------|");
    for (const change of output.fileChanges) {
      const path = change.path.replace(/\|/g, "\\|");
      const desc = change.description.replace(/\|/g, "\\|").replace(/\n+/g, " ");
      lines.push(`| \`${path}\` | ${desc} |`);
    }
    lines.push("");
  }

  if (output.breakingChanges.length > 0) {
    lines.push("## Breaking Changes");
    lines.push("");
    for (const change of output.breakingChanges) {
      lines.push(`- ${change}`);
    }
    lines.push("");
  }

  if (output.migrationNotes) {
    lines.push("## Migration Notes");
    lines.push("");
    lines.push(output.migrationNotes);
    lines.push("");
  }

  // augment mode skips the wrap entirely: the model's output already merged the
  // prior description's content, so re-attaching it would duplicate everything
  // AND keep growing one nested <details> deeper on every incremental push.
  const skipOriginalWrap = options?.incremental === true;
  const stripped =
    !skipOriginalWrap && originalDescription ? stripBotMarker(originalDescription) : "";
  if (stripped.length > 0) {
    lines.push("<details>");
    lines.push("<summary>Original description</summary>");
    lines.push("");
    lines.push(stripped);
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  return lines.join("\n");
}

export interface GeneratePRDescriptionOptions {
  /** when true, the patches above represent ONLY the diff since the existing
   * description was generated. The generator runs in augment-in-place mode and
   * skips the <details>"Original description" wrap on output. Only meaningful
   * when an existingDescription is provided. */
  incremental?: boolean;
  abortSignal?: AbortSignal;
  /** read-only view of the run's shared investigation resources; never closes or indexes anything */
  investigation?: DescriptionInvestigationView;
  /** tickets the run already resolved; never fetched again here */
  tickets?: TicketInfo[];
  /** model rounds including the final tool-free one; defaults to 1, a single call without tools */
  maxSteps?: number;
}

export interface DescriptionInvestigationView {
  /** true when file reads are not pinned to the PR head (branch fallback or workspace HEAD) */
  readonly approximate: boolean;
  /** reads a PR-head file through the run's shared cache */
  getFileContent(path: string): Promise<string | null>;
  /** the run's CodeGraph index only if already built; never starts or waits for indexing */
  peekGraph(): Pick<CodeGraphIndex, "explore" | "node"> | null;
  /** the tools the writer may build over the shared resources */
  readonly tools?: DescriptionToolFactories;
  /** present only for an exact full-history checkout */
  readonly commitRange?: DescriptionCommitRange;
}

interface DescriptionEvidence {
  diff: string;
  testDiff: string;
  inventory: InventoryEntry[];
  fullyShown: number;
  clipped: number;
  omitted: number;
  testFiles: number;
}

// changed tests get their own section so callers of a changed contract can be seen in use;
// each file appears in exactly one section, and budget a section leaves unused goes to the other
function buildEvidence(patches: FilePatch[]): DescriptionEvidence {
  const tests = patches.filter((p) => isTestPath(p.path));
  const others = patches.filter((p) => !isTestPath(p.path));
  const testNeed = compressDiffDetailed(tests, TEST_DIFF_RESERVE_TOKENS).usedTokens;
  const main = compressDiffDetailed(others, MAX_DESCRIPTION_TOKENS - testNeed);
  const testSection = compressDiffDetailed(tests, MAX_DESCRIPTION_TOKENS - main.usedTokens);

  const clipped = new Set([...main.clippedPaths, ...testSection.clippedPaths]);
  const omitted = new Set([...main.skippedFiles, ...testSection.skippedFiles]);
  const inventory: InventoryEntry[] = patches.map((p) => ({
    path: p.path,
    additions: p.additions,
    deletions: p.deletions,
    shown: omitted.has(p.path)
      ? "omitted"
      : clipped.has(p.path)
        ? "clipped"
        : isTestPath(p.path)
          ? "test"
          : "full",
  }));
  return {
    diff: main.compressed,
    testDiff: testSection.compressed,
    inventory,
    fullyShown: patches.length - clipped.size - omitted.size,
    clipped: clipped.size,
    omitted: omitted.size,
    testFiles: tests.length,
  };
}

export async function generatePRDescription(
  patches: FilePatch[],
  prMetadata: PRMetadata,
  existingDescription?: string,
  options?: GeneratePRDescriptionOptions,
): Promise<GenerateDescriptionResult> {
  const startedAt = Date.now();
  const abortSignal = options?.abortSignal;
  const evidence = buildEvidence(patches);

  const modelConfig = resolveModelConfig();
  const modelName = getModelDisplayName(modelConfig);

  const incremental = options?.incremental === true;
  const investigation = options?.investigation;
  const range = investigation?.commitRange;
  const commits = range ? await untilAborted(readPrCommitSubjects(range), abortSignal) : null;

  const inventory = formatPathInventory(evidence.inventory);
  const tickets = formatTickets(options?.tickets ?? []);
  const hasPrior = (existingDescription?.trim() ?? "").length > 0;
  const coverage: DescriptionCoverage = {
    files: patches.length,
    fullyShown: evidence.fullyShown,
    clipped: evidence.clipped,
    omitted: evidence.omitted,
    testFiles: evidence.testFiles,
    inventoryListed: inventory.listed,
    inventoryOmitted: inventory.omitted,
    ticketsIncluded: tickets.included,
    ticketsOmitted: tickets.omitted,
    commitSubjects: commits ? commits.length : null,
    priorBody: hasPrior ? (incremental ? "augment" : "replace") : "none",
  };
  const coverageLine =
    `${coverage.files} changed files: ${coverage.fullyShown} shown in full, ` +
    `${coverage.clipped} cut short, ${coverage.omitted} left out of the diff. ` +
    `${coverage.inventoryOmitted} paths beyond the inventory limit are not listed.`;
  const userMessage = buildDescriptionUserMessage(evidence.diff, prMetadata, existingDescription, {
    incremental,
    context: {
      coverageLine,
      inventory:
        inventory.text +
        (inventory.omitted > 0 ? `\n… ${inventory.omitted} more changed paths not listed` : ""),
      ...(tickets.text && { tickets: tickets.text }),
      ...(commits && { commits }),
      ...(evidence.testDiff && { testDiff: evidence.testDiff }),
    },
  });

  const maxSteps = Math.max(1, Math.min(MAX_DESCRIPTION_STEPS, options?.maxSteps ?? 1));
  const candidates = maxSteps > 1 ? selectDescriptionTools(investigation?.tools) : {};
  const toolNames = Object.keys(candidates);
  const modelSettings = applyModelConstraints(modelConfig, resolveModelSettings("description"));
  const single = {
    modelConfig,
    system: buildDescriptionSystemPrompt(),
    prompt: userMessage,
    schema: PRDescriptionOutputSchema,
    settings: modelSettings,
    priority: "optional" as const,
    ...(abortSignal && { abortSignal }),
  };

  let response: StructuredResult<PRDescriptionOutput>;
  let stopReason: DescriptionStopReason = "single-call";
  let stats: DescriptionToolStats | undefined;
  let stepsRun = 0;
  if (toolNames.length === 0) {
    response = await generateStructured(single);
    stepsRun = response.steps.length;
  } else {
    const limited = limitDescriptionTools(candidates);
    stats = limited.stats;
    // the final round is tool-free so the run always ends with an answer
    const prepareStep = ({ stepNumber }: { stepNumber: number }) =>
      stepNumber >= maxSteps - 1
        ? { toolChoice: "none" as const, activeTools: [] as string[] }
        : undefined;
    try {
      response = await generateStructured({
        ...single,
        system: buildDescriptionSystemPrompt({
          tools: toolNames,
          searchScope: investigation?.tools?.searchScope ?? "remote",
        }),
        tools: limited.tools,
        maxSteps,
        prepareStep,
        onStepFinish: () => {
          stepsRun++;
        },
      });
      stepsRun = response.steps.length;
      stopReason = stepsRun < maxSteps ? "answered" : "step-cap";
    } catch (err) {
      if (!isUnsupportedToolError(err) || abortSignal?.aborted || stepsRun >= maxSteps) throw err;
      log.info({ model: modelName }, "model rejected tools; writing the description without them");
      response = await generateStructured(single);
      stepsRun += response.steps.length;
      stopReason = "tools-unsupported";
    }
  }

  const parsed = response.object;
  if (!parsed) throw new Error("description generation returned no parseable object");
  const tokenCount = response.usage.totalTokens ?? 0;

  log.info(
    {
      model: modelName,
      steps: stepsRun,
      maxSteps,
      tools: toolNames,
      toolCalls: stats
        ? {
            executed: stats.executed,
            rejected: stats.rejected,
            failed: stats.failed,
            returnedChars: stats.returnedChars,
            byTool: stats.byTool,
          }
        : undefined,
      durationMs: Date.now() - startedAt,
      tokens: tokenCount,
      coverage,
      stopReason,
    },
    "drafted description",
  );

  return {
    markdown: formatDescription(parsed, existingDescription, { incremental }),
    modelUsed: modelName,
    tokenCount,
    coverage,
  };
}
