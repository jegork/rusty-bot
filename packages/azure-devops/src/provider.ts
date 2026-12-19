import type {
  GitProvider,
  FilePatch,
  PRMetadata,
  Finding,
  CodeSearchResult,
  DirectoryEntry,
  PostSummaryCommentOptions,
  PriorReviewContext,
  RequiredReviewersResult,
} from "@rusty-bot/core";
import {
  encodePriorReviewContext,
  extractPriorReviewContext,
  formatInlineComment,
  markDiffIncomplete,
  SearchUnavailableError,
} from "@rusty-bot/core";
import { structuredPatch } from "diff";
import type { StructuredPatchHunk } from "diff";
import type { z } from "zod";
import {
  AdoPullRequestSchema,
  AdoIterationsSchema,
  AdoLabelsSchema,
  AdoChangesSchema,
  AdoThreadsSchema,
  AdoSearchResultSchema,
  AdoPrWorkItemsSchema,
  AdoItemsSchema,
  AdoReviewersSchema,
  AdoIdentitiesSchema,
} from "./schemas.js";

const BOT_MARKER = "<!-- rusty-bot-review -->";
const API_VERSION = "api-version=7.0";
const ADO_MAX_PR_DESCRIPTION_LENGTH = 4000;
const DESCRIPTION_TRUNCATION_MARKER = "\n\n…(truncated)";
const LAST_ITERATION_MARKER_RE = /<!--\s*rusty-bot:last-iteration:(\d+)\s*-->/i;

function buildLastShaMarker(sha: string): string {
  return `<!-- rusty-bot:last-sha:${sha} -->`;
}

function buildStandaloneMarker(tag: string): string {
  return `<!-- rusty-bot:standalone:${tag} -->`;
}

function buildLastIterationMarker(iterationId: string): string {
  return `<!-- rusty-bot:last-iteration:${iterationId} -->`;
}

/** an iteration whose source commit is not the head the run captured; never a fallback case */
class IterationHeadMismatchError extends Error {
  constructor(iterationId: number, sourceCommit: string | undefined, headSha: string) {
    super(
      sourceCommit
        ? `iteration ${iterationId} is at ${sourceCommit} rather than the captured head ${headSha}`
        : `iteration ${iterationId} has no source commit to match the captured head ${headSha}`,
    );
    this.name = "IterationHeadMismatchError";
  }
}

function assertIterationAtHead(
  iteration: { id: number; sourceRefCommit?: { commitId: string } | null },
  headSha: string | undefined,
): void {
  const sourceCommit = iteration.sourceRefCommit?.commitId;
  if (headSha && sourceCommit !== headSha) {
    throw new IterationHeadMismatchError(iteration.id, sourceCommit, headSha);
  }
}

/** a side the change has but the read did not get, so the patch shows less than changed */
function contentMissing(
  isAdd: boolean,
  newContent: string | null,
  oldContent: string | null,
): boolean {
  return newContent === null || (!isAdd && oldContent === null);
}

function hasContinuation(changes: { nextSkip?: number; nextTop?: number }): boolean {
  return (changes.nextSkip ?? 0) > 0 || (changes.nextTop ?? 0) > 0;
}

// a complete listing of plain additions reads no old side, so it can do without a merge base
function isAdditionsOnly(changes: z.infer<typeof AdoChangesSchema>): boolean {
  if (hasContinuation(changes)) return false;
  return changes.changeEntries.every((entry) => {
    if (!entry.item?.path || entry.item.gitObjectType === "tree") return true;
    const type = entry.changeType;
    return (
      type.includes("add") &&
      !type.includes("rename") &&
      !type.includes("delete") &&
      !type.includes("sourceRename")
    );
  });
}

export function truncatePRDescription(
  description: string,
  maxLength: number = ADO_MAX_PR_DESCRIPTION_LENGTH,
): string {
  if (description.length <= maxLength) return description;
  return (
    description.slice(0, maxLength - DESCRIPTION_TRUNCATION_MARKER.length) +
    DESCRIPTION_TRUNCATION_MARKER
  );
}

const IDENTITY_PERMISSION_HINT =
  "the build identity likely cannot read organization identities; it needs at least read access to users in the organization";
const REVIEWER_PERMISSION_HINT =
  'the build identity (e.g. "<Project> Build Service (<org>)") likely lacks "Contribute to pull requests" on the repository';

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number }).status;
}

function isForbidden(err: unknown): boolean {
  const status = statusOf(err);
  return status === 401 || status === 403;
}

/** the Identities API lives on the vssps host for Azure DevOps Services, on the collection itself for Server */
export function identitiesBaseUrl(orgUrl: string): string {
  const url = new URL(orgUrl);
  if (url.hostname === "dev.azure.com") return `https://vssps.dev.azure.com${url.pathname}`;
  const legacy = /^([^.]+)\.visualstudio\.com$/.exec(url.hostname);
  if (legacy) return `https://${legacy[1]}.vssps.visualstudio.com`;
  return orgUrl;
}

interface AzureDevOpsProviderConfig {
  orgUrl: string;
  project: string;
  repoName: string;
  pullRequestId: number;
  accessToken: string;
}

function buildPatchFromContent(
  path: string,
  oldContent: string | null,
  newContent: string,
): FilePatch {
  const patch = structuredPatch(
    `a/${path}`,
    `b/${path}`,
    oldContent ?? "",
    newContent,
    undefined,
    undefined,
    { context: 3 },
  );

  let additions = 0;
  let deletions = 0;

  const hunks = patch.hunks.map((h: StructuredPatchHunk) => {
    const lines: string[] = [];
    for (const line of h.lines) {
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
      lines.push(line);
    }
    return {
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      content: lines.join("\n"),
    };
  });

  return { path, hunks, additions, deletions, isBinary: false };
}

export class AzureDevOpsProvider implements GitProvider {
  private readonly orgUrl: string;
  private readonly project: string;
  private readonly repoName: string;
  private readonly pullRequestId: number;
  private readonly accessToken: string;
  // source-branch file contents indexed by path; populated by getDiff and used
  // by postInlineComments to compute exact line-end offsets for suggestion anchors
  private readonly fileLineCache = new Map<string, string[]>();
  /** generated descriptions are fitted to this before the write; truncation stays as a guard */
  readonly maxDescriptionLength = ADO_MAX_PR_DESCRIPTION_LENGTH;

  constructor(config: AzureDevOpsProviderConfig) {
    this.orgUrl = config.orgUrl.replace(/\/$/, "");
    this.project = config.project;
    this.repoName = config.repoName;
    this.pullRequestId = config.pullRequestId;
    this.accessToken = config.accessToken;
  }

  private get baseUrl(): string {
    return `${this.orgUrl}/${this.project}/_apis/git/repositories/${this.repoName}`;
  }

  private async fetchApi(url: string, options?: RequestInit): Promise<Response> {
    const { headers: extraHeaders, ...restOptions } = options ?? {};
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
    };
    if (extraHeaders) {
      new Headers(extraHeaders).forEach((v, k) => {
        headers[k] = v;
      });
    }
    const response = await fetch(url, { ...restOptions, headers });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw Object.assign(
        new Error(`Azure DevOps API error ${response.status}: ${response.statusText} - ${body}`),
        { status: response.status },
      );
    }

    return response;
  }

  private async getFileContentByVersion(
    path: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const url =
        `${this.baseUrl}/items?` +
        `path=${encodeURIComponent("/" + path)}&` +
        `versionDescriptor.version=${encodeURIComponent(version)}&` +
        `versionDescriptor.versionType=branch&` +
        `includeContent=true&${API_VERSION}`;
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/octet-stream",
        },
        ...(signal && { signal }),
      });
      if (!response.ok) return null;
      return await response.text();
    } catch {
      return null;
    }
  }

  private async getFileContentByCommit(
    path: string,
    commitId: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const url =
        `${this.baseUrl}/items?` +
        `path=${encodeURIComponent("/" + path)}&` +
        `versionDescriptor.version=${encodeURIComponent(commitId)}&` +
        `versionDescriptor.versionType=commit&` +
        `includeContent=true&${API_VERSION}`;
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/octet-stream",
        },
        ...(signal && { signal }),
      });
      if (!response.ok) return null;
      return await response.text();
    } catch {
      return null;
    }
  }

  private async request<T extends z.ZodType>(
    url: string,
    schema: T,
    options?: RequestInit,
  ): Promise<z.infer<T>> {
    const response = await this.fetchApi(url, options);
    const json: unknown = await response.json();
    return schema.parse(json);
  }

  async getLatestIterationId(signal?: AbortSignal): Promise<string | null> {
    const iterations = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/iterations?${API_VERSION}`,
      AdoIterationsSchema,
      signal ? { signal } : undefined,
    );
    if (iterations.value.length === 0) return null;
    const last = iterations.value[iterations.value.length - 1];
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- defensive guard against schema changes
    if (!last) return null;
    return String(last.id);
  }

  async getLastReviewedIteration(): Promise<string | null> {
    const threads = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
      AdoThreadsSchema,
    );

    // walk newest-first so a fresher marker wins if multiple bot threads survive
    for (let i = threads.value.length - 1; i >= 0; i--) {
      const thread = threads.value[i];
      const hasBotComment = thread.comments.some((c) => c.content?.includes(BOT_MARKER));
      if (!hasBotComment) continue;
      for (const comment of thread.comments) {
        const match = comment.content ? LAST_ITERATION_MARKER_RE.exec(comment.content) : null;
        if (match) return match[1];
      }
    }
    return null;
  }

  async getPriorReviewContext(): Promise<PriorReviewContext | null> {
    const threads = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
      AdoThreadsSchema,
    );

    for (let i = threads.value.length - 1; i >= 0; i--) {
      const thread = threads.value[i];
      const hasBotComment = thread.comments.some((c) => c.content?.includes(BOT_MARKER));
      if (!hasBotComment) continue;
      for (const comment of thread.comments) {
        if (!comment.content) continue;
        const ctx = extractPriorReviewContext(comment.content);
        if (ctx) return ctx;
      }
    }
    return null;
  }

  /** whether the PR's merge base moved between two iterations; null when either is unknown */
  async targetMergedSinceIteration(
    sinceIterationId: string,
    currentIterationId: string,
  ): Promise<boolean | null> {
    const iterations = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/iterations?${API_VERSION}`,
      AdoIterationsSchema,
    );
    const baseOf = (id: string) =>
      iterations.value.find((it) => String(it.id) === id)?.commonRefCommit?.commitId;
    const before = baseOf(sinceIterationId);
    const after = baseOf(currentIterationId);
    return before && after ? before !== after : null;
  }

  /**
   * the delta up to `currentIterationId` when given (the one captured with the marker), else the
   * latest. with a captured `headSha` that iteration must be at it: a mismatch throws instead of
   * returning null, so the caller cannot fall back to reading some other revision
   */
  async getDiffSinceIteration(
    sinceIterationId: string,
    currentIterationId?: string,
    headSha?: string,
  ): Promise<FilePatch[] | null> {
    const sinceId = parseInt(sinceIterationId, 10);
    if (Number.isNaN(sinceId)) return null;

    try {
      const iterations = await this.request(
        `${this.baseUrl}/pullRequests/${this.pullRequestId}/iterations?${API_VERSION}`,
        AdoIterationsSchema,
      );
      if (iterations.value.length === 0) return null;

      const sinceIteration = iterations.value.find((it) => it.id === sinceId);
      const latestIteration =
        currentIterationId === undefined
          ? iterations.value[iterations.value.length - 1]
          : iterations.value.find((it) => String(it.id) === currentIterationId);
      if (!sinceIteration || !latestIteration) return null;
      assertIterationAtHead(latestIteration, headSha);
      if (sinceIteration.id === latestIteration.id) return [];

      const sinceCommitId = sinceIteration.sourceRefCommit?.commitId;
      const latestCommitId = latestIteration.sourceRefCommit?.commitId;
      if (!sinceCommitId || !latestCommitId) return null;

      const changes = await this.request(
        `${this.baseUrl}/pullRequests/${this.pullRequestId}/iterations/${latestIteration.id}/changes?$compareTo=${sinceIteration.id}&${API_VERSION}`,
        AdoChangesSchema,
      );

      const patches: FilePatch[] = [];
      let incomplete = hasContinuation(changes);

      for (const entry of changes.changeEntries) {
        if (!entry.item?.path) continue;
        if (entry.item.gitObjectType === "tree") continue;

        const filePath = entry.item.path.replace(/^\//, "");

        const isDelete = entry.changeType.includes("delete");
        const isSourceRename = entry.changeType.includes("sourceRename");
        if (isDelete) incomplete = true;
        if (isDelete || isSourceRename) continue;

        const isAdd = entry.changeType.includes("add");
        const isRename = entry.changeType.includes("rename");
        const oldPath =
          isRename && entry.originalPath ? entry.originalPath.replace(/^\//, "") : filePath;

        const [newContent, oldContent] = await Promise.all([
          this.getFileContentByCommit(filePath, latestCommitId),
          isAdd ? Promise.resolve(null) : this.getFileContentByCommit(oldPath, sinceCommitId),
        ]);
        if (contentMissing(isAdd, newContent, oldContent)) incomplete = true;

        if (newContent !== null) {
          this.fileLineCache.set(filePath, newContent.split(/\r?\n/));
          const patch = buildPatchFromContent(filePath, oldContent, newContent);
          if (patch.hunks.length > 0) {
            patches.push(patch);
            continue;
          }
        }

        patches.push({
          path: filePath,
          hunks: [],
          additions: 0,
          deletions: 0,
          isBinary: false,
        });
      }

      return incomplete ? markDiffIncomplete(patches) : patches;
    } catch (err) {
      if (err instanceof IterationHeadMismatchError) throw err;
      return null;
    }
  }

  async getDiff(): Promise<FilePatch[]> {
    return this.getDiffAtIteration({});
  }

  /**
   * the whole PR at one iteration (the latest when no id is given), its new side read at that
   * iteration's source commit rather than the moving branch. when the run captured a head sha
   * the iteration must carry that commit, or this throws instead of mixing revisions; the
   * branch read survives only for an iteration without a commit when no sha was ever known.
   * a captured pin read at a commit also needs the iteration's merge base: the moving target
   * tip is only the old side of a plain, uncaptured getDiff.
   */
  async getDiffAtIteration(pin: {
    iterationId?: string;
    headSha?: string;
    /** false for the description writer's read: inline anchors belong to the review's reads */
    recordAnchors?: boolean;
    signal?: AbortSignal;
  }): Promise<FilePatch[]> {
    const recordAnchors = pin.recordAnchors !== false;
    if (recordAnchors) this.fileLineCache.clear();
    const signal = pin.signal;
    const init = signal ? { signal } : undefined;

    const pr = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}?${API_VERSION}`,
      AdoPullRequestSchema,
      init,
    );

    const sourceRef = pr.sourceRefName.replace("refs/heads/", "");
    const targetRef = pr.targetRefName.replace("refs/heads/", "");

    const iterations = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/iterations?${API_VERSION}`,
      AdoIterationsSchema,
      init,
    );

    if (iterations.value.length === 0 && pin.iterationId === undefined) return [];
    const lastIteration =
      pin.iterationId === undefined
        ? iterations.value[iterations.value.length - 1]
        : iterations.value.find((it) => String(it.id) === pin.iterationId);
    if (!lastIteration) {
      if (pin.iterationId === undefined) return [];
      throw new Error(`iteration ${pin.iterationId} is no longer on the pull request`);
    }
    assertIterationAtHead(lastIteration, pin.headSha);
    const sourceCommit = lastIteration.sourceRefCommit?.commitId;
    const readNew = (path: string) =>
      sourceCommit
        ? this.getFileContentByCommit(path, sourceCommit, signal)
        : this.getFileContentByVersion(path, sourceRef, signal);
    // the old side is the merge base, not the target tip: once the target moves
    // on, its tip would show the target's newer commits as this PR's deletions
    const mergeBase = lastIteration.commonRefCommit?.commitId;
    const captured = pin.iterationId !== undefined || pin.headSha !== undefined;
    const lacksMergeBase = captured && sourceCommit !== undefined && !mergeBase;
    const readOld = (path: string) => {
      if (mergeBase) return this.getFileContentByCommit(path, mergeBase, signal);
      // a captured pin never falls back to the moving target tip
      if (lacksMergeBase) return Promise.resolve(null);
      return this.getFileContentByVersion(path, targetRef, signal);
    };

    const changes = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/iterations/${lastIteration.id}/changes?${API_VERSION}`,
      AdoChangesSchema,
      init,
    );
    // checked before any file is read, and outside the per-file catch, so it cannot degrade
    if (lacksMergeBase && !isAdditionsOnly(changes)) {
      throw new Error(
        `iteration ${lastIteration.id} has no merge base to diff its source commit against`,
      );
    }

    const patches: FilePatch[] = [];
    // deletions are not shown and a continuation means the listing stopped early: the read is
    // still what the review uses, but the description writer must not treat it as complete
    let incomplete = hasContinuation(changes);

    for (const entry of changes.changeEntries) {
      if (!entry.item?.path) continue;
      if (entry.item.gitObjectType === "tree") continue;

      const filePath = entry.item.path.replace(/^\//, "");

      const isDelete = entry.changeType.includes("delete");
      const isSourceRename = entry.changeType.includes("sourceRename");
      if (isDelete) incomplete = true;
      if (isDelete || isSourceRename) continue;

      const isAdd = entry.changeType.includes("add");
      const isRename = entry.changeType.includes("rename");
      const oldPath =
        isRename && entry.originalPath ? entry.originalPath.replace(/^\//, "") : filePath;

      try {
        const [newContent, oldContent] = await Promise.all([
          readNew(filePath),
          isAdd ? Promise.resolve(null) : readOld(oldPath),
        ]);
        if (contentMissing(isAdd, newContent, oldContent)) incomplete = true;

        if (newContent !== null) {
          // split on both lf and crlf so windows line endings don't leak a trailing \r
          // into cached line contents — that would inflate the offset passed to ado
          if (recordAnchors) this.fileLineCache.set(filePath, newContent.split(/\r?\n/));
          const patch = buildPatchFromContent(filePath, oldContent, newContent);
          if (patch.hunks.length > 0) {
            patches.push(patch);
            continue;
          }
        }
      } catch {
        // fall through to empty patch
        incomplete = true;
      }

      patches.push({
        path: filePath,
        hunks: [],
        additions: 0,
        deletions: 0,
        isBinary: false,
      });
    }

    return incomplete ? markDiffIncomplete(patches) : patches;
  }

  private readPullRequest(signal?: AbortSignal) {
    return this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}?${API_VERSION}`,
      AdoPullRequestSchema,
      signal ? { signal } : undefined,
    );
  }

  async getPRMetadata(): Promise<PRMetadata> {
    const data = await this.readPullRequest();

    return {
      id: String(data.pullRequestId),
      title: data.title,
      description: data.description ?? "",
      author: data.createdBy?.uniqueName ?? data.createdBy?.displayName ?? "",
      sourceBranch: data.sourceRefName.replace("refs/heads/", ""),
      targetBranch: data.targetRefName.replace("refs/heads/", ""),
      url: `${this.orgUrl}/${this.project}/_git/${this.repoName}/pullrequest/${this.pullRequestId}`,
      ...(data.lastMergeSourceCommit?.commitId
        ? { headSha: data.lastMergeSourceCommit.commitId }
        : {}),
    };
  }

  /** the same read and decoding as getPRMetadata; the head is the last merge source commit */
  async readDescriptionSnapshot(
    signal?: AbortSignal,
  ): Promise<{ description: string; headSha: string | null }> {
    const data = await this.readPullRequest(signal);
    return {
      description: data.description ?? "",
      headSha: data.lastMergeSourceCommit?.commitId ?? null,
    };
  }

  async getFileContent(
    path: string,
    ref: string,
    refKind: "branch" | "commit" = "branch",
  ): Promise<string | null> {
    if (refKind === "commit") {
      return this.getFileContentByCommit(path, ref);
    }
    try {
      const url =
        `${this.baseUrl}/items?path=${encodeURIComponent(path)}` +
        `&versionDescriptor.version=${encodeURIComponent(ref)}` +
        `&versionDescriptor.versionType=branch&${API_VERSION}`;
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "text/plain",
        },
      });
      if (!response.ok) return null;
      return await response.text();
    } catch {
      return null;
    }
  }

  async listDirectory(path: string, ref: string): Promise<DirectoryEntry[] | null> {
    const scopePath = "/" + path;
    const url =
      `${this.baseUrl}/items?scopePath=${encodeURIComponent(scopePath)}&recursionLevel=OneLevel` +
      `&versionDescriptor.version=${encodeURIComponent(ref)}` +
      `&versionDescriptor.versionType=branch&${API_VERSION}`;
    let data;
    try {
      data = await this.request(url, AdoItemsSchema);
    } catch (err) {
      if ((err as { status?: unknown }).status === 404) return null;
      throw err;
    }
    // the folder itself comes back as the first item; a file path returns only itself
    const self = data.value.find((item) => item.path === scopePath);
    if (!self?.isFolder) return null;
    return data.value
      .filter((item) => item !== self)
      .filter((item) => item.gitObjectType === "tree" || item.gitObjectType === "blob")
      .map((item): DirectoryEntry => ({
        name: item.path.slice(item.path.lastIndexOf("/") + 1),
        type: item.gitObjectType === "tree" ? "dir" : "file",
      }));
  }

  async searchCode(query: string): Promise<CodeSearchResult[]> {
    try {
      // azure devops code search API uses the almsearch endpoint
      const searchUrl = `${this.orgUrl}/${this.project}/_apis/search/codesearchresults?${API_VERSION}`;
      const response = await fetch(searchUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          searchText: query,
          $top: 20,
          filters: {
            Repository: [this.repoName],
          },
        }),
      });
      if (!response.ok) {
        const retryAfterSec = Number(response.headers.get("retry-after"));
        throw new SearchUnavailableError(
          response.status === 429 ? "rate_limited" : "failed",
          retryAfterSec > 0 ? retryAfterSec * 1000 : undefined,
        );
      }
      const parsed = AdoSearchResultSchema.safeParse(await response.json());
      if (!parsed.success)
        throw new SearchUnavailableError("failed", undefined, { cause: parsed.error });
      return (parsed.data.results ?? []).map((r) => ({
        file: r.path?.replace(/^\//, "") ?? r.fileName ?? "",
        line: 0,
        content: "",
      }));
    } catch (err) {
      if (err instanceof SearchUnavailableError) throw err;
      throw new SearchUnavailableError("failed", undefined, { cause: err });
    }
  }

  async postSummaryComment(markdown: string, options?: PostSummaryCommentOptions): Promise<void> {
    const headerLines = [BOT_MARKER];
    if (options?.lastReviewedSha) {
      headerLines.push(buildLastShaMarker(options.lastReviewedSha));
    }
    if (options?.lastReviewedIteration) {
      headerLines.push(buildLastIterationMarker(options.lastReviewedIteration));
    }
    if (options?.priorContext) {
      headerLines.push(encodePriorReviewContext(options.priorContext));
    }
    const header = headerLines.join("\n");
    await this.fetchApi(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
      {
        method: "POST",
        body: JSON.stringify({
          comments: [
            {
              parentCommentId: 0,
              content: `${header}\n${markdown}`,
              commentType: 1,
            },
          ],
          status: 1,
        }),
      },
    );
  }

  async postInlineComments(findings: Finding[]): Promise<void> {
    if (findings.length === 0) return;

    for (const finding of findings) {
      const content = `${BOT_MARKER}\n${formatInlineComment(finding)}`;
      const endLine = finding.endLine ?? finding.line;

      await this.fetchApi(
        `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
        {
          method: "POST",
          body: JSON.stringify({
            comments: [
              {
                parentCommentId: 0,
                content,
                commentType: 1,
              },
            ],
            threadContext: {
              filePath: `/${finding.file}`,
              rightFileStart: { line: finding.line, offset: 1 },
              rightFileEnd: this.computeRightFileEnd(finding.file, endLine),
            },
            status: 1,
          }),
        },
      );
    }
  }

  // ado's ```suggestion renders as a diff based on the thread's character range. if the
  // range covers line content + trailing newline, the newline gets stripped when the
  // suggestion replaces it, merging the target line with the next one. we anchor strictly
  // within the target line's content (col 1 to col len) so the newline survives. zero-width
  // ranges must be avoided too — ado treats those as insertions, not replacements.
  private computeRightFileEnd(path: string, endLine: number): { line: number; offset: number } {
    const lines = this.fileLineCache.get(path);
    const lineContent = lines?.[endLine - 1];
    if (!lineContent) {
      return { line: endLine + 1, offset: 1 };
    }
    return { line: endLine, offset: lineContent.length };
  }

  async deleteExistingBotComments(): Promise<void> {
    const threads = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
      AdoThreadsSchema,
    );

    const botThreads = threads.value.filter((thread) =>
      thread.comments.some((c) => c.content?.includes(BOT_MARKER)),
    );

    for (const thread of botThreads) {
      await this.fetchApi(
        `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads/${thread.id}?${API_VERSION}`,
        {
          method: "PATCH",
          body: JSON.stringify({ status: 4 }),
        },
      );
    }
  }

  /** PR labels (shown as tags in the Azure DevOps UI) */
  async getLabels(): Promise<string[]> {
    const data = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/labels?${API_VERSION}`,
      AdoLabelsSchema,
    );
    return data.value.map((label) => label.name);
  }

  /** post a bot-marked thread that is not the summary: the next full run closes it like the others,
   * and `closeStandaloneComments(tag)` closes just the ones posted with that tag */
  async postStandaloneComment(markdown: string, options?: { tag?: string }): Promise<void> {
    const header = options?.tag
      ? `${BOT_MARKER}\n${buildStandaloneMarker(options.tag)}`
      : BOT_MARKER;
    await this.fetchApi(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
      {
        method: "POST",
        body: JSON.stringify({
          comments: [{ parentCommentId: 0, content: `${header}\n${markdown}`, commentType: 1 }],
          status: 1,
        }),
      },
    );
  }

  async closeStandaloneComments(tag: string): Promise<void> {
    const marker = buildStandaloneMarker(tag);
    const threads = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads?${API_VERSION}`,
      AdoThreadsSchema,
    );
    const open = threads.value.filter(
      (thread) =>
        thread.status !== 4 &&
        thread.status !== "closed" &&
        thread.comments.some((c) => c.content?.includes(marker)),
    );
    for (const thread of open) {
      await this.fetchApi(
        `${this.baseUrl}/pullRequests/${this.pullRequestId}/threads/${thread.id}?${API_VERSION}`,
        { method: "PATCH", body: JSON.stringify({ status: 4 }) },
      );
    }
  }

  /** the Azure DevOps identity id for an email or unique name; throws unless exactly one active identity matches */
  private async resolveIdentityId(address: string): Promise<string> {
    const url =
      `${identitiesBaseUrl(this.orgUrl)}/_apis/identities?searchFilter=General` +
      `&filterValue=${encodeURIComponent(address)}&queryMembership=None&${API_VERSION}`;
    let identities;
    try {
      identities = await this.request(url, AdoIdentitiesSchema);
    } catch (err) {
      const hint = isForbidden(err) ? `; ${IDENTITY_PERMISSION_HINT}` : "";
      throw new Error(
        `risk.onLevel: could not resolve required reviewer "${address}": ${(err as Error).message}${hint}`,
        { cause: err },
      );
    }
    const active = identities.value.filter((i) => i.isActive !== false);
    if (active.length === 0) {
      throw new Error(
        `risk.onLevel: no active Azure DevOps identity matches required reviewer "${address}"; use the sign-in email or unique name`,
      );
    }
    if (active.length > 1) {
      throw new Error(
        `risk.onLevel: required reviewer "${address}" matches ${active.length} identities; use the exact sign-in email or unique name`,
      );
    }
    return active[0].id;
  }

  /**
   * add each reviewer as required with no vote. a reviewer already required, or
   * one who has already voted, is left exactly as they are, so a re-run changes
   * nothing and a cast vote is never reset. the PR author is skipped
   */
  async addRequiredReviewers(reviewers: string[]): Promise<RequiredReviewersResult> {
    const prUrl = `${this.baseUrl}/pullRequests/${this.pullRequestId}`;
    const [pr, existing] = await Promise.all([
      this.request(`${prUrl}?${API_VERSION}`, AdoPullRequestSchema),
      this.request(`${prUrl}/reviewers?${API_VERSION}`, AdoReviewersSchema),
    ]);
    const current = new Map(existing.value.map((r) => [r.id, r]));
    const result: RequiredReviewersResult = { added: [], unchanged: [], skippedAuthor: [] };

    for (const address of reviewers) {
      const id = await this.resolveIdentityId(address);
      if (id === pr.createdBy?.id) {
        result.skippedAuthor.push(address);
        continue;
      }
      const reviewer = current.get(id);
      if (reviewer && (reviewer.isRequired === true || reviewer.vote !== 0)) {
        result.unchanged.push(address);
        continue;
      }
      try {
        await this.fetchApi(`${prUrl}/reviewers/${id}?${API_VERSION}`, {
          method: "PUT",
          body: JSON.stringify({ id, vote: 0, isRequired: true }),
        });
      } catch (err) {
        const hint = isForbidden(err) ? `; ${REVIEWER_PERMISSION_HINT}` : "";
        throw new Error(
          `risk.onLevel: could not add "${address}" as a required reviewer: ${(err as Error).message}${hint}`,
          { cause: err },
        );
      }
      current.set(id, { id, vote: 0, isRequired: true });
      result.added.push(address);
    }
    return result;
  }

  /** null only for a file that does not exist on the ref; a failed request throws, unlike getFileContent */
  async readFile(path: string, ref: string): Promise<string | null> {
    const url =
      `${this.baseUrl}/items?path=${encodeURIComponent(path)}` +
      `&versionDescriptor.version=${encodeURIComponent(ref)}` +
      `&versionDescriptor.versionType=branch&${API_VERSION}`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "text/plain" },
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Azure DevOps API error ${response.status} reading ${path} on ${ref}`);
    }
    return await response.text();
  }

  async getLinkedWorkItemIds(): Promise<string[]> {
    const data = await this.request(
      `${this.baseUrl}/pullRequests/${this.pullRequestId}/workitems?${API_VERSION}`,
      AdoPrWorkItemsSchema,
    );
    return data.value.map((item) => item.id);
  }

  async updatePRDescription(description: string): Promise<void> {
    const safeDescription = truncatePRDescription(description);
    await this.fetchApi(`${this.baseUrl}/pullRequests/${this.pullRequestId}?${API_VERSION}`, {
      method: "PATCH",
      body: JSON.stringify({ description: safeDescription }),
    });
  }

  async updatePRTitle(title: string): Promise<void> {
    await this.fetchApi(`${this.baseUrl}/pullRequests/${this.pullRequestId}?${API_VERSION}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  }
}
