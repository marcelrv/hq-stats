// Open discussions (GraphQL) and the org's public repos: collect, and their place in stats.json.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { discussionCounts, mergeRepos, orgReposOf } from "../src/aggregate.js";
import { collect, discussions, orgRepos } from "../src/collect.js";
import { fromLayout } from "../src/config.js";

const API = "https://api.github.com/repos/me/data";
const GRAPHQL = "https://api.github.com/graphql";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Answers calls from `routes` (URL -> body); anything else is a 404. Records each call's method and body.
function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : null });
    if (!(url in routes)) return new Response('{"message":"Not Found"}', { status: 404 });
    const r = typeof routes[url] === "function" ? routes[url](url) : routes[url];
    return new Response(JSON.stringify(r));
  };
  return calls;
}

const node = (n, extra = {}) => ({
  number: n,
  url: `https://github.com/me/data/discussions/${n}`,
  createdAt: "2026-11-01T10:00:00Z",
  updatedAt: "2026-11-03T10:00:00Z",
  isAnswered: false,
  authorAssociation: "NONE",
  category: { name: "Q&A", isAnswerable: true },
  comments: { totalCount: 0, nodes: [] },
  ...extra,
});

test("discussions: one GraphQL POST per repo; association kept, no titles or logins", async () => {
  const calls = mock({
    [GRAPHQL]: {
      data: {
        repository: {
          discussions: {
            nodes: [
              node(1, {
                title: "Help",
                author: { login: "someone" },
                comments: {
                  totalCount: 2,
                  nodes: [{ authorAssociation: "MEMBER", createdAt: "2026-11-03T10:00:00Z" }],
                },
              }),
            ],
          },
        },
      },
    },
  });
  const [d] = await discussions("me", "data", "t");
  assert.deepEqual(d, {
    number: 1,
    url: "https://github.com/me/data/discussions/1",
    category: "Q&A",
    answerable: true,
    answered: false,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-03T10:00:00Z",
    author_association: "NONE",
    comments: 2,
    last_comment_association: "MEMBER",
    last_comment_at: "2026-11-03T10:00:00Z",
  });
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body.variables, { owner: "me", name: "data" });
});

test("discussions: GraphQL errors throw", async () => {
  mock({ [GRAPHQL]: { errors: [{ message: "Resource not accessible" }] } });
  await assert.rejects(discussions("me", "data", "t"), /GraphQL: Resource not accessible/);
});

test("orgRepos: public only, every page, sorted", async () => {
  const repo = (name, extra = {}) => ({ name, visibility: "public", private: false, ...extra });
  const page1 = Array.from({ length: 100 }, (_, i) => repo(`r${String(i).padStart(3, "0")}`));
  const calls = mock({
    "https://api.github.com/orgs/me/repos?type=public&per_page=100&page=1": page1,
    "https://api.github.com/orgs/me/repos?type=public&per_page=100&page=2": [
      repo("a", { archived: true }),
      repo("hidden", { visibility: "private", private: true }),
    ],
  });
  const list = await orgRepos("me", "t");
  assert.equal(calls.length, 2);
  assert.equal(list.length, 101);
  assert.deepEqual(list[0], {
    name: "a",
    archived: true,
    fork: false,
    description: "",
    created_at: undefined,
    pushed_at: undefined,
    has_discussions: false,
  });
  assert.ok(!list.some((r) => r.name === "hidden"));
});

test("collect: discussions on a repo with them on, null with them off; org_repos at the top", async () => {
  const cfg = {
    ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {}, quiet: {} } }),
    dataDir: await mkdtemp(path.join(tmpdir(), "hq-stats-")),
  };
  const QUIET = "https://api.github.com/repos/me/quiet";
  const calls = mock({
    "https://api.github.com/orgs/me/repos?type=public&per_page=100&page=1": [
      { name: "data", visibility: "public", private: false, has_discussions: true },
    ],
    [API]: { private: false, has_discussions: true },
    [`${API}/releases?per_page=100`]: [],
    [QUIET]: { private: false, has_discussions: false },
    [`${QUIET}/releases?per_page=100`]: [],
    [GRAPHQL]: { data: { repository: { discussions: { nodes: [node(5)] } } } },
  });
  process.env.GITHUB_TOKEN ??= "t";
  const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
  assert.deepEqual(
    snapshot.repos.data.github.discussions.map((d) => d.number),
    [5],
  );
  assert.equal(snapshot.repos.quiet.github.discussions, null);
  assert.deepEqual(
    snapshot.org_repos.map((r) => r.name),
    ["data"],
  );
  assert.equal(calls.filter((c) => c.url === GRAPHQL).length, 1);
});

test("discussionCounts: unanswered Q&A; awaiting a reply when not answered and a non-maintainer spoke last", () => {
  const d = (answerable, answered, author, last = null) => ({
    answerable,
    answered,
    author_association: author,
    last_comment_association: last,
  });
  assert.deepEqual(
    discussionCounts([
      d(true, false, "NONE"), // unanswered, awaiting: nobody replied
      d(true, false, "NONE", "OWNER"), // unanswered, but a maintainer replied last
      d(true, true, "NONE", "NONE"), // answered: neither
      d(false, false, "CONTRIBUTOR", "NONE"), // not Q&A, awaiting
      d(false, false, "MEMBER"), // a maintainer's own post
    ]),
    { open: 5, unanswered: 2, awaitingReply: 2 },
  );
  assert.equal(discussionCounts(null), null);
  assert.deepEqual(discussionCounts([]), { open: 0, unanswered: 0, awaitingReply: 0 });
});

test("mergeRepos: discussions joined across a product's repos; null when none has them on", () => {
  const merged = mergeRepos([
    { github: { discussions: [{ number: 1 }] } },
    { github: { discussions: [{ number: 2 }] } },
  ]);
  assert.deepEqual(
    merged.github.discussions.map((x) => x.number),
    [1, 2],
  );
  assert.equal(
    mergeRepos([{ github: { discussions: null } }, { github: { discussions: null } }]).github.discussions,
    null,
  );
});

test("orgReposOf: from the latest snapshot that listed them, in stats.json's names; null before any did", () => {
  const raw = [
    { org_repos: [{ name: "old" }] },
    { org_repos: [{ name: "a", archived: false, fork: true, description: "A", created_at: "c", pushed_at: "p" }] },
    { org_repos: { error: "HTTP 500" } },
  ];
  assert.deepEqual(orgReposOf(raw), [
    { name: "a", description: "A", archived: false, fork: true, createdAt: "c", pushedAt: "p" },
  ]);
  assert.equal(orgReposOf([{ repos: {} }]), null);
});
