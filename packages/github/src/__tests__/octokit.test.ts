import { describe, it, expect, vi } from "vitest";
import { onRateLimit, onSecondaryRateLimit, RustyOctokit } from "../octokit.js";
import { GitHubProvider } from "../provider.js";

function makeOctokit() {
  return { log: { warn: vi.fn(), info: vi.fn() } } as any;
}

function makeOptions(url: string, retryCount = 0) {
  return { method: "GET", url, request: { retryCount } } as any;
}

describe("RustyOctokit throttle handlers", () => {
  for (const [name, handler] of [
    ["onRateLimit", onRateLimit],
    ["onSecondaryRateLimit", onSecondaryRateLimit],
  ] as const) {
    describe(name, () => {
      it("declines to retry code search", () => {
        expect(handler(30, makeOptions("/search/code"), makeOctokit())).toBe(false);
      });

      it("declines to retry code search even on the first attempt", () => {
        expect(handler(1, makeOptions("/search/code", 0), makeOctokit())).toBe(false);
      });

      it("retries other routes once", () => {
        expect(
          handler(5, makeOptions("/repos/{owner}/{repo}/pulls/{pull_number}"), makeOctokit()),
        ).toBe(true);
      });

      it("does not retry other routes a second time", () => {
        expect(
          handler(5, makeOptions("/repos/{owner}/{repo}/pulls/{pull_number}", 1), makeOctokit()),
        ).toBeFalsy();
      });
    });
  }

  it("builds an Octokit with throttling configured", () => {
    const octokit = new RustyOctokit({ auth: "token" });
    expect(typeof octokit.request).toBe("function");
  });
});

describe("RustyOctokit transport retries", () => {
  interface Reply {
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
  }

  // a real client whose only fake is the HTTP transport, which serves the replies in order
  function client(replies: Reply[]) {
    const attempts: string[] = [];
    const fetch = vi.fn((url: string, init: RequestInit) => {
      attempts.push(`${init.method} ${url}`);
      const reply = replies.shift() ?? { status: 200, body: {} };
      return Promise.resolve(
        new Response(JSON.stringify(reply.body ?? { message: "error" }), {
          status: reply.status,
          headers: { "content-type": "application/json", ...reply.headers },
        }),
      );
    });
    const octokit = new RustyOctokit({
      auth: "token",
      request: { fetch },
      retry: { retryAfterBaseValue: 1 },
    });
    const provider = new GitHubProvider({ octokit, owner: "o", repo: "r", pullNumber: 1 });
    return { provider, attempts };
  }

  const now = () => String(Math.floor(Date.now() / 1000));
  const FAILURES: [string, Reply][] = [
    ["a 500", { status: 500 }],
    ["a 502", { status: 502 }],
    [
      "a primary rate limit 403",
      { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": now() } },
    ],
    [
      "a secondary rate limit 403",
      {
        status: 403,
        // octokit reads "0" as missing and would wait its 60-second fallback
        headers: { "retry-after": "1" },
        body: { message: "You have exceeded a secondary rate limit" },
      },
    ],
    ["a 429", { status: 429, headers: { "retry-after": "0" } }],
  ];

  for (const [name, failure] of FAILURES) {
    it(`sends the description PATCH once on ${name}`, async () => {
      const { provider, attempts } = client([failure, { status: 200, body: {} }]);

      await expect(provider.updatePRDescription("body")).rejects.toMatchObject({
        status: failure.status,
      });
      expect(attempts).toEqual(["PATCH https://api.github.com/repos/o/r/pulls/1"]);
    });
  }

  it("still retries other writes after a 500", { timeout: 15_000 }, async () => {
    const { provider, attempts } = client([{ status: 500 }, { status: 200, body: {} }]);

    await provider.updatePRTitle("feat: title");
    expect(attempts).toHaveLength(2);
  });

  it("still retries other writes after a secondary rate limit", { timeout: 15_000 }, async () => {
    const { provider, attempts } = client([FAILURES[3][1], { status: 200, body: {} }]);

    await provider.updatePRTitle("feat: title");
    expect(attempts).toHaveLength(2);
  });
});
