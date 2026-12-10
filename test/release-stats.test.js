// Rolling releases with a download-stats.json (`release_stats` artefacts): config, collect and build.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { aggregate } from "../src/aggregate.js";
import { collect, releaseStats } from "../src/collect.js";
import { channels, fromLayout, loadConfig, reposTomlToLayout } from "../src/config.js";

const API = "https://api.github.com/repos/me/data";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Answers GitHub API calls from `routes` (URL -> body); anything else is a 404.
function mockGithub(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, accept: init?.headers?.Accept });
    if (!(url in routes)) return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(typeof routes[url] === "string" ? routes[url] : JSON.stringify(routes[url]));
  };
  return calls;
}

const stats = {
  release: "nws-latest",
  updated: "2026-11-22T21:10:03Z",
  totals: { all: 123, files: { "a.grb2": 80, "b.grb2": 43 } },
  daily: { "2026-11-22": { "a.grb2": 5 } },
  assets: { "a.grb2": { id: 11, count: 3 }, "b.grb2": { id: 12, count: 7 } },
};

const release = (assets) => ({ tag_name: "nws-latest", assets });
const statsAsset = { id: 99, name: "download-stats.json", download_count: 4 };

test("releaseStats: totals plus the live downloads of assets the file still knows by id", async () => {
  const calls = mockGithub({
    [`${API}/releases/tags/nws-latest`]: release([
      statsAsset,
      { id: 11, name: "a.grb2", download_count: 10 }, // same asset as at the snapshot: 7 more since
      { id: 21, name: "b.grb2", download_count: 2 }, // replaced after the snapshot: already counted up to 7
    ]),
    [`${API}/releases/assets/99`]: JSON.stringify(stats),
  });
  const r = await releaseStats("me/data", "nws-latest", "t");
  assert.deepEqual(r, { updated: "2026-11-22T21:10:03Z", files: { "a.grb2": 87, "b.grb2": 43 }, total: 130, live: 7 });
  assert.equal(calls[1].accept, "application/octet-stream");
});

test("releaseStats: an asset whose count went down (or is unknown) adds nothing", async () => {
  mockGithub({
    [`${API}/releases/tags/nws-latest`]: release([statsAsset, { id: 11, name: "a.grb2", download_count: 1 }]),
    [`${API}/releases/assets/99`]: JSON.stringify({ ...stats, assets: { ...stats.assets, "c.grb2": { id: 13 } } }),
  });
  const r = await releaseStats("me/data", "nws-latest", "t");
  assert.deepEqual([r.total, r.live], [123, 0]);
});

test("releaseStats: a missing release, stats asset or totals is an error naming it", async () => {
  mockGithub({});
  await assert.rejects(releaseStats("me/data", "gone", "t"), /no release tagged gone in me\/data/);
  mockGithub({ [`${API}/releases/tags/nws-latest`]: release([{ id: 11, name: "a.grb2", download_count: 1 }]) });
  await assert.rejects(releaseStats("me/data", "nws-latest", "t"), /no download-stats\.json in release nws-latest/);
  mockGithub({ [`${API}/releases/tags/nws-latest`]: release([statsAsset]), [`${API}/releases/assets/99`]: "{}" });
  await assert.rejects(releaseStats("me/data", "nws-latest", "t"), /has no totals\.files/);
});

test("config: release_stats artefacts, and repos.toml's release_stats field", () => {
  const model = fromLayout({
    hq: { org: { github: "me" } },
    products: {
      data: {
        artefacts: {
          release_stats: { tags: ["nws-latest", "dcsm-latest"] },
          extra: { distribution: "release_stats", tags: "x", repo: "other" },
        },
      },
    },
  });
  assert.deepEqual(channels(model.products[0]).releaseStats, [
    { tags: ["nws-latest", "dcsm-latest"], repo: null },
    { tags: ["x"], repo: "other" },
  ]);
  const { products } = reposTomlToLayout({ org: { github: "me" }, repos: { data: { release_stats: ["nws-latest"] } } });
  assert.deepEqual(products.data.artefacts, { release_stats: { tags: ["nws-latest"] } });
});

test("build: a releases channel from each tag's running total, summed across tags", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  await writeFile(path.join(dir, "hq.toml"), '[org]\ngithub = "me"\n');
  await writeFile(path.join(dir, "products.toml"), '[data]\nartefacts.release_stats = { tags = ["nws", "dcsm"] }\n');
  const snaps = {
    "2026-01-01": { nws: { total: 100 }, dcsm: { error: "HTTP 500" } },
    "2026-01-02": { nws: { total: 110 }, dcsm: { total: 50 } }, // dcsm's first figure: a baseline, not a day's downloads
    "2026-01-04": { nws: { total: 130 }, dcsm: { total: 56 } }, // a missed day: spread over both
  };
  await mkdir(path.join(dir, "data", "stats"), { recursive: true });
  for (const [date, rs] of Object.entries(snaps)) {
    const snapshot = {
      repos: { data: { github: { stars: 1, views: [], clones: [], release_assets: {} }, release_stats: rs } },
    };
    await writeFile(path.join(dir, "data", "stats", `${date}.json`), JSON.stringify(snapshot));
  }
  const quiet = () => {};
  const out = await aggregate(loadConfig({ config: dir }), { live: false, log: quiet, warn: quiet });
  const [c] = out.components;
  assert.deepEqual(c.channels, ["releases"]);
  assert.deepEqual(c.downloads.releases, { "2026-01-02": 10, "2026-01-03": 13, "2026-01-04": 13 });
  assert.deepEqual(c.kpis.totals, { releases: 186 });
  assert.equal(c.kpis.downloads7, 36);
});

test("collect: another repo's tags are keyed by repo, and a private repo is left out without its name", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  const cfg = {
    ...fromLayout({
      hq: { org: { github: "me" } },
      products: {
        data: {
          artefacts: {
            release_stats: { tags: ["latest"] },
            mirror: { distribution: "release_stats", tags: ["latest"], repo: "mirror" },
            hidden: { distribution: "release_stats", tags: ["latest"], repo: "someone/hidden" },
          },
        },
      },
    }),
    dataDir: dir,
  };
  const file = (id) => [{ id, name: "download-stats.json", download_count: 0 }];
  const MIRROR = "https://api.github.com/repos/me/mirror";
  mockGithub({
    [API]: { private: false, stargazers_count: 1 },
    [`${API}/releases?per_page=100`]: [],
    [`${API}/releases/tags/latest`]: { tag_name: "latest", assets: file(1) },
    [`${API}/releases/assets/1`]: JSON.stringify({ totals: { files: { a: 5 } } }),
    [MIRROR]: { private: false },
    [`${MIRROR}/releases/tags/latest`]: { tag_name: "latest", assets: file(2) },
    [`${MIRROR}/releases/assets/2`]: JSON.stringify({ totals: { files: { a: 7 } } }),
    "https://api.github.com/repos/someone/hidden": { private: true },
  });
  process.env.GITHUB_TOKEN ??= "t";
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
    const rs = snapshot.repos.data.release_stats;
    assert.deepEqual(Object.keys(rs).sort(), ["latest", "me/mirror:latest"]);
    assert.deepEqual([rs.latest.total, rs["me/mirror:latest"].total], [5, 7]);
  } finally {
    console.warn = warn;
  }
});

test("build: any tag name, `constructor` included", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  await writeFile(path.join(dir, "hq.toml"), '[org]\ngithub = "me"\n');
  await writeFile(
    path.join(dir, "products.toml"),
    '[data]\nartefacts.release_stats = { tags = ["constructor", "error"] }\n',
  );
  await mkdir(path.join(dir, "data", "stats"), { recursive: true });
  for (const [date, n] of [
    ["2026-01-01", 10],
    ["2026-01-02", 12],
  ]) {
    const rs = { constructor: { total: n }, error: { total: n } };
    const snapshot = {
      repos: { data: { github: { stars: 1, views: [], clones: [], release_assets: {} }, release_stats: rs } },
    };
    await writeFile(path.join(dir, "data", "stats", `${date}.json`), JSON.stringify(snapshot));
  }
  const quiet = () => {};
  const [c] = (await aggregate(loadConfig({ config: dir }), { live: false, log: quiet, warn: quiet })).components;
  assert.deepEqual(c.downloads.releases, { "2026-01-02": 4 });
  assert.deepEqual(c.kpis.totals, { releases: 24 });
});

test("collect: no release stats from a repo whose own lookup failed and that can't be confirmed public; a tag named error is no error", async () => {
  const cfg = {
    ...fromLayout({
      hq: { org: { github: "me" } },
      products: { data: { artefacts: { release_stats: { tags: ["error"] } } } },
    }),
    dataDir: await mkdtemp(path.join(tmpdir(), "hq-stats-")),
  };
  const routes = {
    [`${API}/releases/tags/error`]: {
      tag_name: "error",
      assets: [{ id: 1, name: "download-stats.json", download_count: 0 }],
    },
    [`${API}/releases/assets/1`]: JSON.stringify({ totals: { files: { a: 5 } } }),
  };
  process.env.GITHUB_TOKEN ??= "t";
  const warn = console.warn;
  console.warn = () => {};
  try {
    mockGithub(routes); // the repo lookup 404s
    let r = await collect(cfg, { today: "2026-01-01", log: () => {} });
    assert.equal(r.snapshot.repos.data.release_stats, undefined);
    mockGithub({ ...routes, [API]: { private: false }, [`${API}/releases?per_page=100`]: [] });
    r = await collect(cfg, { today: "2026-01-01", log: () => {} });
    assert.equal(r.snapshot.repos.data.release_stats.error.total, 5);
    assert.deepEqual(
      r.errors.filter((e) => e.includes("release_stats")),
      [],
    );
  } finally {
    console.warn = warn;
  }
});

test("build: a tag dropped from the config stops counting", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  await writeFile(path.join(dir, "hq.toml"), '[org]\ngithub = "me"\n');
  await writeFile(path.join(dir, "products.toml"), '[data]\nartefacts.release_stats = { tags = ["a"] }\n');
  await mkdir(path.join(dir, "data", "stats"), { recursive: true });
  for (const [date, a, b] of [
    ["2026-01-01", 100, 200],
    ["2026-01-02", 110, 220],
  ]) {
    const rs = { a: { total: a }, b: { total: b } };
    const snapshot = {
      repos: { data: { github: { stars: 1, views: [], clones: [], release_assets: {} }, release_stats: rs } },
    };
    await writeFile(path.join(dir, "data", "stats", `${date}.json`), JSON.stringify(snapshot));
  }
  const quiet = () => {};
  const [c] = (await aggregate(loadConfig({ config: dir }), { live: false, log: quiet, warn: quiet })).components;
  assert.deepEqual(c.downloads.releases, { "2026-01-02": 10 });
  assert.deepEqual(c.kpis.totals, { releases: 110 });
});
