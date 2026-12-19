import { describe, it, expect } from "vitest";
import { z } from "zod";
import { PRDescriptionOutputSchema } from "../description/schema.js";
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
import type { PRMetadata, TicketInfo } from "../types.js";

const prMetadata: PRMetadata = {
  id: "42",
  title: "Add user authentication",
  description: "",
  author: "dev123",
  sourceBranch: "feature/auth",
  targetBranch: "main",
  url: "https://github.com/org/repo/pull/42",
};

describe("PRDescriptionOutputSchema", () => {
  it("validates well-formed output", () => {
    const valid = {
      summary: "Adds JWT-based authentication to the API.",
      fileChanges: [{ path: "src/auth.ts", description: "new auth middleware" }],
      breakingChanges: [],
      migrationNotes: null,
    };
    expect(PRDescriptionOutputSchema.safeParse(valid).success).toBe(true);
  });

  it("validates output with breaking changes and migration notes", () => {
    const valid = {
      summary: "Replaces session-based auth with JWT tokens.",
      fileChanges: [],
      breakingChanges: ["POST /login response shape changed"],
      migrationNotes: "Update client SDK to v2 for the new token format.",
    };
    expect(PRDescriptionOutputSchema.safeParse(valid).success).toBe(true);
  });

  it("rejects missing required fields", () => {
    expect(PRDescriptionOutputSchema.safeParse({ summary: "ok" }).success).toBe(false);
  });

  it("passes openai strict mode — all properties in required", () => {
    interface JsonSchemaObject {
      properties?: Record<string, JsonSchemaObject>;
      required?: string[];
      items?: JsonSchemaObject;
      additionalProperties?: boolean;
      anyOf?: JsonSchemaObject[];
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

describe("formatDescription", () => {
  it("includes the bot marker", () => {
    const result = formatDescription({
      summary: "Test summary.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).toContain("<!-- rusty-bot-description -->");
  });

  it("renders summary section", () => {
    const result = formatDescription({
      summary: "Adds JWT auth.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).toContain("## Summary");
    expect(result).toContain("Adds JWT auth.");
  });

  it("renders file changes table", () => {
    const result = formatDescription({
      summary: "Changes.",
      fileChanges: [
        { path: "src/auth.ts", description: "new auth middleware" },
        { path: "src/config.ts", description: "added auth config" },
      ],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).toContain("## Changes");
    expect(result).toContain("| `src/auth.ts` | new auth middleware |");
    expect(result).toContain("| `src/config.ts` | added auth config |");
  });

  it("omits changes section when no file changes", () => {
    const result = formatDescription({
      summary: "Test.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).not.toContain("## Changes");
  });

  it("renders breaking changes section", () => {
    const result = formatDescription({
      summary: "API change.",
      fileChanges: [],
      breakingChanges: ["POST /login response changed", "removed /session endpoint"],
      migrationNotes: null,
    });
    expect(result).toContain("## Breaking Changes");
    expect(result).toContain("- POST /login response changed");
    expect(result).toContain("- removed /session endpoint");
  });

  it("omits breaking changes section when empty", () => {
    const result = formatDescription({
      summary: "No breaking.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).not.toContain("## Breaking Changes");
  });

  it("renders migration notes section", () => {
    const result = formatDescription({
      summary: "Schema change.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: "Run `alembic upgrade head` after deploying.",
    });
    expect(result).toContain("## Migration Notes");
    expect(result).toContain("Run `alembic upgrade head` after deploying.");
  });

  it("omits migration notes when null", () => {
    const result = formatDescription({
      summary: "No migration.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).not.toContain("## Migration Notes");
  });

  it("sanitizes pipe characters in file paths", () => {
    const result = formatDescription({
      summary: "Test.",
      fileChanges: [{ path: "src/a|b.ts", description: "renamed" }],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).toContain("a\\|b.ts");
  });

  it("sanitizes pipe characters in file descriptions", () => {
    const result = formatDescription({
      summary: "Test.",
      fileChanges: [{ path: "src/types.ts", description: "added A | B union type" }],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).toContain("added A \\| B union type");
  });

  it("appends original description in a collapsed section", () => {
    const result = formatDescription(
      {
        summary: "New description.",
        fileChanges: [],
        breakingChanges: [],
        migrationNotes: null,
      },
      "WIP - need to also handle the timeout case",
    );
    expect(result).toContain("<summary>Original description</summary>");
    expect(result).toContain("WIP - need to also handle the timeout case");
  });

  it("strips bot marker from original description before appending", () => {
    const botGenerated = "<!-- rusty-bot-description -->\n\n## Summary\nPrevious bot text.";
    const result = formatDescription(
      {
        summary: "Updated.",
        fileChanges: [],
        breakingChanges: [],
        migrationNotes: null,
      },
      botGenerated,
    );
    expect(result).toContain("Original description");
    expect(result).toContain("Previous bot text.");
    // the marker inside the accordion body should be stripped
    const accordionContent = result.split("Original description")[1];
    expect(accordionContent).not.toContain("<!-- rusty-bot-description -->");
  });

  it("omits original description section when original is empty", () => {
    const result = formatDescription(
      {
        summary: "Fresh.",
        fileChanges: [],
        breakingChanges: [],
        migrationNotes: null,
      },
      "",
    );
    expect(result).not.toContain("Original description");
  });

  it("omits original description section when original is undefined", () => {
    const result = formatDescription({
      summary: "Fresh.",
      fileChanges: [],
      breakingChanges: [],
      migrationNotes: null,
    });
    expect(result).not.toContain("Original description");
  });

  it("skips the Original description wrap in augment (incremental) mode even when prior text is provided", () => {
    const botGenerated =
      "<!-- rusty-bot-description -->\n\n## Summary\nCovers Stop button + Vitest.";
    const result = formatDescription(
      {
        summary: "Now also bumps the version to 0.4.0.",
        fileChanges: [],
        breakingChanges: [],
        migrationNotes: null,
      },
      botGenerated,
      { incremental: true },
    );
    // augmented model output replaces the prior description in-place; re-wrapping
    // it would double-render the content and accumulate one extra nesting per
    // incremental push
    expect(result).not.toContain("Original description");
    expect(result).not.toContain("Covers Stop button + Vitest.");
  });

  it("falls back to wrapping in Original description when incremental is false (explicit)", () => {
    const result = formatDescription(
      {
        summary: "Updated.",
        fileChanges: [],
        breakingChanges: [],
        migrationNotes: null,
      },
      "user-written prior",
      { incremental: false },
    );
    expect(result).toContain("Original description");
    expect(result).toContain("user-written prior");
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
    expect(msg).toContain("Do NOT rewrite from scratch");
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
    const { text, included } = formatTickets([ticket(1, "must work"), ticket(2)]);
    expect(text).toBe("T-1: title 1\nAcceptance criteria:\nmust work\n\nT-2: title 2");
    expect(included).toBe(2);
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
