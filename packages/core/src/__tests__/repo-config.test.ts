import { describe, expect, it, vi } from "vitest";
import {
  fetchRepoConfig,
  fetchRiskPrompt,
  parseRepoConfig,
  REPO_CONFIG_FILENAME,
} from "../repo-config.js";

describe("parseRepoConfig skills section", () => {
  it("fills the defaults for an empty skills section", () => {
    expect(parseRepoConfig('{"skills": {}}')).toEqual({
      skills: { enabled: true, paths: [".rusty-bot/skills", ".skills"] },
    });
  });

  it("keeps the configured paths in order, replacing the defaults", () => {
    const config = parseRepoConfig('{"skills": {"paths": [".claude/skills", "docs/skills"]}}');
    expect(config.skills?.paths).toEqual([".claude/skills", "docs/skills"]);
  });

  it.each([
    ["an absolute path", "/etc/skills"],
    ["a windows drive path", "C:/skills"],
    ["a parent segment", "../shared/skills"],
    ["a parent segment in the middle", "docs/../../skills"],
    ["an empty string", ""],
    ["a backslash", "docs\\skills"],
  ])("rejects %s in skills.paths", (_label, path) => {
    expect(() => parseRepoConfig(JSON.stringify({ skills: { paths: [path] } }))).toThrow(
      /skills\.paths/,
    );
  });

  it("rejects an empty paths array", () => {
    expect(() => parseRepoConfig('{"skills": {"paths": []}}')).toThrow(/skills\.paths/);
  });

  it("rejects unknown keys inside skills", () => {
    expect(() => parseRepoConfig('{"skills": {"folders": [".skills"]}}')).toThrow(
      /invalid repo config/,
    );
  });
});

describe("parseRepoConfig", () => {
  it("fills the risk defaults for a minimal section", () => {
    expect(parseRepoConfig('{"risk": {}}')).toEqual({
      risk: { enabled: true, labelPrefix: "risk:", requireLabel: true },
    });
  });

  it("keeps the vocabulary and the prompt file when given", () => {
    const config = parseRepoConfig(
      JSON.stringify({
        risk: { requireLabel: false, reasons: ["authz"], promptFile: ".rusty-bot/risk.md" },
      }),
    );
    expect(config.risk).toMatchObject({
      enabled: true,
      requireLabel: false,
      reasons: ["authz"],
      promptFile: ".rusty-bot/risk.md",
    });
  });

  it("no longer accepts inline instructions", () => {
    expect(() => parseRepoConfig('{"risk": {"instructions": "x"}}')).toThrow(/invalid repo config/);
    expect(() => parseRepoConfig('{"risk": {"promptFile": ""}}')).toThrow(/promptFile/);
  });

  it("accepts an empty object as no policy at all", () => {
    expect(parseRepoConfig("{}")).toEqual({});
  });

  it("rejects unknown keys so a typo cannot silently disable a policy", () => {
    expect(() => parseRepoConfig('{"risk": {"requireLabels": false}}')).toThrow(
      /invalid repo config/,
    );
    expect(() => parseRepoConfig('{"risks": {}}')).toThrow(/invalid repo config/);
  });

  it("rejects an empty label prefix and empty reason tags", () => {
    expect(() => parseRepoConfig('{"risk": {"labelPrefix": ""}}')).toThrow(/labelPrefix/);
    expect(() => parseRepoConfig('{"risk": {"reasons": [""]}}')).toThrow(/reasons/);
  });

  it("names the file on invalid JSON", () => {
    expect(() => parseRepoConfig("{not json")).toThrow(`${REPO_CONFIG_FILENAME}: invalid JSON`);
  });
});

describe("parseRepoConfig risk.rules", () => {
  const CATCH_ALL = { level: "medium" };

  function parseRules(rules: unknown, extra: Record<string, unknown> = {}) {
    return parseRepoConfig(JSON.stringify({ risk: { rules, ...extra } }));
  }

  it("accepts the README example and keeps the rules in order", () => {
    const rules = [
      { level: "high", anyReason: ["authz", "tenant-scope"] },
      { level: "high", any: { detectability: "silent", reversibility: "repair" } },
      {
        level: "low",
        all: { scope: "one_user", detectability: "immediate", reversibility: "redeploy" },
      },
      { level: "medium" },
    ];
    expect(parseRules(rules).risk?.rules).toEqual(rules);
  });

  it("accepts an array of values on an axis and a lone catch-all", () => {
    expect(
      parseRules([{ level: "low", all: { scope: ["one_user", "one_feature"] } }, CATCH_ALL]).risk
        ?.rules,
    ).toHaveLength(2);
    expect(parseRules([{ level: "high" }]).risk?.rules).toEqual([{ level: "high" }]);
  });

  it.each([
    ["an unknown level", [{ level: "critical" }], /risk\.rules\.0\.level/],
    [
      "an unknown axis",
      [{ level: "high", any: { blastRadius: "everyone" } }, CATCH_ALL],
      /risk\.rules\.0\.any.*blastRadius/,
    ],
    [
      "an unknown axis value",
      [{ level: "high", any: { scope: "world" } }, CATCH_ALL],
      /risk\.rules\.0\.any\.scope/,
    ],
    [
      "an axis value from another axis",
      [{ level: "high", all: { scope: "silent" } }, CATCH_ALL],
      /risk\.rules\.0\.all\.scope/,
    ],
    [
      "an empty value array",
      [{ level: "high", any: { scope: [] } }, CATCH_ALL],
      /risk\.rules\.0\.any\.scope/,
    ],
    [
      "an empty condition object",
      [{ level: "high", any: {} }, CATCH_ALL],
      /risk\.rules\.0\.any: must name at least one axis/,
    ],
    [
      "an empty anyReason",
      [{ level: "high", anyReason: [] }, CATCH_ALL],
      /risk\.rules\.0\.anyReason/,
    ],
    [
      "a blank reason tag",
      [{ level: "high", anyReason: ["  "] }, CATCH_ALL],
      /risk\.rules\.0\.anyReason/,
    ],
    [
      "a misspelled condition key",
      [{ level: "high", anyReasons: ["authz"] }, CATCH_ALL],
      /risk\.rules\.0.*anyReasons/,
    ],
    [
      "a rule without a level",
      [{ any: { scope: "everyone" } }, CATCH_ALL],
      /risk\.rules\.0\.level/,
    ],
  ])("rejects %s, naming the file and the rule index", (_label, rules, pattern) => {
    expect(() => parseRules(rules)).toThrow(REPO_CONFIG_FILENAME);
    expect(() => parseRules(rules)).toThrow(pattern);
  });

  it("rejects a rule set without a catch-all, including an empty one", () => {
    expect(() => parseRules([{ level: "high", any: { scope: "everyone" } }])).toThrow(
      /risk\.rules: the last rule must be a catch-all/,
    );
    expect(() => parseRules([])).toThrow(/the last rule must be a catch-all/);
  });

  it("rejects a catch-all that is not last, and a second catch-all", () => {
    expect(() => parseRules([CATCH_ALL, { level: "high", any: { scope: "everyone" } }])).toThrow(
      /risk\.rules\.0: rule 0 has no condition/,
    );
    expect(() => parseRules([{ level: "high" }, CATCH_ALL])).toThrow(
      /risk\.rules\.0: rule 0 has no condition.*only the last rule may be the catch-all/,
    );
  });

  it("requires anyReason tags to come from risk.reasons when that vocabulary is set", () => {
    const rules = [{ level: "high", anyReason: ["AuthZ", "tenant"] }, CATCH_ALL];
    expect(() => parseRules(rules, { reasons: ["authz", "migration"] })).toThrow(
      /risk\.rules\.0\.anyReason: rule 0: "tenant" is not one of risk\.reasons/,
    );
    // case-insensitive, and free-form when no vocabulary is set
    expect(() =>
      parseRules([{ level: "high", anyReason: ["AuthZ"] }, CATCH_ALL], { reasons: ["authz"] }),
    ).not.toThrow();
    expect(() => parseRules(rules)).not.toThrow();
  });
});

describe("parseRepoConfig risk.onLevel", () => {
  it("accepts reviewers per level", () => {
    const config = parseRepoConfig(
      JSON.stringify({ risk: { onLevel: { high: { requiredReviewers: ["lead@example.com"] } } } }),
    );
    expect(config.risk?.onLevel).toEqual({ high: { requiredReviewers: ["lead@example.com"] } });
  });

  it.each([
    ["an unknown level", { critical: { requiredReviewers: ["a@example.com"] } }],
    ["an unknown action", { high: { requiredReviewer: ["a@example.com"] } }],
    ["a level without an action", { high: {} }],
    ["an empty reviewer list", { high: { requiredReviewers: [] } }],
    ["a blank reviewer", { high: { requiredReviewers: [" "] } }],
  ])("rejects %s", (_label, onLevel) => {
    expect(() => parseRepoConfig(JSON.stringify({ risk: { onLevel } }))).toThrow(/risk\.onLevel/);
  });
});

describe("fetchRepoConfig", () => {
  it("reads the file from the given ref", async () => {
    const getFileContent = vi.fn().mockResolvedValue('{"risk": {"enabled": false}}');
    await expect(fetchRepoConfig(getFileContent, "main")).resolves.toEqual({
      risk: { enabled: false, labelPrefix: "risk:", requireLabel: true },
    });
    expect(getFileContent).toHaveBeenCalledWith(REPO_CONFIG_FILENAME, "main");
  });

  it("returns null when the file does not exist", async () => {
    await expect(fetchRepoConfig(async () => null, "main")).resolves.toBeNull();
  });

  it("fails the run on a transport error rather than reviewing without the policy", async () => {
    await expect(
      fetchRepoConfig(async () => {
        throw new Error("503");
      }, "main"),
    ).rejects.toThrow("503");
  });

  it("throws when the file exists but is malformed", async () => {
    await expect(fetchRepoConfig(async () => '{"risk": 1}', "main")).rejects.toThrow(
      /invalid repo config/,
    );
  });
});

describe("fetchRiskPrompt", () => {
  it("reads the rubric from the given ref", async () => {
    const getFileContent = vi.fn().mockResolvedValue("# our rubric");
    await expect(fetchRiskPrompt(getFileContent, "main", ".rusty-bot/risk.md")).resolves.toBe(
      "# our rubric",
    );
    expect(getFileContent).toHaveBeenCalledWith(".rusty-bot/risk.md", "main");
  });

  it("throws when the configured file is missing or empty", async () => {
    await expect(fetchRiskPrompt(async () => null, "main", "risk.md")).rejects.toThrow(
      'risk.promptFile "risk.md" not found on main',
    );
    await expect(fetchRiskPrompt(async () => "  \n", "main", "risk.md")).rejects.toThrow(
      /not found/,
    );
  });

  it("fails the run on a transport error rather than assessing against the default rubric", async () => {
    await expect(
      fetchRiskPrompt(
        async () => {
          throw new Error("503");
        },
        "main",
        "risk.md",
      ),
    ).rejects.toThrow("503");
  });
});
