import { createHash } from "node:crypto";

/** bumped whenever the header syntax or the hashed fields change, so old headers stay protected */
export const DESCRIPTION_HEADER_VERSION = 2;

/** every marker the bot has ever written starts with this */
const MARKER_PREFIX = "<!-- rusty-bot-description";

// a commit sha, or a decimal platform revision such as an azure devops iteration id
const REVISION = "[0-9a-f]{1,64}";
const HEAD_SHA = "[0-9a-f]{7,64}";
const DIGEST = "[0-9a-f]{64}";
const HEADER = new RegExp(
  `^<!-- rusty-bot-description:v${DESCRIPTION_HEADER_VERSION} rev=(${REVISION}) head=(${HEAD_SHA}) partial=([01]) hash=(${DIGEST}) -->\\n`,
);
const REVISION_FIELD = new RegExp(`^${REVISION}$`);
const HEAD_FIELD = new RegExp(`^${HEAD_SHA}$`);

const PLACEHOLDER_PATTERNS = [
  /^\s*$/,
  /^(todo|wip|fixme|tbd|placeholder|fill\s*(this\s*)?in)\s*\.?$/i,
  /^(no\s+description|update|fix|changes?)\s*\.?$/i,
];

/** what the header records about the revision a body was written for */
export interface DescriptionStamp {
  /** the platform revision: the head sha, or an azure devops iteration id */
  revision: string;
  headSha: string;
}

export type ProtectedReason =
  /** no bot marker at the start: a person wrote it */
  | "human"
  /** a pre-v2 marker, which carries no checksum; cleared by hand to opt back in */
  | "legacy"
  /** a v2-looking header that does not parse, or more than one marker */
  | "malformed"
  /** a valid header whose body no longer matches its checksum */
  | "edited";

export type DescriptionOwnership =
  | { kind: "empty"; raw: string }
  | { kind: "placeholder"; raw: string }
  | {
      kind: "unchanged-generated";
      raw: string;
      stamp: DescriptionStamp;
      /** true when the body was written from a partial view or had sections left out */
      partial: boolean;
      /** the briefing below the header, line endings normalized */
      body: string;
    }
  | {
      kind: "protected";
      raw: string;
      reason: ProtectedReason;
      /** starts with a bot marker, so its text may be generated and is not author intent */
      marked: boolean;
    };

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** a checksum that detects edits; it says nothing about who wrote the text */
export function descriptionDigest(stamp: DescriptionStamp, partial: boolean, body: string): string {
  const input = JSON.stringify([
    DESCRIPTION_HEADER_VERSION,
    stamp.revision,
    stamp.headSha,
    partial ? 1 : 0,
    body,
  ]);
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** true when both fields fit the header syntax, so a body stamped with them can be recognized */
export function isStampable(stamp: { revision?: string | null; headSha?: string | null }): boolean {
  return (
    typeof stamp.revision === "string" &&
    typeof stamp.headSha === "string" &&
    REVISION_FIELD.test(stamp.revision) &&
    HEAD_FIELD.test(stamp.headSha)
  );
}

/** the header line, without its trailing line feed */
export function renderDescriptionHeader(
  stamp: DescriptionStamp,
  partial: boolean,
  body: string,
): string {
  if (!isStampable(stamp)) throw new Error("description stamp fields are not in header syntax");
  const digest = descriptionDigest(stamp, partial, body);
  return (
    `<!-- rusty-bot-description:v${DESCRIPTION_HEADER_VERSION} rev=${stamp.revision} ` +
    `head=${stamp.headSha} partial=${partial ? 1 : 0} hash=${digest} -->`
  );
}

/** the header's length for these fields, which does not depend on the body or the partial flag */
export function descriptionHeaderLength(stamp: DescriptionStamp): number {
  return renderDescriptionHeader(stamp, false, "").length;
}

/** the full description: one header line, then the body exactly as hashed */
export function stampDescription(stamp: DescriptionStamp, partial: boolean, body: string): string {
  return `${renderDescriptionHeader(stamp, partial, body)}\n${body}`;
}

/**
 * who owns the current description. only an empty body, a short placeholder or an untouched
 * v2 body whose checksum still matches may be replaced; anything else is protected
 */
export function classifyDescription(raw: string): DescriptionOwnership {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: "empty", raw };
  const marked = trimmed.startsWith(MARKER_PREFIX);
  if (!marked) {
    if (trimmed.length < 20 && PLACEHOLDER_PATTERNS.some((p) => p.test(trimmed))) {
      return { kind: "placeholder", raw };
    }
    return { kind: "protected", raw, reason: "human", marked: false };
  }

  // only line endings are normalized; any other whitespace change is an edit
  const text = normalizeNewlines(raw);
  const match = HEADER.exec(text);
  if (!match) {
    const legacy = trimmed.startsWith("<!-- rusty-bot-description -->");
    return { kind: "protected", raw, reason: legacy ? "legacy" : "malformed", marked: true };
  }
  const [header, revision, headSha, partialFlag, digest] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const body = text.slice(header.length);
  if (body.includes(MARKER_PREFIX)) {
    return { kind: "protected", raw, reason: "malformed", marked: true };
  }
  const stamp = { revision, headSha };
  const partial = partialFlag === "1";
  if (descriptionDigest(stamp, partial, body) !== digest) {
    return { kind: "protected", raw, reason: "edited", marked: true };
  }
  return { kind: "unchanged-generated", raw, stamp, partial, body };
}

/** whether this run may replace the description at all */
export function isReplaceable(ownership: DescriptionOwnership): boolean {
  return ownership.kind !== "protected";
}

/**
 * the description as author intent for review prompts and ticket extraction: generated text and
 * anything that starts with a bot marker are left out, a plain human body is kept as it is
 */
export function authorIntentText(ownership: DescriptionOwnership): string {
  if (ownership.kind === "unchanged-generated") return "";
  if (ownership.kind === "protected" && ownership.marked) return "";
  return ownership.raw;
}
