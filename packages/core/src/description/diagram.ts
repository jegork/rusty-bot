import { claimsCheckOutcome, sourcePointers, type EvidenceLookup } from "./briefing.js";
import type { DescriptionDiagram } from "./schema.js";

/** how a platform shows the How it works graph: mermaid where it renders, readable text elsewhere */
export type DiagramFormat = "text" | "mermaid";

export const MIN_DIAGRAM_NODES = 3;
export const MAX_DIAGRAM_NODES = 8;
export const MIN_DIAGRAM_EDGES = 2;
export const MAX_DIAGRAM_EDGES = 10;
export const MAX_DIAGRAM_LABEL = 48;

const LABEL = /^[A-Za-z0-9 ]+$/;

// words mermaid reads as syntax in at least one of the four diagram types; a label never needs them
const CONTROL_WORDS = new Set(
  [
    "end",
    "graph",
    "flowchart",
    "subgraph",
    "direction",
    "click",
    "call",
    "href",
    "style",
    "classdef",
    "class",
    "linkstyle",
    "callback",
    "participant",
    "actor",
    "note",
    "loop",
    "alt",
    "else",
    "opt",
    "par",
    "and",
    "rect",
    "critical",
    "break",
    "activate",
    "deactivate",
    "autonumber",
    "title",
    "acctitle",
    "accdescr",
    "box",
    "create",
    "destroy",
    "link",
    "links",
    "state",
    "fork",
    "join",
    "choice",
    "concurrent",
    "sequencediagram",
    "statediagram",
    "init",
    "http",
    "https",
    "www",
  ].map((w) => w.toLowerCase()),
);

export interface CheckedDiagram {
  kind: DescriptionDiagram["kind"];
  nodes: string[];
  edges: { from: number; to: number; label: string; evidence: string[] }[];
}

export type DiagramCheck = { ok: true; diagram: CheckedDiagram } | { ok: false; reason: string };

function cleanLabel(raw: string): string | null {
  if (/[\r\n]/.test(raw)) return null;
  const label = raw.trim().replace(/ +/g, " ");
  if (label.length < 1 || label.length > MAX_DIAGRAM_LABEL || !LABEL.test(label)) return null;
  if (label.split(" ").some((w) => CONTROL_WORDS.has(w.toLowerCase()))) return null;
  return label;
}

function isConnected(nodes: number, edges: { from: number; to: number }[]): boolean {
  const adjacent = Array.from({ length: nodes }, () => [] as number[]);
  for (const e of edges) {
    adjacent[e.from].push(e.to);
    adjacent[e.to].push(e.from);
  }
  const seen = new Set([0]);
  const queue = [0];
  while (queue.length > 0) {
    for (const n of adjacent[queue.pop() ?? 0]) {
      if (!seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  return seen.size === nodes;
}

function hasCycle(nodes: number, edges: { from: number; to: number }[]): boolean {
  const out = Array.from({ length: nodes }, () => [] as number[]);
  for (const e of edges) out[e.from].push(e.to);
  const state = new Array<0 | 1 | 2>(nodes).fill(0);
  const visit = (n: number): boolean => {
    state[n] = 1;
    for (const m of out[n]) {
      if (state[m] === 1 || (state[m] === 0 && visit(m))) return true;
    }
    state[n] = 2;
    return false;
  };
  return Array.from({ length: nodes }, (_, n) => n).some((n) => state[n] === 0 && visit(n));
}

/**
 * accepts only one small connected graph of plain labels: 3 to 8 distinct nodes, 2 to 10 distinct
 * edges between valid indexes, each backed by evidence. a lifecycle may loop back on itself and any
 * graph but a dependency graph may cycle; anything else is rejected whole rather than repaired
 */
export function checkDiagram(
  diagram: DescriptionDiagram,
  supported: (ids: string[]) => boolean = (ids) => ids.length > 0,
): DiagramCheck {
  const nodes: string[] = [];
  for (const raw of diagram.nodes) {
    const label = cleanLabel(raw);
    if (label === null) return { ok: false, reason: "invalid node label" };
    if (claimsCheckOutcome(label)) return { ok: false, reason: "run claim" };
    nodes.push(label);
  }
  if (new Set(nodes.map((n) => n.toLowerCase())).size !== nodes.length) {
    return { ok: false, reason: "duplicate node" };
  }
  if (nodes.length < MIN_DIAGRAM_NODES || nodes.length > MAX_DIAGRAM_NODES) {
    return { ok: false, reason: "node count" };
  }

  const edges: CheckedDiagram["edges"] = [];
  const seen = new Set<string>();
  for (const e of diagram.edges) {
    const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < nodes.length;
    if (!inRange(e.from) || !inRange(e.to)) return { ok: false, reason: "dangling index" };
    if (e.from === e.to && diagram.kind !== "state") return { ok: false, reason: "self loop" };
    const label = cleanLabel(e.label);
    if (label === null) return { ok: false, reason: "invalid edge label" };
    if (claimsCheckOutcome(label)) return { ok: false, reason: "run claim" };
    if (!supported(e.evidence)) continue;
    // a repeated connection says nothing new, except in a sequence where order is the content
    const key = `${e.from}>${e.to}>${label.toLowerCase()}`;
    if (diagram.kind !== "sequence" && seen.has(key)) continue;
    seen.add(key);
    edges.push({ from: e.from, to: e.to, label, evidence: e.evidence });
  }
  if (edges.length < MIN_DIAGRAM_EDGES || edges.length > MAX_DIAGRAM_EDGES) {
    return { ok: false, reason: "edge count" };
  }
  if (!isConnected(nodes.length, edges)) return { ok: false, reason: "disconnected" };
  if (diagram.kind === "dependency" && hasCycle(nodes.length, edges)) {
    return { ok: false, reason: "dependency cycle" };
  }
  return { ok: true, diagram: { kind: diagram.kind, nodes, edges } };
}

const id = (i: number) => `N${i}`;

/** fixed syntax per kind; ids are generated and every label was checked to be plain words */
export function compileMermaid(d: CheckedDiagram): string {
  const lines: string[] = [];
  switch (d.kind) {
    case "sequence":
      lines.push("sequenceDiagram");
      d.nodes.forEach((n, i) => lines.push(`    participant ${id(i)} as ${n}`));
      for (const e of d.edges) lines.push(`    ${id(e.from)}->>${id(e.to)}: ${e.label}`);
      break;
    case "state":
      lines.push("stateDiagram-v2");
      d.nodes.forEach((n, i) => lines.push(`    state "${n}" as ${id(i)}`));
      for (const e of d.edges) lines.push(`    ${id(e.from)} --> ${id(e.to)}: ${e.label}`);
      break;
    case "flow":
    case "dependency":
      lines.push(d.kind === "flow" ? "flowchart TD" : "flowchart LR");
      d.nodes.forEach((n, i) => lines.push(`    ${id(i)}["${n}"]`));
      for (const e of d.edges) lines.push(`    ${id(e.from)} -->|${e.label}| ${id(e.to)}`);
      break;
  }
  return lines.join("\n");
}

/** the same connections as a numbered list, for platforms that do not render mermaid */
export function diagramText(d: CheckedDiagram): string {
  return d.edges
    .map((e, i) => `${i + 1}. ${d.nodes[e.from]}: ${e.label} → ${d.nodes[e.to]}`)
    .join("\n");
}

const MAX_DIAGRAM_SOURCES = 5;

/**
 * the How it works body, or null when the graph is missing or not worth showing. with this run's
 * evidence an edge needs code behind it, and the code it cites is listed once after the graph
 */
export function renderDiagram(
  diagram: DescriptionDiagram | null,
  format: DiagramFormat,
  evidence?: EvidenceLookup,
): string | null {
  if (!diagram) return null;
  const supported = evidence
    ? (ids: string[]) => sourcePointers(evidence, ids, { withTickets: false }).length > 0
    : undefined;
  const checked = checkDiagram(diagram, supported);
  if (!checked.ok) return null;
  const body =
    format === "mermaid"
      ? "```mermaid\n" + compileMermaid(checked.diagram) + "\n```"
      : diagramText(checked.diagram);
  if (!evidence) return body;
  // every edge first gets its own best source, so none is left without a visible one; further
  // citations fill up to the cap only after that
  const sources: string[] = [];
  const add = (pointer: string | undefined) => {
    if (pointer !== undefined && !sources.includes(pointer)) sources.push(pointer);
  };
  for (const e of checked.diagram.edges) {
    add(sourcePointers(evidence, e.evidence, { max: 1, withTickets: false })[0]);
  }
  for (const pointer of sourcePointers(
    evidence,
    checked.diagram.edges.flatMap((e) => e.evidence),
    { max: MAX_DIAGRAM_EDGES, withTickets: false },
  )) {
    if (sources.length >= Math.max(MAX_DIAGRAM_SOURCES, checked.diagram.edges.length)) break;
    add(pointer);
  }
  return sources.length > 0 ? `${body}\n\nSources: ${sources.join(", ")}` : body;
}
