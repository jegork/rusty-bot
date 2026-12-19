import type {
  FocusArea,
  IncrementalStrategy,
  ReviewConfig,
  ReviewPlatform,
  TicketProvider,
} from "@rusty-bot/core";
import {
  ReviewStyleSchema,
  AzureDevOpsTicketProvider,
  logger,
  flushLogger,
  configureGlobalHttp,
  runPrReview,
} from "@rusty-bot/core";
import { AzureDevOpsProvider } from "./provider.js";

const log = logger.child({ package: "azure-devops" });

const MAX_TOKENS = 120_000;

export function parseConfig(): {
  provider: AzureDevOpsProvider;
  config: ReviewConfig;
  failOnCritical: boolean;
  incrementalReview: boolean;
  env: { orgUrl: string; project: string; accessToken: string };
} {
  const pullRequestId = process.env.SYSTEM_PULLREQUEST_PULLREQUESTID;
  const orgUrl = process.env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI;
  const project = process.env.SYSTEM_TEAMPROJECT;
  const repoName = process.env.BUILD_REPOSITORY_NAME;
  const accessToken = process.env.SYSTEM_ACCESSTOKEN;

  if (!pullRequestId || !orgUrl || !project || !repoName || !accessToken) {
    const missing: string[] = [];
    if (!pullRequestId) missing.push("SYSTEM_PULLREQUEST_PULLREQUESTID");
    if (!orgUrl) missing.push("SYSTEM_TEAMFOUNDATIONCOLLECTIONURI");
    if (!project) missing.push("SYSTEM_TEAMPROJECT");
    if (!repoName) missing.push("BUILD_REPOSITORY_NAME");
    if (!accessToken) missing.push("SYSTEM_ACCESSTOKEN");
    throw new Error(`missing required env vars: ${missing.join(", ")}`);
  }

  const reviewStyle = process.env.RUSTY_REVIEW_STYLE ?? "balanced";
  const parsedStyle = ReviewStyleSchema.safeParse(reviewStyle);
  if (!parsedStyle.success) {
    throw new Error(`invalid review style: ${reviewStyle}`);
  }

  const focusAreas = (process.env.RUSTY_FOCUS_AREAS?.split(",").filter(Boolean) ??
    []) as FocusArea[];
  const ignorePatterns = process.env.RUSTY_IGNORE_PATTERNS?.split(",").filter(Boolean) ?? [];
  const failOnCritical = process.env.RUSTY_FAIL_ON_CRITICAL !== "false";
  const incrementalReview = process.env.RUSTY_INCREMENTAL_REVIEW !== "false";
  const flagScopeCreep = process.env.RUSTY_FLAG_SCOPE_CREEP === "true";

  return {
    provider: new AzureDevOpsProvider({
      orgUrl,
      project,
      repoName,
      pullRequestId: parseInt(pullRequestId, 10),
      accessToken,
    }),
    config: {
      style: parsedStyle.data,
      focusAreas,
      ignorePatterns,
      flagScopeCreep,
    },
    failOnCritical,
    incrementalReview,
    env: { orgUrl, project, accessToken },
  };
}

// stops a run whose diff would be read at an iteration it never captured and cannot recheck
function unpinnable(): Error {
  return new Error(
    "there is no iteration to pin the diff to; stopping instead of reading an unchecked revision",
  );
}

export function iterationIncremental(provider: AzureDevOpsProvider): IncrementalStrategy {
  return {
    async readState(_metadata, enabled) {
      if (!enabled) {
        try {
          return { lastReviewed: null, current: await provider.getLatestIterationId() };
        } catch (err) {
          log.warn({ err }, "failed to read latest iteration id, marker will not be embedded");
          return { lastReviewed: null, current: null };
        }
      }
      // the latest iteration is read on its own: a failed marker lookup only costs the delta
      const [marker, latest] = await Promise.allSettled([
        provider.getLastReviewedIteration(),
        provider.getLatestIterationId(),
      ]);
      if (latest.status === "rejected") {
        log.warn(
          { err: latest.reason },
          "failed to read iteration state, falling back to full review",
        );
        return { lastReviewed: null, current: null };
      }
      if (marker.status === "rejected") {
        log.warn(
          { err: marker.reason },
          "failed to read the last reviewed iteration, falling back to a full review of the latest",
        );
      }
      return {
        lastReviewed: marker.status === "fulfilled" ? marker.value : null,
        current: latest.value,
      };
    },
    // the delta stops at the iteration captured with the marker, which must be the captured head;
    // without one the adapter would pick the latest itself, which nothing would then recheck
    async getDiffSince(lastReviewed, current, metadata) {
      if (!current) throw unpinnable();
      return provider.getDiffSinceIteration(lastReviewed, current, metadata.headSha);
    },
    marker: (current) => ({ lastReviewedIteration: current }),
    targetMergedSince: (lastReviewed, current) =>
      provider.targetMergedSinceIteration(lastReviewed, current),
    // without a captured iteration the latest one is pinned first, so it is the one rechecked
    async getFullDiff(current, metadata) {
      const revision = current ?? (await provider.getLatestIterationId());
      if (!revision) throw unpinnable();
      const patches = await provider.getDiffAtIteration({
        iterationId: revision,
        ...(metadata.headSha && { headSha: metadata.headSha }),
      });
      return { patches, revision };
    },
    isStillCurrent: async (current, signal) =>
      (await provider.getLatestIterationId(signal)) === current,
    // the description writer's own read: pinned like getFullDiff, but it leaves inline anchors alone
    async readWriterBaseline(current, metadata, signal) {
      const patches = await provider.getDiffAtIteration({
        iterationId: current,
        ...(metadata.headSha && { headSha: metadata.headSha }),
        recordAnchors: false,
        signal,
      });
      return { patches, revision: current };
    },
  };
}

export function buildPlatform(parsed: ReturnType<typeof parseConfig>): ReviewPlatform {
  const { provider, config, failOnCritical, incrementalReview, env } = parsed;
  return {
    label: "PR",
    provider,
    config,
    failOnCritical,
    incrementalReview,
    renameTitleToConventional: process.env.RUSTY_RENAME_TITLE_TO_CONVENTIONAL === "true",
    generateDescription: process.env.RUSTY_GENERATE_DESCRIPTION === "true",
    // the text list until mermaid is checked in an azure devops pull request preview
    descriptionDiagramFormat: "text",
    maxTokens: MAX_TOKENS,
    // the pipeline's shallow checkout is the merge commit; the PR head is fetched with System.AccessToken
    workspacePath: process.env.BUILD_SOURCESDIRECTORY,
    fetchAuthHeader: `bearer ${env.accessToken}`,
    incremental: iterationIncremental(provider),
    ticketSource: "azure-devops",
    getLinkedTicketIds: () => provider.getLinkedWorkItemIds(),
    riskPolicy: {
      enabled: process.env.RUSTY_RISK_ASSESSMENT === "true",
      labelPrefix: process.env.RUSTY_RISK_LABEL_PREFIX ?? "risk:",
      requireLabel: process.env.RUSTY_RISK_REQUIRE_LABEL !== "false",
    },
    buildTicketProviders: (refs) => {
      const providers = new Map<string, TicketProvider>();
      if (refs.some((r) => r.source === "azure-devops")) {
        providers.set(
          "azure-devops",
          new AzureDevOpsTicketProvider({
            orgUrl: env.orgUrl,
            project: env.project,
            pat: env.accessToken,
          }),
        );
      }
      return providers;
    },
  };
}

export async function main(): Promise<number> {
  configureGlobalHttp();
  return runPrReview(buildPlatform(parseConfig()));
}

// only run when invoked directly, not when imported in tests
const isDirectRun = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isDirectRun) {
  main()
    .then((code) => flushLogger(() => process.exit(code)))
    .catch((err: unknown) => {
      log.fatal({ err }, "fatal error");
      flushLogger(() => process.exit(2));
    });
}
