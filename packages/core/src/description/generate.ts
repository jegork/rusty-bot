import { compressDiffLabelled } from "../diff/compress.js";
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
  DescriptionEvidenceMap,
  type DescriptionCommitRange,
  type DescriptionToolFactories,
  type DescriptionToolStats,
} from "./investigate.js";
import { MAX_DESCRIPTION_STEPS } from "./budget.js";
import {
  renderBriefingBlocks,
  validateBriefing,
  type BriefingDrops,
  type EvidenceLookup,
} from "./briefing.js";
import { renderDiagram, type DiagramFormat } from "./diagram.js";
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
  /** files left out of the diff, including those with no textual diff and filtered ones */
  omitted: number;
  /** files excluded by ignore patterns; neither listed nor shown */
  filtered: number;
  testFiles: number;
  inventoryListed: number;
  inventoryOmitted: number;
  ticketsIncluded: number;
  ticketsOmitted: number;
  /** tickets shown only in part */
  ticketsClipped: number;
  /** null when the PR's own commits could not be read */
  commitSubjects: number | null;
  priorBody: "none" | "replace" | "augment";
}

export type DescriptionStopReason =
  "single-call" | "answered" | "step-cap" | "tools-unsupported" | "failed" | "aborted";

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
  /** this run's evidence ids, so claims can point at their sources; risks without one are left out */
  evidence?: EvidenceLookup;
  /** what the writer did not see in full, for the coverage caveat */
  coverage?: DescriptionCoverage;
  /** how the platform shows a diagram; defaults to readable text */
  diagramFormat?: DiagramFormat;
}

export function formatDescription(
  output: PRDescriptionOutput,
  originalDescription?: string,
  options?: FormatDescriptionOptions,
): string {
  const evidence = options?.evidence;
  const blocks = renderBriefingBlocks(output, {
    ...(evidence && { evidence }),
    ...(options?.coverage && { coverage: options.coverage }),
    howItWorks: renderDiagram(output.diagram, options?.diagramFormat ?? "text", evidence),
  });
  // a marker with nothing to open on would replace a description with an empty one
  if (blocks[0]?.section !== "summary") throw new Error("description has no usable summary");
  const parts: string[] = [DESCRIPTION_MARKER, ...blocks.map((b) => b.markdown)];

  // augment mode skips the wrap entirely: the model's output already merged the
  // prior description's content, so re-attaching it would duplicate everything
  // AND keep growing one nested <details> deeper on every incremental push.
  const skipOriginalWrap = options?.incremental === true;
  const stripped =
    !skipOriginalWrap && originalDescription ? stripBotMarker(originalDescription) : "";
  if (stripped.length > 0) {
    parts.push(
      ["<details>", "<summary>Original description</summary>", "", stripped, "", "</details>"].join(
        "\n",
      ),
    );
  }

  return parts.join("\n\n") + "\n";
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
  /** changed files left out by ignore patterns; counted as omitted, never named */
  filteredOut?: number;
  /** how the platform shows a diagram; defaults to readable text */
  diagramFormat?: DiagramFormat;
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
  /** ids for every hunk shown below, filled in further as tickets and lookups are added */
  map: DescriptionEvidenceMap;
  diff: string;
  testDiff: string;
  inventory: InventoryEntry[];
  fullyShown: number;
  clipped: number;
  omitted: number;
  testFiles: number;
}

function hasTextualDiff(p: FilePatch): boolean {
  return p.hunks.some((h) => h.content.trim() !== "");
}

// changed tests get their own section so callers of a changed contract can be seen in use;
// each file appears in exactly one section, and budget a section leaves unused goes to the other
function buildEvidence(patches: FilePatch[]): DescriptionEvidence {
  const withDiff = patches.filter(hasTextualDiff);
  const tests = withDiff.filter((p) => isTestPath(p.path));
  const others = withDiff.filter((p) => !isTestPath(p.path));
  // hunk ids are printed and budgeted by the compressor and recorded only for hunks it showed
  const map = new DescriptionEvidenceMap();
  const testFirst = compressDiffLabelled(tests, TEST_DIFF_RESERVE_TOKENS, map.hunkLabel);
  const main = compressDiffLabelled(
    others,
    MAX_DESCRIPTION_TOKENS - testFirst.usedTokens,
    map.hunkLabel,
  );
  const testComplete = testFirst.clippedPaths.length === 0 && testFirst.skippedFiles.length === 0;
  const testSection = testComplete
    ? testFirst
    : compressDiffLabelled(tests, MAX_DESCRIPTION_TOKENS - main.usedTokens, map.hunkLabel);
  map.addEmittedHunks(main.emittedHunks, "hunk");
  map.addEmittedHunks(testSection.emittedHunks, "test-hunk");

  const clipped = new Set([...main.clippedPaths, ...testSection.clippedPaths]);
  // a heading alone says nothing about the change, so it never counts as shown
  const omitted = new Set([
    ...main.skippedFiles,
    ...testSection.skippedFiles,
    ...patches.filter((p) => !hasTextualDiff(p)).map((p) => p.path),
  ]);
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
    map,
    diff: main.compressed,
    testDiff: testSection.compressed,
    inventory,
    fullyShown: inventory.filter((e) => e.shown === "full" || e.shown === "test").length,
    clipped: clipped.size,
    omitted: inventory.filter((e) => e.shown === "omitted").length,
    testFiles: tests.length,
  };
}

function errorName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z_]{1,60}$/.test(name) ? name : "unknown";
}

class InvalidToolCallError extends Error {
  constructor() {
    super("the model made a tool call that could not run");
    this.name = "InvalidToolCallError";
  }
}

/** a tool error or invalid call in a round's content; the limiter itself never produces one */
function hasUnmeteredToolResult(step: unknown): boolean {
  const { content, toolCalls } = (step ?? {}) as {
    content?: { type?: unknown }[];
    toolCalls?: { invalid?: unknown }[];
  };
  return (
    (content ?? []).some((part) => part.type === "tool-error") ||
    (toolCalls ?? []).some((call) => call.invalid === true)
  );
}

function stepTokens(step: unknown): number {
  const total = (step as { usage?: { totalTokens?: unknown } } | undefined)?.usage?.totalTokens;
  return typeof total === "number" ? total : 0;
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
  const tickets = formatTickets(options?.tickets ?? []);
  for (const t of (options?.tickets ?? []).slice(0, tickets.included)) evidence.map.addTicket(t.id);
  const hasPrior = (existingDescription?.trim() ?? "").length > 0;
  const filtered = Math.max(0, options?.filteredOut ?? 0);

  const maxSteps = Math.max(1, Math.min(MAX_DESCRIPTION_STEPS, options?.maxSteps ?? 1));
  const candidates = maxSteps > 1 ? selectDescriptionTools(investigation?.tools) : {};
  const toolNames = Object.keys(candidates);
  const modelSettings = applyModelConstraints(modelConfig, resolveModelSettings("description"));

  // usage of every completed round, across a tool-free fallback too
  let stepsRun = 0;
  let tokenCount = 0;
  const onStepFinish = (step: unknown) => {
    stepsRun++;
    tokenCount += stepTokens(step);
  };

  let coverage: DescriptionCoverage | undefined;
  let stopReason: DescriptionStopReason = "single-call";
  let stats: DescriptionToolStats | undefined;
  const summary = () => ({
    model: modelName,
    steps: stepsRun,
    maxSteps,
    tools: toolNames,
    toolCalls: stats && {
      admitted: stats.admitted,
      started: stats.started,
      rejected: stats.rejected,
      failed: stats.failed,
      aborted: stats.aborted,
      returnedChars: stats.returnedChars,
      byTool: stats.byTool,
    },
    durationMs: Date.now() - startedAt,
    tokens: tokenCount,
    coverage,
    stopReason,
  });

  let parsed: PRDescriptionOutput;
  let finalCoverage: DescriptionCoverage;
  let markdown: string;
  let drops: BriefingDrops;
  try {
    const commits = range ? await untilAborted(readPrCommitSubjects(range), abortSignal) : null;
    const inventory = formatPathInventory(evidence.inventory);
    finalCoverage = coverage = {
      files: patches.length + filtered,
      fullyShown: evidence.fullyShown,
      clipped: evidence.clipped,
      omitted: evidence.omitted + filtered,
      filtered,
      testFiles: evidence.testFiles,
      inventoryListed: inventory.listed,
      inventoryOmitted: inventory.omitted,
      ticketsIncluded: tickets.included,
      ticketsOmitted: tickets.omitted,
      ticketsClipped: tickets.clipped,
      commitSubjects: commits ? commits.length : null,
      priorBody: hasPrior ? (incremental ? "augment" : "replace") : "none",
    };
    const coverageLine =
      `${coverage.files} changed files: ${coverage.fullyShown} shown in full, ` +
      `${coverage.clipped} cut short, ${coverage.omitted} left out of the diff` +
      (filtered > 0 ? ` (${filtered} excluded by ignore patterns and not listed)` : "") +
      `. ${coverage.inventoryOmitted} paths beyond the inventory limit are not listed.`;
    const userMessage = buildDescriptionUserMessage(
      evidence.diff,
      prMetadata,
      existingDescription,
      {
        incremental,
        context: {
          coverageLine,
          inventory: inventory.text,
          ...(tickets.text && { tickets: tickets.text }),
          ...(commits && { commits }),
          ...(evidence.testDiff && { testDiff: evidence.testDiff }),
        },
      },
    );
    const single = {
      modelConfig,
      system: buildDescriptionSystemPrompt(),
      prompt: userMessage,
      schema: PRDescriptionOutputSchema,
      settings: modelSettings,
      priority: "optional" as const,
      // a failed round is not sent again; the one retry is the explicit tool-free fallback
      maxRetries: 0,
      onStepFinish,
      ...(abortSignal && { abortSignal }),
    };

    let response: StructuredResult<PRDescriptionOutput>;
    if (toolNames.length === 0) {
      response = await generateStructured(single);
    } else {
      const limited = limitDescriptionTools(candidates, evidence.map);
      stats = limited.stats;
      const prepareStep = ({ stepNumber, steps }: { stepNumber: number; steps: unknown[] }) => {
        // the sdk answers a call it could not run with its own error text, input included,
        // outside the limiter's budget; that never goes to another round
        if (hasUnmeteredToolResult(steps.at(-1))) throw new InvalidToolCallError();
        // the final round is tool-free so the run always ends with an answer
        return stepNumber >= maxSteps - 1
          ? { toolChoice: "none" as const, activeTools: [] as string[] }
          : undefined;
      };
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
        });
        stopReason = stepsRun < maxSteps ? "answered" : "step-cap";
      } catch (err) {
        if (!isUnsupportedToolError(err) || abortSignal?.aborted || stepsRun >= maxSteps) {
          throw err;
        }
        log.info(
          { model: modelName },
          "model rejected tools; writing the description without them",
        );
        // the answer comes from a request that never saw the lookups, so they back nothing
        evidence.map.dropLookups();
        response = await generateStructured(single);
        stopReason = "tools-unsupported";
      }
    }
    // an answer counts only when the last round finished on its own with no pending tool calls;
    // prompt-injected JSON next to a tool call or cut off by length is not a description
    if (
      response.finishReason !== "stop" ||
      response.toolCalls.length > 0 ||
      hasUnmeteredToolResult(response.steps.at(-1)) ||
      !response.object
    ) {
      throw new Error("description generation returned no completed answer");
    }
    parsed = response.object;
    const validated = validateBriefing(parsed, evidence.map);
    drops = validated.drops;
    markdown = formatDescription(validated.briefing, existingDescription, {
      incremental,
      evidence: evidence.map,
      coverage: finalCoverage,
      diagramFormat: options?.diagramFormat ?? "text",
    });
  } catch (err) {
    stopReason = abortSignal?.aborted ? "aborted" : "failed";
    // the caller owns the warning; this is the run's one bounded summary
    log.info({ ...summary(), error: errorName(err) }, "description draft failed");
    throw err;
  }

  log.info({ ...summary(), evidenceIds: evidence.map.size, dropped: drops }, "drafted description");
  return {
    markdown,
    modelUsed: modelName,
    tokenCount,
    coverage: finalCoverage,
  };
}
