import { describe, expect, it } from "vitest";
import {
  compareRiskLevels,
  DEFAULT_RISK_RULES,
  deriveRiskLevel,
  maxRiskLevel,
  mergeRiskAssessments,
  readRiskLabel,
  type RiskAnswers,
  type RiskRule,
} from "../agent/risk.js";
import type { ReviewResult, RiskAssessment } from "../types.js";

// the example policy from the README: loud, redeploy-undone changes stay medium
// even when they touch everyone
const REPO_RULES: RiskRule[] = [
  { level: "high", anyReason: ["authz", "tenant-scope"] },
  { level: "high", any: { detectability: "silent", reversibility: "repair" } },
  {
    level: "low",
    all: { scope: "one_user", detectability: "immediate", reversibility: "redeploy" },
  },
  { level: "medium" },
];

function answers(
  scope: RiskAnswers["scope"],
  detectability: RiskAnswers["detectability"],
  reversibility: RiskAnswers["reversibility"],
  reasons: string[] = [],
): RiskAnswers {
  return { scope, detectability, reversibility, reasons };
}

function makeAssessment(overrides: Partial<RiskAssessment> = {}): RiskAssessment {
  return {
    scope: "one_user",
    detectability: "immediate",
    reversibility: "redeploy",
    reasons: [],
    justification: "cosmetic change",
    level: "low",
    ...overrides,
  };
}

function makeResult(riskAssessment?: RiskAssessment): ReviewResult {
  return {
    summary: "",
    recommendation: "looks_good",
    findings: [],
    observations: [],
    ticketCompliance: [],
    missingTests: [],
    filesReviewed: [],
    modelUsed: "m",
    tokenCount: 0,
    ...(riskAssessment ? { riskAssessment } : {}),
  };
}

describe("deriveRiskLevel", () => {
  it("is low only when every axis is at its best", () => {
    expect(
      deriveRiskLevel({ scope: "one_user", detectability: "immediate", reversibility: "redeploy" }),
    ).toBe("low");
  });

  it("is high as soon as one axis is at its worst, whatever the others say", () => {
    expect(
      deriveRiskLevel({ scope: "one_user", detectability: "silent", reversibility: "redeploy" }),
    ).toBe("high");
    expect(
      deriveRiskLevel({ scope: "one_user", detectability: "immediate", reversibility: "repair" }),
    ).toBe("high");
    expect(
      deriveRiskLevel({ scope: "everyone", detectability: "immediate", reversibility: "redeploy" }),
    ).toBe("high");
  });

  it("is medium for anything in between", () => {
    expect(
      deriveRiskLevel({
        scope: "one_feature",
        detectability: "immediate",
        reversibility: "redeploy",
      }),
    ).toBe("medium");
    expect(
      deriveRiskLevel({ scope: "one_feature", detectability: "monitored", reversibility: "rerun" }),
    ).toBe("medium");
  });
});

describe("deriveRiskLevel with rules", () => {
  it.each([
    [answers("everyone", "immediate", "redeploy"), "medium", "high"],
    [answers("everyone", "monitored", "rerun"), "medium", "high"],
    [answers("one_feature", "monitored", "redeploy"), "medium", "medium"],
    [answers("one_user", "immediate", "redeploy"), "low", "low"],
    [answers("one_user", "immediate", "redeploy", ["authz"]), "high", "low"],
    [answers("one_user", "silent", "redeploy"), "high", "high"],
    [answers("one_feature", "monitored", "repair"), "high", "high"],
  ] as const)("%o is %s under the repo rules and %s under the default", (a, repo, dflt) => {
    expect(deriveRiskLevel(a, REPO_RULES)).toBe(repo);
    expect(deriveRiskLevel(a)).toBe(dflt);
    expect(deriveRiskLevel(a, DEFAULT_RISK_RULES)).toBe(dflt);
  });

  it("takes the first matching rule, not the highest one", () => {
    const rules: RiskRule[] = [
      { level: "low", any: { scope: "everyone" } },
      { level: "high", any: { scope: "everyone" } },
      { level: "medium" },
    ];
    expect(deriveRiskLevel(answers("everyone", "silent", "repair"), rules)).toBe("low");
  });

  it("any: one listed axis is enough, an unlisted axis never matches", () => {
    const rules: RiskRule[] = [
      { level: "high", any: { scope: "everyone", reversibility: "repair" } },
      { level: "low" },
    ];
    expect(deriveRiskLevel(answers("one_user", "immediate", "repair"), rules)).toBe("high");
    expect(deriveRiskLevel(answers("everyone", "immediate", "redeploy"), rules)).toBe("high");
    expect(deriveRiskLevel(answers("one_feature", "silent", "rerun"), rules)).toBe("low");
  });

  it("all: every listed axis must hold, unlisted axes are free", () => {
    const rules: RiskRule[] = [
      { level: "low", all: { scope: "one_user", detectability: "immediate" } },
      { level: "medium" },
    ];
    expect(deriveRiskLevel(answers("one_user", "immediate", "repair"), rules)).toBe("low");
    expect(deriveRiskLevel(answers("one_user", "monitored", "redeploy"), rules)).toBe("medium");
  });

  it("an array on an axis means any of those values", () => {
    const rules: RiskRule[] = [
      { level: "low", all: { scope: ["one_user", "one_feature"], reversibility: "redeploy" } },
      { level: "medium" },
    ];
    expect(deriveRiskLevel(answers("one_feature", "silent", "redeploy"), rules)).toBe("low");
    expect(deriveRiskLevel(answers("everyone", "silent", "redeploy"), rules)).toBe("medium");
  });

  it("anyReason matches tags case-insensitively and ignores surrounding space", () => {
    const rules: RiskRule[] = [{ level: "high", anyReason: ["Tenant-Scope"] }, { level: "low" }];
    const a = answers("one_user", "immediate", "redeploy", [" tenant-scope ", "ui-only"]);
    expect(deriveRiskLevel(a, rules)).toBe("high");
    expect(deriveRiskLevel({ ...a, reasons: ["tenant"] }, rules)).toBe("low");
    expect(deriveRiskLevel({ ...a, reasons: undefined }, rules)).toBe("low");
  });

  it("several condition keys in one rule must all hold", () => {
    const rules: RiskRule[] = [
      {
        level: "high",
        anyReason: ["migration"],
        any: { reversibility: ["rerun", "repair"] },
        all: { scope: "everyone" },
      },
      { level: "medium" },
    ];
    const hit = answers("everyone", "immediate", "rerun", ["migration"]);
    expect(deriveRiskLevel(hit, rules)).toBe("high");
    expect(deriveRiskLevel({ ...hit, reasons: [] }, rules)).toBe("medium");
    expect(deriveRiskLevel({ ...hit, reversibility: "redeploy" }, rules)).toBe("medium");
    expect(deriveRiskLevel({ ...hit, scope: "one_feature" }, rules)).toBe("medium");
  });

  it("falls through to the catch-all, and throws when an unvalidated set has none", () => {
    expect(deriveRiskLevel(answers("one_feature", "monitored", "rerun"), REPO_RULES)).toBe(
      "medium",
    );
    expect(() =>
      deriveRiskLevel(answers("one_feature", "monitored", "rerun"), [
        { level: "high", any: { scope: "everyone" } },
      ]),
    ).toThrow(/catch-all/);
  });
});

describe("maxRiskLevel", () => {
  it("takes the higher level and ignores a missing side", () => {
    expect(maxRiskLevel("low", "high")).toBe("high");
    expect(maxRiskLevel("medium", "low")).toBe("medium");
    expect(maxRiskLevel(null, "low")).toBe("low");
    expect(maxRiskLevel("medium", undefined)).toBe("medium");
    expect(maxRiskLevel(null, undefined)).toBeNull();
  });
});

describe("compareRiskLevels", () => {
  it("orders low < medium < high", () => {
    expect(compareRiskLevels("low", "high")).toBeLessThan(0);
    expect(compareRiskLevels("high", "medium")).toBeGreaterThan(0);
    expect(compareRiskLevels("medium", "medium")).toBe(0);
  });
});

describe("mergeRiskAssessments", () => {
  it("returns undefined when no pass assessed risk", () => {
    expect(mergeRiskAssessments([makeResult(), makeResult()])).toBeUndefined();
  });

  it("keeps a single assessment's answers and re-derives its level from the rules", () => {
    const only = makeAssessment({ reasons: ["ui-only"] });
    expect(mergeRiskAssessments([makeResult(), makeResult(only)])).toEqual(only);

    // a level stored under an older rule set does not survive a merge
    const stale = makeAssessment({ scope: "everyone", level: "high" });
    expect(mergeRiskAssessments([makeResult(stale)], REPO_RULES)?.level).toBe("medium");
  });

  it("evaluates the repo rules once on the merged answers", () => {
    // everyone + monitored stays medium under the repo rules, where the default would say high
    const merged = mergeRiskAssessments(
      [
        makeResult(makeAssessment({ scope: "everyone", level: "medium" })),
        makeResult(makeAssessment({ detectability: "monitored", level: "medium" })),
      ],
      REPO_RULES,
    );
    expect(merged).toMatchObject({
      scope: "everyone",
      detectability: "monitored",
      level: "medium",
    });

    const silent = mergeRiskAssessments(
      [
        makeResult(makeAssessment({ scope: "everyone", level: "medium" })),
        makeResult(makeAssessment({ detectability: "silent", level: "high" })),
      ],
      REPO_RULES,
    );
    expect(silent?.level).toBe("high");
  });

  it("feeds the union of reasons into anyReason", () => {
    const merged = mergeRiskAssessments(
      [
        makeResult(makeAssessment({ reasons: ["ui-only"], level: "low" })),
        makeResult(makeAssessment({ reasons: ["AuthZ"], level: "high" })),
      ],
      REPO_RULES,
    );
    expect(merged).toMatchObject({ reasons: ["ui-only", "AuthZ"], level: "high" });
  });

  it("takes the worst answer per axis and re-derives the level", () => {
    const merged = mergeRiskAssessments([
      makeResult(makeAssessment({ scope: "one_feature", level: "medium", justification: "a" })),
      makeResult(
        makeAssessment({ detectability: "silent", level: "high", justification: "silent no-op" }),
      ),
      makeResult(makeAssessment({ reversibility: "rerun", level: "medium", justification: "c" })),
    ]);
    expect(merged).toMatchObject({
      scope: "one_feature",
      detectability: "silent",
      reversibility: "rerun",
      level: "high",
    });
  });

  it("keeps the justification of a pass that argued for the merged level", () => {
    const merged = mergeRiskAssessments([
      makeResult(makeAssessment({ justification: "trivial" })),
      makeResult(
        makeAssessment({ scope: "everyone", level: "high", justification: "hits everyone" }),
      ),
    ]);
    expect(merged?.justification).toBe("hits everyone");
  });

  it("dedupes reasons case-insensitively, keeping first spelling and order", () => {
    const merged = mergeRiskAssessments([
      makeResult(makeAssessment({ reasons: ["Migration", " authz "] })),
      makeResult(makeAssessment({ reasons: ["migration", "", "deps"] })),
    ]);
    expect(merged?.reasons).toEqual(["Migration", "authz", "deps"]);
  });
});

describe("readRiskLabel", () => {
  it("reads the level from a prefixed label, ignoring case and whitespace", () => {
    expect(readRiskLabel(["bug", " Risk:HIGH "], "risk:")).toEqual({
      status: "ok",
      level: "high",
    });
  });

  it("reports a missing label when nothing matches the prefix or the value is unknown", () => {
    expect(readRiskLabel(["bug", "risk:critical"], "risk:")).toEqual({ status: "missing" });
    expect(readRiskLabel([], "risk:")).toEqual({ status: "missing" });
  });

  it("reports ambiguity when two different levels are present", () => {
    expect(readRiskLabel(["risk:low", "risk:high"], "risk:")).toEqual({
      status: "ambiguous",
      levels: ["low", "high"],
    });
  });

  it("treats a repeated identical label as one", () => {
    expect(readRiskLabel(["risk:low", "RISK:low"], "risk:")).toEqual({
      status: "ok",
      level: "low",
    });
  });

  it("does not match the prefix in the middle of a label", () => {
    expect(readRiskLabel(["no-risk:high"], "risk:")).toEqual({ status: "missing" });
  });
});
