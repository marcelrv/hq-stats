// Public security posture per repo (src/collect.js's securityPosture) and stats.json's `security`.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { securityOf } from "../src/aggregate.js";
import { collect, securityPosture } from "../src/collect.js";
import { fromLayout } from "../src/config.js";

const API = "https://api.github.com/repos/me/data";
const SCORECARD = "https://api.securityscorecards.dev/projects/github.com/me/data";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Answers calls from `routes` (URL -> body, or a number for that status); anything else is a 404.
function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    const r = routes[url];
    if (r === undefined) return new Response('{"message":"Not Found"}', { status: 404 });
    if (typeof r === "number") return new Response("{}", { status: r });
    return new Response(JSON.stringify(r));
  };
  return calls;
}

const everything = {
  [`${API}/private-vulnerability-reporting`]: { enabled: true },
  [`${API}/git/trees/HEAD?recursive=1`]: {
    tree: [
      { type: "blob", path: "README.md" },
      { type: "blob", path: ".github/SECURITY.md" },
    ],
  },
  [`${API}/actions/workflows?per_page=100`]: {
    workflows: [
      { path: "dynamic/github-code-scanning/codeql", state: "active" },
      { path: "dynamic/dependabot/dependabot-updates", state: "active" },
    ],
  },
  [`${API}/security-advisories?state=published&per_page=100`]: [
    { published_at: "2026-10-02T09:00:00Z" },
    { published_at: "2026-03-01T09:00:00Z" },
  ],
  [SCORECARD]: { score: 6.8, date: "2026-12-01", checks: [] },
};

test("securityPosture: reporting, own policy, CodeQL, Dependabot, advisories and Scorecard", async () => {
  mock(everything);
  assert.deepEqual(await securityPosture("me/data", "t"), {
    reporting: true,
    policy: ".github/SECURITY.md",
    codeql: true,
    dependabot: true,
    advisories: 2,
    last_advisory: "2026-10-02T09:00:00Z",
    scorecard: { score: 6.8, date: "2026-12-01" },
  });
});

test("securityPosture: nothing in place reads as false, null and zero; a disabled workflow doesn't count", async () => {
  mock({
    [`${API}/private-vulnerability-reporting`]: { enabled: false },
    [`${API}/actions/workflows?per_page=100`]: {
      workflows: [{ path: ".github/workflows/codeql.yml", state: "disabled_manually" }],
    },
    [`${API}/security-advisories?state=published&per_page=100`]: [],
  });
  assert.deepEqual(await securityPosture("me/data", "t"), {
    reporting: false,
    policy: null,
    codeql: false,
    dependabot: false,
    advisories: 0,
    last_advisory: null,
    scorecard: null,
  });
});

test("securityPosture: a Scorecard outage is an error on its own; a GitHub failure fails the whole posture", async () => {
  mock({ ...everything, [SCORECARD]: 403 });
  const r = await securityPosture("me/data", "t");
  assert.equal(r.scorecard.error, "HTTP 403");
  assert.equal(r.reporting, true);
  mock({ ...everything, [`${API}/git/trees/HEAD?recursive=1`]: 403 });
  await assert.rejects(securityPosture("me/data", "t"), /HTTP 403/);
});

test("collect: security on each public repo's entry", async () => {
  const cfg = {
    ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {} } }),
    dataDir: await mkdtemp(path.join(tmpdir(), "hq-stats-")),
  };
  mock({ ...everything, [API]: { private: false, stargazers_count: 1 }, [`${API}/releases?per_page=100`]: [] });
  process.env.GITHUB_TOKEN ??= "t";
  const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
  assert.equal(snapshot.repos.data.security.policy, ".github/SECURITY.md");
});

test("collect: a private repo gets no security lookups at all", async () => {
  const cfg = {
    ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {} } }),
    dataDir: await mkdtemp(path.join(tmpdir(), "hq-stats-")),
  };
  const calls = mock({ ...everything, [API]: { private: true } });
  process.env.GITHUB_TOKEN ??= "t";
  const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
  assert.equal(snapshot.repos.data, undefined);
  assert.ok(!calls.some((u) => u.includes("private-vulnerability-reporting") || u.includes("securityscorecards")));
});

test("securityOf: repos in the latest snapshot, unarchived, latest posture without an error; the org's policy", () => {
  const posture = (policy) => ({ reporting: true, policy, advisories: 0 });
  const raw = [
    { repos: { a: { security: posture("SECURITY.md") }, removed: { security: posture(null) } } },
    {
      repos: {
        a: { github: {}, security: { error: "HTTP 500" } },
        ".github": { github: {}, security: posture("SECURITY.md") },
        old: { github: { archived: true }, security: posture(null) },
        none: { github: {} },
      },
    },
  ];
  assert.deepEqual(securityOf(raw, "me"), {
    orgPolicy: "https://github.com/me/.github/blob/HEAD/SECURITY.md",
    repos: { ".github": posture("SECURITY.md"), a: posture("SECURITY.md") },
  });
});
