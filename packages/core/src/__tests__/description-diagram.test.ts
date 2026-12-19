import { describe, expect, it } from "vitest";
import {
  checkDiagram,
  compileMermaid,
  diagramText,
  renderDiagram,
  type CheckedDiagram,
} from "../description/diagram.js";
import { formatDescription, type FormatDescriptionOptions } from "../description/generate.js";
import { stampDescription } from "../description/ownership.js";
import type { DescriptionDiagram, PRDescriptionOutput } from "../description/schema.js";

const E = ["H1"];

function graph(
  kind: DescriptionDiagram["kind"],
  nodes: string[],
  edges: [number, number, string][],
): DescriptionDiagram {
  return {
    kind,
    nodes,
    edges: edges.map(([from, to, label]) => ({ from, to, label, evidence: E })),
  };
}

const FIXTURES: Record<DescriptionDiagram["kind"], DescriptionDiagram> = {
  sequence: graph(
    "sequence",
    ["Webhook", "Review pipeline", "Ticket resolver"],
    [
      [0, 1, "starts a run"],
      [1, 2, "asks for tickets"],
      [2, 1, "returns author tickets"],
    ],
  ),
  state: graph(
    "state",
    ["Empty body", "Generated body", "Human body"],
    [
      [0, 1, "bot writes"],
      [1, 1, "bot rewrites"],
      [1, 2, "author edits"],
    ],
  ),
  flow: graph(
    "flow",
    ["Description", "Placeholder check", "Write briefing", "Leave unchanged"],
    [
      [0, 1, "is read"],
      [1, 2, "empty or placeholder"],
      [1, 3, "written by a person"],
    ],
  ),
  dependency: graph(
    "dependency",
    ["Review pipeline", "Description writer", "Briefing renderer"],
    [
      [0, 1, "calls"],
      [1, 2, "renders with"],
    ],
  ),
};

// the exact text each kind compiles to; the same strings go through a real parser below
const GOLDEN: Record<DescriptionDiagram["kind"], string> = {
  sequence: [
    "sequenceDiagram",
    "    participant N0 as Webhook",
    "    participant N1 as Review pipeline",
    "    participant N2 as Ticket resolver",
    "    N0->>N1: starts a run",
    "    N1->>N2: asks for tickets",
    "    N2->>N1: returns author tickets",
  ].join("\n"),
  state: [
    "stateDiagram-v2",
    '    state "Empty body" as N0',
    '    state "Generated body" as N1',
    '    state "Human body" as N2',
    "    N0 --> N1: bot writes",
    "    N1 --> N1: bot rewrites",
    "    N1 --> N2: author edits",
  ].join("\n"),
  flow: [
    "flowchart TD",
    '    N0["Description"]',
    '    N1["Placeholder check"]',
    '    N2["Write briefing"]',
    '    N3["Leave unchanged"]',
    "    N0 -->|is read| N1",
    "    N1 -->|empty or placeholder| N2",
    "    N1 -->|written by a person| N3",
  ].join("\n"),
  dependency: [
    "flowchart LR",
    '    N0["Review pipeline"]',
    '    N1["Description writer"]',
    '    N2["Briefing renderer"]',
    "    N0 -->|calls| N1",
    "    N1 -->|renders with| N2",
  ].join("\n"),
};

const KINDS = Object.keys(FIXTURES) as DescriptionDiagram["kind"][];

function checked(d: DescriptionDiagram): CheckedDiagram {
  const result = checkDiagram(d);
  if (!result.ok) throw new Error(`fixture rejected: ${result.reason}`);
  return result.diagram;
}

describe("compileMermaid", () => {
  it.each(KINDS)("compiles the %s fixture to its fixed syntax", (kind) => {
    expect(compileMermaid(checked(FIXTURES[kind]))).toBe(GOLDEN[kind]);
  });

  it("keeps sequence messages in edge order, repeats included", () => {
    const d = graph(
      "sequence",
      ["A", "B", "C"],
      [
        [0, 1, "ping"],
        [1, 2, "relay"],
        [0, 1, "ping"],
      ],
    );
    expect(compileMermaid(checked(d)).split("\n").slice(4)).toEqual([
      "    N0->>N1: ping",
      "    N1->>N2: relay",
      "    N0->>N1: ping",
    ]);
  });

  it("wraps mermaid in exactly one fence that no label can close", () => {
    const body = renderDiagram(FIXTURES.flow, "mermaid");
    expect(body).toBe("```mermaid\n" + GOLDEN.flow + "\n```");
    expect(body?.match(/```/g)).toHaveLength(2);
    expect(checkDiagram({ ...FIXTURES.flow, nodes: ["```", "B", "C", "D"] }).ok).toBe(false);
  });
});

describe("checkDiagram", () => {
  const nodes = (n: number) => Array.from({ length: n }, (_, i) => `Node ${i}`);
  const chain = (n: number): [number, number, string][] =>
    Array.from({ length: n - 1 }, (_, i) => [i, i + 1, "next"]);

  it("accepts 8 nodes and rejects 9", () => {
    expect(checkDiagram(graph("flow", nodes(8), chain(8))).ok).toBe(true);
    expect(checkDiagram(graph("flow", nodes(9), chain(9)))).toEqual({
      ok: false,
      reason: "node count",
    });
  });

  it("rejects fewer than 3 nodes, fewer than 2 edges and more than 10", () => {
    expect(checkDiagram(graph("flow", nodes(2), chain(2))).ok).toBe(false);
    expect(checkDiagram(graph("flow", nodes(3), [[0, 1, "a"]])).ok).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, i): [number, number, string] => [
      i % 2,
      2,
      `step ${i}`,
    ]);
    expect(checkDiagram(graph("flow", nodes(3), eleven))).toEqual({
      ok: false,
      reason: "edge count",
    });
  });

  it("allows cycles in flows and lifecycles but not in dependencies", () => {
    const cycle: [number, number, string][] = [
      [0, 1, "a"],
      [1, 2, "b"],
      [2, 0, "c"],
    ];
    expect(checkDiagram(graph("flow", nodes(3), cycle)).ok).toBe(true);
    expect(checkDiagram(graph("state", nodes(3), cycle)).ok).toBe(true);
    expect(checkDiagram(graph("dependency", nodes(3), cycle))).toEqual({
      ok: false,
      reason: "dependency cycle",
    });
  });

  it("allows a self transition only in a lifecycle", () => {
    const loop: [number, number, string][] = [
      [0, 0, "retry"],
      [0, 1, "a"],
      [1, 2, "b"],
    ];
    expect(checkDiagram(graph("state", nodes(3), loop)).ok).toBe(true);
    expect(checkDiagram(graph("flow", nodes(3), loop))).toEqual({ ok: false, reason: "self loop" });
  });

  it.each([
    ["a newline", "Two\nlines"],
    ["markup", 'A"] --> X["B'],
    ["a url", "https example com"],
    ["a directive", "click here"],
    ["a control word", "end"],
    ["html", "<b>x</b>"],
    ["an init block", "%%{init}%%"],
    ["49 characters", "a".repeat(49)],
    ["an empty label", "   "],
    ["punctuation", "load(); drop"],
  ])("rejects a node label with %s", (_name, label) => {
    expect(checkDiagram({ ...FIXTURES.flow, nodes: [label, "B", "C", "D"] }).ok).toBe(false);
  });

  it("accepts a label of exactly 48 letters, digits and spaces", () => {
    const label = "a1 ".repeat(16).slice(0, 48);
    expect(checkDiagram({ ...FIXTURES.flow, nodes: [label, "B", "C", "D"] }).ok).toBe(true);
  });

  it("rejects a malicious edge label", () => {
    const d = structuredClone(FIXTURES.flow);
    d.edges[0].label = "x| N0 --> N9[evil";
    expect(checkDiagram(d)).toEqual({ ok: false, reason: "invalid edge label" });
  });

  it.each([
    ["out of range", 4],
    ["negative", -1],
    ["fractional", 1.5],
    ["not a number", Number.NaN],
  ])("rejects an index that is %s", (_name, index) => {
    const d = structuredClone(FIXTURES.flow);
    d.edges[0].to = index;
    expect(checkDiagram(d)).toEqual({ ok: false, reason: "dangling index" });
  });

  it("rejects duplicate nodes and graphs that leave a node unconnected", () => {
    expect(checkDiagram({ ...FIXTURES.flow, nodes: ["A", "a", "C", "D"] }).ok).toBe(false);
    expect(
      checkDiagram(
        graph(
          "flow",
          ["A", "B", "C", "D"],
          [
            [0, 1, "x"],
            [1, 2, "y"],
          ],
        ),
      ),
    ).toEqual({ ok: false, reason: "disconnected" });
  });

  it("drops unsupported edges before counting, and repeated edges as redundant", () => {
    const d = structuredClone(FIXTURES.flow);
    d.edges[2].evidence = [];
    expect(checkDiagram(d)).toEqual({ ok: false, reason: "disconnected" });
    const repeated = graph(
      "flow",
      ["A", "B", "C"],
      [
        [0, 1, "x"],
        [0, 1, "x"],
        [1, 2, "y"],
      ],
    );
    const result = checkDiagram(repeated);
    expect(result.ok && result.diagram.edges).toHaveLength(2);
    expect(checkDiagram(repeated, () => false)).toEqual({ ok: false, reason: "edge count" });
  });
});

describe("renderDiagram", () => {
  it("returns nothing for a missing or rejected diagram", () => {
    expect(renderDiagram(null, "mermaid")).toBeNull();
    expect(
      renderDiagram({ ...FIXTURES.flow, nodes: ["end", "B", "C", "D"] }, "mermaid"),
    ).toBeNull();
  });

  it("lists the same source, action and destination as text", () => {
    expect(renderDiagram(FIXTURES.sequence, "text")).toBe(
      [
        "1. Webhook: starts a run → Review pipeline",
        "2. Review pipeline: asks for tickets → Ticket resolver",
        "3. Ticket resolver: returns author tickets → Review pipeline",
      ].join("\n"),
    );
    expect(diagramText(checked(FIXTURES.flow)).split("\n")).toHaveLength(3);
  });
});

describe("How it works in the briefing", () => {
  const output: PRDescriptionOutput = {
    summary: "The review now uses the author's original description.",
    beforeAfter: null,
    impacts: [],
    safety: null,
    risks: [],
    cleared: [],
    verification: [],
    breakingChanges: [],
    migrationNotes: null,
    diagram: FIXTURES.sequence,
  };
  const evidence = {
    get: (id: string) => (id === "H1" ? { kind: "hunk" as const, pointer: "a.ts:1" } : undefined),
  };
  const STAMP = { revision: "0123456789abcdef", headSha: "0123456789abcdef" };
  const fmt = (out: PRDescriptionOutput, options: Partial<FormatDescriptionOptions>) =>
    formatDescription(out, { stamp: STAMP, ...options });

  it("renders mermaid where the platform asks for it and text by default", () => {
    const mermaid = fmt(output, { evidence, diagramFormat: "mermaid" });
    expect(mermaid).toContain(
      "## How it works\n\n```mermaid\n" + GOLDEN.sequence + "\n```\n\nSources: `a.ts:1`",
    );
    const text = fmt(output, { evidence });
    expect(text).toContain(
      "## How it works\n\n1. Webhook: starts a run → Review pipeline\n" +
        "2. Review pipeline: asks for tickets → Ticket resolver\n" +
        "3. Ticket resolver: returns author tickets → Review pipeline\n\nSources: `a.ts:1`",
    );
    expect(text).not.toContain("```");
  });

  it("lists each validated source once, outside the fence, code before anything else", () => {
    const sources: Record<string, { kind: "hunk" | "lookup" | "ticket"; pointer: string }> = {
      H1: { kind: "hunk", pointer: "a.ts:1" },
      H2: { kind: "hunk", pointer: "b.ts:2" },
      R1: { kind: "lookup", pointer: "c.ts:3" },
      T1: { kind: "ticket", pointer: "PROJ-1" },
    };
    const lookup = { get: (id: string) => sources[id] };
    const diagram = {
      ...FIXTURES.sequence,
      edges: [
        { ...FIXTURES.sequence.edges[0], evidence: ["R1", "H1"] },
        { ...FIXTURES.sequence.edges[1], evidence: ["H2", "H1", "H9"] },
        { ...FIXTURES.sequence.edges[2], evidence: ["T1", "H2"] },
      ],
    };
    const body = renderDiagram(diagram, "mermaid", lookup);
    expect(body).toBe(
      "```mermaid\n" + GOLDEN.sequence + "\n```\n\nSources: `a.ts:1`, `b.ts:2`, lookup `c.ts:3`",
    );
  });

  it.each(["mermaid", "text"] as const)(
    "shows a source for every edge before any extra citation (%s)",
    (format) => {
      const ids = ["H1", "H2", "H3", "H4", "H5", "H6", "H7"];
      const lookup = {
        get: (id: string) =>
          ids.includes(id)
            ? { kind: "hunk" as const, pointer: `${id.toLowerCase()}.ts:1` }
            : undefined,
      };
      const diagram = graph(
        "flow",
        ["A", "B", "C", "D", "E", "F", "G"],
        Array.from({ length: 6 }, (_, i): [number, number, string] => [i, i + 1, `step ${i}`]),
      );
      // the first edge also cites H7; with six edges every one keeps its own source visible,
      // so the extra citation is what gives way
      diagram.edges.forEach((e, i) => (e.evidence = i === 0 ? ["H1", "H7"] : [`H${i + 1}`]));
      const body = renderDiagram(diagram, format, lookup) ?? "";
      const sources = body.slice(body.indexOf("Sources: "));
      for (const e of diagram.edges) {
        expect(e.evidence.some((id) => sources.includes(`\`${id.toLowerCase()}.ts:1\``))).toBe(
          true,
        );
      }
      expect(sources).toBe(
        "Sources: " + ["h1", "h2", "h3", "h4", "h5", "h6"].map((h) => `\`${h}.ts:1\``).join(", "),
      );
      if (format === "mermaid")
        expect(body.indexOf("Sources: ")).toBeGreaterThan(body.lastIndexOf("```"));
    },
  );

  it("rejects a diagram whose labels claim a check ran", () => {
    expect(checkDiagram({ ...FIXTURES.flow, nodes: ["Tests passed", "B", "C", "D"] })).toEqual({
      ok: false,
      reason: "run claim",
    });
    const edge = structuredClone(FIXTURES.flow);
    edge.edges[0].label = "build failed";
    expect(checkDiagram(edge)).toEqual({ ok: false, reason: "run claim" });
  });

  it("keeps the summary when the diagram is rejected", () => {
    const result = fmt(
      { ...output, diagram: { ...FIXTURES.sequence, nodes: ["A", "B"] } },
      { evidence, diagramFormat: "mermaid" },
    );
    expect(result).toBe(
      stampDescription(STAMP, false, "The review now uses the author's original description."),
    );
  });

  it("shows no diagram whose edges only a ticket backs", () => {
    const ticketOnly = { get: () => ({ kind: "ticket" as const, pointer: "PROJ-1" }) };
    const result = fmt(output, {
      evidence: ticketOnly,
      diagramFormat: "mermaid",
    });
    expect(result).not.toContain("How it works");
  });
});

// a real mermaid v11 parser, loaded only when MERMAID_ENTRY names its absolute ESM entry
const MERMAID_ENTRY = process.env.MERMAID_ENTRY;
if (MERMAID_ENTRY) {
  describe("mermaid grammar", () => {
    it("parses all diagram kinds", async () => {
      const mod = (await import(MERMAID_ENTRY)) as {
        parse?: (text: string) => Promise<unknown>;
        default?: { parse: (text: string) => Promise<unknown> };
      };
      const parse = mod.parse ?? mod.default?.parse;
      expect(typeof parse).toBe("function");
      const outputs = KINDS.map((kind) => compileMermaid(checked(FIXTURES[kind])));
      expect(outputs).toEqual(KINDS.map((kind) => GOLDEN[kind]));
      for (const text of outputs) {
        await expect(parse?.(text)).resolves.toBeTruthy();
      }
    }, 60_000);
  });
}
