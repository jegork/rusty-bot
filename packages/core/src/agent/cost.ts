import { AsyncLocalStorage } from "node:async_hooks";
import type { StepResult, ToolSet } from "ai";
import { z } from "zod";
import type { ReviewResult } from "../types.js";
import type { ModelConfig } from "./model.js";

// standard USD per million tokens, https://openrouter.ai/api/v1/models (2026-12-21)
type Rates = [input: number, output: number, cacheRead: number, cacheWrite?: number];
const rates: Record<string, Rates | undefined> = {
  "anthropic/claude-sonnet-4-20250514": [3, 15, 0.3, 3.75],
  "anthropic/claude-sonnet-4": [3, 15, 0.3, 3.75],
  "anthropic/claude-sonnet-4.5": [3, 15, 0.3, 3.75],
  "anthropic/claude-sonnet-4.6": [3, 15, 0.3, 3.75],
  "anthropic/claude-haiku-4.5": [1, 5, 0.1, 1.25],
  "anthropic/claude-opus-4.6": [5, 25, 0.5, 6.25],
  "anthropic/claude-haiku-5.5": [0.1, 0.5, 0.01, 0.125],
  "openai/gpt-4o": [2.5, 10, 1.25],
  "openai/gpt-4o-mini": [0.15, 0.6, 0.075],
  "openai/gpt-5": [1.25, 10, 0.125],
  "openai/gpt-5-mini": [0.25, 2, 0.025],
  "openai/gpt-5.4": [2.5, 15, 0.25],
  "openai/gpt-5.4-mini": [0.75, 4.5, 0.075],
  "openai/gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
  "google/gemini-3.1-flash-lite": [0.25, 1.5, 0.025],
  "google/gemini-3.1-flash-lite-preview": [0.25, 1.5, 0.025],
  "google/gemini-3.1-pro-preview": [2, 12, 0.2],
  "z-ai/glm-5.3-flash": [0.042, 0.184, 0.041],
};

function modelRates(config: ModelConfig): Rates | undefined {
  let id: string;
  switch (config.type) {
    case "router":
      id = config.model.replace(/^(openrouter|requesty)\//, "");
      break;
    case "azure-api-key":
    case "azure-managed-identity":
      id = `openai/${config.deploymentName}`;
      break;
    case "azure-anthropic-api-key":
    case "azure-anthropic-managed-identity":
      id = `anthropic/${config.deploymentName}`;
      break;
    case "azure-foundry-api-key":
    case "azure-foundry-managed-identity":
    case "openai-compatible":
    case "ollama":
      return undefined;
  }
  const key = id.replace(/^(anthropic\/claude-\w+-\d+)-(\d)$/, "$1.$2");
  return Object.hasOwn(rates, key) ? rates[key] : undefined;
}

const gatewayResponse = z.object({
  usage: z.object({
    cost: z.number().nonnegative().optional().catch(undefined),
    prompt_tokens_details: z
      .object({ cache_write_tokens: z.number().nonnegative().optional() })
      .nullish()
      .catch(undefined),
  }),
});
type Step = StepResult<ToolSet>;

function stepCost(config: ModelConfig, { usage, response }: Step): number | undefined {
  const reported = usage.raw?.cost;
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) return reported;
  // openai-compatible adapters can strip gateway-specific fields from normalized usage
  const gateway = gatewayResponse.safeParse(response.body).data?.usage;
  if (gateway?.cost !== undefined) return gateway.cost;

  const price = modelRates(config);
  const { inputTokens, outputTokens, inputTokenDetails } = usage;
  if (!price || inputTokens === undefined || outputTokens === undefined) return undefined;
  const read = inputTokenDetails.cacheReadTokens ?? 0;
  const write =
    inputTokenDetails.cacheWriteTokens ?? gateway?.prompt_tokens_details?.cache_write_tokens ?? 0;
  const plain = inputTokens - read - write;
  const [inputRate, outputRate, readRate, writeRate] = price;
  if (plain < 0 || (write && writeRate === undefined)) return undefined;
  // outputTokens already includes reasoning tokens
  return (
    (plain * inputRate + read * readRate + write * (writeRate ?? 0) + outputTokens * outputRate) /
    1e6
  );
}

// scope the ledger to one review, not concurrent reviews or PR description generation
const ledger = new AsyncLocalStorage<{ total: number; complete: boolean; seen: boolean }>();

export function costObserver(config: ModelConfig, observe?: (step: unknown) => void) {
  const current = ledger.getStore();
  if (!current) return observe;
  return (step: Step) => {
    if (current.complete) {
      const cost = stepCost(config, step);
      if (cost === undefined) current.complete = false;
      else current.total += cost;
      current.seen = true;
    }
    observe?.(step);
  };
}

export async function withReviewCost(run: () => Promise<ReviewResult>): Promise<ReviewResult> {
  const current = { total: 0, complete: true, seen: false };
  const review = await ledger.run(current, run);
  if (current.complete && current.seen) review.estimatedCostUsd = current.total;
  return review;
}
