import { AsyncLocalStorage } from "node:async_hooks";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { logger } from "../logger.js";

const log = logger.child({ module: "request-budget" });

export type RequestPriority = "review" | "optional";

export const DEFAULT_MODEL_CONCURRENCY = 4;
const MIN_MODEL_CONCURRENCY = 1;
const MAX_MODEL_CONCURRENCY = 32;

type WrappableLanguageModel = Parameters<typeof wrapLanguageModel>[0]["model"];

interface Waiter {
  priority: RequestPriority;
  abortSignal: AbortSignal | undefined;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const message =
    signal.reason !== undefined ? String(signal.reason) : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

export function resolveModelConcurrency(raw = process.env.RUSTY_MODEL_CONCURRENCY): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MODEL_CONCURRENCY;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (parsed >= MIN_MODEL_CONCURRENCY && parsed <= MAX_MODEL_CONCURRENCY) {
      return parsed;
    }
  }
  log.warn(
    { variable: "RUSTY_MODEL_CONCURRENCY", value: raw, default: DEFAULT_MODEL_CONCURRENCY },
    "invalid model concurrency env; expected an integer from 1 to 32, using default",
  );
  return DEFAULT_MODEL_CONCURRENCY;
}

/**
 * Per-run permit pool bounding concurrent non-streaming model invocations.
 * Maintains separate FIFO queues for review and optional work, reserving one
 * slot for review whenever capacity exceeds one and never preempting active calls.
 */
export class RequestBudget {
  readonly capacity: number;
  private activeReview = 0;
  private activeOptional = 0;
  private readonly reviewQueue: Waiter[] = [];
  private readonly optionalQueue: Waiter[] = [];

  constructor(capacity = DEFAULT_MODEL_CONCURRENCY) {
    if (!Number.isInteger(capacity) || capacity < MIN_MODEL_CONCURRENCY) {
      throw new RangeError(
        `RequestBudget capacity must be an integer >= ${MIN_MODEL_CONCURRENCY}, got ${capacity}`,
      );
    }
    this.capacity = capacity;
  }

  get activeCount(): number {
    return this.activeReview + this.activeOptional;
  }

  get queuedCount(): number {
    return this.reviewQueue.length + this.optionalQueue.length;
  }

  private get maxOptional(): number {
    // keep one slot open for review whenever capacity exceeds 1 so optional
    // title/description calls cannot crowd out review latency
    return this.capacity > 1 ? this.capacity - 1 : 1;
  }

  private canStart(priority: RequestPriority): boolean {
    if (this.activeCount >= this.capacity) return false;
    if (priority === "review") return true;
    return this.activeOptional < this.maxOptional && this.reviewQueue.length === 0;
  }

  private createRelease(priority: RequestPriority): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (priority === "review") {
        this.activeReview -= 1;
      } else {
        this.activeOptional -= 1;
      }
      this.dispatch();
    };
  }

  private takeNext(queue: Waiter[]): Waiter | undefined {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) return undefined;
      next.cleanupAbort?.();
      if (next.abortSignal?.aborted) {
        next.reject(abortReason(next.abortSignal));
        continue;
      }
      return next;
    }
    return undefined;
  }

  private dispatch(): void {
    while (this.activeCount < this.capacity) {
      const nextReview = this.takeNext(this.reviewQueue);
      if (nextReview) {
        this.activeReview += 1;
        nextReview.resolve(this.createRelease("review"));
        continue;
      }

      if (this.activeOptional < this.maxOptional) {
        const nextOptional = this.takeNext(this.optionalQueue);
        if (nextOptional) {
          this.activeOptional += 1;
          nextOptional.resolve(this.createRelease("optional"));
          continue;
        }
      }

      break;
    }
  }

  acquire(priority: RequestPriority, abortSignal?: AbortSignal): Promise<() => void> {
    if (abortSignal?.aborted) {
      return Promise.reject(abortReason(abortSignal));
    }

    if (this.canStart(priority)) {
      if (priority === "review") {
        this.activeReview += 1;
      } else {
        this.activeOptional += 1;
      }
      return Promise.resolve(this.createRelease(priority));
    }

    return new Promise<() => void>((resolve, reject) => {
      const queue = priority === "review" ? this.reviewQueue : this.optionalQueue;
      const waiter: Waiter = {
        priority,
        abortSignal,
        resolve,
        reject,
      };

      if (abortSignal) {
        const onAbort = () => {
          const idx = queue.indexOf(waiter);
          if (idx !== -1) queue.splice(idx, 1);
          waiter.cleanupAbort?.();
          reject(abortReason(abortSignal));
          this.dispatch();
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => abortSignal.removeEventListener("abort", onAbort);
      }

      queue.push(waiter);
    });
  }

  async run<T>(
    priority: RequestPriority,
    fn: () => PromiseLike<T>,
    abortSignal?: AbortSignal,
  ): Promise<T> {
    const release = await this.acquire(priority, abortSignal);
    try {
      if (abortSignal?.aborted) {
        throw abortReason(abortSignal);
      }
      return await fn();
    } finally {
      release();
    }
  }
}

const requestBudgetStorage = new AsyncLocalStorage<RequestBudget>();

export function getActiveRequestBudget(): RequestBudget | undefined {
  return requestBudgetStorage.getStore();
}

export function withRequestBudget<T>(fn: () => T, options?: { concurrency?: number }): T {
  const budget = new RequestBudget(options?.concurrency ?? resolveModelConcurrency());
  return requestBudgetStorage.run(budget, fn);
}

export function createRequestBudgetMiddleware(
  budget: RequestBudget,
  priority: RequestPriority = "review",
): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    wrapGenerate: ({ doGenerate, params }) => budget.run(priority, doGenerate, params.abortSignal),
  };
}

export function applyRequestBudget<TModel extends WrappableLanguageModel>(
  model: TModel,
  priority: RequestPriority = "review",
): TModel | WrappableLanguageModel {
  const budget = requestBudgetStorage.getStore();
  if (!budget) return model;
  return wrapLanguageModel({
    model,
    middleware: createRequestBudgetMiddleware(budget, priority),
  });
}
