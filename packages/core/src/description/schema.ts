import { z } from "zod";

// strict json mode forbids optional keys and most bounds, so every field is required (nullable
// where it may be absent) and counts, lengths and evidence ids are checked after parsing

const EvidenceIdsSchema = z
  .array(z.string())
  .describe(
    "evidence ids from this prompt, such as H3, T1 or R2, that show this; never invent one",
  );

export const DiagramSchema = z.object({
  kind: z
    .enum(["flow", "sequence", "state", "dependency"])
    .describe(
      "flow for a decision path, sequence for interactions in order, state for a lifecycle, dependency for what relies on what",
    ),
  nodes: z
    .array(z.string())
    .describe("3 to 8 distinct short labels using only letters, digits and spaces"),
  edges: z
    .array(
      z.object({
        from: z.number().describe("index into nodes"),
        to: z.number().describe("index into nodes"),
        label: z.string().describe("short action using only letters, digits and spaces"),
        evidence: EvidenceIdsSchema,
      }),
    )
    .describe("2 to 10 connections; for a sequence, in the order they happen"),
});

export const PRDescriptionOutputSchema = z.object({
  summary: z
    .string()
    .describe(
      "1-3 plain sentences on the behavior that changes, for a reviewer; one sentence is enough for a small fix",
    ),
  beforeAfter: z
    .object({
      before: z.string().describe("observable behavior before this change"),
      after: z.string().describe("observable behavior after this change"),
    })
    .nullable()
    .describe("null unless the change alters behavior a user or caller can observe"),
  impacts: z
    .array(
      z.object({
        area: z.string().describe("the downstream consumer or component affected"),
        effect: z.string().describe("what changes for it"),
        evidence: EvidenceIdsSchema,
      }),
    )
    .describe("at most three downstream effects you traced; empty if none"),
  safety: z
    .object({
      condition: z.string().describe("the key assumption the change relies on"),
      evidence: EvidenceIdsSchema,
      confidence: z
        .enum(["observed", "unproven"])
        .describe("observed only when the cited evidence shows the condition holds"),
    })
    .nullable()
    .describe("the one assumption a reviewer should check; null if there is none worth naming"),
  risks: z
    .array(
      z.object({
        scenario: z.string().describe("a concrete situation in which the change misbehaves"),
        consequence: z.string().describe("what goes wrong then"),
        check: z.string().describe("how a reviewer can confirm or rule it out"),
        evidence: EvidenceIdsSchema,
      }),
    )
    .describe("at most three evidence-backed risks; empty if none"),
  cleared: z
    .array(
      z.object({
        concern: z.string().describe("a plausible worry about this change"),
        reason: z.string().describe("why the evidence rules it out"),
        evidence: EvidenceIdsSchema,
      }),
    )
    .describe("worries you checked and ruled out; empty if none"),
  verification: z
    .array(z.string())
    .describe(
      "at most three checks a reviewer could run; suggestions only, never claims that something ran or passed",
    ),
  breakingChanges: z
    .array(z.string())
    .describe("list of breaking changes introduced by this PR; empty array if none"),
  migrationNotes: z
    .string()
    .nullable()
    .describe(
      "migration instructions for consumers (schema changes, API changes, config changes); null if not applicable",
    ),
  diagram: DiagramSchema.nullable().describe(
    "null unless a small graph shows a relationship the text cannot; most changes need none",
  ),
});

export type PRDescriptionOutput = z.infer<typeof PRDescriptionOutputSchema>;
export type DescriptionDiagram = z.infer<typeof DiagramSchema>;
