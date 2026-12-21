import { withReviewCost } from "./agent/cost.js";
import { applyDesignPass, isDesignPassEnabled } from "./agent/design-pass.js";
import { STRUCTURED_OUTPUT_VALIDATION_ERROR_ID } from "./agent/generate.js";
import { createInvestigationContext } from "./agent/investigation-context.js";
import { runCascadeReview, runMultiCallReview } from "./agent/multi-call.js";
import type { MultiCallReviewOptions } from "./agent/multi-call.js";
import { buildPriorContextFromReview } from "./agent/prior-context.js";
import {
  DEFAULT_MODEL_CONCURRENCY,
  getActiveRequestBudget,
  withRequestBudget,
} from "./agent/request-budget.js";
import {
  compareRiskLevels,
  deriveRiskLevel,
  maxRiskLevel,
  mergeRiskAssessments,
  readRiskLabel,
} from "./agent/risk.js";
import type { RiskLabelResult } from "./agent/risk.js";
import { fetchConventionFile } from "./convention-file.js";
import { resolveDescriptionBudget, type DescriptionBudget } from "./description/budget.js";
import type { DiagramFormat } from "./description/diagram.js";
import {
  createDescriptionToolFactories,
  descriptionPathGuard,
  describeCommitRange,
  untilAborted,
} from "./description/investigate.js";
import {
  generatePRDescription,
  isDiffIncomplete,
  type DescriptionInvestigationView,
  type GenerateDescriptionResult,
} from "./description/generate.js";
import {
  authorIntentText,
  classifyDescription,
  isReplaceable,
  isStampable,
  type DescriptionOwnership,
  type DescriptionStamp,
} from "./description/ownership.js";
import { filterAnchorableFindings } from "./diff/anchor.js";
import { expandContext } from "./diff/context.js";
import { filterFiles } from "./diff/filter.js";
import { summarizeLanguages } from "./diff/language.js";
import { formatSummaryComment } from "./formatter/summary.js";
import { formatMissingRiskLabelComment, formatRiskDisagreementComment } from "./formatter/risk.js";
import { logger } from "./logger.js";
import { loadMcpServerConfigsFromEnv } from "./mcp/client.js";
import { extractChangedFilePaths, runOpenGrep } from "./opengrep/runner.js";
import { GitHistory } from "./repo/history.js";
import { resolveRepoCheckout } from "./repo/resolve.js";
import {
  fetchRepoConfig,
  fetchRiskPrompt,
  type RepoConfig,
  type RiskPolicy,
} from "./repo-config.js";
import { discoverSkills } from "./skills.js";
import { extractTicketRefs } from "./tickets/extract.js";
import { resolveTicketsWithStatus } from "./tickets/resolve.js";
import { generateConventionalTitle, type GenerateTitleResult } from "./title/generate.js";
import { isConventionalTitle } from "./title/parse.js";
import { isCascadeEnabled, runTriage, splitByClassification } from "./triage/triage.js";
import type {
  CapturedRevision,
  FilePatch,
  GitProvider,
  PostSummaryCommentOptions,
  PRMetadata,
  PriorReviewContext,
  ReviewConfig,
  ReviewResult,
  ReviewScope,
  RiskAssessment,
  RiskLevel,
  TicketInfo,
  TicketProvider,
  TicketRef,
  TicketSource,
} from "./types.js";

const log = logger.child({ module: "review-pipeline" });

export interface RunTriagedReviewParams {
  patches: FilePatch[];
  config: ReviewConfig;
  metadata: PRMetadata;
  tickets: TicketInfo[] | undefined;
  /** reads a changed file for context expansion */
  fetchSourceFile: (path: string) => Promise<string | null>;
  options: MultiCallReviewOptions;
}

/** triage into a cascade review when enabled, otherwise (or if triage fails) a full multi-call review. */
export async function runTriagedReview(params: RunTriagedReviewParams): Promise<ReviewResult> {
  return withReviewCost(() => runReviewPasses(params));
}

async function runReviewPasses(params: RunTriagedReviewParams): Promise<ReviewResult> {
  const { patches, config, metadata, tickets, fetchSourceFile, options } = params;

  if (isCascadeEnabled()) {
    log.info({ fileCount: patches.length }, "cascade enabled, running triage");

    let triageResult;
    try {
      triageResult = await runTriage(patches, options.openGrepFindings);
    } catch (err) {
      log.warn({ err }, "triage failed, falling back to full review");
    }

    if (triageResult) {
      const { skip, skim, deepReview } = splitByClassification(patches, triageResult.files);
      log.info(
        { skipped: skip.length, skimmed: skim.length, deepReview: deepReview.length },
        "triage classification",
      );

      const expandedDeep = await expandContext(deepReview, fetchSourceFile);
      const review = await runCascadeReview(skim, expandedDeep, config, metadata, tickets, options);
      review.triageStats = {
        filesSkipped: skip.length,
        filesSkimmed: skim.length,
        filesDeepReviewed: deepReview.length,
        triageModelUsed: triageResult.modelUsed,
        triageTokenCount: triageResult.tokenCount,
      };
      return review;
    }
  }

  const expanded = await expandContext(patches, fetchSourceFile);
  return runMultiCallReview(expanded, config, metadata, tickets, options);
}

export interface IncrementalState {
  /** the revision the previous review covered, read from its summary comment */
  lastReviewed: string | null;
  /** the revision this review covers; embedded in the summary for the next run */
  current: string | null;
}

/** how a platform identifies a reviewed revision: a commit sha, or an ADO iteration id. */
export interface IncrementalStrategy {
  /** must not throw: a failed read means a full review. `enabled` is false when incremental review is off. */
  readState(metadata: PRMetadata, enabled: boolean): Promise<IncrementalState>;
  /**
   * the diff between two revisions; null when it cannot be computed. throws, rather than
   * falling back, when `current` is not the head this run captured in `metadata`
   */
  getDiffSince(
    lastReviewed: string,
    current: string | null,
    metadata: PRMetadata,
  ): Promise<FilePatch[] | null>;
  /** summary comment options that record `current` as reviewed */
  marker(current: string): PostSummaryCommentOptions;
  /**
   * whether target-branch commits entered the PR between the two revisions (a
   * merge of the target, or a rebase onto it), seen as the PR's merge base
   * moving. only `false` keeps a run incremental; `true`, `null`, a thrown
   * error, or an omitted method falls back to a full PR review.
   */
  targetMergedSince?(
    lastReviewed: string,
    current: string,
    metadata: PRMetadata,
  ): Promise<boolean | null>;
  /**
   * the whole PR's diff at `current` (the latest when null), with the revision it was read at
   * so that one is rechecked before cleanup; without it the provider's getDiff runs
   */
  getFullDiff?(
    current: string | null,
    metadata: PRMetadata,
  ): Promise<{ patches: FilePatch[]; revision: string | null }>;
  /** whether `current` is still the PR's latest revision; checked before old threads close. may throw */
  isStillCurrent?(current: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * the whole PR at `current` for the description writer alone, with the revision it was read at.
   * must not touch state the review's writes rely on, such as inline-comment anchors
   */
  readWriterBaseline?(
    current: string,
    metadata: PRMetadata,
    signal: AbortSignal,
  ): Promise<{ patches: FilePatch[]; revision: string | null }>;
}

export function headShaIncremental(provider: GitProvider): IncrementalStrategy {
  return {
    async readState(metadata, enabled) {
      const current = metadata.headSha ?? null;
      if (!enabled || !current) return { lastReviewed: null, current };
      try {
        return { lastReviewed: (await provider.getLastReviewedSha?.()) ?? null, current };
      } catch (err) {
        log.warn({ err }, "failed to read last-reviewed sha, falling back to full review");
        return { lastReviewed: null, current };
      }
    },
    async getDiffSince(lastReviewed, current) {
      if (!current) return null;
      return (await provider.getDiffSinceSha?.(lastReviewed, current)) ?? null;
    },
    marker: (current) => ({ lastReviewedSha: current }),
    async targetMergedSince(lastReviewed, current, metadata) {
      if (!provider.getMergeBase) return null;
      const [before, after] = await Promise.all([
        provider.getMergeBase(metadata.targetBranch, lastReviewed),
        provider.getMergeBase(metadata.targetBranch, current),
      ]);
      return before && after ? before !== after : null;
    },
  };
}

// incremental runs after which the next run reviews the whole PR, so code that
// arrived across several pushes is seen side by side at least this often
const FULL_REVIEW_EVERY = 5;

interface ResolvedScope {
  scope: ReviewScope;
  patches: FilePatch[];
  /** the revision the patches were read at, when known */
  readAt: string | null;
}

type MergeBaseStatus = "unchanged" | "changed" | "unknown";

async function checkMergeBaseStatus(
  incremental: IncrementalStrategy,
  lastReviewed: string,
  current: string | null,
  metadata: PRMetadata,
): Promise<MergeBaseStatus> {
  if (!current || !incremental.targetMergedSince) {
    log.info(
      { lastReviewed, current, targetBranch: metadata.targetBranch },
      "cannot verify whether the target branch was merged in; falling back to full review",
    );
    return "unknown";
  }
  try {
    const merged = await incremental.targetMergedSince(lastReviewed, current, metadata);
    if (merged === false) return "unchanged";
    if (merged === true) return "changed";
    log.info(
      { lastReviewed, current, targetBranch: metadata.targetBranch },
      "could not verify whether the target branch was merged in; falling back to full review",
    );
    return "unknown";
  } catch (err) {
    log.warn(
      { err, lastReviewed, current, targetBranch: metadata.targetBranch },
      "failed to check for a target branch merge; falling back to full review",
    );
    return "unknown";
  }
}

async function resolveReviewScope(
  platform: ReviewPlatform,
  metadata: PRMetadata,
  lastReviewed: string | null,
  current: string | null,
  priorContext: PriorReviewContext | null,
): Promise<ResolvedScope> {
  const { provider, incremental } = platform;
  const full = async (reason: string): Promise<ResolvedScope> => {
    const scope: ReviewScope = { mode: "full", reason };
    if (!incremental.getFullDiff) {
      return { scope, patches: await provider.getDiff(), readAt: current };
    }
    const { patches, revision } = await incremental.getFullDiff(current, metadata);
    return { scope, patches, readAt: revision ?? current };
  };

  if (!lastReviewed) {
    return full(platform.incrementalReview ? "first review" : "incremental review is off");
  }

  const priorRuns = priorContext?.incrementalRuns ?? 0;
  if (priorRuns >= FULL_REVIEW_EVERY) {
    return full(`${priorRuns} incremental reviews since the last whole-PR review`);
  }

  // a delta after a target merge carries the target's own changes, which are
  // not this PR's code; only proceed incrementally when the merge base is
  // proven unchanged
  const mergeBaseStatus = await checkMergeBaseStatus(incremental, lastReviewed, current, metadata);
  switch (mergeBaseStatus) {
    case "changed":
      return full(`${metadata.targetBranch} was merged in since the last review`);
    case "unknown":
      return full(
        `could not verify whether ${metadata.targetBranch} was merged in since the last review`,
      );
    case "unchanged":
      break;
    default: {
      const _exhaustive: never = mergeBaseStatus;
      return _exhaustive;
    }
  }

  const delta = await incremental.getDiffSince(lastReviewed, current, metadata);
  if (!delta) return full("the changes since the last review could not be computed");

  return {
    scope: { mode: "incremental", reason: "re-review of new commits" },
    patches: delta,
    readAt: current,
  };
}

/** the PR head moved, vanished or could not be rechecked while this run captured its inputs */
export class StaleRevisionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StaleRevisionError";
  }
}

// detects drift between metadata capture and the full diff; not an atomic snapshot
async function assertHeadUnchanged(provider: GitProvider, captured: PRMetadata): Promise<void> {
  const expected = { headSha: captured.headSha ?? "", targetBranch: captured.targetBranch };
  let reason: string | null;
  try {
    reason = provider.checkRevisionUnchanged
      ? await provider.checkRevisionUnchanged(expected)
      : describeMetadataDrift(expected, await provider.getPRMetadata());
  } catch {
    // the upstream error can carry a response body, so it is dropped, not attached as a cause
    throw new StaleRevisionError(
      `could not recheck the PR head after reading the diff (expected ${expected.headSha}); ` +
        "stopping instead of reviewing a possibly stale revision",
    );
  }
  if (reason) {
    throw new StaleRevisionError(
      `${reason}; stopping so a run for the current revision can review it`,
    );
  }
}

// a revision pushed while this run read its diff must not have its threads closed by a stale run
async function assertStillCurrent(
  incremental: IncrementalStrategy,
  current: string,
): Promise<void> {
  let stillCurrent: boolean;
  try {
    stillCurrent = (await incremental.isStillCurrent?.(current)) ?? true;
  } catch {
    // dropped, not attached as a cause: the upstream error can carry a response body
    throw new StaleRevisionError(
      `could not confirm revision ${current} is still the latest; stopping before any thread is closed`,
    );
  }
  if (!stillCurrent) {
    throw new StaleRevisionError(
      `revision ${current} is no longer the latest; stopping so a run for the newer revision can review it`,
    );
  }
}

function describeMetadataDrift(expected: CapturedRevision, fresh: PRMetadata): string | null {
  if (!fresh.headSha) {
    return `the PR head sha disappeared after reading the diff (expected ${expected.headSha})`;
  }
  if (fresh.headSha !== expected.headSha) {
    return `the PR head moved from ${expected.headSha} to ${fresh.headSha} while the diff was read`;
  }
  if (fresh.targetBranch !== expected.targetBranch) {
    return `the PR target changed from ${expected.targetBranch} to ${fresh.targetBranch} while the diff was read`;
  }
  return null;
}

/** everything that differs between one CI platform and another. */
export interface ReviewPlatform {
  /** what the platform calls a change, for log messages */
  label: "PR" | "MR";
  provider: GitProvider;
  config: ReviewConfig;
  failOnCritical: boolean;
  incrementalReview: boolean;
  renameTitleToConventional: boolean;
  generateDescription: boolean;
  /** how a generated description shows its diagram; text unless the platform renders mermaid */
  descriptionDiagramFormat?: DiagramFormat;
  maxTokens: number;
  /** where the CI job checked out the repository, if anywhere */
  workspacePath: string | undefined;
  /** Authorization header value for fetching the PR head into the workspace */
  fetchAuthHeader: string | undefined;
  incremental: IncrementalStrategy;
  ticketSource: TicketSource;
  getLinkedTicketIds(): Promise<string[]>;
  buildTicketProviders(refs: TicketRef[]): Map<string, TicketProvider>;
  /** adjusts refs extracted from the description, e.g. bare #N belongs to GitLab on GitLab */
  normalizeTicketRefs?(refs: TicketRef[]): TicketRef[];
  /** risk policy from the platform's env; the repo's `.rusty-bot.json` overrides it when present */
  riskPolicy?: RiskPolicy;
}

// a label read that fails for transport reasons must not fail the PR, and a
// platform without labels cannot enforce one: both read as "could not check"
async function readAuthorRiskLabel(
  provider: GitProvider,
  risk: RiskPolicy | undefined,
): Promise<RiskLabelResult | null> {
  if (!risk?.enabled || !provider.getLabels) return null;
  try {
    const labels = await provider.getLabels();
    const result = readRiskLabel(labels, risk.labelPrefix);
    log.info({ labels, result }, "read author risk label");
    return result;
  } catch (err) {
    log.warn({ err }, "failed to read PR labels; skipping risk label enforcement");
    return null;
  }
}

function authorLevelOf(authorRisk: RiskLabelResult | null): RiskLevel | null {
  return authorRisk?.status === "ok" ? authorRisk.level : null;
}

async function enforceRiskLabel(
  provider: GitProvider,
  risk: RiskPolicy | undefined,
  authorRisk: RiskLabelResult | null,
): Promise<boolean> {
  if (!risk?.requireLabel || authorRisk === null || authorRisk.status === "ok") return true;
  await provider.postStandaloneComment?.(
    formatMissingRiskLabelComment(authorRisk, risk.labelPrefix),
    { tag: RISK_LABEL_TAG },
  );
  log.warn({ status: authorRisk.status }, "PR has no usable risk label");
  return false;
}

// a gate, so it fails closed: a reviewer that cannot be added throws and fails
// the run. only an unsupported platform is let through, with a warning. the
// bot's level is derived here with the current rules, because on the skip paths
// the assessment is the stored one and its level may come from older rules
async function applyRiskLevelActions(
  provider: GitProvider,
  risk: RiskPolicy | undefined,
  authorLevel: RiskLevel | null,
  botAssessment: RiskAssessment | undefined,
): Promise<void> {
  if (!risk?.enabled || !risk.onLevel) return;
  const botLevel = botAssessment ? deriveRiskLevel(botAssessment, risk.rules) : undefined;
  const level = maxRiskLevel(authorLevel, botLevel);
  if (!level) return;
  const reviewers = risk.onLevel[level]?.requiredReviewers;
  if (!reviewers) return;
  if (!provider.addRequiredReviewers) {
    log.warn(
      { level, reviewers },
      "risk.onLevel.requiredReviewers is not supported on this platform; skipping",
    );
    return;
  }
  const result = await provider.addRequiredReviewers(reviewers);
  log.info({ level, authorLevel, botLevel, ...result }, "applied risk level actions");
}

const RISK_LABEL_TAG = "risk-label";
const RISK_DISAGREEMENT_TAG = "risk-disagreement";

// the strict reader tells a missing file from a failed read, so a transient
// error fails the run instead of switching a policy off for that run
function strictReader(provider: GitProvider) {
  return (path: string, ref: string) =>
    provider.readFile ? provider.readFile(path, ref) : provider.getFileContent(path, ref);
}

/** the policy file is read from the target branch, so a PR cannot relax the gate that reviews it */
async function resolveRiskPolicy(
  platform: ReviewPlatform,
  metadata: PRMetadata,
  config: ReviewConfig,
  repoConfig: RepoConfig | null,
): Promise<RiskPolicy | undefined> {
  const getFileContent = strictReader(platform.provider);
  const risk = repoConfig?.risk ?? platform.riskPolicy;
  if (!risk) return undefined;
  config.assessRisk = risk.enabled;
  config.riskReasons = risk.reasons;
  config.riskRules = risk.rules;
  if (risk.enabled && risk.promptFile) {
    config.riskPrompt = await fetchRiskPrompt(
      getFileContent,
      metadata.targetBranch,
      risk.promptFile,
    );
  }
  log.info(
    { source: repoConfig?.risk ? "repo config" : "env", enabled: risk.enabled },
    "resolved risk policy",
  );
  return risk;
}

const TITLE_GENERATION_TIMEOUT_MS = 30_000;

type OptionalOperation =
  "title-draft" | "title-publish" | "description-draft" | "description-publish";

type OptionalErrorCategory = "timeout" | "aborted" | "validation" | "http" | "network" | "unknown";

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function readNumericStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const record = err as { statusCode?: unknown; status?: unknown };
  for (const candidate of [record.statusCode, record.status]) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

function classifyOptionalError(
  err: unknown,
  statusCode: number | undefined,
): OptionalErrorCategory {
  if (typeof err === "object" && err !== null) {
    const record = err as { name?: unknown; code?: unknown; id?: unknown };
    const name = typeof record.name === "string" ? record.name : "";
    const code = typeof record.code === "string" ? record.code : "";
    if (name === "TimeoutError" || TIMEOUT_ERROR_CODES.has(code)) return "timeout";
    if (name === "AbortError") return "aborted";
    if (
      name === "ZodError" ||
      name === "AI_NoObjectGeneratedError" ||
      name === "AI_NoOutputGeneratedError" ||
      record.id === STRUCTURED_OUTPUT_VALIDATION_ERROR_ID
    ) {
      return "validation";
    }
    if (statusCode !== undefined) return "http";
    if (NETWORK_ERROR_CODES.has(code)) return "network";
  }
  return "unknown";
}

// never copy upstream error messages or thrown strings into optional warnings:
// platform SDKs embed raw response bodies (including private repo content) in Error.message
function summarizeOptionalFailure(
  operation: OptionalOperation,
  err: unknown,
): { operation: OptionalOperation; category: OptionalErrorCategory; statusCode?: number } {
  const statusCode = readNumericStatus(err);
  const category = classifyOptionalError(err, statusCode);
  return {
    operation,
    category,
    ...(statusCode !== undefined && { statusCode }),
  };
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function waitForGateOrAbort(gate: Promise<unknown>, abortSignal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (isSignalAborted(abortSignal)) {
      resolve(false);
      return;
    }
    const onAbort = () => resolve(false);
    abortSignal.addEventListener("abort", onAbort, { once: true });
    gate.then(
      () => {
        abortSignal.removeEventListener("abort", onAbort);
        resolve(!isSignalAborted(abortSignal));
      },
      () => {
        abortSignal.removeEventListener("abort", onAbort);
        resolve(false);
      },
    );
  });
}

function createDeadlineSignal(
  parent: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup?: () => void } {
  const controller = new AbortController();
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal };
  }
  const onParentAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

// generated prose, and anything opening with a bot marker, must not act as author intent on
// reruns: it is kept out of review prompts and ticket extraction. a plain human body is kept
function buildReviewMetadata(original: PRMetadata, ownership: DescriptionOwnership): PRMetadata {
  return { ...original, description: authorIntentText(ownership) };
}

async function draftTitle(
  platform: ReviewPlatform,
  patches: FilePatch[],
  originalMetadata: PRMetadata,
  parentSignal: AbortSignal,
): Promise<GenerateTitleResult | null> {
  if (
    !platform.renameTitleToConventional ||
    isConventionalTitle(originalMetadata.title) ||
    parentSignal.aborted
  ) {
    return null;
  }
  const { signal, cleanup } = createDeadlineSignal(parentSignal, TITLE_GENERATION_TIMEOUT_MS);
  try {
    const result = await generateConventionalTitle(patches, originalMetadata, {
      abortSignal: signal,
    });
    // discard late successful drafts if the child deadline or parent aborted in flight
    if (isSignalAborted(signal)) {
      if (!isSignalAborted(parentSignal)) {
        log.warn(
          summarizeOptionalFailure("title-draft", signal.reason),
          `failed to rename ${platform.label} title, continuing with review`,
        );
      }
      return null;
    }
    return result;
  } catch (err) {
    if (!isSignalAborted(parentSignal)) {
      log.warn(
        summarizeOptionalFailure("title-draft", err),
        `failed to rename ${platform.label} title, continuing with review`,
      );
    }
    return null;
  } finally {
    cleanup?.();
  }
}

async function publishTitle(
  platform: ReviewPlatform,
  originalTitle: string,
  result: GenerateTitleResult,
): Promise<void> {
  try {
    await platform.provider.updatePRTitle(result.title);
    log.info(
      {
        originalTitle,
        newTitle: result.title,
        model: result.modelUsed,
        tokens: result.tokenCount,
      },
      `renamed ${platform.label} title to conventional commit format`,
    );
  } catch (err) {
    log.warn(
      summarizeOptionalFailure("title-publish", err),
      `failed to rename ${platform.label} title, continuing with review`,
    );
  }
}

type DescriptionSkipReason =
  | "protected"
  | "unknown-revision"
  | "baseline-unavailable"
  | "baseline-timeout"
  | "baseline-empty"
  | "baseline-mismatch"
  | "no-snapshot-capability"
  | "snapshot-failed"
  | "preflight-timeout"
  | "body-changed"
  | "head-moved"
  | "revision-moved"
  | "revision-check-failed"
  | "cancelled";

function skipDescription(reason: DescriptionSkipReason, extra?: Record<string, unknown>): null {
  log.info({ reason, ...extra }, "skipped the description update");
  return null;
}

function refuseWrite(reason: DescriptionSkipReason): false {
  skipDescription(reason);
  return false;
}

// one ceiling for every optional read on either side of the draft; a read that settles after it
// is ignored rather than awaited, so it never delays the run or feeds a write
const DESCRIPTION_READ_TIMEOUT_MS = 15_000;

/** what the writer is given: one complete baseline, or a verified briefing and the delta since */
interface DescriptionInput {
  patches: FilePatch[];
  /** changed files the ignore patterns removed; counted, never named. binaries are not among them */
  filteredOut: number;
  /** the earlier briefing, header stripped; present only when `patches` is the delta since it */
  priorBriefing?: string;
  /** the read is known to leave changes out, so the result is marked partial */
  incomplete: boolean;
  stamp: DescriptionStamp;
  budget: DescriptionBudget;
}

interface DescriptionJob extends DescriptionInput {
  view: DescriptionInvestigationView;
  ticketsPromise: Promise<{ tickets: TicketInfo[] }>;
}

interface BaselineContext {
  platform: ReviewPlatform;
  ownership: DescriptionOwnership;
  metadata: PRMetadata;
  scope: ReviewScope;
  /** the review's own read, before any filter */
  rawPatches: FilePatch[];
  /** the revision the review's read was verified at */
  readAt: string | null;
  lastReviewed: string | null;
  current: string | null;
  isHidden: (path: string) => boolean;
  signal: AbortSignal;
}

// the writer's path decision, shared with its tools, without the review's binary filter: a
// binary is listed, just not shown. the budget is chosen here, once, from the unfiltered input
function writerInput(
  raw: FilePatch[],
  stamp: DescriptionStamp,
  isHidden: (path: string) => boolean,
  priorBriefing?: string,
): DescriptionInput {
  const patches = raw.filter((p) => !isHidden(p.path));
  return {
    patches,
    filteredOut: raw.length - patches.length,
    ...(priorBriefing !== undefined && { priorBriefing }),
    incomplete: isDiffIncomplete(raw),
    stamp,
    budget: resolveDescriptionBudget(raw),
  };
}

/** a rendered briefing with no section below its summary; only that one can be carried over */
function isSummaryOnly(body: string): boolean {
  return !/^## /m.test(body) && !body.includes("\n_");
}

/**
 * an earlier briefing may be extended with the delta only when it is untouched, complete, holds
 * nothing but its summary (sections cite evidence ids the delta cannot supply again) and was
 * written for exactly the revision the delta starts from. on sha platforms the revision is the
 * head, so the two recorded fields must agree; an azure devops iteration id is compared as is
 */
function canAugment(
  ownership: DescriptionOwnership,
  lastReviewed: string | null,
  stamp: DescriptionStamp,
): ownership is Extract<DescriptionOwnership, { kind: "unchanged-generated" }> {
  if (ownership.kind !== "unchanged-generated" || ownership.partial || !lastReviewed) return false;
  if (ownership.stamp.revision !== lastReviewed || !isSummaryOnly(ownership.body)) return false;
  return !isShaRevision(stamp) || ownership.stamp.headSha === ownership.stamp.revision;
}

function isShaRevision(stamp: DescriptionStamp): boolean {
  return stamp.revision === stamp.headSha;
}

/**
 * a force push can drop changes the earlier briefing described without any removal showing in a
 * three-dot delta, so the delta is trusted only when the earlier head is an ancestor of this one
 */
async function isAncestor(
  provider: GitProvider,
  earlier: string,
  later: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!provider.getMergeBase) return false;
  try {
    return (await provider.getMergeBase(earlier, later, signal)) === earlier;
  } catch {
    return false;
  }
}

class BaselineMismatchError extends Error {
  constructor() {
    super("the full diff could not be tied to the captured revision");
    this.name = "BaselineMismatchError";
  }
}

/** a whole-PR read for the writer alone, at the captured revision and through side-effect-free reads */
async function readWriterBaseline(
  platform: ReviewPlatform,
  metadata: PRMetadata,
  current: string,
  signal: AbortSignal,
): Promise<FilePatch[]> {
  const { provider, incremental } = platform;
  if (incremental.readWriterBaseline) {
    const { patches, revision } = await incremental.readWriterBaseline(current, metadata, signal);
    if (revision !== current) throw new BaselineMismatchError();
    return patches;
  }
  if (!provider.readFullDiff) throw new Error("no side-effect-free diff read");
  const patches = await provider.readFullDiff(signal);
  // a read that settled after the deadline starts no recheck: its result is dropped anyway
  signal.throwIfAborted();
  // the live endpoint is tied to the captured head only by a side-effect-free recheck after it
  const expected = { headSha: metadata.headSha ?? "", targetBranch: metadata.targetBranch };
  const drift = provider.checkRevisionUnchanged
    ? await provider.checkRevisionUnchanged(expected, signal)
    : describeMetadataDrift(expected, await provider.getPRMetadata(signal));
  if (drift) throw new BaselineMismatchError();
  return patches;
}

type CutoffResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "timeout" }
  | { ok: false; reason: "aborted" }
  | { ok: false; reason: "failed"; error: unknown };

function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

/** settles at the first of the work or the signal; a later settle of the work is dropped */
function withCutoff<T>(work: Promise<T>, signal: AbortSignal): Promise<CutoffResult<T>> {
  return new Promise<CutoffResult<T>>((resolve) => {
    let done = false;
    const finish = (result: CutoffResult<T>) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () =>
      finish({ ok: false, reason: isTimeout(signal.reason) ? "timeout" : "aborted" });
    work.then(
      (value) => finish({ ok: true, value }),
      (error: unknown) => finish({ ok: false, reason: "failed", error }),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** the delta when it can be trusted to extend the earlier briefing, else one whole-PR read */
async function chooseIncrementalInput(
  ctx: BaselineContext,
  stamp: DescriptionStamp,
  signal: AbortSignal,
): Promise<DescriptionInput | DescriptionSkipReason> {
  const { ownership } = ctx;
  if (
    canAugment(ownership, ctx.lastReviewed, stamp) &&
    !isDiffIncomplete(ctx.rawPatches) &&
    (!isShaRevision(stamp) ||
      (await isAncestor(ctx.platform.provider, ownership.stamp.revision, stamp.revision, signal)))
  ) {
    return writerInput(ctx.rawPatches, stamp, ctx.isHidden, ownership.body);
  }
  if (signal.aborted) return "cancelled";
  let full: FilePatch[];
  try {
    full = await readWriterBaseline(ctx.platform, ctx.metadata, stamp.revision, signal);
  } catch (err) {
    if (isSignalAborted(signal)) return isTimeout(signal.reason) ? "baseline-timeout" : "cancelled";
    return err instanceof BaselineMismatchError ? "baseline-mismatch" : "baseline-unavailable";
  }
  const input = writerInput(full, stamp, ctx.isHidden);
  return input.patches.length === 0 ? "baseline-empty" : input;
}

/**
 * the input the description is written from, chosen apart from the review's scope: a full run
 * reuses the review's read, an eligible incremental run extends the verified briefing with the
 * delta, and any other run reads the whole PR once. null skips the optional update
 */
async function selectDescriptionBaseline(ctx: BaselineContext): Promise<DescriptionInput | null> {
  const { ownership, metadata } = ctx;
  if (!isReplaceable(ownership)) {
    return skipDescription("protected", {
      ownership: ownership.kind === "protected" ? ownership.reason : ownership.kind,
    });
  }
  const full = ctx.scope.mode === "full";
  // a full read verified at the revision it picked (azure devops after an unread latest
  // iteration) is stamped with that revision; the review's own marker is left as it was
  const revision = full ? (ctx.readAt ?? ctx.current) : ctx.current;
  const stamp = { revision: revision ?? "", headSha: metadata.headSha ?? "" };
  // a body that cannot record its revision could never be recognized again, so no tokens go to it
  if (!isStampable(stamp)) return skipDescription("unknown-revision");
  if (full) {
    // nothing the writer may show, so no model call: a placeholder stays a placeholder
    const input = writerInput(ctx.rawPatches, stamp, ctx.isHidden);
    return input.patches.length === 0 ? skipDescription("baseline-empty") : input;
  }
  const { signal, cleanup } = createDeadlineSignal(ctx.signal, DESCRIPTION_READ_TIMEOUT_MS);
  try {
    const chosen = await withCutoff(chooseIncrementalInput(ctx, stamp, signal), signal);
    if (!chosen.ok) {
      if (chosen.reason === "timeout") return skipDescription("baseline-timeout");
      if (chosen.reason === "aborted") return skipDescription("cancelled");
      return skipDescription("baseline-unavailable");
    }
    return typeof chosen.value === "string" ? skipDescription(chosen.value) : chosen.value;
  } finally {
    cleanup?.();
  }
}

// only called for jobs selectDescriptionBaseline admitted
async function draftDescription(
  platform: ReviewPlatform,
  originalMetadata: PRMetadata,
  job: DescriptionJob,
  parentSignal: AbortSignal,
): Promise<GenerateDescriptionResult | null> {
  if (parentSignal.aborted) return null;
  // one deadline for the slot queue, evidence reads and every model round
  const { signal, cleanup } = createDeadlineSignal(parentSignal, job.budget.timeoutMs);
  try {
    // the run resolved these for the review already; failure only drops them from the prompt
    const tickets = await untilAborted(
      job.ticketsPromise.then(
        (r) => r.tickets,
        () => [],
      ),
      signal,
    );
    const maxLength = platform.provider.maxDescriptionLength;
    const result = await generatePRDescription(job.patches, originalMetadata, job.priorBriefing, {
      stamp: job.stamp,
      ...(maxLength !== undefined && { maxLength }),
      abortSignal: signal,
      investigation: job.view,
      tickets,
      maxSteps: job.budget.maxSteps,
      filteredOut: job.filteredOut,
      ...(job.incomplete && { incompleteInput: true }),
      diagramFormat: platform.descriptionDiagramFormat ?? "text",
    });
    if (isSignalAborted(signal)) {
      if (!isSignalAborted(parentSignal)) {
        log.warn(
          summarizeOptionalFailure("description-draft", signal.reason),
          `failed to generate ${platform.label} description, continuing with review`,
        );
      }
      return null;
    }
    return result;
  } catch (err) {
    if (!isSignalAborted(parentSignal)) {
      log.warn(
        summarizeOptionalFailure("description-draft", err),
        `failed to generate ${platform.label} description, continuing with review`,
      );
    }
    return null;
  } finally {
    cleanup?.();
  }
}

/** null when the description and revision are as captured, else why the write must not happen */
async function preflightDescription(
  platform: ReviewPlatform,
  readSnapshot: (signal: AbortSignal) => Promise<{ description: string; headSha: string | null }>,
  captured: { description: string; headSha: string; revision: string },
  signal: AbortSignal,
): Promise<DescriptionSkipReason | null> {
  let snapshot: { description: string; headSha: string | null };
  try {
    snapshot = await readSnapshot(signal);
  } catch {
    return signal.aborted ? "cancelled" : "snapshot-failed";
  }
  if (signal.aborted) return "cancelled";
  if (snapshot.description !== captured.description) return "body-changed";
  if (snapshot.headSha !== captured.headSha) return "head-moved";
  const { incremental } = platform;
  if (incremental.isStillCurrent) {
    try {
      if (!(await incremental.isStillCurrent(captured.revision, signal))) return "revision-moved";
    } catch {
      return isSignalAborted(signal) ? "cancelled" : "revision-check-failed";
    }
  }
  return null;
}

/**
 * rereads the description and head right before the write and replaces the body only when
 * neither changed since the run captured them. both rereads share one deadline and the run's
 * abort, and the write starts only if they finished inside it. this narrows the window but is
 * not a compare-and-swap: none of the platforms offers a conditional description update, so an
 * edit landing between the reread and the write is still overwritten. the write is one attempt
 */
async function publishDescription(
  platform: ReviewPlatform,
  result: GenerateDescriptionResult,
  captured: { description: string; headSha: string; revision: string },
  parentSignal: AbortSignal,
): Promise<boolean> {
  const { provider } = platform;
  if (!provider.readDescriptionSnapshot) return refuseWrite("no-snapshot-capability");
  const readSnapshot = provider.readDescriptionSnapshot.bind(provider);
  const { signal, cleanup } = createDeadlineSignal(parentSignal, DESCRIPTION_READ_TIMEOUT_MS);
  let verdict: CutoffResult<DescriptionSkipReason | null>;
  try {
    verdict = await withCutoff(
      preflightDescription(platform, readSnapshot, captured, signal),
      signal,
    );
  } finally {
    cleanup?.();
  }
  if (!verdict.ok) {
    return refuseWrite(verdict.reason === "timeout" ? "preflight-timeout" : "cancelled");
  }
  if (verdict.value) return refuseWrite(verdict.value);
  if (isSignalAborted(signal)) return refuseWrite("cancelled");
  try {
    await provider.updatePRDescription(result.markdown);
  } catch (err) {
    log.warn(
      summarizeOptionalFailure("description-publish", err),
      `failed to generate ${platform.label} description, continuing with review`,
    );
    return false;
  }
  log.info(
    { model: result.modelUsed, tokens: result.tokenCount, partial: result.partial },
    `generated ${platform.label} description`,
  );
  return true;
}

async function resolveTickets(platform: ReviewPlatform, metadata: PRMetadata) {
  const extracted = extractTicketRefs(metadata.description, metadata.sourceBranch);
  const refs = platform.normalizeTicketRefs?.(extracted) ?? extracted;

  let linkedRefs: TicketRef[] = [];
  try {
    const linkedIds = await platform.getLinkedTicketIds();
    const existingIds = new Set(
      refs.filter((r) => r.source === platform.ticketSource).map((r) => r.id),
    );
    linkedRefs = linkedIds
      .filter((id) => !existingIds.has(id))
      .map((id) => ({ id, source: platform.ticketSource }));
  } catch (err) {
    log.warn(
      { err, source: platform.ticketSource },
      "failed to fetch linked tickets, continuing with extracted refs",
    );
  }

  const allRefs = [...refs, ...linkedRefs];
  return resolveTicketsWithStatus(allRefs, platform.buildTicketProviders(allRefs));
}

async function postInlineFindings(
  provider: GitProvider,
  review: ReviewResult,
  patches: FilePatch[],
) {
  const candidates = review.findings.filter((f) => f.line > 0);
  const { anchored, dropped } = filterAnchorableFindings(candidates, patches);
  if (dropped.length > 0) {
    log.warn(
      {
        droppedCount: dropped.length,
        samples: dropped.slice(0, 5).map((d) => ({
          file: d.finding.file,
          line: d.finding.line,
          reason: d.reason,
        })),
      },
      "dropped findings that don't anchor to the diff before posting inline comments",
    );
  }
  if (anchored.length > 0) {
    await provider.postInlineComments(anchored);
  }
  log.info(
    { inlineComments: anchored.length, droppedAnchors: dropped.length },
    "posted summary and inline comments",
  );
}

/** reviews one PR end to end and returns the process exit code. */
export async function runPrReview(platform: ReviewPlatform): Promise<number> {
  return withRequestBudget(() => runPrReviewWithBudget(platform));
}

async function runPrReviewWithBudget(platform: ReviewPlatform): Promise<number> {
  const { label, provider, incremental } = platform;

  const rawMetadata = await provider.getPRMetadata();
  const originalMetadata: PRMetadata = Object.freeze({ ...rawMetadata });
  // the raw body stays in originalMetadata for the recheck right before a description write
  const ownership = classifyDescription(originalMetadata.description);
  const reviewMetadata: PRMetadata = Object.freeze(
    buildReviewMetadata(originalMetadata, ownership),
  );
  log.info(
    {
      prId: originalMetadata.id,
      source: originalMetadata.sourceBranch,
      target: originalMetadata.targetBranch,
    },
    `reviewing ${label}`,
  );

  const checkout = await resolveRepoCheckout({
    repoPath: platform.workspacePath,
    headSha: originalMetadata.headSha,
    fetchAuthHeader: platform.fetchAuthHeader,
  });
  const gitHistory = checkout
    ? await GitHistory.resolve(checkout.repoPath, originalMetadata.targetBranch)
    : null;
  const conventionFile = await fetchConventionFile(
    (path, ref) => provider.getFileContent(path, ref),
    originalMetadata.targetBranch,
  );
  const config: ReviewConfig = {
    ...platform.config,
    ...(conventionFile && { conventionFile }),
  };
  const repoConfig = await fetchRepoConfig(strictReader(provider), originalMetadata.targetBranch);
  const risk = await resolveRiskPolicy(platform, originalMetadata, config, repoConfig);
  const authorRisk = await readAuthorRiskLabel(provider, risk);

  // read the marker and prior context before deleting old bot comments, which hold them
  const { lastReviewed, current } = await incremental.readState(
    originalMetadata,
    platform.incrementalReview,
  );
  let priorContext: PriorReviewContext | null = null;
  if (lastReviewed) {
    try {
      priorContext = (await provider.getPriorReviewContext?.()) ?? null;
    } catch (err) {
      log.warn({ err }, "failed to read prior review context; continuing without it");
    }
  }

  if (lastReviewed && current && lastReviewed === current) {
    log.info({ revision: current }, "this revision was already reviewed, skipping review");
    // relabelling creates no revision, so a re-run lands here; the label still
    // has to be checked or a missing-label failure would be sticky. the full
    // path closes every bot thread, this one only the earlier label reminders,
    // so a re-run never stacks them and a now-present label clears them
    if (risk?.enabled) await provider.closeStandaloneComments?.(RISK_LABEL_TAG);
    await applyRiskLevelActions(
      provider,
      risk,
      authorLevelOf(authorRisk),
      priorContext?.riskAssessment,
    );
    return (await enforceRiskLabel(provider, risk, authorRisk)) ? 0 : 1;
  }

  const {
    scope,
    patches: rawPatches,
    readAt,
  } = await resolveReviewScope(platform, originalMetadata, lastReviewed, current, priorContext);
  // a full diff follows the PR's live endpoints, so a push during the read can mix revisions
  // with the pinned reads below; detect that before any remote write. pinned incremental
  // deltas and runs that never knew the head keep their existing handling
  if (scope.mode === "full" && originalMetadata.headSha) {
    await assertHeadUnchanged(provider, originalMetadata);
  }
  // a fallback full read picks its own revision when none was captured; that one is rechecked
  if (readAt && incremental.isStillCurrent) {
    await assertStillCurrent(incremental, readAt);
  }

  await provider.deleteExistingBotComments();
  const incrementalUsed = scope.mode === "incremental";
  log.info({ lastReviewed, current, files: rawPatches.length, ...scope }, "resolved review scope");

  const reviewable = filterFiles(rawPatches, config.ignorePatterns);
  log.info(
    {
      total: rawPatches.length,
      reviewed: reviewable.length,
      skipped: rawPatches.length - reviewable.length,
      mode: incrementalUsed ? "incremental" : "full",
    },
    "files changed",
  );

  if (incrementalUsed && reviewable.length === 0 && current) {
    log.info(
      { lastReviewed, current },
      "no reviewable changes in incremental delta, skipping LLM review",
    );
    // the old summary holding the context marker was just deleted, so the
    // context travels on unchanged or the next run would start from nothing
    await provider.postSummaryComment("No reviewable changes since the last review.", {
      ...incremental.marker(current),
      ...(priorContext && { priorContext }),
    });
    // the gate applies on every run; the old reminder was closed above with the other bot threads
    await applyRiskLevelActions(
      provider,
      risk,
      authorLevelOf(authorRisk),
      priorContext?.riskAssessment,
    );
    return (await enforceRiskLabel(provider, risk, authorRisk)) ? 0 : 1;
  }

  // one owner for this run's revision-scoped reads and index, shared by the review and the
  // description writer; disposed in the outer finally once both have settled
  const investigation = createInvestigationContext({
    provider,
    headSha: originalMetadata.headSha,
    sourceBranch: originalMetadata.sourceBranch,
    checkout,
    gitHistory,
  });
  const fetchSourceFile = (path: string) =>
    investigation.toolCache.getFileContent(path).then((r) => r.content);

  const optionalAbort = new AbortController();
  const deferOptionalModelWork =
    (getActiveRequestBudget()?.capacity ?? DEFAULT_MODEL_CONCURRENCY) === 1;
  let releaseDeferredOptional!: () => void;
  let requiredReviewDone = false;
  const requiredModelWorkDone = new Promise<void>((resolve) => {
    releaseDeferredOptional = () => {
      requiredReviewDone = true;
      resolve();
    };
  });

  const languageSummary = summarizeLanguages(reviewable);

  // start independent review inputs concurrently
  const ticketsPromise = resolveTickets(platform, reviewMetadata);
  const mcpServersPromise = loadMcpServerConfigsFromEnv();
  const openGrepPromise = runOpenGrep(extractChangedFilePaths(reviewable), {
    config: process.env.RUSTY_OPENGREP_RULES ?? "auto",
  });
  const skillsPromise = discoverSkills(provider, originalMetadata.targetBranch, repoConfig?.skills);

  // at concurrency 1, defer optional model calls until required review model calls finish
  // so a slow optional draft cannot consume the review pass timeout waiting on the sole slot
  const titleEligible =
    platform.renameTitleToConventional && !isConventionalTitle(originalMetadata.title);
  const titleDraftPromise: Promise<GenerateTitleResult | null> = !titleEligible
    ? Promise.resolve(null)
    : deferOptionalModelWork
      ? waitForGateOrAbort(requiredModelWorkDone, optionalAbort.signal).then((shouldStart) =>
          shouldStart
            ? draftTitle(platform, reviewable, originalMetadata, optionalAbort.signal)
            : null,
        )
      : draftTitle(platform, reviewable, originalMetadata, optionalAbort.signal);

  // start description drafting once tickets resolve (or after required model work at concurrency 1),
  // without waiting on scan or skills
  const descriptionGate = deferOptionalModelWork ? requiredModelWorkDone : ticketsPromise;
  // the writer's input is chosen apart from the review's scope; its budget is fixed once from
  // that input, before the job starts, so its single deadline is known up front
  const descriptionInputPromise: Promise<DescriptionInput | null> = platform.generateDescription
    ? selectDescriptionBaseline({
        platform,
        ownership,
        metadata: originalMetadata,
        scope,
        rawPatches,
        readAt,
        lastReviewed,
        current,
        isHidden: descriptionPathGuard(config.ignorePatterns),
        signal: optionalAbort.signal,
      }).catch(() => skipDescription("baseline-unavailable"))
    : Promise.resolve(null);
  // tools and commit range exist only for a run that drafts
  const descriptionJobPromise: Promise<DescriptionJob | null> = descriptionInputPromise.then(
    (input) => {
      if (!input) return null;
      const commitRange = describeCommitRange({
        checkout: investigation.checkout,
        gitHistory: investigation.gitHistory,
        headSha: originalMetadata.headSha,
      });
      return {
        ...input,
        ticketsPromise,
        view: {
          approximate: investigation.toolCache.approximate,
          getFileContent: fetchSourceFile,
          tools: createDescriptionToolFactories(investigation, {
            requiredReviewDone: () => requiredReviewDone,
            ignorePatterns: config.ignorePatterns,
          }),
          ...(commitRange && { commitRange }),
        },
      };
    },
  );
  const descriptionDraftPromise: Promise<{
    result: GenerateDescriptionResult;
    stamp: DescriptionStamp;
  } | null> = descriptionJobPromise.then((job) =>
    job
      ? waitForGateOrAbort(descriptionGate, optionalAbort.signal).then(async (shouldStart) => {
          if (!shouldStart) return null;
          const result = await draftDescription(
            platform,
            originalMetadata,
            job,
            optionalAbort.signal,
          );
          return result && { result, stamp: job.stamp };
        })
      : null,
  );

  // serialize optional PR writes (title then body) independently of review publication
  const optionalWorkPromise: Promise<void> = (async () => {
    const titleDraft = await titleDraftPromise;
    if (titleDraft && !isSignalAborted(optionalAbort.signal)) {
      await publishTitle(platform, originalMetadata.title, titleDraft);
    }
    const descriptionDraft = await descriptionDraftPromise;
    if (descriptionDraft && !isSignalAborted(optionalAbort.signal)) {
      await publishDescription(
        platform,
        descriptionDraft.result,
        {
          description: originalMetadata.description,
          headSha: descriptionDraft.stamp.headSha,
          revision: descriptionDraft.stamp.revision,
        },
        optionalAbort.signal,
      );
    }
  })();
  optionalWorkPromise.catch(() => undefined);

  try {
    const [{ tickets, status: ticketResolution }, mcpServers, openGrepResult, skills] =
      await Promise.all([ticketsPromise, mcpServersPromise, openGrepPromise, skillsPromise]);

    const openGrepFindings =
      openGrepResult.findings.length > 0 ? openGrepResult.findings : undefined;
    if (openGrepResult.error) {
      log.warn(
        { error: openGrepResult.error },
        "opengrep pre-scan failed, review will proceed without its findings",
      );
    } else if (openGrepResult.available) {
      log.info({ findingCount: openGrepResult.findings.length }, "opengrep pre-scan complete");
    }

    const params: RunTriagedReviewParams = {
      patches: reviewable,
      config,
      metadata: reviewMetadata,
      tickets: tickets.length > 0 ? tickets : undefined,
      fetchSourceFile,
      options: {
        ...(skills && { skills }),
        provider,
        sourceRef: investigation.sourceRef,
        ...(investigation.sourceRefKind && { sourceRefKind: investigation.sourceRefKind }),
        checkout: investigation.checkout,
        ...(investigation.gitHistory && { gitHistory: investigation.gitHistory }),
        toolCache: investigation.toolCache,
        acquireGraph: investigation.acquireGraph,
        languageSummary,
        mcpServers,
        maxTokens: platform.maxTokens,
        openGrepFindings,
        priorContext: incrementalUsed && priorContext ? priorContext : undefined,
      },
    };

    const review = await withReviewCost(async () => {
      const result = await runReviewPasses(params);
      // only a whole-PR review sees every file side by side; a delta would hide the other copies
      if (scope.mode !== "full" || !isDesignPassEnabled()) return result;
      return applyDesignPass(
        result,
        reviewable,
        reviewMetadata,
        platform.maxTokens,
        config.conventionFile ? { conventionFile: config.conventionFile } : undefined,
      );
    });
    // all required model calls have finished; unblock concurrency-1 optional drafts
    releaseDeferredOptional();
    review.reviewScope = scope;
    review.openGrepStats = {
      available: openGrepResult.available,
      findingCount: openGrepResult.rawCount,
      ...(openGrepResult.error ? { error: openGrepResult.error } : {}),
    };

    // an incremental pass only saw the new diff; the PR stays as risky as its riskiest part
    if (incrementalUsed && priorContext?.riskAssessment) {
      const merged = mergeRiskAssessments(
        [{ ...review, riskAssessment: priorContext.riskAssessment }, review],
        config.riskRules,
      );
      if (merged) review.riskAssessment = merged;
    }
    const authorRiskLevel = authorLevelOf(authorRisk);

    const criticalCount = review.findings.filter((f) => f.severity === "critical").length;
    log.info(
      {
        findings: review.findings.length,
        critical: criticalCount,
        warnings: review.findings.filter((f) => f.severity === "warning").length,
        recommendation: review.recommendation,
        riskLevel: review.riskAssessment?.level,
        authorRiskLevel,
      },
      "review complete",
    );

    await provider.postSummaryComment(
      formatSummaryComment(review, { ticketResolution, authorRiskLevel }),
      current
        ? {
            ...incremental.marker(current),
            priorContext: buildPriorContextFromReview(
              review,
              incrementalUsed ? priorContext : null,
            ),
          }
        : undefined,
    );
    await postInlineFindings(provider, review, reviewable);

    // a higher bot rating is an argument, not a verdict: it opens a thread the
    // author has to answer or act on, and leaves the exit code alone
    if (
      risk &&
      review.riskAssessment &&
      authorRiskLevel &&
      compareRiskLevels(review.riskAssessment.level, authorRiskLevel) > 0
    ) {
      await provider.postStandaloneComment?.(
        formatRiskDisagreementComment(authorRiskLevel, review.riskAssessment, risk.labelPrefix),
        { tag: RISK_DISAGREEMENT_TAG },
      );
      log.info(
        { authorRiskLevel, botRiskLevel: review.riskAssessment.level },
        "posted risk label disagreement",
      );
    }

    await applyRiskLevelActions(provider, risk, authorRiskLevel, review.riskAssessment);
    const labelOk = await enforceRiskLabel(provider, risk, authorRisk);

    if (platform.failOnCritical && criticalCount > 0) {
      log.warn({ criticalCount }, "failing due to critical issues");
      return 1;
    }
    if (!labelOk) {
      log.warn("failing because the PR has no usable risk label");
      return 1;
    }
    return 0;
  } catch (err) {
    optionalAbort.abort(err);
    throw err;
  } finally {
    // join all started required inputs and optional work before returning to the CLI
    // without masking the original exception
    await Promise.allSettled([
      ticketsPromise,
      mcpServersPromise,
      openGrepPromise,
      skillsPromise,
      titleDraftPromise,
      descriptionDraftPromise,
      optionalWorkPromise,
    ]);
    // after every borrower settled; a failed release must not replace the run's own outcome
    try {
      await investigation.dispose();
    } catch (err) {
      log.warn({ err }, "failed to release investigation resources");
    }
  }
}
