/** "unavailable" means the search was deliberately not run, e.g. it is not in the cache yet */
export type SearchUnavailableReason = "rate_limited" | "failed" | "unavailable";

/** thrown by providers when a code search did not run, as opposed to running and matching nothing. */
export class SearchUnavailableError extends Error {
  readonly type = "search_unavailable";

  constructor(
    readonly reason: SearchUnavailableReason,
    readonly retryAfterMs?: number,
    options?: { cause?: unknown },
  ) {
    super(`code search unavailable (${reason})`, options);
    this.name = "SearchUnavailableError";
  }
}
