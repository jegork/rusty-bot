import { compressDiff, countTokens } from "../diff/compress.js";
import { normalizePath } from "../diff/normalize-path.js";
import {
  buildGraphRankedContext,
  resolveGraphContextConfig,
  type GraphContextConfig,
} from "../diff/graph-context.js";
import type {
  FilePatch,
  ReviewConfig,
  PRMetadata,
  TicketInfo,
  ReviewResult,
  Finding,
  Observation,
  TicketComplianceItem,
  TicketComplianceStatus,
  MissingTestItem,
  ScopeCreepItem,
  DroppedFinding,
} from "../types.js";
import type { OpenGrepFinding } from "../opengrep/types.js";
import {
  runReview,
  createToolCache,
  readReviewDeadlineMs,
  isReviewPassTimeoutError,
  type RunReviewOptions,
  type ReviewTier,
} from "./review.js";
import { runConsensusReview } from "./consensus.js";
import { judgeReviewResult, resolveJudgeConfig } from "./judge.js";
import { deriveMergedRecommendation } from "./recommendation.js";
import { mergeRiskAssessments, type RiskRule } from "./risk.js";
import { resolveReviewPassModelConfigs } from "./model.js";
import type { McpServerConfig } from "../mcp/types.js";
import { connectMcpServers } from "../mcp/client.js";
import { prepareCodeGraph, type CodeGraphIndex } from "../repo/codegraph.js";
import { logger } from "../logger.js";

export interface MultiCallReviewOptions extends RunReviewOptions {
  mcpServers?: McpServerConfig;
  maxTokens?: number;
}

const DEFAULT_MAX_TOKENS = 60_000;

function withReviewDeadline(options: RunReviewOptions): RunReviewOptions {
  const deadlineMs = readReviewDeadlineMs();
  if (deadlineMs === undefined || options.deadlineAt !== undefined) return options;
  return { ...options, deadlineAt: Date.now() + deadlineMs };
}

// one index per review, shared by every pass and chunk. a borrowed index (injected,
// or lent by the run's owner) comes back without a handle; only a local one is disposed here
async function withCodeGraph(
  options: RunReviewOptions,
): Promise<{ options: RunReviewOptions; codeGraph: CodeGraphIndex | null }> {
  if (options.codeGraph) return { options, codeGraph: null };
  if (options.acquireGraph) {
    const borrowed = await options.acquireGraph();
    return { options: borrowed ? { ...options, codeGraph: borrowed } : options, codeGraph: null };
  }
  if (!options.checkout) return { options, codeGraph: null };
  const codeGraph = await prepareCodeGraph(options.checkout);
  return { options: codeGraph ? { ...options, codeGraph } : options, codeGraph };
}

function withSharedToolCache(options: RunReviewOptions): RunReviewOptions {
  if (options.toolCache) return options;
  const toolCache = createToolCache(options);
  return toolCache ? { ...options, toolCache } : options;
}

const TICKET_COMPLIANCE_PRIORITY: Record<TicketComplianceStatus, number> = {
  addressed: 3,
  partially_addressed: 2,
  unclear: 1,
  not_addressed: 0,
};

function splitIntoGroups(patches: FilePatch[], maxTokensPerGroup: number): FilePatch[][] {
  const groups: FilePatch[][] = [];
  let currentGroup: FilePatch[] = [];
  let currentTokens = 0;

  for (const patch of patches) {
    const { compressed } = compressDiff([patch], Infinity);
    const tokens = countTokens(compressed);

    if (currentGroup.length > 0 && currentTokens + tokens > maxTokensPerGroup) {
      groups.push(currentGroup);
      currentGroup = [patch];
      currentTokens = tokens;
    } else {
      currentGroup.push(patch);
      currentTokens += tokens;
    }
  }

  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  return groups;
}

function estimateTicketContextTokens(ticketContext?: TicketInfo[]): number {
  if (!ticketContext || ticketContext.length === 0) return 0;

  const serialized = ticketContext
    .map((ticket) =>
      [
        ticket.id,
        ticket.title,
        ticket.description,
        ticket.acceptanceCriteria ?? "",
        ticket.labels.join(","),
      ].join("\n"),
    )
    .join("\n\n");

  return countTokens(serialized);
}

async function buildRankedContextForPatches(
  patches: FilePatch[],
  prMetadata: PRMetadata,
  options: RunReviewOptions,
  config: GraphContextConfig,
): Promise<string | undefined> {
  if (!config.enabled || patches.length === 0) return undefined;

  const { checkout, provider, sourceRef, sourceRefKind, toolCache } = options;
  let fetchFile: (path: string) => Promise<string | null>;
  if (toolCache && (checkout || (provider && sourceRef))) {
    // the run's cache reads the same source, so files the tools or the other branch fetch are reused
    fetchFile = (path) => toolCache.getFileContent(path).then((r) => r.content);
  } else if (checkout) {
    fetchFile = (path) => checkout.readFile(path);
  } else if (provider && sourceRef) {
    fetchFile =
      sourceRefKind === "commit"
        ? (path) => provider.getFileContent(path, sourceRef, "commit")
        : (path) => provider.getFileContent(path, sourceRef);
  } else {
    return undefined;
  }
  const result = await buildGraphRankedContext(patches, fetchFile, prMetadata, config);

  if (!result.renderedContext) return undefined;

  logger.info(
    {
      selected: result.selections.map((s) => ({
        path: s.path,
        score: s.score,
        mode: s.mode,
        tokens: s.tokens,
        reasons: s.reasons,
      })),
      tokenCount: result.tokenCount,
      tokenBudget: config.tokenBudget,
    },
    "selected graph-ranked context",
  );

  return result.renderedContext;
}

export function filterOpenGrepForFiles(
  findings: OpenGrepFinding[] | undefined,
  files: Set<string>,
): OpenGrepFinding[] | undefined {
  if (!findings || findings.length === 0) return undefined;
  const normalizedFiles = new Set(Array.from(files, normalizePath));
  const filtered = findings.filter((f) => normalizedFiles.has(normalizePath(f.file)));
  return filtered.length > 0 ? filtered : undefined;
}

export function filterObservationsForPrFiles(
  observations: Observation[],
  prFiles: Set<string>,
): Observation[] {
  const normalizedPrFiles = new Set(Array.from(prFiles, normalizePath));
  return observations.filter((o) => !normalizedPrFiles.has(normalizePath(o.file)));
}

export function mergeResults(
  results: ReviewResult[],
  modelUsed: string,
  riskRules?: RiskRule[],
): ReviewResult {
  const allFindings: Finding[] = [];
  const allObservations: Observation[] = [];
  const allFiles = new Set<string>();
  let totalTokens = 0;

  for (const result of results) {
    allFindings.push(...result.findings);
    allObservations.push(...result.observations);
    result.filesReviewed.forEach((f) => allFiles.add(f));
    totalTokens += result.tokenCount;
  }

  const seen = new Set<string>();
  const dedupedFindings = allFindings.filter((f) => {
    const key = `${f.file}:${f.line}:${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // observations cross-chunk-dedup mirrors findings — when chunks overlap or
  // observe the same unchanged code, we'd otherwise emit the same observation
  // multiple times in the merged result
  const seenObs = new Set<string>();
  const dedupedObservations = allObservations.filter((o) => {
    const key = `${o.file}:${o.line}:${o.message}`;
    if (seenObs.has(key)) return false;
    seenObs.add(key);
    return true;
  });

  const droppedSeen = new Set<string>();
  const dedupedDropped: DroppedFinding[] = [];
  for (const r of results) {
    for (const d of r.droppedFindings ?? []) {
      const key = `${d.file}:${d.line}:${d.message}`;
      if (droppedSeen.has(key)) continue;
      droppedSeen.add(key);
      dedupedDropped.push(d);
    }
  }

  const candidatesSeen = new Set<string>();
  const dedupedCandidates = results
    .flatMap((r) => r.arbitrationCandidates ?? [])
    .filter((f) => {
      const key = `${f.file}:${f.line}:${f.message}`;
      if (candidatesSeen.has(key)) return false;
      candidatesSeen.add(key);
      return true;
    });

  const summaries = results.map((r) => r.summary).filter(Boolean);
  const summary =
    summaries.length === 1
      ? summaries[0]
      : `Reviewed in ${results.length} passes.\n\n${summaries.join("\n\n")}`;

  const triageStats = results.find((r) => r.triageStats)?.triageStats;
  const consensusMetadata = results.find((r) => r.consensusMetadata)?.consensusMetadata;

  // preserve elevated recommendations from every consensus pass, not just the
  // first chunk carrying consensusMetadata — findings still set the floor
  const elevatedRecommendations = results
    .filter((r) => r.consensusMetadata?.recommendationElevated)
    .map((r) => r.recommendation);

  const recommendation = deriveMergedRecommendation(dedupedFindings, elevatedRecommendations);
  const scopeCreep = mergeScopeCreep(results);
  const riskAssessment = mergeRiskAssessments(results, riskRules);

  return {
    summary,
    recommendation,
    findings: dedupedFindings,
    observations: dedupedObservations,
    ticketCompliance: mergeTicketCompliance(results),
    missingTests: mergeMissingTests(results),
    filesReviewed: [...allFiles],
    modelUsed,
    tokenCount: totalTokens,
    ...(scopeCreep.length > 0 && { scopeCreep }),
    ...(riskAssessment && { riskAssessment }),
    ...(triageStats ? { triageStats } : {}),
    ...(consensusMetadata && { consensusMetadata }),
    ...(dedupedDropped.length > 0 && { droppedFindings: dedupedDropped }),
    ...(dedupedCandidates.length > 0 && { arbitrationCandidates: dedupedCandidates }),
  };
}

function normalizeEvidence(evidence: string | null): string | null {
  const trimmed = evidence?.trim();
  return trimmed ? trimmed : null;
}

function normalizeComplianceKeyPart(value?: string | null): string {
  return value?.trim().toLowerCase() ?? "";
}

interface TicketComplianceAccumulator extends TicketComplianceItem {
  evidenceParts: string[];
}

function mergeTicketCompliance(results: ReviewResult[]): TicketComplianceItem[] {
  const merged = new Map<string, TicketComplianceAccumulator>();

  for (const result of results) {
    for (const item of result.ticketCompliance) {
      const key = `${normalizeComplianceKeyPart(item.ticketId)}:${normalizeComplianceKeyPart(item.requirement)}`;
      const evidence = normalizeEvidence(item.evidence);
      const existing = merged.get(key);

      if (!existing) {
        merged.set(key, {
          ...item,
          evidence,
          evidenceParts: evidence ? [evidence] : [],
        });
        continue;
      }

      if (evidence && !existing.evidenceParts.includes(evidence)) {
        existing.evidenceParts.push(evidence);
      }

      const existingPriority = TICKET_COMPLIANCE_PRIORITY[existing.status];
      const nextPriority = TICKET_COMPLIANCE_PRIORITY[item.status];

      if (nextPriority > existingPriority) {
        existing.ticketId = item.ticketId;
        existing.requirement = item.requirement;
        existing.status = item.status;
      }
    }
  }

  return [...merged.values()].map(({ evidenceParts, ...item }) => ({
    ...item,
    evidence: evidenceParts.length > 0 ? evidenceParts.join(" | ") : null,
  }));
}

export function mergeMissingTests(results: ReviewResult[]): MissingTestItem[] {
  const seen = new Set<string>();
  const merged: MissingTestItem[] = [];

  for (const result of results) {
    for (const item of result.missingTests) {
      const key = `${item.file.toLowerCase()}:${item.description.toLowerCase().trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }

  return merged;
}

// one entry per file: chunks never share a file, and consensus passes describe
// the same out-of-scope change in different words, so the path is the only
// stable key. first occurrence wins (pass 0 / earlier chunk).
export function mergeScopeCreep(results: ReviewResult[]): ScopeCreepItem[] {
  const seen = new Set<string>();
  const merged: ScopeCreepItem[] = [];

  for (const result of results) {
    for (const item of result.scopeCreep ?? []) {
      const key = item.file.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }

  return merged;
}

async function runTieredReview(
  patches: FilePatch[],
  config: ReviewConfig,
  prMetadata: PRMetadata,
  ticketContext: TicketInfo[] | undefined,
  resolvedOptions: RunReviewOptions,
  maxTokens: number,
  tier: ReviewTier,
  graphContextConfig: GraphContextConfig,
): Promise<ReviewResult[]> {
  if (patches.length === 0) return [];

  const tierPaths = new Set(patches.map((p) => p.path));
  const tierFindings = filterOpenGrepForFiles(resolvedOptions.openGrepFindings, tierPaths);
  const tierOptions: RunReviewOptions = {
    ...resolvedOptions,
    tier,
    openGrepFindings: tierFindings,
  };

  if (tier === "skim") {
    const [skimPassModel] = resolveReviewPassModelConfigs(1);
    const skimOptions: RunReviewOptions = {
      ...tierOptions,
      modelConfig: tierOptions.modelConfig ?? skimPassModel.config,
      modelSettings: tierOptions.modelSettings ?? skimPassModel.settings,
    };
    const { compressed, skippedFiles } = compressDiff(patches, maxTokens);
    if (skippedFiles.length === 0) {
      const result = await runReview(config, compressed, prMetadata, ticketContext, {
        ...skimOptions,
        chunkFiles: patches.map((p) => p.path),
      });
      return [result];
    }
    const groups = splitIntoGroups(patches, maxTokens);
    const results: ReviewResult[] = [];
    for (let i = 0; i < groups.length; i++) {
      const groupPaths = new Set(groups[i].map((p) => p.path));
      const groupOpenGrep = filterOpenGrepForFiles(resolvedOptions.openGrepFindings, groupPaths);
      const { compressed: groupDiff } = compressDiff(groups[i], maxTokens);
      const groupTickets = i === 0 ? ticketContext : undefined;
      const result = await runReview(config, groupDiff, prMetadata, groupTickets, {
        ...skimOptions,
        openGrepFindings: groupOpenGrep,
        chunkFiles: [...groupPaths],
      });
      results.push(result);
    }
    return results;
  }

  // deep-review: consensus + ticket compliance
  const rankedContext = await buildRankedContextForPatches(
    patches,
    prMetadata,
    resolvedOptions,
    graphContextConfig,
  );
  const { compressed, skippedFiles } = compressDiff(patches, maxTokens);
  if (skippedFiles.length === 0) {
    const result = await runConsensusReview(
      patches,
      config,
      prMetadata,
      compressed,
      ticketContext,
      { ...tierOptions, rankedContext, chunkFiles: patches.map((p) => p.path), maxTokens },
    );
    return [result];
  }

  const groups = splitIntoGroups(patches, maxTokens);
  const results: ReviewResult[] = [];
  for (const group of groups) {
    const groupPaths = new Set(group.map((p) => p.path));
    const groupOpenGrep = filterOpenGrepForFiles(resolvedOptions.openGrepFindings, groupPaths);
    const groupRankedContext = await buildRankedContextForPatches(
      group,
      prMetadata,
      resolvedOptions,
      graphContextConfig,
    );
    const groupCompressed = compressDiff(group, maxTokens).compressed;
    const groupResult = await runConsensusReview(
      group,
      config,
      prMetadata,
      groupCompressed,
      ticketContext,
      {
        ...tierOptions,
        maxTokens,
        openGrepFindings: groupOpenGrep,
        rankedContext: groupRankedContext,
        chunkFiles: [...groupPaths],
      },
    );
    results.push(groupResult);
  }
  return results;
}

export async function runMultiCallReview(
  patches: FilePatch[],
  config: ReviewConfig,
  prMetadata: PRMetadata,
  ticketContext?: TicketInfo[],
  options?: MultiCallReviewOptions,
): Promise<ReviewResult> {
  const { mcpServers, maxTokens: maxTokensOpt, ...unstampedOptions } = options ?? {};
  const maxTokens = maxTokensOpt ?? DEFAULT_MAX_TOKENS;
  const graphContextConfig = resolveGraphContextConfig();
  // acquired last before the try that disposes it, so nothing that can throw sits in between
  const { options: graphOptions, codeGraph } = await withCodeGraph(
    withReviewDeadline(unstampedOptions),
  );
  const reviewOptions = withSharedToolCache(graphOptions);

  let mcpDisconnect: (() => Promise<void>) | undefined;
  let resolvedOptions: RunReviewOptions = reviewOptions;

  if (mcpServers && Object.keys(mcpServers).length > 0) {
    try {
      const mcp = await connectMcpServers(mcpServers);
      mcpDisconnect = mcp.disconnect;
      resolvedOptions = {
        ...reviewOptions,
        extraTools: { ...reviewOptions.extraTools, ...mcp.tools },
      };
    } catch (err) {
      logger.warn({ err }, "failed to connect MCP servers; continuing without MCP tools");
    }
  }

  try {
    const { compressed, skippedFiles } = compressDiff(patches, maxTokens);
    const rankedContext = await buildRankedContextForPatches(
      patches,
      prMetadata,
      resolvedOptions,
      graphContextConfig,
    );

    let result: ReviewResult;

    if (skippedFiles.length === 0) {
      result = await runConsensusReview(patches, config, prMetadata, compressed, ticketContext, {
        ...resolvedOptions,
        rankedContext,
        chunkFiles: patches.map((p) => p.path),
        maxTokens,
      });
    } else {
      const groups = splitIntoGroups(patches, maxTokens);

      if (ticketContext && ticketContext.length > 0 && groups.length > 1) {
        const ticketContextTokens = estimateTicketContextTokens(ticketContext);
        logger.info(
          {
            chunks: groups.length,
            linkedTickets: ticketContext.length,
            estimatedRepeatedTicketTokens: ticketContextTokens * Math.max(groups.length - 1, 0),
          },
          "multi-call review is reusing ticket context across chunks to accumulate compliance evidence",
        );
      }

      const allPaths = patches.map((p) => p.path);

      const results: ReviewResult[] = [];
      for (const group of groups) {
        const groupPaths = new Set(group.map((p) => p.path));
        const otherPrFiles = allPaths.filter((f) => !groupPaths.has(f));
        const groupOpenGrep = filterOpenGrepForFiles(resolvedOptions.openGrepFindings, groupPaths);
        const groupRankedContext = await buildRankedContextForPatches(
          group,
          prMetadata,
          resolvedOptions,
          graphContextConfig,
        );
        const groupCompressed = compressDiff(group, maxTokens).compressed;
        const groupResult = await runConsensusReview(
          group,
          config,
          prMetadata,
          groupCompressed,
          ticketContext,
          {
            ...resolvedOptions,
            maxTokens,
            otherPrFiles,
            openGrepFindings: groupOpenGrep,
            rankedContext: groupRankedContext,
            chunkFiles: [...groupPaths],
          },
        );
        results.push(groupResult);
      }

      result = mergeResults(results, results[0]?.modelUsed ?? "unknown", config.riskRules);
    }

    const prFileSet = new Set(patches.map((p) => p.path));
    const beforeCount = result.observations.length;
    result.observations = filterObservationsForPrFiles(result.observations, prFileSet);
    const droppedCount = beforeCount - result.observations.length;
    if (droppedCount > 0) {
      logger.info(
        { dropped: droppedCount, total: beforeCount },
        "filtered observations that targeted files changed in this PR",
      );
    }

    const judgeConfig = resolveJudgeConfig();
    return await judgeReviewResult(result, patches, judgeConfig);
  } finally {
    if (mcpDisconnect) {
      try {
        await mcpDisconnect();
      } catch (err) {
        logger.warn({ err }, "MCP disconnect error");
      }
    }
    await codeGraph?.dispose();
  }
}

export async function runCascadeReview(
  skimPatches: FilePatch[],
  deepPatches: FilePatch[],
  config: ReviewConfig,
  prMetadata: PRMetadata,
  ticketContext: TicketInfo[] | undefined,
  options?: MultiCallReviewOptions,
): Promise<ReviewResult> {
  const { mcpServers, maxTokens: maxTokensOpt, ...unstampedOptions } = options ?? {};
  const maxTokens = maxTokensOpt ?? DEFAULT_MAX_TOKENS;
  const graphContextConfig = resolveGraphContextConfig();
  // acquired last before the try that disposes it, so nothing that can throw sits in between
  // only deep-review passes get the codegraph tools, so a cascade without deep files skips the index
  const { options: graphOptions, codeGraph } =
    deepPatches.length > 0
      ? await withCodeGraph(withReviewDeadline(unstampedOptions))
      : { options: withReviewDeadline(unstampedOptions), codeGraph: null };
  const reviewOptions = withSharedToolCache(graphOptions);

  let mcpDisconnect: (() => Promise<void>) | undefined;
  let resolvedOptions: RunReviewOptions = reviewOptions;

  if (mcpServers && Object.keys(mcpServers).length > 0) {
    try {
      const mcp = await connectMcpServers(mcpServers);
      mcpDisconnect = mcp.disconnect;
      resolvedOptions = {
        ...reviewOptions,
        extraTools: { ...reviewOptions.extraTools, ...mcp.tools },
      };
    } catch (err) {
      logger.warn({ err }, "failed to connect MCP servers; continuing without MCP tools");
    }
  }

  try {
    const allResults: ReviewResult[] = [];
    const tierFailures: { tier: ReviewTier; err: unknown; fileCount: number }[] = [];

    // a tier runs on a single model (skim always, deep when consensus is off),
    // so one dead upstream took the whole action down with it. consensus already
    // degrades rather than throws (see runConsensusReview's effectiveThreshold),
    // and a tier deserves the same treatment: review the files we still can and
    // report the gap. the "every tier failed" case is re-thrown below — silence
    // there would render as a clean review of nothing.
    const runTierTolerant = async (
      patches: FilePatch[],
      tickets: TicketInfo[] | undefined,
      tierOptions: RunReviewOptions,
      tier: ReviewTier,
    ): Promise<ReviewResult[]> => {
      try {
        return await runTieredReview(
          patches,
          config,
          prMetadata,
          tickets,
          tierOptions,
          maxTokens,
          tier,
          graphContextConfig,
        );
      } catch (err) {
        tierFailures.push({ tier, err, fileCount: patches.length });
        logger.warn(
          { err, tier, fileCount: patches.length, prId: prMetadata.id },
          "review tier failed; continuing with the remaining tiers",
        );
        return [];
      }
    };

    // when there are no deep-review files but tickets exist,
    // pass ticket context to the skim pass so it's at least visible in the prompt
    const hasDeepFiles = deepPatches.length > 0;
    const skimTickets = hasDeepFiles ? undefined : ticketContext;
    const deepTickets = ticketContext;

    const skimResults = await runTierTolerant(skimPatches, skimTickets, resolvedOptions, "skim");
    allResults.push(...skimResults);

    // skim runs one pass on one model, so a dead model there leaves its files
    // with no review at all. the deep tier is the more capable path and, with
    // consensus on, tolerates a bad seat — so promote rather than give up. it
    // costs more than the skim pass would have; reviewing the files beats
    // reporting on files nobody looked at.
    const skimFailed = tierFailures.some((f) => f.tier === "skim");
    // when the review deadline killed the skim tier there is no time left for
    // a promoted deep pass either, so its files are reported as unreviewed
    const skimTimedOut =
      resolvedOptions.deadlineAt !== undefined &&
      Date.now() >= resolvedOptions.deadlineAt &&
      tierFailures.some((f) => f.tier === "skim" && isReviewPassTimeoutError(f.err));
    const promoteSkim = skimFailed && !skimTimedOut;
    const effectiveDeepPatches = promoteSkim ? [...deepPatches, ...skimPatches] : deepPatches;
    if (promoteSkim && skimPatches.length > 0) {
      logger.warn(
        { promotedFiles: skimPatches.length, prId: prMetadata.id },
        "skim tier failed; promoting its files to the deep-review tier",
      );
    }

    // pass skim file paths to the deep tier so the LLM knows they exist
    // (particularly important for ticket compliance — e.g. test files triaged
    // as skim should still count as evidence when evaluating "add tests" requirements).
    // promoted files are in the deep patch set itself, so listing them as
    // context-only files too would tell the model they're out of scope.
    const skimFilePaths = promoteSkim ? [] : skimPatches.map((p) => p.path);
    const deepOptionsWithSkimContext: RunReviewOptions =
      skimFilePaths.length > 0
        ? {
            ...resolvedOptions,
            otherPrFiles: [...(resolvedOptions.otherPrFiles ?? []), ...skimFilePaths],
          }
        : resolvedOptions;

    // a promoted skim file's tickets ride along with the deep tier's, which is
    // where its only remaining review attempt happens
    const deepResults = await runTierTolerant(
      effectiveDeepPatches,
      deepTickets,
      deepOptionsWithSkimContext,
      "deep-review",
    );
    allResults.push(...deepResults);

    // no surviving results AND something threw means we reviewed nothing — the
    // "no files required review" response below would read as an all-clear.
    if (allResults.length === 0 && tierFailures.length > 0) {
      throw new AggregateError(
        tierFailures.map((f) => f.err),
        `cascade review failed: every tier with files failed (${tierFailures
          .map((f) => `${f.tier}: ${f.fileCount} file(s)`)
          .join(", ")})`,
      );
    }

    if (allResults.length === 0) {
      return {
        summary: "No files required review after triage.",
        recommendation: "looks_good",
        findings: [],
        observations: [],
        ticketCompliance: [],
        missingTests: [],
        filesReviewed: [],
        modelUsed: "unknown",
        tokenCount: 0,
      };
    }

    const merged = mergeResults(
      allResults,
      allResults[0]?.modelUsed ?? "unknown",
      config.riskRules,
    );

    // a surviving tier renders as an ordinary review, so without this the PR
    // comment silently covers fewer files than it appears to. only a dead deep
    // tier leaves anything unreviewed now — a dead skim tier's files were
    // promoted into it, and both dying throws above rather than reaching here.
    if (tierFailures.some((f) => f.tier === "deep-review")) {
      merged.summary = `${merged.summary}\n\n_Note: the deep-review pass failed, so ${effectiveDeepPatches.length} file(s) in this PR were not reviewed._`;
    }
    if (skimTimedOut && skimPatches.length > 0) {
      merged.summary = `${merged.summary}\n\n_Note: the skim pass ran out of time, so ${skimPatches.length} file(s) in this PR were not reviewed._`;
    }

    const allPatches = [...skimPatches, ...deepPatches];
    const judgeConfig = resolveJudgeConfig();
    return await judgeReviewResult(merged, allPatches, judgeConfig);
  } finally {
    if (mcpDisconnect) {
      try {
        await mcpDisconnect();
      } catch (err) {
        logger.warn({ err }, "MCP disconnect error");
      }
    }
    await codeGraph?.dispose();
  }
}
