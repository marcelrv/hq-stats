// Open issues by GitHub issue type (src/collect.js's classifyIssues, collected per repo).
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { classifyIssues, collect, oldestIssues } from "../src/collect.js";
import { fromLayout } from "../src/config.js";

const API = "https://api.github.com/repos/me/data";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Answers GitHub API calls from `routes` (URL -> body); anything else is a 404.
function mockGithub(routes) {
  globalThis.fetch = async (url) => {
    if (!(url in routes)) return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(typeof routes[url] === "string" ? routes[url] : JSON.stringify(routes[url]));
  };
}

test("classifyIssues: lower-cased type, counted; none set is unclassified; pull requests excluded", () => {
  const counts = classifyIssues([
    { type: { name: "Bug" } },
    { type: { name: "Bug" } },
    { type: { name: "Feature" } },
    {},
    { pull_request: {}, type: { name: "Bug" } },
  ]);
  assert.deepEqual(counts, { bug: 2, feature: 1, unclassified: 1 });
});

test("oldestIssues: earliest created_at per type, pull requests excluded", () => {
  const oldest = oldestIssues([
    { type: { name: "Bug" }, created_at: "2026-03-01T00:00:00Z" },
    { type: { name: "Bug" }, created_at: "2026-01-01T00:00:00Z" },
    { created_at: "2026-02-01T00:00:00Z" },
    { pull_request: {}, type: { name: "Bug" }, created_at: "2025-01-01T00:00:00Z" },
  ]);
  assert.deepEqual(oldest, { bug: "2026-01-01T00:00:00Z", unclassified: "2026-02-01T00:00:00Z" });
});

async function collectOnce(routes) {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  const cfg = { ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {} } }), dataDir: dir };
  mockGithub({ [`${API}/releases?per_page=100`]: [], ...routes });
  process.env.GITHUB_TOKEN ??= "t";
  const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
  return snapshot.repos.data.github.issue_types;
}

test("collect: issue_oldest from the same call as issue_types; null with issues off, the error when it fails", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  const cfg = { ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {} } }), dataDir: dir };
  let issueCalls = 0;
  const routes = {
    [`${API}/releases?per_page=100`]: [],
    [API]: { private: false, has_issues: true },
    [`${API}/issues?state=open&per_page=100`]: [{ type: { name: "Bug" }, created_at: "2026-01-01T00:00:00Z" }],
  };
  globalThis.fetch = async (url) => {
    if (url.includes("/issues?")) issueCalls += 1;
    if (!(url in routes)) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(routes[url]));
  };
  process.env.GITHUB_TOKEN ??= "t";
  let gh = (await collect(cfg, { today: "2026-01-01", log: () => {} })).snapshot.repos.data.github;
  assert.deepEqual(gh.issue_oldest, { bug: "2026-01-01T00:00:00Z" });
  assert.equal(issueCalls, 1);
  routes[API] = { private: false, has_issues: false };
  gh = (await collect(cfg, { today: "2026-01-01", log: () => {} })).snapshot.repos.data.github;
  assert.equal(gh.issue_oldest, null);
  routes[API] = { private: false, has_issues: true };
  delete routes[`${API}/issues?state=open&per_page=100`];
  gh = (await collect(cfg, { today: "2026-01-01", log: () => {} })).snapshot.repos.data.github;
  assert.equal(gh.issue_oldest.error, "HTTP 404");
  assert.equal(gh.issue_types.error, "HTTP 404");
});

test("collect: issue_types from the repo's open issues, pull requests left out", async () => {
  const issueTypes = await collectOnce({
    [API]: { private: false, stargazers_count: 1, has_issues: true },
    [`${API}/issues?state=open&per_page=100`]: [{ type: { name: "Bug" } }, { pull_request: {} }],
  });
  assert.deepEqual(issueTypes, { bug: 1 });
});

test("collect: issue_types is null when the repo has issues disabled", async () => {
  const issueTypes = await collectOnce({ [API]: { private: false, stargazers_count: 1, has_issues: false } });
  assert.equal(issueTypes, null);
});

test("collect: issue_types is an error object when the issues call fails, without losing the rest of github", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  const cfg = { ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {} } }), dataDir: dir };
  mockGithub({
    [`${API}/releases?per_page=100`]: [],
    [API]: { private: false, stargazers_count: 1, has_issues: true },
    // issues call left unmocked: 404, retries exhaust immediately (not retryable) and `safe` records the error
  });
  process.env.GITHUB_TOKEN ??= "t";
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
    assert.equal(snapshot.repos.data.github.issue_types.error, "HTTP 404");
    assert.equal(snapshot.repos.data.github.stars, 1);
  } finally {
    console.warn = warn;
  }
});
