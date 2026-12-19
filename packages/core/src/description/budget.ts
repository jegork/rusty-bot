import { isMigrationPath } from "../agent/prompts.js";
import type { FilePatch } from "../types.js";

export const MAX_DESCRIPTION_STEPS = 12;

export type DescriptionBudgetTier = "wide" | "broad" | "trivial" | "small" | "standard";

export interface DescriptionBudget {
  tier: DescriptionBudgetTier;
  /** model rounds, including the final tool-free one; 1 means a single call without tools */
  maxSteps: number;
  /** one deadline for the slot queue, evidence reads and generation */
  timeoutMs: number;
}

function topLevelDir(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** first match wins, so a migration in a one-line change still gets the widest budget */
export function chooseDescriptionBudget(patches: FilePatch[]): DescriptionBudget {
  const files = patches.length;
  const changedLines = patches.reduce((n, p) => n + p.additions + p.deletions, 0);
  if (files > 30 || patches.some((p) => isMigrationPath(p.path))) {
    return { tier: "wide", maxSteps: 12, timeoutMs: 180_000 };
  }
  if (files > 10 || new Set(patches.map((p) => topLevelDir(p.path))).size > 1) {
    return { tier: "broad", maxSteps: 10, timeoutMs: 120_000 };
  }
  if (files === 1 && changedLines <= 5) {
    return { tier: "trivial", maxSteps: 1, timeoutMs: 15_000 };
  }
  if (files <= 3 && changedLines <= 60) {
    return { tier: "small", maxSteps: 3, timeoutMs: 30_000 };
  }
  return { tier: "standard", maxSteps: 6, timeoutMs: 60_000 };
}

/** RUSTY_DESCRIPTION_MAX_STEPS: a positive integer up to 12, or undefined when unset or invalid */
export function readDescriptionMaxSteps(
  raw: string | undefined = process.env.RUSTY_DESCRIPTION_MAX_STEPS,
): number | undefined {
  const trimmed = raw?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= 1 && value <= MAX_DESCRIPTION_STEPS ? value : undefined;
}

/** the adaptive budget with the env cap applied; the cap can only lower the step count */
export function resolveDescriptionBudget(
  patches: FilePatch[],
  rawCap: string | undefined = process.env.RUSTY_DESCRIPTION_MAX_STEPS,
): DescriptionBudget {
  const budget = chooseDescriptionBudget(patches);
  const cap = readDescriptionMaxSteps(rawCap);
  return cap === undefined ? budget : { ...budget, maxSteps: Math.min(budget.maxSteps, cap) };
}
