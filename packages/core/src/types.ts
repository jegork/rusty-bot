export type {
  Severity,
  FocusArea,
  ReviewStyle,
  Recommendation,
  TicketComplianceStatus,
  Finding,
  Observation,
  TicketComplianceItem,
  MissingTestItem,
  ScopeCreepItem,
  ReviewOutput,
  RiskLevel,
  RiskAxes,
  RiskAssessment,
} from "./agent/schema.js";

import type {
  Finding,
  Observation,
  FocusArea,
  ReviewStyle,
  Recommendation,
  Severity,
  ReviewOutput,
  ScopeCreepItem,
  RiskAssessment,
} from "./agent/schema.js";
import type { RiskRule } from "./agent/risk.js";

export interface DroppedFinding {
  file: string;
  line: number;
  severity: Severity;
  message: string;
  voteCount: number;
}

export interface ConsensusMetadata {
  passes: number;
  /** configured threshold (`ceil(passes/2)` by default) — may not match the
   * threshold actually applied to clustering if the review degraded. */
  threshold: number;
  /** threshold actually used to filter clusters. equals `threshold` in healthy
   * runs; lower when partial pass failures triggered graceful degradation. */
  effectiveThreshold: number;
  /** true when fewer passes succeeded than the configured threshold required
   * and the review proceeded with a lowered effective threshold instead of
   * aborting. judge filtering becomes the primary quality gate in this case. */
  degraded: boolean;
  /** mean pairwise Jaccard overlap, across successful passes, of the finding
   * clusters each pass contributed to. `null` when fewer than 2 passes
   * succeeded or there were no finding clusters to agree on. */
  agreementRate: number | null;
  recommendationElevated: boolean;
  passRecommendations: Recommendation[];
  /** true when every pass ran the same model with the same settings, so
   * agreement measures self-consistency rather than cross-model consensus. */
  homogeneousEnsemble?: boolean;
  /** display names of every configured pass model, in slot order — includes
   * models whose pass failed. Use `successfulPassModels` for user-facing
   * attribution where credit should reflect what actually ran. */
  passModels?: string[];
  /** display names of pass models that produced a result (subset of
   * `passModels` in the same relative order). When `failedPasses > 0`, this
   * is what consumers should render as "reviewers" — `passModels` alone
   * would credit models whose call threw. Optional for backward compat with
   * older serialized metadata; consensus.ts always populates it. */
  successfulPassModels?: string[];
  passPlanReason?: string;
  /** number of consensus passes that threw before producing a result */
  failedPasses: number;
}

export type TriageClassification = "skip" | "skim" | "deep-review";

export interface TriageFileResult {
  path: string;
  classification: TriageClassification;
  reason: string;
}

export interface TriageResult {
  files: TriageFileResult[];
  modelUsed: string;
  tokenCount: number;
}

export interface TriageStats {
  filesSkipped: number;
  filesSkimmed: number;
  filesDeepReviewed: number;
  triageModelUsed: string;
  triageTokenCount: number;
}

export interface OpenGrepStats {
  /** whether opengrep was available to run */
  available: boolean;
  /** total findings from opengrep pre-scan */
  findingCount: number;
  /** error message if opengrep failed */
  error?: string;
}

export interface ReviewResult extends ReviewOutput {
  findings: Finding[];
  observations: Observation[];
  modelUsed: string;
  tokenCount: number;
  /** total for this review, absent if any step could not be priced */
  estimatedCostUsd?: number;
  triageStats?: TriageStats;
  /** number of findings removed by the judge pass */
  filteredCount?: number;
  /** tokens consumed by the judge pass */
  judgeTokenCount?: number;
  /** "failed" when the judge errored or returned unusable output; undefined when the judge was disabled */
  judgeStatus?: "ok" | "failed";
  consensusMetadata?: ConsensusMetadata;
  droppedFindings?: DroppedFinding[];
  /** below-threshold findings awaiting the judge; consumed by judgeReviewResult.
   * only set when RUSTY_CONSENSUS_SINGLE_VOTE_ARBITRATION is on */
  arbitrationCandidates?: Finding[];
  /** number of below-threshold findings the judge confirmed and published */
  arbitratedCount?: number;
  openGrepStats?: OpenGrepStats;
  /** out-of-scope changes; only populated when `ReviewConfig.flagScopeCreep` is on */
  scopeCreep?: ScopeCreepItem[];
  /** whole-PR risk assessment; only populated when `ReviewConfig.assessRisk` is on */
  riskAssessment?: RiskAssessment;
  /** what the review covered and why; set by the CI pipeline for the summary */
  reviewScope?: ReviewScope;
  /** the whole-PR design consistency pass (RUSTY_DESIGN_PASS); absent when it did not run */
  designPass?: {
    /** findings the pass raised that sat on files of this PR */
    raised: number;
    /** of those, the ones the judge confirmed and that were added to `findings` */
    published: number;
    /** design pass plus its judge call */
    tokenCount: number;
  };
}

export interface ReviewScope {
  /** "full" is the whole PR against its merge base; "incremental" only what changed since the last review */
  mode: "full" | "incremental";
  /** human-readable reason, rendered in the summary */
  reason: string;
}

export interface ReviewConfig {
  style: ReviewStyle;
  focusAreas: FocusArea[];
  ignorePatterns: string[];
  conventionFile?: string;
  consensusPasses?: number;
  consensusThreshold?: number | null;
  generateDescription?: boolean;
  /** ask the deep-review tier to list changes that fall outside the PR's stated intent */
  flagScopeCreep?: boolean;
  /** ask the deep-review tier to assess the PR's risk on scope, detectability and reversibility */
  assessRisk?: boolean;
  /** fixed vocabulary for risk reason tags; free-form when unset */
  riskReasons?: string[];
  /** repository-owned risk rubric that replaces the bot's default prose; the answer contract is always appended */
  riskPrompt?: string;
  /** repository-owned level policy (`risk.rules`); the bot's default rules when unset */
  riskRules?: RiskRule[];
}

export interface RequiredReviewersResult {
  added: string[];
  /** already required, or already voted and left as they are */
  unchanged: string[];
  /** the PR author, who cannot review their own PR */
  skippedAuthor: string[];
}

export interface PRMetadata {
  id: string;
  title: string;
  description: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  url: string;
  /** sha at the head of the source branch — populated by providers that can fetch it cheaply */
  headSha?: string;
}

export interface PostSummaryCommentOptions {
  /** when set, providers embed a hidden marker so the next run can resume incrementally */
  lastReviewedSha?: string;
  /** ADO equivalent of lastReviewedSha — iteration id of the just-completed review */
  lastReviewedIteration?: string;
  /** when set, providers embed an encoded marker the next incremental run can read back as PR-wide context */
  priorContext?: PriorReviewContext;
}

export interface PriorReviewContextFinding {
  file: string;
  line: number;
  severity: Severity;
  message: string;
}

/**
 * carry-forward state from a previous review pass. on incremental re-review the next
 * pass only sees the diff since the last review, so we hand it the prior summary +
 * already-surfaced findings so it can keep PR-wide situational awareness without
 * re-reading the full PR diff.
 */
export interface PriorReviewContext {
  summary: string;
  recommendation: Recommendation;
  findings: PriorReviewContextFinding[];
  /** file paths covered by the prior review pass. lets the next incremental
   * re-review know which work was already evaluated, so it doesn't flag features
   * from linked tickets as "missing" when those features landed in earlier
   * commits and were already approved. optional for backward compat with markers
   * encoded before this field existed; decoders treat missing as undefined. */
  filesReviewed?: string[];
  /** risk assessment of the prior pass, so an incremental re-review that only
   * sees the new diff cannot lower the PR-wide level below what was already seen */
  riskAssessment?: RiskAssessment;
  /** concerns earlier runs raised but did not publish (below the consensus
   * threshold, or not confirmed by arbitration), so a later run that sees
   * more of the PR can confirm them. never treated as established issues */
  unconfirmed?: PriorUnconfirmedConcern[];
  /** incremental reviews since the last whole-PR review; drives the periodic full review */
  incrementalRuns?: number;
}

export interface PriorUnconfirmedConcern extends PriorReviewContextFinding {
  /** how many later runs have carried this concern without confirming it */
  carriedRuns: number;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  content: string;
}

export interface FilePatch {
  path: string;
  hunks: Hunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface TicketInfo {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria?: string;
  labels: string[];
  source: string;
}

export interface TicketResolutionStatus {
  /** Total linked ticket references detected before any cap is applied. */
  totalRefsFound: number;
  /** Number of refs actually considered for resolution after the MAX_TICKETS cap. */
  refsConsidered: number;
  /** Number of refs dropped because they exceeded the MAX_TICKETS cap. */
  refsSkippedByLimit: number;
  /** Number of considered refs successfully fetched into TicketInfo objects. */
  fetched: number;
  /** Number of considered refs skipped because no provider was configured for their source. */
  consideredMissingProvider: number;
  /** Number of considered refs where the provider was available but the fetch still failed. */
  consideredFetchFailed: number;
}

export type TicketSource = "github" | "jira" | "linear" | "azure-devops" | "gitlab";

export interface TicketRef {
  id: string;
  source: TicketSource;
  url?: string;
}

export interface CodeSearchResult {
  file: string;
  line: number;
  content: string;
}

export interface DirectoryEntry {
  name: string;
  type: "file" | "dir";
}

export type GitRefKind = "branch" | "commit";

/** the revision a run captured from getPRMetadata and the diff it then read */
export interface CapturedRevision {
  headSha: string;
  targetBranch: string;
}

/** the PR's description and head as they are now, read for a recheck right before a write */
export interface DescriptionSnapshot {
  /** the raw body, "" when there is none */
  description: string;
  /** null when the platform did not report one */
  headSha: string | null;
}

export interface GitProvider {
  getDiff(): Promise<FilePatch[]>;
  /**
   * side-effect-free recheck of the captured revision after the diff was read: resolves a
   * drift reason, or null when unchanged. must not update state later writes rely on, such
   * as inline-comment anchors. without it the pipeline compares a fresh getPRMetadata.
   * the signal is passed only by the optional description writer's recheck
   */
  checkRevisionUnchanged?(captured: CapturedRevision, signal?: AbortSignal): Promise<string | null>;
  /** the signal is passed only by the optional description writer's reread */
  getPRMetadata(signal?: AbortSignal): Promise<PRMetadata>;
  getFileContent(path: string, ref: string, refKind?: GitRefKind): Promise<string | null>;
  searchCode(query: string): Promise<CodeSearchResult[]>;
  postSummaryComment(markdown: string, options?: PostSummaryCommentOptions): Promise<void>;
  postInlineComments(findings: Finding[]): Promise<void>;
  deleteExistingBotComments(): Promise<void>;
  updatePRDescription(description: string): Promise<void>;
  /**
   * side-effect-free reread of the current description and head, compared with what the run
   * captured right before the description is replaced. must not update state later writes
   * rely on, such as inline-comment anchors. without it no generated description is written
   */
  readDescriptionSnapshot?(signal?: AbortSignal): Promise<DescriptionSnapshot>;
  /**
   * the whole PR's diff for the description writer only. must not update state later writes rely
   * on, such as inline-comment anchors or cached diff refs: those belong to the review's reads
   */
  readFullDiff?(signal?: AbortSignal): Promise<FilePatch[]>;
  /** the platform's limit on a description, in JS string length; unlimited when absent */
  readonly maxDescriptionLength?: number;
  updatePRTitle(title: string): Promise<void>;
  /** read the sha embedded in a previously-posted summary comment, if any */
  getLastReviewedSha?(): Promise<string | null>;
  /** fetch only the diff between an earlier sha and the current head; null if unreachable */
  getDiffSinceSha?(sinceSha: string, headSha: string): Promise<FilePatch[] | null>;
  /** the merge base of two refs or shas; null when it cannot be resolved */
  getMergeBase?(ref: string, otherRef: string, signal?: AbortSignal): Promise<string | null>;
  /** read PR-wide context (summary + findings) embedded in a previously-posted summary comment, if any */
  getPriorReviewContext?(): Promise<PriorReviewContext | null>;
  /** PR labels, for platforms that have them; the risk policy reads the author's level from these */
  getLabels?(): Promise<string[]>;
  /** post a bot-marked thread that is not the summary, e.g. a risk label disagreement; `tag` lets it be closed selectively */
  postStandaloneComment?(markdown: string, options?: { tag?: string }): Promise<void>;
  /** close the standalone threads posted with this tag, leaving the summary and the others alone */
  closeStandaloneComments?(tag: string): Promise<void>;
  /**
   * add each reviewer (email or unique name) to the PR as required, skipping the
   * author. never removes a reviewer or changes a cast vote, and a re-run adds
   * nothing new. throws when a reviewer cannot be resolved or added: the risk
   * policy treats it as a gate and fails closed
   */
  addRequiredReviewers?(reviewers: string[]): Promise<RequiredReviewersResult>;
  /** like getFileContent, but null only when the file does not exist on the ref; any other failure throws */
  readFile?(path: string, ref: string): Promise<string | null>;
  /** immediate child entries of a directory at ref; null when the directory does not exist */
  listDirectory?(path: string, ref: string): Promise<DirectoryEntry[] | null>;
  /** why listDirectory is not offered, when a provider leaves it out on purpose */
  readonly listDirectoryUnavailable?: string;
}

export interface TicketProvider {
  fetchTicket(ref: string): Promise<TicketInfo | null>;
}
