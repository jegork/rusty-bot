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
  UNSEEN_DIFF_TOOL,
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
import {
  DEFAULT_DESCRIPTION_DIFF_TOKENS,
  MAX_DESCRIPTION_STEPS,
  descriptionDiffTokens,
} from "./budget.js";
import { UnseenDiffs } from "./unseen-diff.js";
import {
  fitBriefingBlocks,
  renderBriefingBlocks,
  validateBriefing,
  type BriefingCoverage,
  type BriefingDrops,
  type BriefingSection,
  type EvidenceLookup,
  type TextCoverage,
} from "./briefing.js";
import {
  classifyDescription,
  descriptionHeaderLength,
  isReplaceable,
  stampDescription,
  type DescriptionStamp,
} from "./ownership.js";
import { renderDiagram, type DiagramFormat } from "./diagram.js";
import type { FilePatch, PRMetadata, TicketInfo } from "../types.js";

const log = logger.child({ module: "description" });

/**
 * carved out of the default diff budget for changed test files, and in the same proportion out of
 * a larger one; what they leave unused goes back
 */
export const TEST_DIFF_RESERVE_TOKENS = 2_000;

/** what the first prompt showed, as counts; only `text` also reflects what lookups added */
export interface DescriptionCoverage {
  files: number;
  /** what a reader is told about */
  text: TextCoverage;
  /** files whose whole diff was in the prompt */
  fullyShown: number;
  clipped: number;
  /** files left out of the diff, including those with no textual diff and filtered ones */
  omitted: number;
  /** files withheld from the writer, by ignore patterns or an ambiguous name; neither listed nor shown */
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
  /** the diff read is known to leave changes out */
  readIncomplete: boolean;
  /** augment when a verified earlier briefing was sent as history; never an old body otherwise */
  priorBody: "none" | "augment";
}

// keyed by the array a provider returned, so each read keeps its own answer and nothing shared
// between reads can carry one read's gap over to another
const incompleteDiffs = new WeakSet<FilePatch[]>();

/** a provider marks a diff it knows leaves changes out: deletions, a cut-off or timed-out listing */
export function markDiffIncomplete(patches: FilePatch[]): FilePatch[] {
  incompleteDiffs.add(patches);
  return patches;
}

/** true only for the exact array a provider marked; a filtered copy does not inherit it */
export function isDiffIncomplete(patches: FilePatch[]): boolean {
  return incompleteDiffs.has(patches);
}

export type DescriptionStopReason =
  "single-call" | "answered" | "step-cap" | "tools-unsupported" | "failed" | "aborted";

export interface GenerateDescriptionResult {
  /** the final description, header included, already fitted to the platform's length limit */
  markdown: string;
  /** true when evidence was hidden, cut short or left out, or sections were dropped to fit */
  partial: boolean;
  modelUsed: string;
  tokenCount: number;
  coverage: DescriptionCoverage;
}

/** the one ownership policy: empty, a short placeholder or an untouched v2 body may be replaced */
export function shouldGenerateDescription(currentDescription: string): boolean {
  return isReplaceable(classifyDescription(currentDescription));
}

/** the mandatory sections cannot fit the platform's limit, so nothing is published */
export class DescriptionTooLongError extends Error {
  constructor(maxLength: number) {
    super(`the mandatory description sections do not fit in ${maxLength} characters`);
    this.name = "DescriptionTooLongError";
  }
}

/**
 * what the first prompt left out, hidden and binary files included. it only sets the partial flag:
 * a later run must not extend this body as if it covered the whole PR, even when a lookup closed
 * the gap or a reader need not be told of it
 */
interface PromptGaps {
  clipped: number;
  omitted: number;
  inventoryOmitted?: number;
}

export interface FormatDescriptionOptions {
  /** the revision the description is written for, recorded in its header */
  stamp: DescriptionStamp;
  /** this run's evidence ids, so claims can point at their sources; risks without one are left out */
  evidence?: EvidenceLookup;
  /** what the writer did not see in full, for the coverage caveat and the partial flag */
  coverage?: BriefingCoverage & PromptGaps;
  /** how the platform shows a diagram; defaults to readable text */
  diagramFormat?: DiagramFormat;
  /** the platform's limit on the whole description, in JS string length */
  maxLength?: number;
}

export interface RenderedDescription {
  markdown: string;
  partial: boolean;
  /** sections left out to fit the length limit, in the order they were dropped */
  dropped: BriefingSection[];
}

function coverageIsPartial(coverage: FormatDescriptionOptions["coverage"]): boolean {
  if (!coverage) return false;
  return (
    (coverage.readIncomplete === true ? 1 : 0) +
      coverage.clipped +
      coverage.omitted +
      coverage.ticketsOmitted +
      coverage.ticketsClipped +
      (coverage.inventoryOmitted ?? 0) >
    0
  );
}

/** the final description: a header whose checksum covers exactly the body that follows it */
export function renderDescription(
  output: PRDescriptionOutput,
  options: FormatDescriptionOptions,
): RenderedDescription {
  const evidence = options.evidence;
  const blocks = renderBriefingBlocks(output, {
    ...(evidence && { evidence }),
    ...(options.coverage && { coverage: options.coverage }),
    howItWorks: renderDiagram(output.diagram, options.diagramFormat ?? "text", evidence),
  });
  // a header with nothing to open on would replace a description with an empty one
  if (blocks[0]?.section !== "summary") throw new Error("description has no usable summary");
  // the header and its line feed are reserved before any block is placed
  const room =
    options.maxLength === undefined
      ? Number.POSITIVE_INFINITY
      : options.maxLength - descriptionHeaderLength(options.stamp) - 1;
  const fitted = fitBriefingBlocks(blocks, room);
  if (!fitted) throw new DescriptionTooLongError(options.maxLength ?? 0);
  const body = fitted.blocks.map((b) => b.markdown).join("\n\n");
  const partial = coverageIsPartial(options.coverage) || fitted.dropped.length > 0;
  return {
    markdown: stampDescription(options.stamp, partial, body),
    partial,
    dropped: fitted.dropped,
  };
}

export function formatDescription(
  output: PRDescriptionOutput,
  options: FormatDescriptionOptions,
): string {
  return renderDescription(output, options).markdown;
}

export interface GeneratePRDescriptionOptions {
  /** the revision the patches were read at; recorded in the header of the result */
  stamp: DescriptionStamp;
  /** the platform's limit on the whole description, in JS string length */
  maxLength?: number;
  abortSignal?: AbortSignal;
  /** read-only view of the run's shared investigation resources; never closes or indexes anything */
  investigation?: DescriptionInvestigationView;
  /** tickets the run already resolved; never fetched again here */
  tickets?: TicketInfo[];
  /** model rounds including the final tool-free one; defaults to 1, a single call without tools */
  maxSteps?: number;
  /** changed files withheld from the writer, by ignore patterns or an ambiguous name; counted as omitted, never named */
  filteredOut?: number;
  /** the diff read is known to leave changes out; the result is then marked partial */
  incompleteInput?: boolean;
  /** how the platform shows a diagram; defaults to readable text */
  diagramFormat?: DiagramFormat;
}

export interface DescriptionInvestigationView {
  /** true when file reads are not pinned to the PR head (branch fallback or workspace HEAD) */
  readonly approximate: boolean;
  /** reads a PR-head file through the run's shared cache */
  getFileContent(path: string): Promise<string | null>;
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
  /** changed text files, readable or not; binaries are not among them */
  textFiles: number;
  /** text files with counted changes but no diff to show or look up */
  textWithoutDiff: number;
  unseen: UnseenDiffs;
}

function hasTextualDiff(p: FilePatch): boolean {
  return p.hunks.some((h) => h.content.trim() !== "");
}

// changed tests get their own section so callers of a changed contract can be seen in use;
// each file appears in exactly one section, and budget a section leaves unused goes to the other
function buildEvidence(patches: FilePatch[], diffTokens: number): DescriptionEvidence {
  const testReserve = Math.round(
    (TEST_DIFF_RESERVE_TOKENS * diffTokens) / DEFAULT_DESCRIPTION_DIFF_TOKENS,
  );
  const withDiff = patches.filter(hasTextualDiff);
  const tests = withDiff.filter((p) => isTestPath(p.path));
  const others = withDiff.filter((p) => !isTestPath(p.path));
  // hunk ids are printed and budgeted by the compressor and recorded only for hunks it showed
  const map = new DescriptionEvidenceMap();
  const testFirst = compressDiffLabelled(tests, testReserve, map.hunkLabel);
  const main = compressDiffLabelled(others, diffTokens - testFirst.usedTokens, map.hunkLabel);
  const testComplete = testFirst.clippedPaths.length === 0 && testFirst.skippedFiles.length === 0;
  const testSection = testComplete
    ? testFirst
    : compressDiffLabelled(tests, diffTokens - main.usedTokens, map.hunkLabel);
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
  const isText = (p: FilePatch) => !p.isBinary;
  const textWithoutDiff = patches.filter(
    (p) => isText(p) && !hasTextualDiff(p) && p.additions + p.deletions > 0,
  ).length;
  return {
    map,
    unseen: new UnseenDiffs(
      [...main.unseen, ...testSection.unseen].filter((u) => isText(u.patch)),
      map,
    ),
    textFiles: withDiff.filter(isText).length + textWithoutDiff,
    textWithoutDiff,
    diff: main.compressed,
    testDiff: testSection.compressed,
    inventory,
    fullyShown: inventory.filter((e) => e.shown === "full" || e.shown === "test").length,
    clipped: clipped.size,
    omitted: inventory.filter((e) => e.shown === "omitted").length,
    testFiles: tests.length,
  };
}

// a list too long to hold every path names first the files a lookup can still open
function listPaths(entries: InventoryEntry[]): ReturnType<typeof formatPathInventory> {
  const inventory = formatPathInventory(entries);
  if (inventory.omitted === 0) return inventory;
  const unseen = (e: InventoryEntry) => e.shown === "clipped" || e.shown === "omitted";
  return formatPathInventory([...entries.filter(unseen), ...entries.filter((e) => !unseen(e))]);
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
  /** the verified earlier briefing, header stripped; given only when the patches are its delta */
  priorBriefing: string | undefined,
  options: GeneratePRDescriptionOptions,
): Promise<GenerateDescriptionResult> {
  const startedAt = Date.now();
  const abortSignal = options.abortSignal;
  const modelConfig = resolveModelConfig();
  const evidence = buildEvidence(patches, descriptionDiffTokens(patches, modelConfig));
  const modelName = getModelDisplayName(modelConfig);

  const investigation = options.investigation;
  const range = investigation?.commitRange;
  const tickets = formatTickets(options.tickets ?? []);
  for (const t of (options.tickets ?? []).slice(0, tickets.included)) evidence.map.addTicket(t.id);
  const augment = (priorBriefing?.trim() ?? "").length > 0;
  const filtered = Math.max(0, options.filteredOut ?? 0);

  const maxSteps = Math.max(1, Math.min(MAX_DESCRIPTION_STEPS, options.maxSteps ?? 1));
  const candidates = maxSteps > 1 ? selectDescriptionTools(investigation?.tools) : {};
  if (maxSteps > 1 && evidence.unseen.size > 0) {
    candidates[UNSEEN_DIFF_TOOL] = evidence.unseen.tool();
  }
  const textCoverage = (): TextCoverage => {
    const { clipped, omitted } = evidence.unseen.remaining();
    return { files: evidence.textFiles, clipped, omitted: omitted + evidence.textWithoutDiff };
  };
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
  let rendered: RenderedDescription;
  let drops: BriefingDrops;
  try {
    const commits = range ? await untilAborted(readPrCommitSubjects(range), abortSignal) : null;
    const inventory = listPaths(evidence.inventory);
    const promptCoverage: DescriptionCoverage = {
      files: patches.length + filtered,
      text: textCoverage(),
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
      readIncomplete: options.incompleteInput === true,
      priorBody: augment ? "augment" : "none",
    };
    coverage = promptCoverage;
    const coverageLine =
      `${coverage.files} changed files: ${coverage.fullyShown} shown in full, ` +
      `${coverage.clipped} cut short, ${coverage.omitted} left out of the diff` +
      (filtered > 0 ? ` (${filtered} withheld and not listed)` : "") +
      `. ${coverage.inventoryOmitted} paths beyond the inventory limit are not listed.` +
      (coverage.readIncomplete
        ? " The diff available to the writer does not show every change; some, such as deleted files, are missing."
        : "");
    const userMessage = buildDescriptionUserMessage(evidence.diff, prMetadata, priorBriefing, {
      context: {
        coverageLine,
        inventory: inventory.text,
        ...(tickets.text && { tickets: tickets.text }),
        ...(commits && { commits }),
        ...(evidence.testDiff && { testDiff: evidence.testDiff }),
      },
    });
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
      const limited = limitDescriptionTools(candidates, evidence.map, (output) =>
        evidence.unseen.confirm(output),
      );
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
        evidence.unseen.reset();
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
    finalCoverage = coverage = { ...promptCoverage, text: textCoverage() };
    const validated = validateBriefing(parsed, evidence.map);
    drops = validated.drops;
    rendered = renderDescription(validated.briefing, {
      stamp: options.stamp,
      evidence: evidence.map,
      coverage: finalCoverage,
      diagramFormat: options.diagramFormat ?? "text",
      ...(options.maxLength !== undefined && { maxLength: options.maxLength }),
    });
  } catch (err) {
    stopReason = abortSignal?.aborted ? "aborted" : "failed";
    // the caller owns the warning; this is the run's one bounded summary
    log.info({ ...summary(), error: errorName(err) }, "description draft failed");
    throw err;
  }

  log.info(
    {
      ...summary(),
      evidenceIds: evidence.map.size,
      dropped: drops,
      partial: rendered.partial,
      droppedSections: rendered.dropped,
    },
    "drafted description",
  );
  return {
    markdown: rendered.markdown,
    partial: rendered.partial,
    modelUsed: modelName,
    tokenCount,
    coverage: finalCoverage,
  };
}
