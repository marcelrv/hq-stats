// Daily snapshot of every public repo of every product in the config: <data_dir>/YYYY-MM-DD.json.
//
// Deterministic, no AI. Run it daily: GitHub keeps traffic (repo views, clones) for 14 days only, so anything
// not snapshotted is lost. Trends come from the accumulated snapshots (`hq-stats build`).
//
// Private repos are skipped entirely, not even their name is written: stats are for open source products.
//
// Tokens:
//   GITHUB_TOKEN (or GH_TOKEN, or `gh auth token`): read access to the repos, plus "Administration: read" for the
//     traffic API. Without traffic access, views and clones are recorded as errors and the rest still works.
//   GOATCOUNTER_TOKEN: an API key with "Read statistics", for products with a `website` artefact. Optional.
//
// Snapshots are keyed by repo. A product's channel figures (npm, PyPI, GHCR, HA installs, page views) go on its first
// public repo's entry; a product of several repos is put together again at build time.
//
// Community projects (with a `repo`, built on the org's products by other people) are snapshotted under `community`,
// apart from the org's own repos, from public sources only: no traffic, no page views.

import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { channels } from "./config.js";
import { healthSources, productHealth } from "./health.js";
import { get, HttpError, sleep } from "./http.js";

export function githubToken() {
  const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (env) return env;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("needs GITHUB_TOKEN (or GH_TOKEN, or a logged-in gh CLI)");
  }
}

// A failed source is recorded as { error } so one bad channel never loses the rest of the snapshot.
async function safe(fn) {
  try {
    return await fn();
  } catch (e) {
    return { error: e.message };
  }
}

async function github(org, repo, token) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const base = `https://api.github.com/repos/${org}/${repo}`;
  const info = await get(base, { headers });
  if (info.private) return null;
  const releases = await get(`${base}/releases?per_page=100`, { headers });
  const traffic = async (kind) => (await get(`${base}/traffic/${kind}`, { headers }))[kind] ?? [];
  return {
    description: info.description ?? "",
    archived: Boolean(info.archived),
    stars: info.stargazers_count,
    forks: info.forks_count,
    watchers: info.subscribers_count,
    open_issues_and_prs: info.open_issues_count,
    // Daily breakdowns for the last 14 days; overlapping snapshots are de-duplicated by date in `build`.
    views: await safe(() => traffic("views")),
    clones: await safe(() => traffic("clones")),
    release_assets: Object.fromEntries(
      releases.map((r) => [r.tag_name, Object.fromEntries(r.assets.map((a) => [a.name, a.download_count]))]),
    ),
  };
}

// A community project: someone else's public repo, so only what anyone can read. Null when private.
async function communityGithub(fullName, token) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const base = `https://api.github.com/repos/${fullName}`;
  const info = await get(base, { headers });
  if (info.private) return null;
  const releases = await get(`${base}/releases?per_page=100`, { headers });
  const latest = releases.find((r) => !r.draft && !r.prerelease);
  return {
    description: info.description ?? "",
    archived: Boolean(info.archived),
    license: info.license?.spdx_id ?? null,
    stars: info.stargazers_count,
    forks: info.forks_count,
    latest_release: latest ? { tag: latest.tag_name, date: latest.published_at, url: latest.html_url } : null,
    release_assets: Object.fromEntries(
      releases.map((r) => [r.tag_name, Object.fromEntries(r.assets.map((a) => [a.name, a.download_count]))]),
    ),
  };
}

// Community entries that are projects (not blogs) with a GitHub repo.
export const communityProjects = (cfg) => cfg.community.filter((e) => e.kind === "project" && e.repo);

// A package name as a path segment of the npm downloads API: `@scope/name` -> `@scope%2Fname`.
export const npmPath = (pkg) =>
  pkg.startsWith("@") ? `@${encodeURIComponent(pkg.slice(1))}` : encodeURIComponent(pkg);

async function npm(pkg) {
  const q = npmPath(pkg);
  const week = await get(`https://api.npmjs.org/downloads/point/last-week/${q}`);
  const month = await get(`https://api.npmjs.org/downloads/point/last-month/${q}`);
  return { last_week: week.downloads ?? null, last_month: month.downloads ?? null };
}

async function pypi(pkg) {
  const { data } = await get(`https://pypistats.org/api/packages/${pkg.toLowerCase()}/recent`);
  return { last_day: data.last_day, last_week: data.last_week, last_month: data.last_month };
}

// A renamed package counts its former names too: the figures are summed across them.
async function summed(fetch, names) {
  const all = await Promise.all(names.map(fetch));
  return Object.fromEntries(
    Object.keys(all[0]).map((k) => [k, all.some((r) => r[k] == null) ? null : all.reduce((s, r) => s + r[k], 0)]),
  );
}

const haTotal = (haInstalls, domains) => {
  const found = domains.map((d) => haInstalls[d]?.total).filter(Number.isFinite);
  return found.length ? found.reduce((a, b) => a + b, 0) : null;
};

// No public API for GHCR pull counts: the package page carries the lifetime total in a title attribute.
// Trends come from deltas between snapshots.
async function ghcr(org, image) {
  const html = await get(`https://github.com/${org}/${image}/pkgs/container/${image}`, { raw: true });
  const total = html.match(/Total downloads<\/span>\s*<h3 title="(\d+)"/);
  return { total: total ? Number(total[1]) : null };
}

// Page views per day for the 14 complete days before today, and the top pages of the last 30. Overlapping
// windows, like GitHub traffic, so a missed run loses nothing. GoatCounter counts one view per page per visitor
// session, bots excluded.
// A failure records which call failed and the start of GoatCounter's error body, e.g.
// `HTTP 404 on stats/hits: {"error":"..."}`. 404s are retried: a site has returned them on some days and data on
// others, with the same token and config.
async function goatcounter(code, token, today) {
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const base = `https://${code}.goatcounter.com/api/v0/stats`;
  const day = (n) => `${addDays(today, -n)}T00:00:00Z`;
  const call = async (name, query) => {
    try {
      return await get(`${base}/${name}?${query}`, { headers, retryOn: [404] });
    } catch (e) {
      const body = e instanceof HttpError && e.body ? `: ${e.body}` : "";
      throw new Error(`${e.message} on stats/${name}${body}`, { cause: e });
    }
  };
  const total = await call("total", `start=${day(14)}&end=${day(0)}`);
  await sleep(300); // GoatCounter allows 4 requests a second
  const hits = await call("hits", `start=${day(30)}&end=${day(0)}&limit=10`);
  await sleep(300);
  return {
    site: code,
    daily: Object.fromEntries((total.stats ?? []).filter((d) => d.day < today).map((d) => [d.day, d.daily])),
    top_pages_30d: (hits.hits ?? []).map((x) => ({ path: x.path, title: x.title ?? "", count: x.count })),
  };
}

export const addDays = (date, n) => new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10);

// Stable output: keys sorted at every level, so a day's snapshot diffs cleanly against the last.
export function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys(value[k])]),
    );
  }
  return value;
}

export async function collect(cfg, { today = new Date().toISOString().slice(0, 10), log = console.log } = {}) {
  const { org } = cfg;
  const token = githubToken();
  const gcToken = process.env.GOATCOUNTER_TOKEN;
  const haInstalls = await safe(() => get("https://analytics.home-assistant.io/custom_integrations.json"));
  const health = await healthSources(cfg.products);

  const out = { collected_at: new Date().toISOString().replace(/\.\d+Z$/, "+00:00"), repos: {} };
  // The channels a product or community project publishes to, onto its snapshot entry.
  const addChannels = async (entry, ch, owner) => {
    if (ch.npm.length) entry.npm = await safe(() => summed(npm, ch.npm));
    if (ch.pypi.length) entry.pypi = await safe(() => summed(pypi, ch.pypi));
    if (ch.ghcr.length) entry.ghcr = await safe(() => summed((image) => ghcr(owner, image), ch.ghcr));
    if (ch.haDomains.length && !haInstalls.error) entry.ha_installs = haTotal(haInstalls, ch.haDomains);
  };
  for (const product of cfg.products) {
    let home = null;
    let homeName = null;
    for (const name of product.repos) {
      const gh = await safe(() => github(org.github, name, token));
      if (gh === null) continue;
      out.repos[name] = { github: gh };
      home ??= out.repos[name];
      homeName ??= name;
    }
    if (!home) continue;
    // How the platform rates it (Home Assistant's quality scale, the SignalK plugin registry): src/health.js.
    const rated = await productHealth(org.github, homeName, product, health);
    if (rated) home.health = rated;
    const ch = channels(product);
    await addChannels(home, ch, org.github);
    if (ch.goatcounter) {
      home.goatcounter = gcToken
        ? await safe(() => goatcounter(ch.goatcounter, gcToken, today))
        : { error: "no GOATCOUNTER_TOKEN" };
    }
  }

  const community = communityProjects(cfg);
  if (community.length) out.community = {};
  for (const e of community) {
    const gh = await safe(() => communityGithub(e.repo, token));
    if (gh === null) continue;
    const entry = { github: gh };
    await addChannels(entry, channels(e), e.repo.split("/")[0]);
    out.community[e.id] = entry;
  }

  const dest = path.join(cfg.dataDir, `${today}.json`);
  await mkdir(cfg.dataDir, { recursive: true });
  await writeFile(dest, `${JSON.stringify(sortKeys(out), null, 1)}\n`);
  const sections = [
    ...Object.entries(out.repos),
    ...Object.entries(out.community ?? {}).map(([n, e]) => [`community.${n}`, e]),
  ];
  const errors = sections.flatMap(([n, e]) =>
    Object.entries(e).flatMap(([k, v]) => [
      ...(v?.error ? [`${n}.${k}`] : []),
      ...(k === "github" ? ["views", "clones"].filter((t) => v?.[t]?.error).map((t) => `${n}.github.${t}`) : []),
    ]),
  );
  const shown = path.relative(process.cwd(), dest);
  log(`wrote ${shown.startsWith("..") ? dest : shown}${errors.length ? `; errors: ${errors.join(", ")}` : ""}`);
  return { dest, snapshot: out, errors };
}
