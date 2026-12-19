import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import type * as AiModule from "ai";
import type * as ModelModule from "../agent/model.js";
import type { ModelConfig } from "../agent/model.js";

const generateText = vi.fn();

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof AiModule>();
  return { ...actual, generateText };
});

const resolveModelMock = vi.fn<() => unknown>(() => ({ modelId: "fake" }));

vi.mock("../agent/model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ModelModule>();
  return { ...actual, resolveModel: resolveModelMock };
});

const { NoObjectGeneratedError, NoOutputGeneratedError } = await import("ai");
const {
  generateStructured,
  generateProse,
  extractJsonObject,
  STRUCTURED_OUTPUT_VALIDATION_ERROR_ID,
} = await import("../agent/generate.js");
const { withRequestBudget } = await import("../agent/request-budget.js");
const { generateConventionalTitle } = await import("../title/generate.js");
const { generatePRDescription: generateDescription } = await import("../description/generate.js");

// every call records the same revision; the ownership tests cover the header itself
const STAMP = { revision: "0123456789abcdef", headSha: "0123456789abcdef" };
function generatePRDescription(
  patches: Parameters<typeof generateDescription>[0],
  metadata: Parameters<typeof generateDescription>[1],
  prior?: string,
  options: Partial<Parameters<typeof generateDescription>[3]> = {},
) {
  return generateDescription(patches, metadata, prior, { stamp: STAMP, ...options });
}

const schema = z.object({ verdict: z.enum(["keep", "drop"]), score: z.number() });

// openai/ is on the native structured-output list, ollama/ is not
const nativeConfig: ModelConfig = { type: "router", model: "openai/gpt-x" };
const injectedConfig: ModelConfig = { type: "ollama", model: "llama3" };

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

function fakeResult(overrides: Record<string, unknown> = {}) {
  const base = {
    text: "",
    finishReason: "stop",
    usage,
    totalUsage: usage,
    toolCalls: [],
    warnings: [],
    reasoningText: undefined,
    response: { id: "r" },
    steps: [{}],
    providerMetadata: undefined,
    ...overrides,
  };
  return base;
}

function lastCall(): Record<string, unknown> {
  const call = generateText.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
  if (!call) throw new Error("generateText was not called");
  return call;
}

beforeEach(() => {
  generateText.mockReset();
  resolveModelMock.mockReset();
  resolveModelMock.mockReturnValue({ modelId: "fake" });
  vi.unstubAllEnvs();
});

describe("generateStructured native path", () => {
  it("passes output and a step-count stop condition, and returns the parsed output", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));

    const r = await generateStructured({
      modelConfig: nativeConfig,
      system: "sys",
      prompt: "p",
      schema,
      settings: {},
      maxSteps: 4,
    });

    expect(r.object).toEqual({ verdict: "keep", score: 1 });
    const call = lastCall();
    expect(call.output).toBeDefined();
    expect(call.stopWhen).toBeTypeOf("function");
    expect(call.system).toEqual([{ role: "system", content: "sys" }]);
    expect(call.prompt).toBe("p");
  });

  it("stops after exactly maxSteps steps", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
      maxSteps: 3,
    });
    const stopWhen = lastCall().stopWhen as (o: { steps: unknown[] }) => boolean;
    expect(stopWhen({ steps: [{}, {}] })).toBe(false);
    expect(stopWhen({ steps: [{}, {}, {}] })).toBe(true);
  });

  it("defaults to a single step when maxSteps is omitted", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    const stopWhen = lastCall().stopWhen as (o: { steps: unknown[] }) => boolean;
    expect(stopWhen({ steps: [{}] })).toBe(true);
  });

  it("rethrows NoObjectGeneratedError as the tagged validation error with the original as cause", async () => {
    const original = new NoObjectGeneratedError({
      message: "No object generated: response did not match schema.",
      text: "{}",
      response: { id: "r", timestamp: new Date(), modelId: "m" },
      usage: { ...usage } as never,
      finishReason: "stop",
    });
    generateText.mockRejectedValue(original);

    const err = await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    }).catch((e: unknown) => e);

    expect((err as { id?: string }).id).toBe(STRUCTURED_OUTPUT_VALIDATION_ERROR_ID);
    expect((err as Error).cause).toBe(original);
  });

  it("returns object undefined when the last step did not finish with stop", async () => {
    const result = fakeResult({ finishReason: "tool-calls", toolCalls: [{ toolName: "x" }] });
    Object.defineProperty(result, "output", {
      get() {
        throw new NoOutputGeneratedError();
      },
    });
    generateText.mockResolvedValue(result);

    const r = await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(r.object).toBeUndefined();
    expect(r.finishReason).toBe("tool-calls");
    expect(r.toolCalls).toHaveLength(1);
  });

  it("does not swallow unrelated errors", async () => {
    generateText.mockRejectedValue(Object.assign(new Error("503"), { isRetryable: true }));
    await expect(
      generateStructured({
        modelConfig: nativeConfig,
        system: "s",
        prompt: "p",
        schema,
        settings: {},
      }),
    ).rejects.toMatchObject({ message: "503", isRetryable: true });
  });

  it("honours RUSTY_LLM_JSON_PROMPT_INJECTION for a natively capable model", async () => {
    vi.stubEnv("RUSTY_LLM_JSON_PROMPT_INJECTION", "openai/*");
    generateText.mockResolvedValue(fakeResult({ text: '{"verdict":"drop","score":2}' }));
    const r = await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(lastCall().output).toBeUndefined();
    expect(r.object).toEqual({ verdict: "drop", score: 2 });
  });
});

describe("generateStructured injected path", () => {
  it("sends no output and appends the json schema to the last system message", async () => {
    generateText.mockResolvedValue(fakeResult({ text: '{"verdict":"keep","score":3}' }));

    await generateStructured({
      modelConfig: injectedConfig,
      system: [
        { role: "system", content: "first" },
        { role: "system", content: "second" },
      ],
      prompt: "p",
      schema,
      settings: {},
    });

    const call = lastCall();
    expect(call.output).toBeUndefined();
    const system = call.system as { content: string }[];
    expect(system[0].content).toBe("first");
    expect(system[1].content.startsWith("second\n\n")).toBe(true);
    expect(system[1].content.endsWith(JSON.stringify(z.toJSONSchema(schema)))).toBe(true);
  });

  it("parses an object wrapped in code fences and surrounding prose", async () => {
    generateText.mockResolvedValue(
      fakeResult({ text: 'here you go:\n```json\n{"verdict":"drop","score":7}\n```\nthanks' }),
    );
    const r = await generateStructured({
      modelConfig: injectedConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(r.object).toEqual({ verdict: "drop", score: 7 });
  });

  it("returns object undefined for text without valid json", async () => {
    generateText.mockResolvedValue(fakeResult({ text: "I could not finish the review {oops" }));
    const r = await generateStructured({
      modelConfig: injectedConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(r.object).toBeUndefined();
    expect(r.text).toBe("I could not finish the review {oops");
  });

  it("returns object undefined for json that does not match the schema", async () => {
    generateText.mockResolvedValue(fakeResult({ text: '{"verdict":"maybe","score":1}' }));
    const r = await generateStructured({
      modelConfig: injectedConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(r.object).toBeUndefined();
  });

  it("returns object undefined for empty text", async () => {
    generateText.mockResolvedValue(fakeResult({ text: "", totalUsage: {} }));
    const r = await generateStructured({
      modelConfig: injectedConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(r.object).toBeUndefined();
  });
});

describe("generateStructured call shape", () => {
  it("passes cached system messages through with their providerOptions intact", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    const cached = [
      {
        role: "system" as const,
        content: "big static prompt",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } },
      },
    ];
    await generateStructured({
      modelConfig: nativeConfig,
      system: cached,
      prompt: "p",
      schema,
      settings: {},
    });
    expect(lastCall().system).toEqual(cached);
  });

  it("keeps providerOptions on the cached message when the schema is appended", async () => {
    generateText.mockResolvedValue(fakeResult({ text: '{"verdict":"keep","score":1}' }));
    await generateStructured({
      modelConfig: injectedConfig,
      system: [
        {
          role: "system",
          content: "big",
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        },
      ],
      prompt: "p",
      schema,
      settings: {},
    });
    const [msg] = lastCall().system as { providerOptions?: unknown }[];
    expect(msg.providerOptions).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } });
  });

  it("spreads settings onto the call", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: { temperature: 0, topP: 0.9 },
    });
    expect(lastCall().temperature).toBe(0);
    expect(lastCall().topP).toBe(0.9);
  });

  it("sends the provider options resolved for the model", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    await generateStructured({
      modelConfig: { type: "router", model: "openrouter/openai/gpt-x", reasoningEffort: "high" },
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(lastCall().providerOptions).toEqual({ openrouter: { reasoning: { effort: "high" } } });
  });

  it("forwards tools, prepareStep, onStepFinish and the abort signal", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    const tools = { searchCode: {} } as never;
    const prepareStep = vi.fn();
    const onStepFinish = vi.fn();
    const controller = new AbortController();
    await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
      tools,
      prepareStep,
      onStepFinish,
      abortSignal: controller.signal,
    });
    const call = lastCall();
    expect(call.tools).toBe(tools);
    expect(call.prepareStep).toBe(prepareStep);
    expect(call.onStepFinish).toBe(onStepFinish);
    expect(call.abortSignal).toBe(controller.signal);
    // other callers keep the sdk's own retry default
    expect("maxRetries" in call).toBe(false);
  });

  it("passes an explicit maxRetries through", async () => {
    generateText.mockResolvedValue(fakeResult({ output: { verdict: "keep", score: 1 } }));
    await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
      maxRetries: 0,
    });
    expect(lastCall().maxRetries).toBe(0);
  });

  it("reports usage summed over all steps, not just the last one", async () => {
    generateText.mockResolvedValue(
      fakeResult({
        output: { verdict: "keep", score: 1 },
        usage: { totalTokens: 5 },
        totalUsage: { totalTokens: 50 },
      }),
    );
    const r = await generateStructured({
      modelConfig: nativeConfig,
      system: "s",
      prompt: "p",
      schema,
      settings: {},
    });
    expect(r.usage.totalTokens).toBe(50);
  });
});

describe("generateProse", () => {
  it("sends no output and no schema instruction even for prompt-injected models", async () => {
    generateText.mockResolvedValue(fakeResult({ text: "prose review" }));
    const r = await generateProse({
      modelConfig: injectedConfig,
      system: "sys",
      prompt: "p",
      settings: {},
    });
    expect(r.text).toBe("prose review");
    expect(lastCall().output).toBeUndefined();
    expect(lastCall().system).toEqual([{ role: "system", content: "sys" }]);
  });
});

describe("extractJsonObject", () => {
  it("returns undefined when there is no closing brace after the opening one", () => {
    expect(extractJsonObject("} {")).toBeUndefined();
  });

  it("spans from the first opening to the last closing brace", () => {
    expect(extractJsonObject('a {"x":{"y":1}} b')).toEqual({ x: { y: 1 } });
  });
});

describe("request budget gating in baseCall", () => {
  function deferred<T = void>() {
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

  it("passes the resolved model unchanged outside a request budget", async () => {
    const rawModel = { modelId: "direct" };
    resolveModelMock.mockReturnValueOnce(rawModel);
    generateText.mockResolvedValueOnce(fakeResult({ text: "ok" }));

    await generateProse({
      modelConfig: nativeConfig,
      system: "sys",
      prompt: "p",
      settings: {},
    });

    expect(lastCall().model).toBe(rawModel);
  });

  it("bounds generateStructured (native and injected) and generateProse through SDK middleware", async () => {
    const gates = [deferred(), deferred(), deferred()];
    const milestones = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    let inFlight = 0;
    let peak = 0;

    function makeModel(
      label: string,
      gate: { promise: Promise<void> },
      onStart: { resolve: () => void },
    ) {
      return {
        specificationVersion: "v3",
        provider: "test",
        modelId: label,
        supportedUrls: {},
        doGenerate: vi.fn(async () => {
          started.push(label);
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          onStart.resolve();
          try {
            await gate.promise;
            return { label };
          } finally {
            inFlight -= 1;
          }
        }),
        doStream: vi.fn(),
      };
    }

    resolveModelMock
      .mockReturnValueOnce(makeModel("native-structured", gates[0], milestones[0]))
      .mockReturnValueOnce(makeModel("injected-structured", gates[1], milestones[1]))
      .mockReturnValueOnce(makeModel("prose", gates[2], milestones[2]));

    generateText.mockImplementation(
      async (args: {
        model: { doGenerate: (params: { abortSignal?: AbortSignal }) => Promise<unknown> };
        abortSignal?: AbortSignal;
        output?: unknown;
      }) => {
        await args.model.doGenerate({ abortSignal: args.abortSignal });
        if (args.output) {
          return fakeResult({ output: { verdict: "keep", score: 1 } });
        }
        return fakeResult({ text: '{"verdict":"keep","score":2}' });
      },
    );

    await withRequestBudget(
      async () => {
        const pNative = generateStructured({
          modelConfig: nativeConfig,
          system: "s",
          prompt: "p1",
          schema,
          settings: {},
        });
        const pInjected = generateStructured({
          modelConfig: injectedConfig,
          system: "s",
          prompt: "p2",
          schema,
          settings: {},
          priority: "optional",
        });
        const pProse = generateProse({
          modelConfig: nativeConfig,
          system: "s",
          prompt: "p3",
          settings: {},
          priority: "review",
        });

        await milestones[0].promise;
        await nextTurn();
        expect(started).toEqual(["native-structured"]);
        expect(peak).toBe(1);

        // releasing the first slot dispatches queued review (prose) before queued optional (injected)
        gates[0].resolve();
        await milestones[2].promise;
        await nextTurn();
        expect(started).toEqual(["native-structured", "prose"]);

        gates[2].resolve();
        await milestones[1].promise;
        expect(started).toEqual(["native-structured", "prose", "injected-structured"]);

        gates[1].resolve();
        const [rNative, rInjected, rProse] = await Promise.all([pNative, pInjected, pProse]);
        expect(rNative.object).toEqual({ verdict: "keep", score: 1 });
        expect(rInjected.object).toEqual({ verdict: "keep", score: 2 });
        expect(rProse.text).toBe('{"verdict":"keep","score":2}');
        expect(peak).toBe(1);
      },
      { concurrency: 1 },
    );
  });

  it("routes title and description generation through the optional lane and forwards abortSignal", async () => {
    vi.stubEnv("RUSTY_LLM_MODEL", "openai/gpt-x");
    const hold = deferred();
    const activeStarted = deferred();
    const order: string[] = [];

    function makeModel(
      label: string,
      gate?: { promise: Promise<void> },
      onStart?: { resolve: () => void },
    ) {
      return {
        specificationVersion: "v3",
        provider: "test",
        modelId: label,
        supportedUrls: {},
        doGenerate: vi.fn(async () => {
          order.push(label);
          onStart?.resolve();
          if (gate) await gate.promise;
          return { label };
        }),
        doStream: vi.fn(),
      };
    }

    const patch = {
      path: "src/a.ts",
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: "+x" }],
      additions: 1,
      deletions: 0,
      isBinary: false,
    };
    const meta = {
      id: "1",
      title: "rough title",
      description: "",
      author: "dev",
      sourceBranch: "feat/x",
      targetBranch: "main",
      url: "https://example.test/pr/1",
    };

    const titleAbort = new AbortController();
    const descAbort = new AbortController();
    const seenSignals: (AbortSignal | undefined)[] = [];

    resolveModelMock
      .mockReturnValueOnce(makeModel("active-review", hold, activeStarted))
      .mockReturnValueOnce(makeModel("title"))
      .mockReturnValueOnce(makeModel("description"))
      .mockReturnValueOnce(makeModel("queued-review"));

    generateText.mockImplementation(
      async (args: {
        model: {
          modelId?: string;
          doGenerate: (params: { abortSignal?: AbortSignal }) => Promise<unknown>;
        };
        abortSignal?: AbortSignal;
      }) => {
        seenSignals.push(args.abortSignal);
        await args.model.doGenerate({ abortSignal: args.abortSignal });
        if (args.model.modelId === "title") {
          return fakeResult({
            output: { type: "feat", scope: null, subject: "add x", isBreaking: false },
          });
        }
        if (args.model.modelId === "description") {
          return fakeResult({
            output: {
              summary: "Adds x.",
              beforeAfter: null,
              impacts: [],
              safety: null,
              risks: [],
              cleared: [],
              verification: [],
              diagram: null,
              breakingChanges: [],
              migrationNotes: null,
            },
          });
        }
        return fakeResult({ output: { verdict: "keep", score: 1 } });
      },
    );

    await withRequestBudget(
      async () => {
        const pHold = generateStructured({
          modelConfig: nativeConfig,
          system: "s",
          prompt: "hold",
          schema,
          settings: {},
        });
        const pTitle = generateConventionalTitle([patch], meta, { abortSignal: titleAbort.signal });
        const pDesc = generatePRDescription([patch], meta, "", { abortSignal: descAbort.signal });
        const pReview = generateStructured({
          modelConfig: nativeConfig,
          system: "s",
          prompt: "review",
          schema,
          settings: {},
        });

        await activeStarted.promise;
        await nextTurn();
        expect(order).toEqual(["active-review"]);

        hold.resolve();
        await Promise.all([pHold, pTitle, pDesc, pReview]);

        // queued review runs ahead of optional title and description calls
        expect(order).toEqual(["active-review", "queued-review", "title", "description"]);
        expect(seenSignals[1]).toBe(titleAbort.signal);
        expect(seenSignals[2]).toBe(descAbort.signal);
      },
      { concurrency: 1 },
    );
  });
});

const { ToolCache } = await import("../agent/tool-cache.js");
const { createSearchCodeTool } = await import("../agent/tools.js");

describe("generatePRDescription tool loop call shape", () => {
  const patches = [
    {
      path: "src/a.ts",
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, content: "+x" }],
      additions: 30,
      deletions: 0,
      isBinary: false,
    },
  ];
  const meta = {
    id: "1",
    title: "t",
    description: "",
    author: "dev",
    sourceBranch: "feat/x",
    targetBranch: "main",
    url: "https://example.test/pr/1",
  };

  function investigation() {
    const cache = new ToolCache({
      scope: "pr-head",
      approximate: false,
      searchCode: async () => [],
      getFileContent: async () => null,
    });
    return {
      approximate: false,
      getFileContent: async () => null,
      tools: {
        searchScope: "pr-head" as const,
        pinned: true,
        searchCode: () => createSearchCodeTool(cache),
        getFileContext: () => null,
        gitHistory: () => null,
      },
    };
  }

  const answer = {
    summary: "s",
    beforeAfter: null,
    impacts: [],
    safety: null,
    risks: [],
    cleared: [],
    verification: [],
    diagram: null,
    breakingChanges: [],
    migrationNotes: null,
  };

  it.each([
    ["native", "openai/gpt-x", true],
    ["injected", "ollama/llama3", false],
  ])(
    "%s: keeps temperature and the abort signal, and reserves the last round",
    async (_mode, model, native) => {
      vi.stubEnv("RUSTY_LLM_MODEL", model);
      vi.stubEnv("RUSTY_DESCRIPTION_TEMPERATURE", "0.3");
      generateText.mockResolvedValue(
        native ? fakeResult({ output: answer }) : fakeResult({ text: JSON.stringify(answer) }),
      );
      const abort = new AbortController();

      await withRequestBudget(async () => {
        await generatePRDescription(patches, meta, "", {
          maxSteps: 4,
          abortSignal: abort.signal,
          investigation: investigation(),
        });
      });

      const call = lastCall() as Record<string, any>;
      expect(call.temperature).toBe(0.3);
      expect(call.abortSignal).toBe(abort.signal);
      expect(Object.keys(call.tools)).toEqual(["searchCode"]);
      expect(Boolean(call.output)).toBe(native);
      // no generic sdk retries for the writer; its one retry is the explicit tool-free fallback
      expect(call.maxRetries).toBe(0);
      expect(call.prepareStep({ stepNumber: 2, steps: [] })).toBeUndefined();
      expect(call.prepareStep({ stepNumber: 3, steps: [] })).toEqual({
        toolChoice: "none",
        activeTools: [],
      });
    },
  );
});
