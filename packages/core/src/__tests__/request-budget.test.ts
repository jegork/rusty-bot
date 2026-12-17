import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRequestBudget,
  createRequestBudgetMiddleware,
  DEFAULT_MODEL_CONCURRENCY,
  getActiveRequestBudget,
  RequestBudget,
  resolveModelConcurrency,
  withRequestBudget,
} from "../agent/request-budget.js";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveModelConcurrency", () => {
  it("defaults to 4 when unset or blank", () => {
    vi.stubEnv("RUSTY_MODEL_CONCURRENCY", "");
    expect(resolveModelConcurrency()).toBe(DEFAULT_MODEL_CONCURRENCY);
    expect(resolveModelConcurrency(undefined)).toBe(4);
    expect(resolveModelConcurrency("   ")).toBe(4);
  });

  it("accepts integers from 1 through 32", () => {
    expect(resolveModelConcurrency("1")).toBe(1);
    expect(resolveModelConcurrency("4")).toBe(4);
    expect(resolveModelConcurrency(" 16 ")).toBe(16);
    expect(resolveModelConcurrency("32")).toBe(32);
  });

  it.each(["0", "-1", "33", "100", "2.5", "4.0", "1e1", "0x4", "abc", "4px", "NaN", "Infinity"])(
    "falls back to 4 for invalid value %j",
    (raw) => {
      expect(resolveModelConcurrency(raw)).toBe(4);
    },
  );
});

describe("RequestBudget", () => {
  it("caps peak in-flight calls at capacity", async () => {
    const budget = new RequestBudget(3);
    const gates = Array.from({ length: 7 }, () => deferred<number>());
    const milestones = Array.from({ length: 7 }, () => deferred());
    let inFlight = 0;
    let peak = 0;
    const started: number[] = [];

    const tasks = gates.map((gate, i) =>
      budget.run("review", async () => {
        started.push(i);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        milestones[i].resolve();
        try {
          return await gate.promise;
        } finally {
          inFlight -= 1;
        }
      }),
    );

    await Promise.all([milestones[0].promise, milestones[1].promise, milestones[2].promise]);
    await nextTurn();
    expect(started).toEqual([0, 1, 2]);
    expect(budget.activeCount).toBe(3);
    expect(budget.queuedCount).toBe(4);

    gates[0].resolve(0);
    gates[1].resolve(1);
    await Promise.all([milestones[3].promise, milestones[4].promise]);
    await nextTurn();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(3);

    for (let i = 2; i < gates.length; i += 1) {
      gates[i].resolve(i);
    }
    await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(peak).toBe(3);
    expect(budget.activeCount).toBe(0);
    expect(budget.queuedCount).toBe(0);
  });

  it("reserves one slot for review when capacity exceeds one", async () => {
    const budget = new RequestBudget(2);
    const opt1 = deferred<string>();
    const opt2 = deferred<string>();
    const rev1 = deferred<string>();
    const opt1Started = deferred();
    const opt2Started = deferred();
    const rev1Started = deferred();
    const started: string[] = [];

    const pOpt1 = budget.run("optional", async () => {
      started.push("opt1");
      opt1Started.resolve();
      return opt1.promise;
    });
    const pOpt2 = budget.run("optional", async () => {
      started.push("opt2");
      opt2Started.resolve();
      return opt2.promise;
    });

    await opt1Started.promise;
    await nextTurn();
    // only 1 optional may run at capacity 2; the second slot stays reserved for review
    expect(started).toEqual(["opt1"]);
    expect(budget.activeCount).toBe(1);
    expect(budget.queuedCount).toBe(1);

    const pRev1 = budget.run("review", async () => {
      started.push("rev1");
      rev1Started.resolve();
      return rev1.promise;
    });

    await rev1Started.promise;
    expect(started).toEqual(["opt1", "rev1"]);
    expect(budget.activeCount).toBe(2);

    opt1.resolve("o1");
    await opt2Started.promise;
    // once opt1 finishes, opt2 can run alongside rev1 (1 review + 1 optional)
    expect(started).toEqual(["opt1", "rev1", "opt2"]);

    rev1.resolve("r1");
    opt2.resolve("o2");
    await expect(Promise.all([pOpt1, pOpt2, pRev1])).resolves.toEqual(["o1", "o2", "r1"]);
  });

  it("dispatches waiting reviews ahead of optionals and preserves FIFO within each priority", async () => {
    const budget = new RequestBudget(2);
    const hold1 = deferred();
    const hold2 = deferred();
    const hold1Started = deferred();
    const hold2Started = deferred();
    const order: string[] = [];

    const pHold1 = budget.run("review", () => {
      hold1Started.resolve();
      return hold1.promise;
    });
    const pHold2 = budget.run("review", () => {
      hold2Started.resolve();
      return hold2.promise;
    });
    await Promise.all([hold1Started.promise, hold2Started.promise]);

    const opt1Gate = deferred();
    const opt2Gate = deferred();
    const rev1Gate = deferred();
    const rev2Gate = deferred();
    const opt1Started = deferred();
    const opt2Started = deferred();
    const rev1Started = deferred();
    const rev2Started = deferred();

    const pOpt1 = budget.run("optional", () => {
      order.push("opt1");
      opt1Started.resolve();
      return opt1Gate.promise;
    });
    const pOpt2 = budget.run("optional", () => {
      order.push("opt2");
      opt2Started.resolve();
      return opt2Gate.promise;
    });
    const pRev1 = budget.run("review", () => {
      order.push("rev1");
      rev1Started.resolve();
      return rev1Gate.promise;
    });
    const pRev2 = budget.run("review", () => {
      order.push("rev2");
      rev2Started.resolve();
      return rev2Gate.promise;
    });

    await nextTurn();
    expect(order).toEqual([]);

    hold1.resolve();
    await rev1Started.promise;
    await nextTurn();
    expect(order).toEqual(["rev1"]);

    hold2.resolve();
    await rev2Started.promise;
    await nextTurn();
    expect(order).toEqual(["rev1", "rev2"]);

    rev1Gate.resolve();
    await opt1Started.promise;
    await nextTurn();
    expect(order).toEqual(["rev1", "rev2", "opt1"]);

    // second optional stays queued while opt1 holds the single optional slot at cap=2
    rev2Gate.resolve();
    await nextTurn();
    expect(order).toEqual(["rev1", "rev2", "opt1"]);

    opt1Gate.resolve();
    await opt2Started.promise;
    expect(order).toEqual(["rev1", "rev2", "opt1", "opt2"]);

    opt2Gate.resolve();
    await Promise.all([pHold1, pHold2, pOpt1, pOpt2, pRev1, pRev2]);
  });

  it("serializes at capacity 1, never preempts active optional work, and queues review first", async () => {
    const budget = new RequestBudget(1);
    const activeOpt = deferred<string>();
    const waitingOpt = deferred<string>();
    const waitingRev = deferred<string>();
    const activeOptStarted = deferred();
    const waitingOptStarted = deferred();
    const waitingRevStarted = deferred();
    const order: string[] = [];

    const pActiveOpt = budget.run("optional", async () => {
      order.push("active-opt");
      activeOptStarted.resolve();
      return activeOpt.promise;
    });
    await activeOptStarted.promise;
    expect(order).toEqual(["active-opt"]);

    const pWaitingOpt = budget.run("optional", async () => {
      order.push("waiting-opt");
      waitingOptStarted.resolve();
      return waitingOpt.promise;
    });
    const pWaitingRev = budget.run("review", async () => {
      order.push("waiting-rev");
      waitingRevStarted.resolve();
      return waitingRev.promise;
    });
    await nextTurn();
    // running optional call is never preempted
    expect(order).toEqual(["active-opt"]);

    activeOpt.resolve("a");
    await waitingRevStarted.promise;
    await nextTurn();
    expect(order).toEqual(["active-opt", "waiting-rev"]);

    waitingRev.resolve("r");
    await waitingOptStarted.promise;
    expect(order).toEqual(["active-opt", "waiting-rev", "waiting-opt"]);

    waitingOpt.resolve("w");
    await expect(Promise.all([pActiveOpt, pWaitingOpt, pWaitingRev])).resolves.toEqual([
      "a",
      "w",
      "r",
    ]);
  });

  it("honors abort before and during queueing without leaking permits", async () => {
    const budget = new RequestBudget(1);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error("already cancelled"));
    const neverCalled = vi.fn(async () => "nope");
    await expect(budget.run("review", neverCalled, alreadyAborted.signal)).rejects.toThrow(
      "already cancelled",
    );
    expect(neverCalled).not.toHaveBeenCalled();
    expect(budget.activeCount).toBe(0);

    const hold = deferred();
    const holdStarted = deferred();
    const pHold = budget.run("review", () => {
      holdStarted.resolve();
      return hold.promise;
    });
    await holdStarted.promise;

    const queuedController = new AbortController();
    const cancelledFn = vi.fn(async () => "cancelled");
    const pCancelled = budget.run("optional", cancelledFn, queuedController.signal);
    const pAfter = budget.run("optional", async () => "ran");
    await nextTurn();
    expect(budget.queuedCount).toBe(2);

    queuedController.abort(new Error("timed out in queue"));
    await expect(pCancelled).rejects.toThrow("timed out in queue");
    expect(cancelledFn).not.toHaveBeenCalled();

    hold.resolve();
    await expect(pAfter).resolves.toBe("ran");
    await pHold;
    expect(budget.activeCount).toBe(0);
    expect(budget.queuedCount).toBe(0);
  });

  it("does not run fn or leak a permit when aborted in the same tick after permit release", async () => {
    const budget = new RequestBudget(1);
    const releaseFirst = await budget.acquire("review");

    const controller = new AbortController();
    const abortedFn = vi.fn(async () => "should-not-run");
    const pAborted = budget.run("review", abortedFn, controller.signal);
    const pNext = budget.run("review", async () => "next-ran");

    // same tick: release hands the permit to pAborted's queued continuation, then abort fires
    // before that continuation resumes inside RequestBudget.run
    releaseFirst();
    controller.abort(new Error("aborted after handoff"));

    await expect(pAborted).rejects.toThrow("aborted after handoff");
    expect(abortedFn).not.toHaveBeenCalled();
    await expect(pNext).resolves.toBe("next-ran");
    expect(budget.activeCount).toBe(0);
    expect(budget.queuedCount).toBe(0);
  });

  it("keeps the permit held until the underlying transport settles after abort", async () => {
    const budget = new RequestBudget(1);
    const transportSettled = deferred<never>();
    const transportStarted = deferred();
    const controller = new AbortController();

    const pInFlight = budget.run(
      "review",
      async () => {
        transportStarted.resolve();
        return transportSettled.promise;
      },
      controller.signal,
    );

    const nextStarted = vi.fn(async () => "next");
    const pNext = budget.run("review", nextStarted);

    await transportStarted.promise;
    controller.abort(new Error("abort in flight"));
    await nextTurn();

    // permit must stay held while transport is still settling
    expect(budget.activeCount).toBe(1);
    expect(nextStarted).not.toHaveBeenCalled();

    transportSettled.reject(new Error("transport aborted"));
    await expect(pInFlight).rejects.toThrow("transport aborted");
    await expect(pNext).resolves.toBe("next");
    expect(budget.activeCount).toBe(0);
  });

  it("releases permits when a task rejects or throws synchronously", async () => {
    const budget = new RequestBudget(1);
    const failGate = deferred<never>();
    const failStarted = deferred();

    const pFail = budget.run("review", () => {
      failStarted.resolve();
      return failGate.promise;
    });
    const pNext = budget.run("review", async () => "recovered");
    await failStarted.promise;
    expect(budget.queuedCount).toBe(1);

    failGate.reject(new Error("boom"));
    await expect(pFail).rejects.toThrow("boom");
    await expect(pNext).resolves.toBe("recovered");
    expect(budget.activeCount).toBe(0);

    await expect(
      budget.run("review", () => {
        throw new Error("sync boom");
      }),
    ).rejects.toThrow("sync boom");
    expect(budget.activeCount).toBe(0);
    await expect(budget.run("review", async () => "ok")).resolves.toBe("ok");
  });

  it("isolates simultaneous runs via AsyncLocalStorage without leaking permits", async () => {
    const gateA = deferred<string>();
    const gateB = deferred<string>();
    const startedA = deferred();
    const startedB = deferred();
    const started: string[] = [];

    const runA = withRequestBudget(
      async () => {
        const budget = getActiveRequestBudget();
        expect(budget).toBeDefined();
        return budget!.run("review", async () => {
          started.push("A");
          startedA.resolve();
          return gateA.promise;
        });
      },
      { concurrency: 1 },
    );

    const runB = withRequestBudget(
      async () => {
        const budget = getActiveRequestBudget();
        expect(budget).toBeDefined();
        return budget!.run("review", async () => {
          started.push("B");
          startedB.resolve();
          return gateB.promise;
        });
      },
      { concurrency: 1 },
    );

    await Promise.all([startedA.promise, startedB.promise]);
    // holding the sole permit in run A does not block run B
    expect(started).toEqual(["A", "B"]);
    expect(getActiveRequestBudget()).toBeUndefined();

    gateA.resolve("done-A");
    gateB.resolve("done-B");
    await expect(Promise.all([runA, runB])).resolves.toEqual(["done-A", "done-B"]);
  });

  it("gates individual doGenerate steps via middleware and leaves direct callers unwrapped", async () => {
    const baseModel = {
      specificationVersion: "v3" as const,
      provider: "test",
      modelId: "fake-model",
      supportedUrls: {},
      doGenerate: vi.fn(),
      doStream: vi.fn(),
    };

    // direct callers outside a run keep the original model untouched
    expect(applyRequestBudget(baseModel)).toBe(baseModel);

    const step1 = deferred<{ text: string }>();
    const step1Started = deferred();
    const toolStarted = deferred();
    const toolDone = deferred();
    const other = deferred<{ text: string }>();
    const otherStarted = deferred();
    const step2 = deferred<{ text: string }>();
    const step2Started = deferred();
    const events: string[] = [];

    const budget = new RequestBudget(1);
    const wrapped = createRequestBudgetMiddleware(budget, "review");
    const callParams = {} as Parameters<NonNullable<typeof wrapped.wrapGenerate>>[0]["params"];

    const pMultiStep = (async () => {
      await wrapped.wrapGenerate!({
        doGenerate: async () => {
          events.push("step1-start");
          step1Started.resolve();
          const r = await step1.promise;
          events.push("step1-end");
          return r as never;
        },
        doStream: vi.fn(),
        params: callParams,
        model: baseModel,
      });

      // simulated tool execution outside doGenerate: no permit held here
      events.push("tool-between-steps");
      toolStarted.resolve();
      await toolDone.promise;

      await wrapped.wrapGenerate!({
        doGenerate: async () => {
          events.push("step2-start");
          step2Started.resolve();
          const r = await step2.promise;
          events.push("step2-end");
          return r as never;
        },
        doStream: vi.fn(),
        params: callParams,
        model: baseModel,
      });
    })();

    const pOther = budget.run("review", async () => {
      events.push("other-start");
      otherStarted.resolve();
      const r = await other.promise;
      events.push("other-end");
      return r;
    });

    await step1Started.promise;
    await nextTurn();
    expect(events).toEqual(["step1-start"]);

    step1.resolve({ text: "call tool" });
    await Promise.all([toolStarted.promise, otherStarted.promise]);
    // permit was released immediately when step 1's doGenerate finished,
    // letting the queued request start while tool work runs between steps
    expect(events).toEqual(["step1-start", "step1-end", "other-start", "tool-between-steps"]);

    toolDone.resolve();
    await nextTurn();
    expect(events).not.toContain("step2-start");

    other.resolve({ text: "other" });
    await step2Started.promise;
    expect(events).toEqual([
      "step1-start",
      "step1-end",
      "other-start",
      "tool-between-steps",
      "other-end",
      "step2-start",
    ]);

    step2.resolve({ text: "final" });
    await Promise.all([pMultiStep, pOther]);
    expect(budget.activeCount).toBe(0);
  });
});
