import { describe, expect, it } from "vitest";
import {
  authorIntentText,
  classifyDescription,
  descriptionDigest,
  isStampable,
  renderDescriptionHeader,
  stampDescription,
  type DescriptionStamp,
} from "../description/ownership.js";
import {
  DescriptionTooLongError,
  renderDescription,
  shouldGenerateDescription,
} from "../description/generate.js";
import {
  fitBriefingBlocks,
  plainText,
  sourcePointers,
  type BriefingBlock,
} from "../description/briefing.js";
import type { PRDescriptionOutput } from "../description/schema.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const STAMP: DescriptionStamp = { revision: SHA, headSha: SHA };
const BODY = "Adds a retry.\n\n## How to verify\n\n- Push twice.";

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

function briefing(overrides: Partial<PRDescriptionOutput>): PRDescriptionOutput {
  return { ...EMPTY, ...overrides };
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("classifyDescription", () => {
  it("treats empty and whitespace-only bodies as empty", () => {
    expect(classifyDescription("").kind).toBe("empty");
    expect(classifyDescription("  \n\t ").kind).toBe("empty");
  });

  it("keeps the exact short placeholder rules", () => {
    for (const p of ["TODO", "wip", " fix. ", "no description", "update", "Fill this in"]) {
      expect(classifyDescription(p).kind).toBe("placeholder");
    }
    for (const p of ["update login flow to use OAuth2", "refactor auth to use bcrypt", "x"]) {
      expect(classifyDescription(p)).toMatchObject({ kind: "protected", reason: "human" });
    }
  });

  it("accepts an untouched v2 body and returns its stamp and body", () => {
    const raw = stampDescription(STAMP, false, BODY);
    expect(raw.startsWith("<!-- rusty-bot-description:v2 rev=")).toBe(true);
    expect(raw.split("\n")[0]).toMatch(
      /^<!-- rusty-bot-description:v2 rev=[0-9a-f]{40} head=[0-9a-f]{40} partial=0 hash=[0-9a-f]{64} -->$/,
    );
    expect(classifyDescription(raw)).toEqual({
      kind: "unchanged-generated",
      raw,
      stamp: STAMP,
      partial: false,
      body: BODY,
    });
    expect(shouldGenerateDescription(raw)).toBe(true);
  });

  it("records a partial body and an azure devops iteration id as the revision", () => {
    const stamp = { revision: "17", headSha: SHA };
    const raw = stampDescription(stamp, true, BODY);
    expect(raw).toContain(" rev=17 ");
    expect(raw).toContain(" partial=1 ");
    expect(classifyDescription(raw)).toMatchObject({
      kind: "unchanged-generated",
      stamp,
      partial: true,
    });
  });

  it("accepts CRLF line endings a platform stored, and nothing else", () => {
    const raw = stampDescription(STAMP, false, BODY).replace(/\n/g, "\r\n");
    expect(classifyDescription(raw)).toMatchObject({ kind: "unchanged-generated", body: BODY });
  });

  it.each([
    ["a line added after the draft", (raw: string) => `${raw}\n\nRollout: flag first.`],
    ["a line added before the header", (raw: string) => `Rollout notes.\n${raw}`],
    ["a word changed", (raw: string) => raw.replace("retry", "timeout")],
    ["a trailing space", (raw: string) => `${raw} `],
    ["a trailing newline", (raw: string) => `${raw}\n`],
    ["leading whitespace", (raw: string) => ` ${raw}`],
    ["the partial flag flipped", (raw: string) => raw.replace("partial=0", "partial=1")],
    ["the revision changed", (raw: string) => raw.replace(`rev=${SHA}`, `rev=${"f".repeat(40)}`)],
  ])("protects a body with %s", (_name, mutate) => {
    const raw = mutate(stampDescription(STAMP, false, BODY));
    const result = classifyDescription(raw);
    expect(result.kind).toBe("protected");
    expect(result).toMatchObject({ marked: !raw.startsWith("Rollout") });
    expect(shouldGenerateDescription(raw)).toBe(false);
  });

  it("protects a second marker inside an otherwise valid body", () => {
    const body = `${BODY}\n<!-- rusty-bot-description -->`;
    expect(classifyDescription(stampDescription(STAMP, false, body))).toMatchObject({
      kind: "protected",
      reason: "malformed",
    });
    const twice = stampDescription(STAMP, false, BODY);
    expect(classifyDescription(`${twice}\n${twice}`)).toMatchObject({ kind: "protected" });
  });

  it("protects a legacy body, which must be cleared by hand to opt back in", () => {
    const legacy = "<!-- rusty-bot-description -->\n\n## Summary\nOld text.";
    expect(classifyDescription(legacy)).toMatchObject({
      kind: "protected",
      reason: "legacy",
      marked: true,
    });
  });

  it.each([
    ["an uppercase sha", stampDescription(STAMP, false, BODY).replace(SHA, SHA.toUpperCase())],
    [
      "a missing head",
      `<!-- rusty-bot-description:v2 rev=${SHA} partial=0 hash=${"a".repeat(64)} -->\n${BODY}`,
    ],
    [
      "a short hash",
      `<!-- rusty-bot-description:v2 rev=${SHA} head=${SHA} partial=0 hash=abc -->\n${BODY}`,
    ],
    ["an unknown version", stampDescription(STAMP, false, BODY).replace(":v2 ", ":v3 ")],
    [
      "no line feed after the header",
      stampDescription(STAMP, false, BODY).replace(" -->\n", " -->"),
    ],
  ])("protects a header with %s as malformed", (_name, raw) => {
    expect(classifyDescription(raw)).toMatchObject({
      kind: "protected",
      reason: "malformed",
      marked: true,
    });
  });

  it("hashes exactly the ordered fields over the body", () => {
    const digest = descriptionDigest(STAMP, false, BODY);
    expect(renderDescriptionHeader(STAMP, false, BODY)).toContain(`hash=${digest}`);
    expect(descriptionDigest(STAMP, true, BODY)).not.toBe(digest);
    expect(descriptionDigest({ ...STAMP, headSha: "a".repeat(40) }, false, BODY)).not.toBe(digest);
  });

  it("refuses to stamp a revision or head it could not recognize later", () => {
    expect(isStampable({ revision: "17", headSha: SHA })).toBe(true);
    expect(isStampable({ revision: "", headSha: SHA })).toBe(false);
    expect(isStampable({ revision: SHA, headSha: "" })).toBe(false);
    expect(isStampable({ revision: null, headSha: SHA })).toBe(false);
    expect(isStampable({ revision: "17 x", headSha: SHA })).toBe(false);
    expect(() => stampDescription({ revision: SHA, headSha: "nope" }, false, BODY)).toThrow();
  });
});

describe("authorIntentText", () => {
  it("leaves generated and marked bodies out, and keeps plain human text", () => {
    const generated = stampDescription(STAMP, false, "Fixes #1");
    expect(authorIntentText(classifyDescription(generated))).toBe("");
    const edited = `${generated}\n\nCloses #2`;
    expect(authorIntentText(classifyDescription(edited))).toBe("");
    const human = "Fixes #42\n\nQuotes <!-- rusty-bot-description --> further down.";
    expect(authorIntentText(classifyDescription(human))).toBe(human);
    expect(authorIntentText(classifyDescription("WIP"))).toBe("WIP");
  });
});

describe("fitting the final description", () => {
  const breaking = Array.from({ length: 12 }, (_, i) => `Change ${i} `.padEnd(280, "x"));
  const output = (summary: string) =>
    briefing({
      summary,
      breakingChanges: breaking,
      verification: ["Run the migration twice and compare the schema."],
      diagram: null,
    });

  // the summary is the only part that varies, one character per character
  function summaryFor(total: number): string {
    const base = renderDescription(output("s"), { stamp: STAMP }).markdown.length;
    return "s".repeat(total - base + 1);
  }

  it.each([
    [3999, false],
    [4000, false],
    [4001, true],
  ])("a %i-character description against a 4000 limit trims: %s", (total, trims) => {
    const summary = summaryFor(total);
    expect(renderDescription(output(summary), { stamp: STAMP }).markdown).toHaveLength(total);
    const fitted = renderDescription(output(summary), { stamp: STAMP, maxLength: 4000 });
    expect(fitted.markdown.length).toBeLessThanOrEqual(4000);
    expect(fitted.partial).toBe(trims);
    expect(fitted.dropped).toEqual(trims ? ["how-to-verify"] : []);
    if (trims) {
      expect(fitted.markdown).toContain(
        "_Left out to fit the platform's length limit: How to verify._",
      );
      expect(fitted.markdown).not.toContain("## How to verify");
    }
    // what is posted is exactly what the checksum covers
    expect(classifyDescription(fitted.markdown)).toMatchObject({
      kind: "unchanged-generated",
      partial: trims,
    });
  });

  it("skips publication when the mandatory sections alone do not fit", () => {
    expect(() => renderDescription(output("s"), { stamp: STAMP, maxLength: 1000 })).toThrow(
      DescriptionTooLongError,
    );
  });

  it("drops whole blocks in order and keeps summary, breaking changes and migration", () => {
    const full = briefing({
      summary: "S.",
      beforeAfter: { before: "b".repeat(200), after: "a".repeat(200) },
      impacts: [{ area: "Area", effect: "e".repeat(250), evidence: [] }],
      cleared: [{ concern: "C", reason: "r".repeat(250), evidence: [] }],
      verification: ["v".repeat(250)],
      breakingChanges: ["Removes /session."],
      migrationNotes: "Run the migration.",
    });
    const everything = renderDescription(full, { stamp: STAMP }).markdown.length;
    const fitted = renderDescription(full, { stamp: STAMP, maxLength: everything - 100 });
    expect(fitted.dropped[0]).toBe("cleared");
    expect(fitted.markdown).toContain("S.");
    expect(fitted.markdown).toContain("## Breaking changes");
    expect(fitted.markdown).toContain("## Migration notes");
    expect(fitted.markdown.length).toBeLessThanOrEqual(everything - 100);
  });

  it("marks a body written from a partial view as partial", () => {
    const rendered = renderDescription(briefing({ summary: "S." }), {
      stamp: STAMP,
      coverage: { files: 2, clipped: 0, omitted: 0, ticketsOmitted: 0, ticketsClipped: 1 },
    });
    expect(rendered.partial).toBe(true);
    expect(rendered.markdown).toContain(" partial=1 ");
    const inventory = renderDescription(briefing({ summary: "S." }), {
      stamp: STAMP,
      coverage: {
        files: 2,
        clipped: 0,
        omitted: 0,
        ticketsOmitted: 0,
        ticketsClipped: 0,
        inventoryOmitted: 3,
      },
    });
    expect(inventory.partial).toBe(true);
  });

  it.each([
    "Replaces the legacy `<!-- rusty-bot-description -->` header.",
    "Replaces the `<!-- rusty-bot-description:v2 rev=1 head=1 partial=0 hash=0 -->` line.",
    "Drops <!-- rusty-bot-description --> from old bodies.",
  ])("writes a quoted marker in %j as inert text the classifier still accepts", (summary) => {
    const rendered = renderDescription(briefing({ summary }), { stamp: STAMP });
    const owned = classifyDescription(rendered.markdown);

    expect(owned).toMatchObject({ kind: "unchanged-generated", stamp: STAMP });
    expect(rendered.markdown.match(/<!-- rusty-bot-description/g)).toHaveLength(1);
    expect(owned.kind === "unchanged-generated" && owned.body).not.toContain(
      "<!-- rusty-bot-description",
    );
    // the round trip holds: the accepted body stamps back to the same bytes
    if (owned.kind === "unchanged-generated") {
      expect(stampDescription(owned.stamp, owned.partial, owned.body)).toBe(rendered.markdown);
    }
  });

  describe("an html comment quoted in code text", () => {
    const MIXED = "`Fixes #321 <!-- note --> @someone https://example.invalid`";
    const INERT = "`Fixes #321 <\\!-- note --> @someone https://example.invalid`";
    // the escape is visible and reversible: \\ for a backslash, \' for a backtick, \! inside <!--
    const unescape = (span: string) =>
      span.slice(1, -1).replace(/\\([\\'!])/g, (_m, c: string) => (c === "'" ? "`" : c));

    it("stays inside one code span, so nothing in it turns active", () => {
      expect(plainText(MIXED)).toBe(INERT);
      expect(plainText(`see ${MIXED} now`)).toBe(`see ${INERT} now`);
    });

    it("renders generated prose the same way again, with no escapes piling up", () => {
      const WINDOWS = "Writes to `C:\\Users\\dev\\app\\out.log` on Windows.";
      expect(plainText(WINDOWS)).toBe(WINDOWS);
      expect(plainText(plainText(WINDOWS))).toBe(WINDOWS);
      expect(plainText(plainText(MIXED))).toBe(INERT);
      expect(plainText(INERT)).toBe(INERT);
    });

    it("keeps a body unchanged when an augmented run keeps its prose verbatim", () => {
      const summary = `Writes \`C:\\Users\\dev\\out.log\` and quotes ${MIXED}.`;
      const first = renderDescription(briefing({ summary }), { stamp: STAMP });
      const owned = classifyDescription(first.markdown);
      expect(owned).toMatchObject({ kind: "unchanged-generated" });
      expect(first.markdown).toContain("`C:\\Users\\dev\\out.log`");
      expect(first.markdown.match(/<!--/g)).toHaveLength(1);

      // the next run carries the summary over word for word and renders it again
      const kept = owned.kind === "unchanged-generated" ? owned.body : "";
      const second = renderDescription(briefing({ summary: kept }), { stamp: STAMP });
      const again = classifyDescription(second.markdown);
      const third = renderDescription(
        briefing({ summary: again.kind === "unchanged-generated" ? again.body : "" }),
        { stamp: STAMP },
      );
      expect(second.markdown).toBe(first.markdown);
      expect(third.markdown).toBe(first.markdown);
    });

    it("keeps a file pointer one inert code span, backticks escaped", () => {
      const evidence = new Map([
        ["H1", { kind: "hunk" as const, pointer: "src/<!-- note --> Fixes #321 @someone.ts:1-2" }],
        ["T1", { kind: "ticket" as const, pointer: "a`b <!-- c --> https://example.invalid" }],
      ]);
      expect(sourcePointers(evidence, ["H1", "T1"])).toEqual([
        "`src/<\\!-- note --> Fixes #321 @someone.ts:1-2`",
        "ticket `a\\'b <\\!-- c --> https://example.invalid`",
      ]);
    });

    it("keeps two pointers apart when only the neutralized characters tell them apart", () => {
      const pointers = [
        "src/a<!--b.ts:3",
        "src/a<! --b.ts:3",
        "src/a<\\!--b.ts:3",
        "a`b",
        "a'b",
        "a\\'b",
      ];
      const evidence = new Map(
        pointers.map((pointer, i) => [`H${i + 1}`, { kind: "hunk" as const, pointer }]),
      );

      const shown = sourcePointers(evidence, ["H1", "H2"]);
      expect(shown).toEqual(["`src/a<\\!--b.ts:3`", "`src/a<! --b.ts:3`"]);

      const all = sourcePointers(evidence, [...evidence.keys()], { max: pointers.length });
      expect(new Set(all).size).toBe(pointers.length);
      expect(all.map(unescape)).toEqual(pointers);
      for (const span of all) expect(span).not.toContain("<!--");
    });

    it("round-trips through the renderer with one marker and no raw duplicate", () => {
      const summary = `Moves ${MIXED} and the \`<!-- rusty-bot-description -->\` header.`;
      const rendered = renderDescription(briefing({ summary }), { stamp: STAMP });
      const owned = classifyDescription(rendered.markdown);

      expect(owned).toMatchObject({ kind: "unchanged-generated", stamp: STAMP });
      expect(rendered.markdown.match(/<!--/g)).toHaveLength(1);
      expect(rendered.markdown).toContain(INERT);
      if (owned.kind === "unchanged-generated") {
        expect(stampDescription(owned.stamp, owned.partial, owned.body)).toBe(rendered.markdown);
      }
    });
  });

  it("never splits a surrogate pair when a field is clipped", () => {
    const summary = "a".repeat(597) + "😀😀😀";
    const rendered = renderDescription(briefing({ summary }), { stamp: STAMP });
    expect(rendered.markdown).not.toMatch(LONE_SURROGATE);
    expect(classifyDescription(rendered.markdown).kind).toBe("unchanged-generated");
  });

  it("never cuts inside a block, so fences and lists stay whole", () => {
    const blocks: BriefingBlock[] = [
      { section: "summary", markdown: "S." },
      {
        section: "how-it-works",
        markdown:
          "## How it works\n\n```mermaid\nflowchart LR\n" + "  A --> B\n".repeat(15) + "```",
      },
      { section: "breaking-changes", markdown: "## Breaking changes\n\n- 😀 one" },
    ];
    const fitted = fitBriefingBlocks(blocks, 120);
    expect(fitBriefingBlocks(blocks, 1_000)?.dropped).toEqual([]);
    expect(fitted?.dropped).toEqual(["how-it-works"]);
    const text = fitted!.blocks.map((b) => b.markdown).join("\n\n");
    expect(text).not.toContain("```");
    expect(text).toContain("- 😀 one");
    expect(fitBriefingBlocks(blocks, 10)).toBeNull();
  });
});
