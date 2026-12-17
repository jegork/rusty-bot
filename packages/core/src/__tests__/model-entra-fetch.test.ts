import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateText } from "ai";

// capture createAzure / createAnthropic call args (especially the fetch wrapper)
// so we can invoke the wrapper directly and assert headers and abort propagation.
const createAzureCalls: Record<string, unknown>[] = [];
const createAnthropicCalls: Record<string, unknown>[] = [];
const getTokenMock = vi.fn(async (_scope: string, _options?: { abortSignal?: AbortSignal }) => ({
  token: FAKE_TOKEN,
  expiresOnTimestamp: Date.now() + 3600_000,
}));

vi.mock("@ai-sdk/azure", () => ({
  createAzure: vi.fn((opts: Record<string, unknown>) => {
    createAzureCalls.push(opts);
    return Object.assign((deployment: string) => `${deployment}:default`, {
      chat: (deployment: string) => `${deployment}:chat`,
    });
  }),
}));

vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: vi.fn((opts: Record<string, unknown>) => {
    createAnthropicCalls.push(opts);
    return (deployment: string) => `${deployment}:anthropic`;
  }),
}));

// fake credential — getToken returns a stable token so we can assert on it.
const FAKE_TOKEN = "fake-entra-access-token";
vi.mock("@azure/identity", () => ({
  DefaultAzureCredential: class {
    getToken = getTokenMock;
  },
}));

// import after the mocks are registered
const { resolveModel, combineAbortSignals } = await import("../agent/model.js");
const { getActiveRequestBudget, withRequestBudget } = await import("../agent/request-budget.js");

// the real global fetch is mocked too — we want to assert on what the
// wrapper hands to it, not actually hit the network.
const globalFetchMock = vi.fn(async () => new Response("{}", { status: 200 }));

describe("Entra ID fetch wrapper — azure-managed-identity", () => {
  beforeEach(() => {
    createAzureCalls.length = 0;
    createAnthropicCalls.length = 0;
    getTokenMock.mockClear();
    globalFetchMock.mockClear();
    vi.stubGlobal("fetch", globalFetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes a non-empty apiKey placeholder to createAzure (otherwise @ai-sdk/azure throws AI_LoadAPIKeyError pre-flight)", () => {
    resolveModel({
      type: "azure-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "gpt-5.4-mini",
    });

    expect(createAzureCalls).toHaveLength(1);
    const args = createAzureCalls[0];
    expect(args.apiKey).toBeTruthy();
    expect(typeof args.apiKey).toBe("string");
    expect((args.apiKey as string).length).toBeGreaterThan(0);
  });

  it("the fetch wrapper deletes the api-key header and sets Authorization: Bearer <entra-token>", async () => {
    resolveModel({
      type: "azure-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "gpt-5.4-mini",
    });

    const wrapper = createAzureCalls[0].fetch as (
      input: unknown,
      init?: Record<string, unknown>,
    ) => Promise<Response>;

    // simulate what @ai-sdk/azure's getHeaders produces: api-key set to the
    // placeholder apiKey, no Authorization yet
    await wrapper("https://test.invalid/", {
      method: "POST",
      headers: { "api-key": "managed-identity", "content-type": "application/json" },
      body: '{"messages":[]}',
    });

    expect(globalFetchMock).toHaveBeenCalledTimes(1);
    const [, init] = globalFetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headersSent = new Headers(init.headers);
    // the placeholder must be stripped — azure rejects requests with BOTH
    // headers set ("Conflicting authentication mechanisms")
    expect(headersSent.has("api-key")).toBe(false);
    expect(headersSent.get("Authorization")).toBe(`Bearer ${FAKE_TOKEN}`);
    // unrelated headers must pass through unmodified
    expect(headersSent.get("content-type")).toBe("application/json");
  });

  it("preserves the method and body when delegating to global fetch", async () => {
    resolveModel({
      type: "azure-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "gpt-5.4-mini",
    });
    const wrapper = createAzureCalls[0].fetch as (
      input: unknown,
      init?: Record<string, unknown>,
    ) => Promise<Response>;

    await wrapper("https://test.invalid/", {
      method: "POST",
      headers: { "api-key": "managed-identity" },
      body: '{"hello":"world"}',
    });

    const [url, init] = globalFetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://test.invalid/");
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"hello":"world"}');
  });
});

describe("Entra ID fetch wrapper — azure-foundry-managed-identity", () => {
  beforeEach(() => {
    createAzureCalls.length = 0;
    createAnthropicCalls.length = 0;
    getTokenMock.mockClear();
    globalFetchMock.mockClear();
    vi.stubGlobal("fetch", globalFetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes a non-empty apiKey placeholder to createAzure for the foundry path too", () => {
    resolveModel({
      type: "azure-foundry-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "DeepSeek-V4-Flash",
    });

    expect(createAzureCalls).toHaveLength(1);
    expect(createAzureCalls[0].apiKey).toBeTruthy();
  });

  it("the foundry fetch wrapper also deletes api-key and sets Authorization: Bearer <token>", async () => {
    resolveModel({
      type: "azure-foundry-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "DeepSeek-V4-Flash",
    });

    const wrapper = createAzureCalls[0].fetch as (
      input: unknown,
      init?: Record<string, unknown>,
    ) => Promise<Response>;

    await wrapper("https://test.invalid/", {
      method: "POST",
      headers: { "api-key": "managed-identity" },
      body: '{"messages":[]}',
    });

    const [, init] = globalFetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headersSent = new Headers(init.headers);
    expect(headersSent.has("api-key")).toBe(false);
    expect(headersSent.get("Authorization")).toBe(`Bearer ${FAKE_TOKEN}`);
  });
});

describe("Entra ID fetch wrapper — abortSignal propagation to getToken", () => {
  beforeEach(() => {
    createAzureCalls.length = 0;
    createAnthropicCalls.length = 0;
    getTokenMock.mockClear();
    globalFetchMock.mockClear();
    vi.stubGlobal("fetch", globalFetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards the request abortSignal to getToken for azure-managed-identity", async () => {
    resolveModel({
      type: "azure-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "gpt-5.4-mini",
    });

    const wrapper = createAzureCalls[0].fetch as (
      input: unknown,
      init?: Record<string, unknown>,
    ) => Promise<Response>;
    const controller = new AbortController();

    await wrapper("https://test.invalid/", {
      method: "POST",
      headers: { "api-key": "managed-identity" },
      signal: controller.signal,
    });

    expect(getTokenMock).toHaveBeenCalledWith("https://cognitiveservices.azure.com/.default", {
      abortSignal: controller.signal,
    });
    const [, init] = globalFetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
  });

  it("forwards the request abortSignal to getToken for azure-foundry-managed-identity", async () => {
    resolveModel({
      type: "azure-foundry-managed-identity",
      resourceName: "ai-code-review-foundry",
      deploymentName: "DeepSeek-V4-Flash",
    });

    const wrapper = createAzureCalls[0].fetch as (
      input: unknown,
      init?: Record<string, unknown>,
    ) => Promise<Response>;
    const controller = new AbortController();

    await wrapper("https://test.invalid/", {
      method: "POST",
      headers: { "api-key": "managed-identity" },
      signal: controller.signal,
    });

    expect(getTokenMock).toHaveBeenCalledWith("https://cognitiveservices.azure.com/.default", {
      abortSignal: controller.signal,
    });
    const [, init] = globalFetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
  });

  it("forwards the request abortSignal to getToken for azure-anthropic-managed-identity", async () => {
    resolveModel({
      type: "azure-anthropic-managed-identity",
      baseUrl: "https://foundry.example.test/anthropic/v1",
      deploymentName: "claude-sonnet",
    });

    const wrapper = createAnthropicCalls[0].fetch as (
      input: unknown,
      init?: Record<string, unknown>,
    ) => Promise<Response>;
    const controller = new AbortController();

    await wrapper("https://foundry.example.test/anthropic/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "managed-identity" },
      signal: controller.signal,
    });

    expect(getTokenMock).toHaveBeenCalledWith("https://cognitiveservices.azure.com/.default", {
      abortSignal: controller.signal,
    });
    const [, init] = globalFetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headersSent = new Headers(init.headers);
    expect(headersSent.has("x-api-key")).toBe(false);
    expect(headersSent.get("Authorization")).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(init.signal).toBe(controller.signal);
  });
});

describe("Ollama per-call abort propagation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("aborts a stalled loopback Ollama HTTP request and closes the server connection", async () => {
    let resolveRequestReceived!: () => void;
    const requestReceived = new Promise<void>((res) => {
      resolveRequestReceived = res;
    });
    let resolveResponseClosed!: () => void;
    const responseClosed = new Promise<void>((res) => {
      resolveResponseClosed = res;
    });

    let aborted = false;
    let closedBeforeAbort = false;
    let responseClosedFlag = false;
    const openSockets = new Set<Socket>();

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const { socket } = req;
      openSockets.add(socket);
      socket.once("close", () => openSockets.delete(socket));

      const markClosed = () => {
        if (responseClosedFlag) return;
        responseClosedFlag = true;
        if (!aborted) closedBeforeAbort = true;
        resolveResponseClosed();
      };
      // observe only the stalled response/socket closure — req.close can fire on normal body consumption
      res.once("close", markClosed);
      socket.once("close", markClosed);

      // finish consuming the request body before signalling arrival so the request is stalled on response only
      req.resume();
      req.once("end", () => resolveRequestReceived());
    });

    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const model = resolveModel({ type: "ollama", baseUrl, model: "llama3" });
      const controller = new AbortController();

      await withRequestBudget(
        async () => {
          const budget = getActiveRequestBudget()!;
          const callPromise = budget.run(
            "optional",
            () =>
              generateText({
                model,
                prompt: "hello",
                maxRetries: 0,
                abortSignal: controller.signal,
              }),
            controller.signal,
          );

          await requestReceived;
          expect(budget.activeCount).toBe(1);
          expect(responseClosedFlag).toBe(false);
          expect(closedBeforeAbort).toBe(false);

          aborted = true;
          controller.abort(new Error("ollama deadline"));

          await expect(callPromise).rejects.toThrow();
          await responseClosed;
          expect(closedBeforeAbort).toBe(false);
          expect(budget.activeCount).toBe(0);
        },
        { concurrency: 1 },
      );
    } finally {
      for (const socket of openSockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("preserves an existing init.signal alongside the per-call abortSignal in Ollama fetch", async () => {
    const seenSignals: (AbortSignal | null | undefined)[] = [];
    const fakeFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      seenSignals.push(init?.signal);
      return new Response(
        JSON.stringify({
          model: "llama3",
          created_at: new Date().toISOString(),
          message: { role: "assistant", content: "ok" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 1,
          eval_count: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fakeFetch);

    const model = resolveModel({
      type: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      model: "llama3",
    });
    const callAbort = new AbortController();

    const result = await generateText({
      model,
      prompt: "hi",
      maxRetries: 0,
      abortSignal: callAbort.signal,
    });

    expect(result.text).toBe("ok");
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[0]?.aborted).toBe(false);

    // aborting the per-call controller aborts the signal handed to fetch
    callAbort.abort(new Error("call cancelled"));
    expect(seenSignals[0]?.aborted).toBe(true);

    // combining an existing init signal with a per-call signal preserves both
    const existingA = new AbortController();
    const callA = new AbortController();
    const combinedA = combineAbortSignals(existingA.signal, callA.signal);
    expect(combinedA?.aborted).toBe(false);
    existingA.abort(new Error("init aborted"));
    expect(combinedA?.aborted).toBe(true);

    const existingB = new AbortController();
    const callB = new AbortController();
    const combinedB = combineAbortSignals(existingB.signal, callB.signal);
    callB.abort(new Error("call aborted"));
    expect(combinedB?.aborted).toBe(true);
  });
});
