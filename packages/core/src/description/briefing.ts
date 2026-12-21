import type { PRDescriptionOutput } from "./schema.js";
import type { EvidenceSource } from "./investigate.js";

export const MAX_BRIEFING_ITEMS = 3;
const MAX_SUMMARY_CHARS = 600;
const MAX_FIELD_CHARS = 300;
const MAX_POINTERS = 3;
const MAX_POINTER_CHARS = 120;

export interface EvidenceLookup {
  get(id: string): EvidenceSource | undefined;
}

const NO_EVIDENCE: EvidenceLookup = { get: () => undefined };

/** changed text files the writer may see, and those it never saw whole, lookups included */
export interface TextCoverage {
  files: number;
  /** seen only in part */
  clipped: number;
  /** not seen at all */
  omitted: number;
}

/** what a reader is told the writer missed; structurally a subset of the run's coverage */
export interface BriefingCoverage {
  /** files withheld on purpose and binaries are not in it: neither is a gap a reader can act on */
  text: TextCoverage;
  ticketsOmitted: number;
  /** tickets shown only in part, their criteria cut short */
  ticketsClipped: number;
  /** the diff read is known to leave changes out, such as deletions or a cut-off listing */
  readIncomplete?: boolean;
}

export type BriefingSection =
  | "summary"
  | "before-after"
  | "how-it-works"
  | "blast-radius"
  | "what-must-hold"
  | "risks"
  | "cleared"
  | "breaking-changes"
  | "migration-notes"
  | "how-to-verify"
  | "coverage"
  /** a note naming the sections left out to fit the platform's length limit */
  | "omitted";

/** one self-contained piece of markdown; a caller over a platform limit can drop whole blocks */
export interface BriefingBlock {
  section: BriefingSection;
  markdown: string;
}

export interface BriefingDrops {
  impacts: number;
  risks: number;
  cleared: number;
  verification: number;
  diagramEdges: number;
  safetyDowngraded: boolean;
  runClaims: number;
}

const CHECK_NOUN =
  "(?:(?:unit|integration|e2e|end-to-end)\\s+)?(?:tests?|specs?|suites?|ci|builds?|checks?|lint(?:ing|er)?|pipelines?|typechecks?|test\\s+runs?)";
const STATE = "(?:run|green|red|broken|passing|failing|successful|clean)";
// a past outcome reports a run that happened; a present one can describe how a check behaves
const PAST_OUTCOME = `(?:passed|failed|succeeded|ran|broke|(?:was|were|been|went|turned)\\s+${STATE})`;
const PRESENT_OUTCOME = `(?:pass(?:es)?|fail(?:s)?|succeed(?:s)?|breaks?|(?:is|are|be|stays?|remains?)\\s+${STATE})`;
// a verb followed by an object ("passes flags to vite") describes behavior, not a result
const AFTER_WORDS =
  "locally|now|again|successfully|cleanly|fine|everywhere|reliably|consistently|in|on|with|under|after|for|because|due|without|against|and|but|so|as|here|there|today|too|also|anymore|yet";
const afterOutcome = (extra: string) =>
  `(?=\\s*$|\\s*[.,;:!?)\\]]|\\s+(?:${AFTER_WORDS}${extra})\\b)`;
// up to four words between subject and verb, none of them a modal that makes it hypothetical. a
// past result keeps short relative clauses and coordination ("tests that cover x passed"); a present
// verb must not follow a word that starts another clause, so "passes when no rule is broken" stays
// behavior
const PAST_GAP = "(?:\\s+(?!(?:should|could|would|might|may|must|can|will|to)\\b)[\\w'-]+){0,4}?";
const PRESENT_GAP =
  "(?:\\s+(?!(?:should|could|would|might|may|must|can|will|to|when|if|whether|because|that|which|while|unless|and|but|so|where|until|once|since)\\b)[\\w'-]+){0,4}?";
// "passed when run locally" reports a run; "fails when the schema is missing" describes behavior
const OUTCOME_CLAIM = new RegExp(
  `\\b${CHECK_NOUN}\\b(?:${PAST_GAP}\\s+${PAST_OUTCOME}${afterOutcome("|when")}|${PRESENT_GAP}\\s+${PRESENT_OUTCOME}${afterOutcome("")})`,
  "gi",
);
const RESULT_ADJECTIVE = new RegExp(
  `\\b(?:passing|failing|green|successful|broken)\\s+${CHECK_NOUN}\\b`,
  "i",
);
// "check passed" and "test passed" open with a noun, not an imperative, so a result word right
// after the verb disqualifies the instruction reading
const INSTRUCTION =
  /^\s*(?:please\s+)?(?:verify|confirm|check|ensure|make sure|run|rerun|re-run|see|try|watch|look|test|wait)\b(?!\s+(?:pass|passes|passed|fail|fails|failed|succeed|succeeds|succeeded|ran|broke|is|are|was|were|has|have)\b)/i;
// "ran pnpm test", "I ran the tests", "we have run the suite": a report that something was run
const RAN_REPORT = new RegExp(
  `(?:^\\s*|\\b(?:i|we|i've|we've|they|ci|the bot)\\s+)(?:ran|re-?ran|executed|(?:have|has|had)\\s+run)\\b(?:\\s+[\\w@./'-]+){0,3}?\\s+${CHECK_NOUN}\\b`,
  "gi",
);
// only an indirect question or condition right before the subject ("records whether CI ran the
// tests") keeps a run report from being one; a temporal preface ("before the refactor") does not
const INDIRECT_RUN = /\b(?:whether|if)\s+$/i;
const HYPOTHETICAL =
  /\b(?:if|when|whenever|unless|until|once|whether|before)\s+(?:[\w'-]+\s+){0,3}$/i;

// a new sentence starts after end punctuation and whitespace, before a capital, digit or quote;
// "e.g. tests" or "U.S. dates" stay one sentence
function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(`[])/);
}

function sentenceClaims(sentence: string): boolean {
  if (INSTRUCTION.test(sentence)) return false;
  if (RESULT_ADJECTIVE.test(sentence)) return true;
  return (
    someCandidate(sentence, RAN_REPORT, INDIRECT_RUN) ||
    someCandidate(sentence, OUTCOME_CLAIM, HYPOTHETICAL)
  );
}

// each match is judged by its own preface, so an exempt candidate does not hide a later report
function someCandidate(sentence: string, pattern: RegExp, exempt: RegExp): boolean {
  pattern.lastIndex = 0;
  for (let match = pattern.exec(sentence); match !== null; match = pattern.exec(sentence)) {
    if (!exempt.test(sentence.slice(0, match.index))) return true;
    // restart one character on so a candidate overlapping the exempt one is still found
    pattern.lastIndex = match.index + 1;
  }
  return false;
}

/**
 * true when the text states how a test, build or check came out. nothing is executed while
 * writing, so such a statement is unsupported by construction. instructions ("verify that the
 * build passes"), conditions ("if tests fail") and behavior ("the build now passes flags to vite")
 * are not claims. this is a word-pattern heuristic, not proof: it can miss unusual phrasing and
 * may drop a sentence that only reads like a result
 */
export function claimsCheckOutcome(text: string): boolean {
  return splitSentences(text).some(sentenceClaims);
}

function withoutRunClaims(text: string): { text: string; removed: number } {
  const sentences = splitSentences(text);
  const kept = sentences.filter((s) => !sentenceClaims(s));
  // untouched text keeps its exact spacing and punctuation
  if (kept.length === sentences.length) return { text, removed: 0 };
  return { text: kept.join(" ").trim(), removed: sentences.length - kept.length };
}

function supports(evidence: EvidenceLookup, ids: string[], allowTickets: boolean): string[] {
  return ids.filter((id) => {
    const source = evidence.get(id);
    return source !== undefined && (allowTickets || source.kind !== "ticket");
  });
}

function isImplementation(evidence: EvidenceLookup, ids: string[]): boolean {
  return supports(evidence, ids, false).length > 0;
}

/**
 * holds a parsed answer to the evidence this run supplied: unsupported impacts, cleared concerns
 * and diagram edges are dropped, an observed assumption without code behind it becomes unproven,
 * a risk needs at least one real source, a ticket never proves an implementation, nothing may
 * claim a check ran, and the lists are cut to their limits
 */
export function validateBriefing(
  output: PRDescriptionOutput,
  evidence: EvidenceLookup,
): { briefing: PRDescriptionOutput; drops: BriefingDrops } {
  let runClaims = 0;
  const noRunClaim = (...texts: string[]) => {
    const ok = !texts.some(claimsCheckOutcome);
    if (!ok) runClaims++;
    return ok;
  };

  const summary = withoutRunClaims(output.summary);
  runClaims += summary.removed;

  const beforeAfter =
    output.beforeAfter && noRunClaim(output.beforeAfter.before, output.beforeAfter.after)
      ? output.beforeAfter
      : null;

  const impacts = output.impacts
    .filter((i) => isImplementation(evidence, i.evidence) && noRunClaim(i.area, i.effect))
    .map((i) => ({ ...i, evidence: supports(evidence, i.evidence, false) }));

  let safety = output.safety;
  let safetyDowngraded = false;
  if (safety && !noRunClaim(safety.condition)) safety = null;
  if (safety) {
    const proof = supports(evidence, safety.evidence, false);
    if (safety.confidence === "observed" && proof.length === 0) safetyDowngraded = true;
    safety = {
      ...safety,
      evidence: supports(evidence, safety.evidence, true),
      confidence: proof.length > 0 ? safety.confidence : "unproven",
    };
  }

  const risks = output.risks
    .filter(
      (r) =>
        supports(evidence, r.evidence, true).length > 0 &&
        noRunClaim(r.scenario, r.consequence, r.check),
    )
    .map((r) => ({ ...r, evidence: supports(evidence, r.evidence, true) }));

  const cleared = output.cleared
    .filter((c) => isImplementation(evidence, c.evidence) && noRunClaim(c.concern, c.reason))
    .map((c) => ({ ...c, evidence: supports(evidence, c.evidence, false) }));

  const verification = output.verification.filter((v) => v.trim() !== "" && noRunClaim(v));
  const breakingChanges = output.breakingChanges.filter((b) => b.trim() !== "" && noRunClaim(b));
  const migrationNotes =
    output.migrationNotes && noRunClaim(output.migrationNotes) ? output.migrationNotes : null;

  let diagram = output.diagram;
  let diagramEdges = 0;
  // one unsafe label makes the whole picture unsafe, so the diagram goes rather than the label
  if (diagram && !noRunClaim(...diagram.nodes, ...diagram.edges.map((e) => e.label))) {
    diagram = null;
  }
  if (diagram) {
    const edges = diagram.edges.filter((e) => isImplementation(evidence, e.evidence));
    diagramEdges = diagram.edges.length - edges.length;
    diagram = {
      ...diagram,
      edges: edges.map((e) => ({ ...e, evidence: supports(evidence, e.evidence, false) })),
    };
  }

  const briefing: PRDescriptionOutput = {
    summary: summary.text,
    beforeAfter,
    impacts: impacts.slice(0, MAX_BRIEFING_ITEMS),
    safety,
    risks: risks.slice(0, MAX_BRIEFING_ITEMS),
    cleared: cleared.slice(0, MAX_BRIEFING_ITEMS),
    verification: verification.slice(0, MAX_BRIEFING_ITEMS),
    breakingChanges,
    migrationNotes,
    diagram,
  };
  return {
    briefing,
    drops: {
      impacts: output.impacts.length - impacts.length,
      risks: output.risks.length - risks.length,
      cleared: output.cleared.length - cleared.length,
      verification: output.verification.length - verification.length,
      diagramEdges,
      safetyDowngraded,
      runClaims,
    },
  };
}

// control characters and bidi overrides could hide text or break the line a field sits on
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g;

// spans that markdown would turn into a link, a mention, an issue reference or a closing directive;
// each is shown inert inside a code span. a code span the writer wrote is kept as one
const INERT_SPANS = new RegExp(
  [
    "`[^`]{1,80}`",
    "\\bhttps?:\\/\\/[^\\s<>`]+",
    "\\bwww\\.[^\\s<>`]+",
    "(?<![\\w@/.])@[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\\/[A-Za-z0-9_.-]+)?",
    "(?:\\b[\\w.-]+\\/[\\w.-]+)?#\\d+\\b",
    "\\b[A-Z][A-Z0-9]{0,9}[#-]\\d+\\b",
    "(?<![\\w!])!\\d+\\b",
  ].join("|"),
  "g",
);

function escapeMarkdown(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]|~]/g, "\\$&");
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  // never leave half of a surrogate pair behind
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : cut) + "…";
}

/**
 * generated prose in a code span: shown as written, so a run that keeps the prose word for word
 * renders the same bytes again. only a comment opener, which would read as a second marker in
 * the stored body, is broken, and its stable stand-in never matches again. the spans plainText
 * picks out hold no backtick
 */
function proseSpan(text: string): string {
  return "`" + text.replace(/<!--/g, "<\\!--") + "`";
}

/**
 * an evidence pointer: a code span keeps its text literal in the stored body, where a backtick would end it and a
 * comment opener such as the bot's own marker would read as a second marker. markdown has no
 * escapes inside a code span, so these get a visible one that stays reversible: the backslash
 * escapes itself, a backtick becomes \' and an opener <\!--, so two different sources never show
 * the same text
 */
function codeSpan(text: string): string {
  const escaped = text.replace(/\\/g, "\\\\").replace(/`/g, "\\'").replace(/<!--/g, "<\\!--");
  return "`" + escaped + "`";
}

/**
 * model text as one line of inert markdown: no html, links, images, mentions, issue references
 * or closing directives, and nothing that can start a heading, list or the bot's own markup
 */
export function plainText(raw: string, max = MAX_FIELD_CHARS): string {
  const text = clip(raw.replace(UNSAFE_CHARS, " ").replace(/\s+/g, " ").trim(), max);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(INERT_SPANS)) {
    out += escapeMarkdown(text.slice(last, match.index));
    const span = match[0];
    out += span.startsWith("`") ? proseSpan(span.slice(1, -1)) : proseSpan(span);
    last = match.index + span.length;
  }
  out += escapeMarkdown(text.slice(last));
  // a leading marker would turn the line into a heading, list or rule
  return out.replace(/^([#+\-=])/, "\\$1").replace(/^(\d+)([.)])/, "$1\\$2");
}

function pointerText(source: EvidenceSource): string {
  const pointer = codeSpan(
    clip(source.pointer.replace(UNSAFE_CHARS, " ").trim(), MAX_POINTER_CHARS),
  );
  switch (source.kind) {
    case "hunk":
      return pointer;
    case "test-hunk":
      return `changed test ${pointer}`;
    case "ticket":
      return `ticket ${pointer}`;
    case "lookup":
      return `lookup ${pointer}`;
  }
}

const SOURCE_ORDER: Record<EvidenceSource["kind"], number> = {
  hunk: 0,
  "test-hunk": 1,
  lookup: 2,
  ticket: 3,
};

/** at most `max` distinct pointers, code first, so a ticket never hides the code behind a claim */
export function sourcePointers(
  evidence: EvidenceLookup,
  ids: string[],
  options: { max?: number; withTickets?: boolean } = {},
): string[] {
  const max = options.max ?? MAX_POINTERS;
  const sources = ids
    .map((id) => evidence.get(id))
    .filter((s): s is EvidenceSource => s !== undefined)
    .filter((s) => options.withTickets !== false || s.kind !== "ticket")
    .sort((a, b) => SOURCE_ORDER[a.kind] - SOURCE_ORDER[b.kind]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    const text = pointerText(source);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length === max) break;
  }
  return out;
}

function pointers(evidence: EvidenceLookup, ids: string[]): string[] {
  return sourcePointers(evidence, ids);
}

function cite(list: string[]): string {
  return list.length > 0 ? ` (${list.join(", ")})` : "";
}

function section(heading: string, body: string): string {
  return `## ${heading}\n\n${body}`;
}

function coverageCaveat(coverage: BriefingCoverage | undefined): string | null {
  if (!coverage) return null;
  const { files, clipped, omitted } = coverage.text;
  const parts: string[] = [];
  const ofFiles = (n: number) =>
    `${n} of ${files} changed text ${files === 1 ? "file" : "files"} ${n === 1 ? "was" : "were"}`;
  if (clipped > 0) parts.push(`${ofFiles(clipped)} read only in part`);
  if (omitted > 0) parts.push(`${ofFiles(omitted)} not read`);
  if (coverage.ticketsOmitted > 0) {
    parts.push(
      `${coverage.ticketsOmitted} linked ${coverage.ticketsOmitted === 1 ? "ticket was" : "tickets were"} not shown`,
    );
  }
  if (coverage.ticketsClipped > 0) {
    parts.push(
      `${coverage.ticketsClipped} linked ${coverage.ticketsClipped === 1 ? "ticket was" : "tickets were"} cut short`,
    );
  }
  if (coverage.readIncomplete === true) {
    parts.push("the diff available to the writer did not show every change");
  }
  if (parts.length === 0) return null;
  const list =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
  return `_This description was written from incomplete input: ${list}. It may miss details from them._`;
}

export interface RenderBriefingOptions {
  evidence?: EvidenceLookup;
  coverage?: BriefingCoverage;
  /** the rendered How it works body, or null when there is no diagram worth showing */
  howItWorks?: string | null;
}

/** the briefing as ordered blocks, each present only when it has something to say */
export function renderBriefingBlocks(
  output: PRDescriptionOutput,
  options: RenderBriefingOptions = {},
): BriefingBlock[] {
  const evidence = options.evidence ?? NO_EVIDENCE;
  const blocks: BriefingBlock[] = [];
  const add = (s: BriefingSection, markdown: string | null) => {
    if (markdown) blocks.push({ section: s, markdown });
  };

  const summary = plainText(output.summary, MAX_SUMMARY_CHARS);
  add("summary", summary || null);

  const ba = output.beforeAfter;
  const before = ba ? plainText(ba.before) : "";
  const after = ba ? plainText(ba.after) : "";
  add(
    "before-after",
    before && after
      ? section("Before and after", `**Before:** ${before}\n\n**After:** ${after}`)
      : null,
  );

  add("how-it-works", options.howItWorks ? section("How it works", options.howItWorks) : null);

  const impacts = output.impacts
    .slice(0, MAX_BRIEFING_ITEMS)
    .map((i) => ({ area: plainText(i.area), effect: plainText(i.effect), ids: i.evidence }))
    .filter((i) => i.area && i.effect)
    .map((i) => `- **${i.area}:** ${i.effect}${cite(pointers(evidence, i.ids))}`);
  add("blast-radius", impacts.length > 0 ? section("Blast radius", impacts.join("\n")) : null);

  const safety = output.safety;
  const condition = safety ? plainText(safety.condition) : "";
  if (safety && condition) {
    // an observed assumption is shown with the code that shows it, never with tickets alone
    const sources = sourcePointers(evidence, safety.evidence, { withTickets: false });
    const observed = safety.confidence === "observed" && sources.length > 0;
    add(
      "what-must-hold",
      section(
        "What must hold",
        observed
          ? `${condition} Observed in ${sources.join(", ")}.`
          : `${condition} _Unproven: nothing this run saw shows that it holds._`,
      ),
    );
  }

  // a risk is shown only with a source a reviewer can open
  const risks = output.risks
    .slice(0, MAX_BRIEFING_ITEMS)
    .map((r) => ({
      scenario: plainText(r.scenario),
      consequence: plainText(r.consequence),
      check: plainText(r.check),
      sources: pointers(evidence, r.evidence),
    }))
    .filter((r) => r.scenario && r.consequence && r.sources.length > 0)
    .map(
      (r) =>
        `- **${r.scenario}:** ${r.consequence}` +
        (r.check ? ` Check: ${r.check}` : "") +
        cite(r.sources),
    );
  add("risks", risks.length > 0 ? section("Risks", risks.join("\n")) : null);

  const cleared = output.cleared
    .slice(0, MAX_BRIEFING_ITEMS)
    .map((c) => ({ concern: plainText(c.concern), reason: plainText(c.reason), ids: c.evidence }))
    .filter((c) => c.concern && c.reason)
    .map((c) => `- **${c.concern}:** ${c.reason}${cite(pointers(evidence, c.ids))}`);
  add("cleared", cleared.length > 0 ? section("Cleared concerns", cleared.join("\n")) : null);

  const breaking = output.breakingChanges.map((b) => plainText(b)).filter(Boolean);
  add(
    "breaking-changes",
    breaking.length > 0
      ? section("Breaking changes", breaking.map((b) => `- ${b}`).join("\n"))
      : null,
  );

  const migration = output.migrationNotes
    ? plainText(output.migrationNotes, MAX_SUMMARY_CHARS)
    : "";
  add("migration-notes", migration ? section("Migration notes", migration) : null);

  const checks = output.verification
    .slice(0, MAX_BRIEFING_ITEMS)
    .map((v) => plainText(v))
    .filter(Boolean);
  add(
    "how-to-verify",
    checks.length > 0 ? section("How to verify", checks.map((c) => `- ${c}`).join("\n")) : null,
  );

  add("coverage", coverageCaveat(options.coverage));
  return blocks;
}

/** whole blocks a caller over the length limit drops, first to last */
export const DROP_ORDER: readonly BriefingSection[] = [
  "how-it-works",
  "cleared",
  "how-to-verify",
  "blast-radius",
  "before-after",
  "what-must-hold",
  "risks",
];

const SECTION_TITLES: Partial<Record<BriefingSection, string>> = {
  "how-it-works": "How it works",
  cleared: "Cleared concerns",
  "how-to-verify": "How to verify",
  "blast-radius": "Blast radius",
  "before-after": "Before and after",
  "what-must-hold": "What must hold",
  risks: "Risks",
};

const BLOCK_SEPARATOR = "\n\n";

function joinedLength(blocks: BriefingBlock[]): number {
  return blocks.reduce(
    (n, b, i) => n + b.markdown.length + (i > 0 ? BLOCK_SEPARATOR.length : 0),
    0,
  );
}

function omissionNote(dropped: BriefingSection[]): BriefingBlock {
  const names = dropped.map((s) => SECTION_TITLES[s] ?? s).join(", ");
  return {
    section: "omitted",
    markdown: `_Left out to fit the platform's length limit: ${names}._`,
  };
}

/**
 * the blocks that fit `room` characters once joined, dropping whole blocks in DROP_ORDER and
 * naming them in a closing note. nothing is ever cut inside a block, so no fence, table or
 * surrogate pair is split. null when the summary, breaking changes, migration notes, coverage
 * caveat and note together still do not fit
 */
export function fitBriefingBlocks(
  blocks: BriefingBlock[],
  room: number,
): { blocks: BriefingBlock[]; dropped: BriefingSection[] } | null {
  if (joinedLength(blocks) <= room) return { blocks, dropped: [] };
  let kept = blocks;
  const dropped: BriefingSection[] = [];
  for (const section of DROP_ORDER) {
    if (!kept.some((b) => b.section === section)) continue;
    kept = kept.filter((b) => b.section !== section);
    dropped.push(section);
    const withNote = [...kept, omissionNote(dropped)];
    if (joinedLength(withNote) <= room) return { blocks: withNote, dropped };
  }
  return null;
}
