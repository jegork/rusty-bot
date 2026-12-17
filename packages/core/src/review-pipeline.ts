import { applyDesignPass, isDesignPassEnabled } from "./agent/design-pass.js";
import { runCascadeReview, runMultiCallReview } from "./agent/multi-call.js";
import type { MultiCallReviewOptions } from "./agent/multi-call.js";
import { buildPriorContextFromReview } from "./agent/prior-context.js";
import { withRequestBudget } from "./agent/request-budget.js";
import {
  compareRiskLevels,
  deriveRiskLevel,
  maxRiskLevel,
  mergeRiskAssessments,
  readRiskLabel,
} from "./agent/risk.js";
import type { RiskLabelResult } from "./agent/risk.js";
import { fetchConventionFile } from "./convention-file.js";
import {
  generatePRDescription,
  isBotGeneratedDescription,
  shouldGenerateDescription,
  type GenerateDescriptionResult,
} from "./description/generate.js";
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
  /** the diff between two revisions; null when it cannot be computed */
  getDiffSince(lastReviewed: string, current: string | null): Promise<FilePatch[] | null>;
  /** summary comment options that record `current` as reviewed */
  marker(current: string): PostSummaryCommentOptions;
  /**
   * whether target-branch commits entered the PR between the two revisions (a
   * merge of the target, or a rebase onto it), seen as the PR's merge base
   * moving. null when it cannot be told; may throw.
   */
  targetMergedSince?(
    lastReviewed: string,
    current: string,
    metadata: PRMetadata,
  ): Promise<boolean | null>;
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
}

async function detectTargetMerge(
  incremental: IncrementalStrategy,
  lastReviewed: string,
  current: string | null,
  metadata: PRMetadata,
): Promise<boolean> {
  if (!current || !incremental.targetMergedSince) return false;
  try {
    const merged = await incremental.targetMergedSince(lastReviewed, current, metadata);
    if (merged === null) {
      log.info({ lastReviewed, current }, "could not tell whether the target branch was merged in");
    }
    return merged === true;
  } catch (err) {
    log.warn({ err }, "failed to check for a target branch merge; treating the delta as PR code");
    return false;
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
  const full = async (reason: string): Promise<ResolvedScope> => ({
    scope: { mode: "full", reason },
    patches: await provider.getDiff(),
  });

  if (!lastReviewed) {
    return full(platform.incrementalReview ? "first review" : "incremental review is off");
  }

  const priorRuns = priorContext?.incrementalRuns ?? 0;
  if (priorRuns >= FULL_REVIEW_EVERY) {
    return full(`${priorRuns} incremental reviews since the last whole-PR review`);
  }

  const delta = await incremental.getDiffSince(lastReviewed, current);
  if (!delta) return full("the changes since the last review could not be computed");

  // a delta after a target merge carries the target's own changes, which are
  // not this PR's code; the merge-base diff of the whole PR leaves them out
  if (await detectTargetMerge(incremental, lastReviewed, current, metadata)) {
    return full(`${metadata.targetBranch} was merged in since the last review`);
  }

  return { scope: { mode: "incremental", reason: "re-review of new commits" }, patches: delta };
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
const DESCRIPTION_GENERATION_TIMEOUT_MS = 60_000;
const MAX_OPTIONAL_ERROR_MESSAGE_LENGTH = 500;
const SECRET_AUTH_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_QUERY_RE = /([?&](?:api[_-]?key|token|access_token|secret|key|auth)=)[^&\s]+/gi;

function sanitizeOptionalError(err: unknown): Record<string, unknown> {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const redacted = rawMessage
    .replace(SECRET_AUTH_RE, "$1 [redacted]")
    .replace(SECRET_QUERY_RE, "$1[redacted]");
  const error =
    redacted.length > MAX_OPTIONAL_ERROR_MESSAGE_LENGTH
      ? `${redacted.slice(0, MAX_OPTIONAL_ERROR_MESSAGE_LENGTH)}…`
      : redacted;
  if (err instanceof Error) {
    const statusCode =
      "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : undefined;
    return {
      errorName: err.name,
      error,
      ...(statusCode !== undefined && { statusCode }),
    };
  }
  return { error };
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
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

function buildReviewMetadata(original: PRMetadata): PRMetadata {
  if (!isBotGeneratedDescription(original.description)) {
    return { ...original };
  }
  // exclude bot-written descriptions from review prompts and ticket extraction
  // so generated prose cannot act as author intent on reruns
  return { ...original, description: "" };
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
    return await generateConventionalTitle(patches, originalMetadata, { abortSignal: signal });
  } catch (err) {
    if (!isSignalAborted(parentSignal)) {
      log.warn(
        sanitizeOptionalError(err),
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
      sanitizeOptionalError(err),
      `failed to rename ${platform.label} title, continuing with review`,
    );
  }
}

async function draftDescription(
  platform: ReviewPlatform,
  patches: FilePatch[],
  originalMetadata: PRMetadata,
  incremental: boolean,
  parentSignal: AbortSignal,
): Promise<GenerateDescriptionResult | null> {
  if (
    !platform.generateDescription ||
    !shouldGenerateDescription(originalMetadata.description) ||
    parentSignal.aborted
  ) {
    return null;
  }
  const { signal, cleanup } = createDeadlineSignal(parentSignal, DESCRIPTION_GENERATION_TIMEOUT_MS);
  try {
    return await generatePRDescription(patches, originalMetadata, originalMetadata.description, {
      incremental,
      abortSignal: signal,
    });
  } catch (err) {
    if (!isSignalAborted(parentSignal)) {
      log.warn(
        sanitizeOptionalError(err),
        `failed to generate ${platform.label} description, continuing with review`,
      );
    }
    return null;
  } finally {
    cleanup?.();
  }
}

async function publishDescription(
  platform: ReviewPlatform,
  result: GenerateDescriptionResult,
): Promise<void> {
  try {
    await platform.provider.updatePRDescription(result.markdown);
    log.info(
      { model: result.modelUsed, tokens: result.tokenCount },
      `generated ${platform.label} description`,
    );
  } catch (err) {
    log.warn(
      sanitizeOptionalError(err),
      `failed to generate ${platform.label} description, continuing with review`,
    );
  }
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
  const reviewMetadata: PRMetadata = Object.freeze(buildReviewMetadata(originalMetadata));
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
  const fetchSourceFile = (path: string) =>
    checkout
      ? checkout.readFile(path)
      : provider.getFileContent(path, originalMetadata.sourceBranch);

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

  await provider.deleteExistingBotComments();

  const { scope, patches: rawPatches } = await resolveReviewScope(
    platform,
    originalMetadata,
    lastReviewed,
    current,
    priorContext,
  );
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

  const optionalAbort = new AbortController();
  const optionalWrites = { allowed: true };
  const canWriteOptional = (): boolean =>
    optionalWrites.allowed && !isSignalAborted(optionalAbort.signal);

  const languageSummary = summarizeLanguages(reviewable);

  // start independent review inputs and eligible title drafting concurrently
  const ticketsPromise = resolveTickets(platform, reviewMetadata);
  const mcpServersPromise = loadMcpServerConfigsFromEnv();
  const openGrepPromise = runOpenGrep(extractChangedFilePaths(reviewable), {
    config: process.env.RUSTY_OPENGREP_RULES ?? "auto",
  });
  const skillsPromise = discoverSkills(provider, originalMetadata.targetBranch, repoConfig?.skills);

  const titleDraftPromise = draftTitle(
    platform,
    reviewable,
    originalMetadata,
    optionalAbort.signal,
  );

  // start description drafting once tickets resolve without waiting on scan or skills
  const descriptionEligible =
    platform.generateDescription && shouldGenerateDescription(originalMetadata.description);
  const descriptionDraftPromise: Promise<GenerateDescriptionResult | null> = descriptionEligible
    ? new Promise<boolean>((resolve) => {
        if (isSignalAborted(optionalAbort.signal)) {
          resolve(false);
          return;
        }
        const onAbort = () => resolve(false);
        optionalAbort.signal.addEventListener("abort", onAbort, { once: true });
        ticketsPromise.then(
          () => {
            optionalAbort.signal.removeEventListener("abort", onAbort);
            resolve(canWriteOptional());
          },
          () => {
            optionalAbort.signal.removeEventListener("abort", onAbort);
            resolve(false);
          },
        );
      }).then((shouldStart) =>
        shouldStart
          ? draftDescription(
              platform,
              reviewable,
              originalMetadata,
              incrementalUsed,
              optionalAbort.signal,
            )
          : null,
      )
    : Promise.resolve(null);

  // serialize optional PR writes (title then body) independently of review publication
  const optionalWorkPromise: Promise<void> = (async () => {
    const titleDraft = await titleDraftPromise;
    if (titleDraft && canWriteOptional()) {
      await publishTitle(platform, originalMetadata.title, titleDraft);
    }
    const descriptionDraft = await descriptionDraftPromise;
    if (descriptionDraft && canWriteOptional()) {
      await publishDescription(platform, descriptionDraft);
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

    let review = await runTriagedReview({
      patches: reviewable,
      config,
      metadata: reviewMetadata,
      tickets: tickets.length > 0 ? tickets : undefined,
      fetchSourceFile,
      options: {
        ...(skills && { skills }),
        provider,
        sourceRef: originalMetadata.sourceBranch,
        checkout: checkout ?? undefined,
        ...(gitHistory && { gitHistory }),
        languageSummary,
        mcpServers,
        maxTokens: platform.maxTokens,
        openGrepFindings,
        priorContext: incrementalUsed && priorContext ? priorContext : undefined,
      },
    });

    // only a whole-PR review sees every file side by side; a delta would hide the other copies
    if (scope.mode === "full" && isDesignPassEnabled()) {
      review = await applyDesignPass(review, reviewable, reviewMetadata, platform.maxTokens);
    }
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
    optionalWrites.allowed = false;
    optionalAbort.abort(err);
    throw err;
  } finally {
    // join started optional work before returning to the CLI without masking review errors
    await Promise.allSettled([titleDraftPromise, descriptionDraftPromise, optionalWorkPromise]);
  }
}
