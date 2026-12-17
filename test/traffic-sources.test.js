// GitHub's top referrers and popular paths: opt-in with `[stats] traffic_sources = true`.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { aggregate, mergeRepos } from "../src/aggregate.js";
import { collect } from "../src/collect.js";
import { fromLayout, loadConfig } from "../src/config.js";

const API = "https://api.github.com/repos/me/data";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (!(url in routes)) return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(JSON.stringify(routes[url]));
  };
  return calls;
}

const routes = {
  [API]: { private: false },
  [`${API}/releases?per_page=100`]: [],
  [`${API}/traffic/popular/referrers`]: [{ referrer: "github.com", count: 40, uniques: 9, extra: 1 }],
  [`${API}/traffic/popular/paths`]: [{ path: "/me/data", title: "data", count: 70, uniques: 12 }],
};

async function collectWith(trafficSources) {
  const cfg = {
    ...fromLayout({ hq: { org: { github: "me" } }, products: { data: {} } }),
    dataDir: await mkdtemp(path.join(tmpdir(), "hq-stats-")),
    trafficSources,
  };
  const calls = mock(routes);
  process.env.GITHUB_TOKEN ??= "t";
  const { snapshot } = await collect(cfg, { today: "2026-01-01", log: () => {} });
  return { gh: snapshot.repos.data.github, calls };
}

test("collect: no referrer or path calls, and no traffic_sources, unless it's turned on", async () => {
  const { gh, calls } = await collectWith(false);
  assert.equal("traffic_sources" in gh, false);
  assert.ok(!calls.some((u) => u.includes("/traffic/popular/")));
});

test("collect: traffic_sources with it turned on, as GitHub gives them", async () => {
  const { gh } = await collectWith(true);
  assert.deepEqual(gh.traffic_sources, {
    referrers: [{ referrer: "github.com", count: 40, uniques: 9 }],
    paths: [{ path: "/me/data", title: "data", count: 70, uniques: 12 }],
  });
});

test("config: [stats] traffic_sources = true turns it on; anything else leaves it off", async () => {
  for (const [value, on] of [
    ["true", true],
    ["false", false],
    ['"yes"', false],
  ]) {
    const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
    await writeFile(path.join(dir, "hq.toml"), `[org]\ngithub = "me"\n\n[stats]\ntraffic_sources = ${value}\n`);
    await writeFile(path.join(dir, "products.toml"), "[data]\n");
    assert.equal(loadConfig({ config: dir }).trafficSources, on);
  }
});

test("mergeRepos: referrers summed by site, paths put together, most viewed first", () => {
  const merged = mergeRepos([
    {
      github: {
        traffic_sources: {
          referrers: [{ referrer: "a.com", count: 2, uniques: 1 }],
          paths: [{ path: "/x", count: 1 }],
        },
      },
    },
    {
      github: {
        traffic_sources: {
          referrers: [
            { referrer: "a.com", count: 5, uniques: 2 },
            { referrer: "b.com", count: 4, uniques: 4 },
          ],
          paths: [{ path: "/y", count: 9 }],
        },
      },
    },
  ]);
  assert.deepEqual(merged.github.traffic_sources, {
    referrers: [
      { referrer: "a.com", count: 7, uniques: 3 },
      { referrer: "b.com", count: 4, uniques: 4 },
    ],
    paths: [
      { path: "/y", count: 9 },
      { path: "/x", count: 1 },
    ],
  });
});

test("build: trafficSources only while it's turned on, even if older snapshots have them", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hq-stats-"));
  await writeFile(path.join(dir, "products.toml"), "[data]\n");
  await mkdir(path.join(dir, "data", "stats"), { recursive: true });
  const ts = { referrers: [{ referrer: "a.com", count: 2, uniques: 1 }], paths: [] };
  await writeFile(
    path.join(dir, "data", "stats", "2026-01-01.json"),
    JSON.stringify({
      repos: { data: { github: { stars: 1, views: [], clones: [], release_assets: {}, traffic_sources: ts } } },
    }),
  );
  const quiet = () => {};
  for (const [value, expected] of [
    ["true", ts],
    ["false", null],
  ]) {
    await writeFile(path.join(dir, "hq.toml"), `[org]\ngithub = "me"\n\n[stats]\ntraffic_sources = ${value}\n`);
    const [c] = (await aggregate(loadConfig({ config: dir }), { live: false, log: quiet, warn: quiet })).components;
    assert.deepEqual(c.trafficSources, expected);
  }
});
