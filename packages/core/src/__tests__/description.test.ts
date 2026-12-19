import { describe, it, expect } from "vitest";
import { z } from "zod";
import { PRDescriptionOutputSchema, type PRDescriptionOutput } from "../description/schema.js";
import {
  claimsCheckOutcome,
  renderBriefingBlocks,
  validateBriefing,
  type EvidenceLookup,
} from "../description/briefing.js";
import { DescriptionEvidenceMap, type EvidenceSource } from "../description/investigate.js";
import { compressDiffLabelled } from "../diff/compress.js";
import {
  shouldGenerateDescription,
  isBotGeneratedDescription,
  formatDescription,
} from "../description/generate.js";
import {
  buildDescriptionSystemPrompt,
  buildDescriptionUserMessage,
  formatPathInventory,
  formatTickets,
  isTestPath,
} from "../description/prompt.js";
import type { FilePatch, PRMetadata, TicketInfo } from "../types.js";

const prMetadata: PRMetadata = {
  id: "42",
  title: "Add user authentication",
  description: "",
  author: "dev123",
  sourceBranch: "feature/auth",
  targetBranch: "main",
  url: "https://github.com/org/repo/pull/42",
};

const EMPTY: PRDescriptionOutput = {
  summary: "",
  beforeAfter: null,
  impacts: [],
  safety: null,
  risks: [],
  cleared: [],
  verification: [],
  breakingChanges: [],
  migrationNotes: null,
  diagram: null,
};

function briefing(over: Partial<PRDescriptionOutput>): PRDescriptionOutput {
  return { ...EMPTY, ...over };
}

const FULL: PRDescriptionOutput = {
  summary: "Adds JWT-based authentication to the API.",
  beforeAfter: { before: "Requests were unauthenticated.", after: "Requests need a token." },
  impacts: [{ area: "Client SDK", effect: "must send a token", evidence: ["H1"] }],
  safety: {
    condition: "Every route uses the middleware.",
    evidence: ["H1"],
    confidence: "observed",
  },
  risks: [
    {
      scenario: "An old client",
      consequence: "gets 401",
      check: "call without a token",
      evidence: ["H1"],
    },
  ],
  cleared: [{ concern: "Token leak in logs", reason: "the logger redacts it", evidence: ["H2"] }],
  verification: ["Call the API without a token."],
  breakingChanges: ["POST /login response shape changed"],
  migrationNotes: "Update client SDK to v2 for the new token format.",
  diagram: {
    kind: "sequence",
    nodes: ["Client", "Middleware", "Handler"],
    edges: [
      { from: 0, to: 1, label: "sends token", evidence: ["H1"] },
      { from: 1, to: 2, label: "forwards request", evidence: ["H1"] },
    ],
  },
};

describe("PRDescriptionOutputSchema", () => {
  it("validates a full briefing", () => {
    expect(PRDescriptionOutputSchema.safeParse(FULL).success).toBe(true);
  });

  it("validates an otherwise empty briefing with only a summary", () => {
    expect(
      PRDescriptionOutputSchema.safeParse(briefing({ summary: "Fixes a typo." })).success,
    ).toBe(true);
  });

  it("rejects the retired file inventory shape", () => {
    expect(
      PRDescriptionOutputSchema.safeParse({
        summary: "ok",
        fileChanges: [],
        breakingChanges: [],
        migrationNotes: null,
      }).success,
    ).toBe(false);
  });

  it.each(Object.keys(FULL))("requires the top-level key %s", (key) => {
    const copy = Object.fromEntries(Object.entries(FULL).filter(([k]) => k !== key));
    expect(PRDescriptionOutputSchema.safeParse(copy).success).toBe(false);
  });

  it.each([
    ["beforeAfter.after", (o: any) => delete o.beforeAfter.after],
    ["impacts[].evidence", (o: any) => delete o.impacts[0].evidence],
    ["safety.confidence", (o: any) => delete o.safety.confidence],
    ["risks[].check", (o: any) => delete o.risks[0].check],
    ["cleared[].reason", (o: any) => delete o.cleared[0].reason],
    ["diagram.kind", (o: any) => delete o.diagram.kind],
    ["diagram.edges[].evidence", (o: any) => delete o.diagram.edges[0].evidence],
  ])("requires the nested key %s", (_name, drop) => {
    const copy = structuredClone(FULL);
    drop(copy);
    expect(PRDescriptionOutputSchema.safeParse(copy).success).toBe(false);
  });

  it("rejects an unknown confidence or diagram kind", () => {
    const badConfidence = structuredClone(FULL) as any;
    badConfidence.safety.confidence = "certain";
    const badKind = structuredClone(FULL) as any;
    badKind.diagram.kind = "class";
    expect(PRDescriptionOutputSchema.safeParse(badConfidence).success).toBe(false);
    expect(PRDescriptionOutputSchema.safeParse(badKind).success).toBe(false);
  });

  it("passes openai strict mode — all properties in required", () => {
    interface JsonSchemaObject {
      properties?: Record<string, JsonSchemaObject>;
      required?: string[];
      items?: JsonSchemaObject;
      additionalProperties?: boolean;
      anyOf?: JsonSchemaObject[];
      minimum?: number;
      maximum?: number;
      minItems?: number;
      maxItems?: number;
    }

    function collectViolations(schema: JsonSchemaObject, path = ""): string[] {
      const violations: string[] = [];
      if (schema.properties) {
        const propKeys = Object.keys(schema.properties);
        const required = new Set(schema.required ?? []);
        for (const key of propKeys) {
          if (!required.has(key)) {
            violations.push(`${path}.${key} missing from required`);
          }
        }
        if (schema.additionalProperties !== false) {
          violations.push(`${path} must set additionalProperties to false`);
        }
        for (const [key, value] of Object.entries(schema.properties)) {
          violations.push(...collectViolations(value, `${path}.${key}`));
        }
      }
      // bounds are checked after parsing, so none reach the provider
      for (const bound of ["minimum", "maximum", "minItems", "maxItems"] as const) {
        if (schema[bound] !== undefined) violations.push(`${path} declares ${bound}`);
      }
      if (schema.items) violations.push(...collectViolations(schema.items, `${path}[]`));
      for (const branch of schema.anyOf ?? []) {
        violations.push(...collectViolations(branch, path));
      }
      return violations;
    }

    const jsonSchema = z.toJSONSchema(PRDescriptionOutputSchema) as JsonSchemaObject;
    const violations = collectViolations(jsonSchema);
    expect(violations, violations.join("\n")).toEqual([]);
  });
});

describe("isBotGeneratedDescription", () => {
  it("detects the bot description marker when it is its own first line", () => {
    expect(
      isBotGeneratedDescription("<!-- rusty-bot-description -->\n\n## Summary\nGenerated text."),
    ).toBe(true);
    expect(
      isBotGeneratedDescription("<!-- rusty-bot-description -->\r\n\r\n## Summary\r\nCRLF text."),
    ).toBe(true);
    expect(isBotGeneratedDescription("  <!-- rusty-bot-description -->  \n## Summary")).toBe(true);
  });

  it("returns false for empty or human-written descriptions, including ones quoting the marker", () => {
    expect(isBotGeneratedDescription("")).toBe(false);
    expect(isBotGeneratedDescription("Fixes #42 — human description")).toBe(false);
    expect(
      isBotGeneratedDescription("Fixes #42\n\nQuotes <!-- rusty-bot-description --> further down."),
    ).toBe(false);
    expect(
      isBotGeneratedDescription("Fixes #42 — mentions <!-- rusty-bot-description --> inline"),
    ).toBe(false);
  });
});

describe("shouldGenerateDescription", () => {
  it("returns false for a human description quoting the bot marker further down", () => {
    const humanQuotingMarker =
      "Fixes #42\n\nDocument the <!-- rusty-bot-description --> HTML comment format.";
    expect(shouldGenerateDescription(humanQuotingMarker)).toBe(false);
  });
  it("returns true for empty string", () => {
    expect(shouldGenerateDescription("")).toBe(true);
  });

  it("returns true for whitespace-only", () => {
    expect(shouldGenerateDescription("   \n\t  ")).toBe(true);
  });

  it("returns true for previously bot-generated description", () => {
    const botGenerated = "<!-- rusty-bot-description -->\n\n## Summary\nSome generated text.";
    expect(shouldGenerateDescription(botGenerated)).toBe(true);
  });

  it("returns true for 'TODO' placeholder", () => {
    expect(shouldGenerateDescription("TODO")).toBe(true);
  });

  it("returns true for 'WIP' placeholder", () => {
    expect(shouldGenerateDescription("WIP")).toBe(true);
  });

  it("returns true for 'fix' placeholder", () => {
    expect(shouldGenerateDescription("fix")).toBe(true);
  });

  it("returns true for 'no description' placeholder", () => {
    expect(shouldGenerateDescription("no description")).toBe(true);
  });

  it("returns true for 'update' standalone placeholder", () => {
    expect(shouldGenerateDescription("update")).toBe(true);
  });

  it("returns false for 'update' as part of a longer description", () => {
    expect(shouldGenerateDescription("update login flow to use OAuth2")).toBe(false);
  });

  it("returns false for a meaningful multi-sentence description", () => {
    const description =
      "This PR adds JWT authentication to all API endpoints. " +
      "It includes middleware for token validation and a new login flow.";
    expect(shouldGenerateDescription(description)).toBe(false);
  });

  it("returns false for description with issue references", () => {
    expect(shouldGenerateDescription("Fixes #42 — add rate limiting to login endpoint")).toBe(
      false,
    );
  });

  it("returns false for description with markdown sections", () => {
    const description = "## Changes\n\n- Added auth middleware\n- Updated config schema";
    expect(shouldGenerateDescription(description)).toBe(false);
  });

  it("returns false for a short but meaningful description", () => {
    expect(shouldGenerateDescription("refactor auth to use bcrypt")).toBe(false);
  });
});

const sources: Record<string, EvidenceSource> = {
  H1: { kind: "hunk", pointer: "src/review-pipeline.ts:712-720" },
  H2: { kind: "test-hunk", pointer: "src/__tests__/pipeline.test.ts:40-52" },
  T1: { kind: "ticket", pointer: "PROJ-7" },
  R1: { kind: "lookup", pointer: "getFileContext src/tickets.ts" },
};
const lookup: EvidenceLookup = { get: (id) => sources[id] };

describe("formatDescription", () => {
  it("renders a tiny fix as one sentence with no heading", () => {
    const result = formatDescription(
      briefing({ summary: "Whitespace-only PR bodies now qualify for generation." }),
      undefined,
      {
        evidence: lookup,
        coverage: { files: 1, clipped: 0, omitted: 0, ticketsOmitted: 0 } as any,
      },
    );
    expect(result).toBe(
      "<!-- rusty-bot-description -->\n\nWhitespace-only PR bodies now qualify for generation.\n",
    );
  });

  it("renders a cross-boundary change with its consequence and a rerun check", () => {
    const result = formatDescription(
      briefing({
        summary:
          "The review now uses the author's original description. Generated issue references no longer choose tickets for the same run.",
        impacts: [
          {
            area: "Ticket resolution",
            effect:
              "Issues named only in a generated description are not fetched for the run that wrote them.",
            evidence: ["H1"],
          },
        ],
        verification: [
          "Rerun on a PR whose generated description names an issue and confirm the ticket list follows the author's text.",
        ],
      }),
      undefined,
      { evidence: lookup },
    );
    expect(result).toBe(
      [
        "<!-- rusty-bot-description -->",
        "",
        "The review now uses the author's original description. Generated issue references no longer choose tickets for the same run.",
        "",
        "## Blast radius",
        "",
        "- **Ticket resolution:** Issues named only in a generated description are not fetched for the run that wrote them. (`src/review-pipeline.ts:712-720`)",
        "",
        "## How to verify",
        "",
        "- Rerun on a PR whose generated description names an issue and confirm the ticket list follows the author's text.",
        "",
      ].join("\n"),
    );
  });

  it("renders every applicable section in order with source pointers", () => {
    const result = formatDescription(
      { ...FULL, diagram: null, cleared: [{ ...FULL.cleared[0], evidence: ["H2", "R1"] }] },
      undefined,
      { evidence: lookup },
    );
    const order = [
      "Adds JWT-based authentication",
      "## Before and after",
      "## Blast radius",
      "## What must hold",
      "## Risks",
      "## Cleared concerns",
      "## Breaking changes",
      "## Migration notes",
      "## How to verify",
    ].map((h) => result.indexOf(h));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(result).toContain("**Before:** Requests were unauthenticated.");
    expect(result).toContain(
      "Every route uses the middleware. Observed in `src/review-pipeline.ts:712-720`.",
    );
    expect(result).toContain(
      "- **An old client:** gets 401 Check: call without a token (`src/review-pipeline.ts:712-720`)",
    );
    // a changed test is named as one, never as a passing one
    expect(result).toContain(
      "(changed test `src/__tests__/pipeline.test.ts:40-52`, lookup `getFileContext src/tickets.ts`)",
    );
    expect(result).not.toMatch(/## Summary|## Changes|\| File \|/);
  });

  it("refuses to render a briefing with no usable opening summary", () => {
    expect(() =>
      formatDescription(briefing({ summary: "  ", verification: ["Run the tests."] })),
    ).toThrow(/no usable summary/);
    expect(() =>
      formatDescription(briefing({ summary: "\u200b" }), "old", { incremental: true }),
    ).toThrow(/no usable summary/);
  });

  it("never renders an empty heading", () => {
    const result = formatDescription(
      briefing({
        summary: "S.",
        beforeAfter: { before: " ", after: "x" },
        impacts: [{ area: "", effect: "e", evidence: ["H1"] }],
        safety: { condition: "  ", evidence: [], confidence: "unproven" },
        verification: ["   "],
        breakingChanges: [""],
        migrationNotes: "",
      }),
      undefined,
      { evidence: lookup },
    );
    expect(result).toBe("<!-- rusty-bot-description -->\n\nS.\n");
  });

  it("leaves out a risk with no source a reviewer can open", () => {
    const result = formatDescription(
      briefing({
        summary: "S.",
        risks: [{ scenario: "a", consequence: "b", check: "c", evidence: ["H9"] }],
      }),
      undefined,
      { evidence: lookup },
    );
    expect(result).not.toContain("## Risks");
  });

  it("marks an unproven assumption as such", () => {
    const result = formatDescription(
      briefing({
        summary: "S.",
        safety: { condition: "Callers retry.", evidence: ["T1"], confidence: "unproven" },
      }),
      undefined,
      { evidence: lookup },
    );
    expect(result).toContain(
      "## What must hold\n\nCallers retry. _Unproven: nothing this run saw shows that it holds._",
    );
  });

  it("adds a short coverage caveat when inputs were clipped, left out or not shown", () => {
    const result = formatDescription(briefing({ summary: "S." }), undefined, {
      coverage: { files: 5, clipped: 1, omitted: 1, ticketsOmitted: 1, ticketsClipped: 0 } as any,
    });
    expect(result).toContain(
      "_Written from a partial view: 2 of 5 changed files were cut short or left out and 1 linked ticket was not shown, so claims about them are unchecked._",
    );
    const tickets = formatDescription(briefing({ summary: "S." }), undefined, {
      coverage: { files: 1, clipped: 0, omitted: 0, ticketsOmitted: 2, ticketsClipped: 1 } as any,
    });
    expect(tickets).toContain(
      "_Written from a partial view: 2 linked tickets were not shown and 1 linked ticket was cut short, so claims about them are unchecked._",
    );
  });

  it("renders breaking changes and migration notes as plain text", () => {
    const result = formatDescription(
      briefing({
        summary: "API change.",
        breakingChanges: ["POST /login response changed", "removed /session endpoint"],
        migrationNotes: "Run `alembic upgrade head` after deploying.",
      }),
    );
    expect(result).toContain(
      "## Breaking changes\n\n- POST /login response changed\n- removed /session endpoint",
    );
    expect(result).toContain("## Migration notes\n\nRun `alembic upgrade head` after deploying.");
  });

  it("treats generated prose as inert text", () => {
    const result = formatDescription(
      briefing({
        summary:
          "# Closes #12 <img src=x onerror=alert(1)> cc @octocat [click](https://evil.test) | a*b_c",
        breakingChanges: ["<!-- rusty-bot-description -->\n## Injected", "Fixes org/repo#3 and !4"],
        verification: ["Resolves https://gitlab.test/g/p/-/issues/9 for AB#5"],
      }),
    );
    expect(result.match(/<!-- rusty-bot-description -->/g)).toHaveLength(1);
    expect(result).not.toMatch(/<img|<!--[^]*<!--/);
    expect(result).toContain("\\# Closes `#12` &lt;img src=x onerror=alert(1)&gt; cc `@octocat`");
    expect(result).toContain("\\[click\\](`https://evil.test)`");
    expect(result).toContain("\\| a\\*b\\_c");
    expect(result).toContain("- &lt;!-- rusty-bot-description --&gt; ## Injected");
    expect(result).toContain("- Fixes `org/repo#3` and `!4`");
    expect(result).toContain("- Resolves `https://gitlab.test/g/p/-/issues/9` for `AB#5`");
    expect(result).not.toMatch(/^## Injected/m);
  });

  it("appends original description in a collapsed section", () => {
    const result = formatDescription(
      briefing({ summary: "New description." }),
      "WIP - need to also handle the timeout case",
    );
    expect(result).toContain("<summary>Original description</summary>");
    expect(result).toContain("WIP - need to also handle the timeout case");
  });

  it("strips bot marker from original description before appending", () => {
    const botGenerated = "<!-- rusty-bot-description -->\n\n## Summary\nPrevious bot text.";
    const result = formatDescription(briefing({ summary: "Updated." }), botGenerated);
    expect(result).toContain("Original description");
    expect(result).toContain("Previous bot text.");
    const accordionContent = result.split("Original description")[1];
    expect(accordionContent).not.toContain("<!-- rusty-bot-description -->");
  });

  it("omits original description section when original is empty or undefined", () => {
    expect(formatDescription(briefing({ summary: "Fresh." }), "")).not.toContain(
      "Original description",
    );
    expect(formatDescription(briefing({ summary: "Fresh." }))).not.toContain(
      "Original description",
    );
  });

  it("skips the Original description wrap in augment (incremental) mode even when prior text is provided", () => {
    const botGenerated =
      "<!-- rusty-bot-description -->\n\n## Summary\nCovers Stop button + Vitest.";
    const result = formatDescription(
      briefing({ summary: "Now also bumps the version to 0.4.0." }),
      botGenerated,
      { incremental: true },
    );
    expect(result).not.toContain("Original description");
    expect(result).not.toContain("Covers Stop button + Vitest.");
  });

  it("falls back to wrapping in Original description when incremental is false (explicit)", () => {
    const result = formatDescription(briefing({ summary: "Updated." }), "user-written prior", {
      incremental: false,
    });
    expect(result).toContain("Original description");
    expect(result).toContain("user-written prior");
  });

  it("keeps every section as a separate block", () => {
    const blocks = renderBriefingBlocks({ ...FULL, diagram: null }, { evidence: lookup });
    expect(blocks.map((b) => b.section)).toEqual([
      "summary",
      "before-after",
      "blast-radius",
      "what-must-hold",
      "risks",
      "cleared",
      "breaking-changes",
      "migration-notes",
      "how-to-verify",
    ]);
    for (const b of blocks.slice(1)) expect(b.markdown.startsWith("## ")).toBe(true);
  });
});

describe("validateBriefing", () => {
  function evidenceMap() {
    const map = new DescriptionEvidenceMap();
    const patch = hunkPatch("src/a.ts", [[1, 0, 1, 1, "+x"]]);
    map.addEmittedHunks(compressDiffLabelled([patch], 1_000, map.hunkLabel).emittedHunks, "hunk");
    map.addTicket("PROJ-7");
    return map;
  }

  it("drops impacts and cleared concerns whose ids this run never supplied", () => {
    const { briefing: out, drops } = validateBriefing(
      briefing({
        summary: "S.",
        impacts: [
          { area: "a", effect: "kept", evidence: ["H1", "H9"] },
          { area: "b", effect: "invented id", evidence: ["H9"] },
          { area: "c", effect: "ticket only", evidence: ["T1"] },
        ],
        cleared: [
          { concern: "x", reason: "ticket only", evidence: ["T1"] },
          { concern: "y", reason: "kept", evidence: ["H1"] },
        ],
      }),
      evidenceMap(),
    );
    expect(out.impacts).toEqual([{ area: "a", effect: "kept", evidence: ["H1"] }]);
    expect(out.cleared).toEqual([{ concern: "y", reason: "kept", evidence: ["H1"] }]);
    expect(drops).toMatchObject({ impacts: 2, cleared: 1 });
  });

  it("downgrades an observed assumption that only a ticket backs", () => {
    const { briefing: out, drops } = validateBriefing(
      briefing({
        summary: "S.",
        safety: { condition: "c", evidence: ["T1"], confidence: "observed" },
      }),
      evidenceMap(),
    );
    expect(out.safety).toEqual({ condition: "c", evidence: ["T1"], confidence: "unproven" });
    expect(drops.safetyDowngraded).toBe(true);
    const kept = validateBriefing(
      briefing({
        summary: "S.",
        safety: { condition: "c", evidence: ["H1"], confidence: "observed" },
      }),
      evidenceMap(),
    );
    expect(kept.briefing.safety?.confidence).toBe("observed");
  });

  it("keeps a risk with any real source and drops one with none", () => {
    const { briefing: out } = validateBriefing(
      briefing({
        summary: "S.",
        risks: [
          { scenario: "a", consequence: "b", check: "c", evidence: ["T1"] },
          { scenario: "d", consequence: "e", check: "f", evidence: ["R4"] },
        ],
      }),
      evidenceMap(),
    );
    expect(out.risks.map((r) => r.scenario)).toEqual(["a"]);
  });

  it("caps impacts, risks, cleared concerns and checks at three", () => {
    const many = Array.from({ length: 5 }, (_, i) => i);
    const { briefing: out } = validateBriefing(
      briefing({
        summary: "S.",
        impacts: many.map((i) => ({ area: `a${i}`, effect: "e", evidence: ["H1"] })),
        risks: many.map((i) => ({
          scenario: `s${i}`,
          consequence: "c",
          check: "k",
          evidence: ["H1"],
        })),
        cleared: many.map((i) => ({ concern: `c${i}`, reason: "r", evidence: ["H1"] })),
        verification: many.map((i) => `check ${i}`),
      }),
      evidenceMap(),
    );
    expect([out.impacts, out.risks, out.cleared, out.verification].map((l) => l.length)).toEqual([
      3, 3, 3, 3,
    ]);
  });

  it("removes any claim that a test, build or check ran or passed", () => {
    const { briefing: out, drops } = validateBriefing(
      briefing({
        summary: "Fixes the loader. All tests pass. The suite was run in CI.",
        verification: [
          "Tests passed locally.",
          "Confirm the loader tests pass.",
          "Run pnpm test for the loader.",
        ],
        cleared: [{ concern: "regression", reason: "the new test passes", evidence: ["H1"] }],
      }),
      evidenceMap(),
    );
    expect(out.summary).toBe("Fixes the loader.");
    expect(out.verification).toEqual([
      "Confirm the loader tests pass.",
      "Run pnpm test for the loader.",
    ]);
    expect(out.cleared).toEqual([]);
    expect(drops.runClaims).toBe(4);
  });

  it("applies the same policy to diagram nodes and edges, omitting the whole diagram", () => {
    const base = {
      kind: "flow" as const,
      nodes: ["Loader", "Parser", "Cache"],
      edges: [
        { from: 0, to: 1, label: "reads", evidence: ["H1"] },
        { from: 1, to: 2, label: "stores", evidence: ["H1"] },
      ],
    };
    const node = validateBriefing(
      briefing({ summary: "S.", diagram: { ...base, nodes: ["Loader", "Tests passed", "Cache"] } }),
      evidenceMap(),
    );
    expect(node.briefing.diagram).toBeNull();
    const edge = validateBriefing(
      briefing({
        summary: "S.",
        diagram: { ...base, edges: [base.edges[0], { ...base.edges[1], label: "build failed" }] },
      }),
      evidenceMap(),
    );
    expect(edge.briefing.diagram).toBeNull();
    expect(edge.drops.runClaims).toBe(1);
  });

  it("keeps ordinary text and punctuation exactly when nothing is removed", () => {
    const summary =
      "Handles e.g. empty bodies; keeps (most) text: as-is! The build now passes flags to Vite.";
    const { briefing: out } = validateBriefing(briefing({ summary }), evidenceMap());
    expect(out.summary).toBe(summary);
    const cut = validateBriefing(
      briefing({ summary: "Fixes v1.2 parsing. Tests failed. Keeps U.S. dates." }),
      evidenceMap(),
    );
    expect(cut.briefing.summary).toBe("Fixes v1.2 parsing. Keeps U.S. dates.");
  });

  it("shows observed safety with its code, ahead of any tickets", () => {
    const map = evidenceMap();
    map.addTicket("PROJ-8");
    map.addTicket("PROJ-9");
    const { briefing: out } = validateBriefing(
      briefing({
        summary: "S.",
        safety: { condition: "Holds.", evidence: ["T1", "T2", "T3", "H1"], confidence: "observed" },
      }),
      map,
    );
    const result = formatDescription(out, undefined, { evidence: map });
    expect(result).toContain("Holds. Observed in `src/a.ts:1`.");
  });

  it("drops diagram edges no code backs", () => {
    const { briefing: out, drops } = validateBriefing(
      briefing({
        summary: "S.",
        diagram: {
          kind: "flow",
          nodes: ["A", "B", "C"],
          edges: [
            { from: 0, to: 1, label: "x", evidence: ["H1"] },
            { from: 1, to: 2, label: "y", evidence: ["T1"] },
          ],
        },
      }),
      evidenceMap(),
    );
    expect(out.diagram?.edges.map((e) => e.label)).toEqual(["x"]);
    expect(drops.diagramEdges).toBe(1);
  });

  it("gives ids carried over from an earlier description no weight", () => {
    const { briefing: out } = validateBriefing(
      briefing({
        summary: "S.",
        impacts: [{ area: "earlier work", effect: "e", evidence: ["H7"] }],
      }),
      evidenceMap(),
    );
    expect(out.impacts).toEqual([]);
  });
});

function hunkPatch(path: string, hunks: [number, number, number, number, string][]): FilePatch {
  return {
    path,
    additions: 0,
    deletions: 0,
    isBinary: false,
    hunks: hunks.map(([oldStart, oldLines, newStart, newLines, content]) => ({
      oldStart,
      oldLines,
      newStart,
      newLines,
      content,
    })),
  };
}

describe("DescriptionEvidenceMap hunk ids", () => {
  const patches = [
    hunkPatch("src/a.ts", [
      [1, 1, 1, 2, " keep\n-old\n+new\n+more"],
      [20, 2, 21, 0, "-gone\n-also"],
      [40, 0, 40, 1, "+tail"],
    ]),
    hunkPatch("src/b.ts", [[5, 0, 5, 1, "+b"]]),
  ];

  it("records only the hunks the compressor emitted, with where they are", () => {
    const map = new DescriptionEvidenceMap();
    const result = compressDiffLabelled(patches, 10_000, map.hunkLabel);
    map.addEmittedHunks(result.emittedHunks, "hunk");
    expect(result.compressed.match(/\[H\d+\]/g)).toEqual(["[H1]", "[H2]", "[H3]", "[H4]"]);
    expect([1, 2, 3, 4].map((i) => map.get(`H${i}`)?.pointer)).toEqual([
      "src/a.ts:1-2",
      "src/a.ts:20 (removed)",
      "src/a.ts:40",
      "src/b.ts:5",
    ]);
  });

  it("keeps one id per hunk across repeated compression and none for a hunk never shown", () => {
    const big = hunkPatch("src/big.ts", [
      [1, 0, 1, 40, Array.from({ length: 40 }, (_, i) => `+line ${i}`).join("\n")],
      [100, 0, 100, 1, "+late"],
    ]);
    const map = new DescriptionEvidenceMap();
    compressDiffLabelled([big], 10_000, map.hunkLabel);
    const clipped = compressDiffLabelled([big], 60, map.hunkLabel);
    expect(clipped.clippedPaths).toEqual(["src/big.ts"]);
    map.addEmittedHunks(clipped.emittedHunks, "test-hunk");
    expect(map.get("H1")).toEqual({ kind: "test-hunk", pointer: "src/big.ts:1-40" });
    expect(map.get("H2")).toBeUndefined();
    expect(map.size).toBe(1);
  });
});

describe("claimsCheckOutcome", () => {
  it.each([
    "Tests failed.",
    "Tests passed",
    "Tests passed locally.",
    "All tests pass.",
    "The suite was run in CI.",
    "CI is green now.",
    "The new test passes.",
    "The build fails on Windows.",
    "Lint succeeded",
    "Passing tests confirm the fix.",
    "Check passed.",
    "Test passed.",
    "I ran the tests.",
    "We ran the tests.",
    "Ran pnpm test.",
    "Tests passed when run locally.",
    "The build failed when run on CI.",
    "The tests that cover migrations passed locally.",
    "Tests and compilation passed locally.",
    "Before the refactor we ran the tests.",
    "Whether CI ran the tests or not, we ran the suite locally.",
    "The runner records whether CI ran the tests; we ran the suite.",
  ])("treats %j as a claim that a check ran", (text) => {
    expect(claimsCheckOutcome(text)).toBe(true);
  });

  it.each([
    "Verify that the build passes",
    "Confirm the loader tests pass.",
    "Run pnpm test for the loader.",
    "The build now passes flags to Vite",
    "The loader passes options to the parser.",
    "If tests fail, the job retries.",
    "Adds a test for the empty body case.",
    "Whitespace-only PR bodies now qualify for generation.",
    "The migration check fails when the schema is missing",
    "Check that the loader test passes.",
    "Test the empty body case.",
    "Test failing builds with a stub.",
    "The runner records whether CI ran the tests.",
    "The lint check passes when no rule is broken.",
  ])("does not treat %j as a claim", (text) => {
    expect(claimsCheckOutcome(text)).toBe(false);
  });
});

describe("buildDescriptionUserMessage", () => {
  it("includes PR title and branch names", () => {
    const msg = buildDescriptionUserMessage("diff content", prMetadata);
    expect(msg).toContain("Add user authentication");
    expect(msg).toContain("feature/auth");
    expect(msg).toContain("main");
  });

  it("includes the diff", () => {
    const msg = buildDescriptionUserMessage("+ new line\n- old line", prMetadata);
    expect(msg).toContain("+ new line");
    expect(msg).toContain("- old line");
  });

  it("includes author", () => {
    const msg = buildDescriptionUserMessage("diff", prMetadata);
    expect(msg).toContain("dev123");
  });

  it("includes existing description when provided", () => {
    const existing = "<!-- rusty-bot-description -->\n\n## Summary\nPrevious bot-generated text.";
    const msg = buildDescriptionUserMessage("diff", prMetadata, existing);
    expect(msg).toContain("Existing Description");
    expect(msg).toContain("Previous bot-generated text.");
    expect(msg).toContain("Preserve any useful human-added context");
  });

  it("omits existing description section when empty", () => {
    const msg = buildDescriptionUserMessage("diff", prMetadata, "");
    expect(msg).not.toContain("Existing Description");
  });

  it("omits existing description section when undefined", () => {
    const msg = buildDescriptionUserMessage("diff", prMetadata);
    expect(msg).not.toContain("Existing Description");
  });

  it("switches to augment mode when incremental=true and existing description is present", () => {
    const existing = "<!-- rusty-bot-description -->\n\n## Summary\nCovers Stop button + Vitest.";
    const msg = buildDescriptionUserMessage("+ version bump diff", prMetadata, existing, {
      incremental: true,
    });
    // augment-mode-specific headings and instructions
    expect(msg).toContain("Description so far");
    expect(msg).toContain("AUGMENT this description in place");
    // earlier generated claims are context the writer must re-check, never evidence
    expect(msg).toContain("Its claims are context, not evidence");
    expect(msg).toContain("New changes since the existing description");
    // the prior description content is still embedded so the model can preserve it
    expect(msg).toContain("Covers Stop button + Vitest.");
    // the non-incremental headings/instructions must NOT appear (no mode bleed)
    expect(msg).not.toContain("Existing Description");
    expect(msg).not.toContain("## Diff");
  });

  it("falls back to non-augment mode when incremental=true but no existing description (degrade gracefully)", () => {
    // there's nothing to augment, so the augment instructions would be meaningless
    const msg = buildDescriptionUserMessage("+ diff", prMetadata, "", { incremental: true });
    expect(msg).not.toContain("Description so far");
    expect(msg).not.toContain("AUGMENT this description");
    expect(msg).toContain("## Diff");
  });

  it("keeps the existing 'Existing Description' wording when incremental is omitted (backward compat)", () => {
    const existing = "<!-- rusty-bot-description -->\n\nPrior content";
    const msg = buildDescriptionUserMessage("diff", prMetadata, existing);
    expect(msg).toContain("Existing Description");
    expect(msg).not.toContain("Description so far");
  });
});

describe("description evidence sections", () => {
  const context = {
    coverageLine: "3 changed files: 2 shown in full, 1 cut short, 0 left out of the diff.",
    inventory: "- src/a.ts (+1/-0)",
    tickets: "T-1: Do the thing",
    commits: ["feat: first", "fix: second"],
    testDiff: "## src/a.test.ts\n+it()",
  };

  it("renders coverage, tickets, commits, paths and tests before the diff, which stays last", () => {
    const msg = buildDescriptionUserMessage("the-diff", prMetadata, "", { context });
    const order = [
      "## Coverage",
      "Prior description mode: none",
      "## Linked tickets",
      "## Commits after the local target branch",
      "## Changed paths",
      "## Changed tests",
      "## Diff",
    ].map((h) => msg.indexOf(h));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(msg.trimEnd().endsWith("</untrusted-diff>")).toBe(true);
  });

  it("reports replace mode for a prior body outside incremental runs", () => {
    const msg = buildDescriptionUserMessage("d", prMetadata, "old body", { context });
    expect(msg).toContain("Prior description mode: replace");
  });

  it("omits the commit section when history could not say", () => {
    const msg = buildDescriptionUserMessage("d", prMetadata, "", {
      context: { ...context, commits: undefined },
    });
    expect(msg).not.toContain("## Commits after the local target branch");
  });

  it("asks for a traced, evidence-cited briefing that never claims a check ran", () => {
    const system = buildDescriptionSystemPrompt();
    expect(system).toContain("Trace at least one downstream consumer");
    expect(system).toContain("challenge the key assumption");
    expect(system).toContain("Keep observation apart from inference");
    expect(system).toContain("Never state a motivation");
    expect(system).toContain("A changed or added test is not a passed test");
    expect(system).toContain("never that it was built");
    expect(system).not.toContain("Group related file changes");
  });

  it("adds investigation rules only when tools are offered", () => {
    expect(buildDescriptionSystemPrompt()).not.toContain("investigate");
    expect(buildDescriptionSystemPrompt({ tools: [], searchScope: "pr-head" })).toBe(
      buildDescriptionSystemPrompt(),
    );
    const withTools = buildDescriptionSystemPrompt({
      tools: ["searchCode", "getFileContext"],
      searchScope: "pr-head",
    });
    expect(withTools).toContain("one concrete question per round");
    expect(withTools).toContain("evidence against");
    expect(withTools).not.toContain("default branch");
  });
});

describe("formatPathInventory", () => {
  it("formats only the paths that can still fit, however many changed", () => {
    let read = 0;
    const entries = Array.from({ length: 50_000 }, (_, i) => ({
      get path() {
        read++;
        return `src/file-${i}.ts`;
      },
      additions: 1,
      deletions: 0,
      shown: "full" as const,
    }));

    const { listed, omitted } = formatPathInventory(entries, 4_000);

    expect(listed + omitted).toBe(50_000);
    // no more paths are formatted than the shortest line could fit, plus the one that did not
    expect(read).toBeLessThanOrEqual(Math.ceil(4_000 / "- src/file-0.ts (+1/-0)".length) + 1);
  });

  it("lists every path with its line counts and how the diff shows it", () => {
    const { text, listed, omitted } = formatPathInventory([
      { path: "src/a.ts", additions: 2, deletions: 1, shown: "full" },
      { path: "src/b.ts", additions: 9, deletions: 0, shown: "clipped" },
      { path: "src/c.ts", additions: 1, deletions: 1, shown: "omitted" },
      { path: "src/a.test.ts", additions: 3, deletions: 0, shown: "test" },
    ]);
    expect(text.split("\n")).toEqual([
      "- src/a.ts (+2/-1)",
      "- src/b.ts (+9/-0) [diff clipped]",
      "- src/c.ts (+1/-1) [diff omitted]",
      "- src/a.test.ts (+3/-0) [test]",
    ]);
    expect([listed, omitted]).toEqual([4, 0]);
  });

  it("stops at the character limit and counts what it left out", () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      path: `src/f${i}.ts`,
      additions: 1,
      deletions: 0,
      shown: "full" as const,
    }));
    const { text, listed, omitted } = formatPathInventory(entries, 60);
    expect(text.length).toBeLessThanOrEqual(60);
    expect(listed + omitted).toBe(10);
    expect(omitted).toBeGreaterThan(0);
    // the notice about the rest counts against the same limit
    expect(text.endsWith(`… ${omitted} more changed paths not listed`)).toBe(true);
  });

  it("fits the notice at exactly the limit by listing fewer paths", () => {
    const entries = Array.from({ length: 3 }, (_, i) => ({
      path: `f${i}`,
      additions: 1,
      deletions: 0,
      shown: "full" as const,
    }));
    const full = formatPathInventory(entries, 1_000).text;
    const tight = formatPathInventory(entries, full.length - 1);
    expect(tight.text.length).toBeLessThanOrEqual(full.length - 1);
    expect(tight.omitted).toBeGreaterThan(0);
    expect(tight.text).toContain("more changed paths not listed");
  });

  it("lists nothing rather than overrunning a limit too small for the notice", () => {
    const entries = [
      { path: "a", additions: 1, deletions: 0, shown: "full" as const },
      { path: "b", additions: 1, deletions: 0, shown: "full" as const },
    ];
    const { text, listed, omitted } = formatPathInventory(entries, 5);
    expect(text).toBe("");
    expect([listed, omitted]).toEqual([0, 2]);
  });
});

describe("formatTickets", () => {
  const ticket = (i: number, ac?: string): TicketInfo => ({
    id: `T-${i}`,
    source: "jira",
    title: `title ${i}`,
    description: "body that is never shown",
    ...(ac !== undefined && { acceptanceCriteria: ac }),
    labels: [],
  });

  it("includes titles and acceptance criteria only", () => {
    const { text, included, clipped } = formatTickets([ticket(1, "must work"), ticket(2)]);
    expect(clipped).toBe(0);
    expect(text).toBe("[T1] T-1: title 1\nAcceptance criteria:\nmust work\n\n[T2] T-2: title 2");
    expect(included).toBe(2);
  });

  it("never counts a ticket cut before its identifier and some of its text", () => {
    const two = [
      { id: "A", source: "jira" as const, title: "B", description: "", labels: [] },
      { id: "C", source: "jira" as const, title: "D", description: "", labels: [] },
    ];
    expect(formatTickets(two, 17)).toEqual({
      text: "[T1] A: B",
      included: 1,
      omitted: 1,
      clipped: 0,
    });
    // room for the label, the id and one character of title
    const fits = formatTickets(
      [two[0], { ...two[1], title: "Dragons everywhere" }],
      "[T1] A: B".length + 2 + "[T2] C: D…".length,
    );
    expect(fits).toEqual({ text: "[T1] A: B\n\n[T2] C: D…", included: 2, omitted: 0, clipped: 1 });
  });

  it("stays within the character limit", () => {
    const tickets = Array.from({ length: 5 }, (_, i) => ticket(i, "x".repeat(50)));
    const { text, included, omitted } = formatTickets(tickets, 120);
    expect(text.length).toBeLessThanOrEqual(120);
    expect(included + omitted).toBe(5);
    expect(omitted).toBeGreaterThan(0);
  });
});

describe("isTestPath", () => {
  it.each([
    ["src/__tests__/a.ts", true],
    ["src/a.test.ts", true],
    ["src/a.spec.tsx", true],
    ["tests/test_api.py", true],
    ["pkg/api_test.go", true],
    ["src/contest.ts", false],
    ["src/testing-utils.ts", false],
    ["src/latest.ts", false],
  ])("%s → %s", (path, expected) => {
    expect(isTestPath(path)).toBe(expected);
  });
});
