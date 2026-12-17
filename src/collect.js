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
// GitHub's top referrers and popular paths (where a repo's visitors come from, and what they read) are collected only
// with `[stats] traffic_sources = true`: they're only shown to people with push access, so publishing them is each
// org's own choice.
//
// Snapshots are keyed by repo. A product's channel figures (npm, PyPI, GHCR, HA installs, page views) go on its first
// public repo's entry; a product of several repos is put together again at build time.
//
// A `release_stats` artefact names rolling releases whose assets are replaced on every upload, so GitHub's own
// download counts restart: each keeps running totals in a download-stats.json asset (docs/data-format.md), read here.
//
// Community projects (with a `repo`, built on the org's products by other people) are snapshotted under `community`,
// apart from the org's own repos, from public sources only: no traffic, no page views.

import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { channels, isTable } from "./config.js";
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

// Open issues (pull requests excluded) by the org's issue type, lower-cased; one with none set is "unclassified".
// Null when the repo has issues disabled, so it's told apart from a repo with none open.
export function classifyIssues(issues) {
  const counts = Object.create(null);
  for (const i of issues.filter((i) => !i.pull_request)) {
    const type = i.type?.name?.toLowerCase() ?? "unclassified";
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return { ...counts };
}

// From 0.5.2: when the oldest open issue of each type (as classifyIssues names them) was opened.
export function oldestIssues(issues) {
  const oldest = Object.create(null);
  for (const i of issues.filter((i) => !i.pull_request && i.created_at)) {
    const type = i.type?.name?.toLowerCase() ?? "unclassified";
    if (!oldest[type] || i.created_at < oldest[type]) oldest[type] = i.created_at;
  }
  return { ...oldest };
}

const DISCUSSIONS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    discussions(first: 100, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number url createdAt updatedAt isAnswered authorAssociation
        category { name isAnswerable }
        comments(last: 1) { totalCount nodes { authorAssociation createdAt } }
      }
    }
  }
}`;

// A repo's open discussions, the latest 100 updated, through GraphQL (there's no REST API for them). No titles or
// logins: who last spoke is kept as their association with the repo, enough to tell a maintainer's reply from a
// user still waiting.
export async function discussions(owner, name, token) {
  const res = await get("https://api.github.com/graphql", {
    headers: { Authorization: `Bearer ${token}` },
    body: { query: DISCUSSIONS_QUERY, variables: { owner, name } },
  });
  if (res.errors?.length) throw new Error(`GraphQL: ${res.errors.map((e) => e.message).join("; ")}`);
  return (res.data?.repository?.discussions?.nodes ?? []).map((d) => {
    const last = d.comments?.nodes?.[0];
    return {
      number: d.number,
      url: d.url,
      category: d.category?.name ?? null,
      answerable: Boolean(d.category?.isAnswerable),
      answered: Boolean(d.isAnswered),
      created_at: d.createdAt,
      updated_at: d.updatedAt,
      author_association: d.authorAssociation,
      comments: d.comments?.totalCount ?? 0,
      last_comment_association: last?.authorAssociation ?? null,
      last_comment_at: last?.createdAt ?? null,
    };
  });
}

// The org's public repos, every page. Public only: a private repo's name is never written.
export async function orgRepos(org, token) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const out = [];
  for (let page = 1; ; page += 1) {
    const repos = await get(`https://api.github.com/orgs/${org}/repos?type=public&per_page=100&page=${page}`, {
      headers,
    });
    out.push(
      ...repos
        .filter((r) => r.visibility === "public" && !r.private)
        .map((r) => ({
          name: r.name,
          archived: Boolean(r.archived),
          fork: Boolean(r.fork),
          description: r.description ?? "",
          created_at: r.created_at,
          pushed_at: r.pushed_at,
          has_discussions: Boolean(r.has_discussions),
        })),
    );
    if (repos.length < 100) return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}

// A GET that answers null for a 404 (a setting, file or score that isn't there) and throws for anything else.
async function getOrNull(url, opts) {
  try {
    return await get(url, opts);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

// Where GitHub looks for a repo's security policy.
const SECURITY_POLICY = /^(\.github\/|docs\/)?security\.md$/i;

// What a public repo has in place, from public sources only: private vulnerability reporting, its own security
// policy, CodeQL and Dependabot updates running, published advisories, and its OpenSSF Scorecard score. Never
// alerts: open Dependabot, code scanning and secret scanning alerts are unfixed findings, not public.
export async function securityPosture(fullName, token) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const base = `https://api.github.com/repos/${fullName}`;
  const reporting = await getOrNull(`${base}/private-vulnerability-reporting`, { headers });
  const tree = await getOrNull(`${base}/git/trees/HEAD?recursive=1`, { headers });
  const workflows = (await getOrNull(`${base}/actions/workflows?per_page=100`, { headers }))?.workflows ?? [];
  const advisories = (await getOrNull(`${base}/security-advisories?state=published&per_page=100`, { headers })) ?? [];
  const active = workflows.filter((w) => w.state === "active");
  const published = advisories
    .map((a) => a.published_at)
    .filter(Boolean)
    .sort();
  return {
    reporting: Boolean(reporting?.enabled),
    policy: tree?.tree?.find((t) => t.type === "blob" && SECURITY_POLICY.test(t.path))?.path ?? null,
    codeql: active.some((w) => /codeql/i.test(w.path)),
    dependabot: active.some((w) => w.path === "dynamic/dependabot/dependabot-updates"),
    advisories: advisories.length,
    last_advisory: published.at(-1) ?? null,
    scorecard: await safe(async () => {
      const s = await getOrNull(`https://api.securityscorecards.dev/projects/github.com/${fullName}`);
      return s ? { score: s.score ?? null, date: s.date ?? null } : null;
    }),
  };
}

// Open issues counted and dated by type, from one call. Both null with issues off; both the error when the call fails.
async function issueFigures(url, headers) {
  const issues = url ? await safe(() => get(url, { headers })) : null;
  const from = (f) => (!Array.isArray(issues) ? issues : f(issues));
  return { issue_types: from(classifyIssues), issue_oldest: from(oldestIssues) };
}

// The 14-day top 10 referring sites and most viewed paths of a repo, as GitHub's traffic API gives them.
async function trafficSources(base, headers) {
  const referrers = await get(`${base}/traffic/popular/referrers`, { headers });
  const paths = await get(`${base}/traffic/popular/paths`, { headers });
  return {
    referrers: referrers.map((r) => ({ referrer: r.referrer, count: r.count, uniques: r.uniques })),
    paths: paths.map((p) => ({ path: p.path, title: p.title ?? "", count: p.count, uniques: p.uniques })),
  };
}

async function github(org, repo, token, { sources = false } = {}) {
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
    // From 0.5.1. A product's issues may be fewer than 100; a repo with more would need paging, as releases does.
    ...(await issueFigures(info.has_issues ? `${base}/issues?state=open&per_page=100` : null, headers)),
    // From 0.5.1: open discussions, or null with discussions off.
    discussions: info.has_discussions ? await safe(() => discussions(org, repo, token)) : null,
    // Daily breakdowns for the last 14 days; overlapping snapshots are de-duplicated by date in `build`.
    views: await safe(() => traffic("views")),
    clones: await safe(() => traffic("clones")),
    // From 0.5.2, with `[stats] traffic_sources = true`.
    ...(sources && { traffic_sources: await safe(() => trafficSources(base, headers)) }),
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

export const STATS_ASSET = "download-stats.json";

// Where a release_stats artefact's releases are, as owner/name: `home` (the product's first repo as configured, so
// its tags' keys keep one meaning across snapshots; a community project's own) unless it names a `repo`, which
// without an owner is the same owner's.
export const releaseStatsRepo = (repo, owner, home) => (!repo ? home : repo.includes("/") ? repo : `${owner}/${repo}`);

// GitHub's owner and repo names are case-insensitive.
const sameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();

// A release's key under `release_stats`: its tag, or `owner/name:tag` (lower case) for a repo other than `home`. A
// `:` can't be in a tag (git ref names exclude it) nor in a repo's name, so keys never collide. A failed check of a
// repo is keyed `artefacts.<name>:<tag>` instead: `artefacts.` isn't a valid GitHub owner, so that can't collide either.
export const releaseStatsKey = (fullName, home, tag) =>
  sameRepo(fullName, home) ? tag : `${fullName.toLowerCase()}:${tag}`;

// Every key the config asks for, each once: what `build` reads, so a tag dropped from the config stops counting and
// a tag listed twice counts once.
export const releaseStatsKeys = (ch, owner, home) => [
  ...new Set(
    ch.releaseStats.flatMap(({ tags, repo }) =>
      tags.map((tag) => releaseStatsKey(releaseStatsRepo(repo, owner, home), home, tag)),
    ),
  ),
];

// Whether a repo is public: true, or false when it's private or can't be seen (GitHub answers 404 for a private repo
// the token can't read). Any other failure (rate limit, server error, network) throws, so it can be recorded.
export async function isPublic(fullName, token, logAs = "a release_stats repo check") {
  try {
    const info = await get(`https://api.github.com/repos/${fullName}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      logAs,
    });
    return info.private === false;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

// The stats file, its backup or any other download-stats*.json: bookkeeping, never counted as downloads (reading
// the file through the API may itself count as one).
export const isStatsFile = (name) => /^download-stats.*\.json$/.test(name);

// One rolling release's running totals: its download-stats.json, by tag rather than from the latest-100 list (a
// rolling release can fall out of it), plus the downloads since the file was written (`live`). The file is written
// just before the release's assets are replaced, so the assets live now are mostly new ones: an asset whose id the
// file doesn't know adds its whole `download_count` (the next write adds the same to the totals); one it does know
// (not replaced since) adds `download_count` minus the `count` recorded, which the totals already include.
// How many days of a stats file's `daily` a snapshot keeps: enough for the last 365 days up to it.
export const RELEASE_DAILY_DAYS = 366;

// Each day's downloads per file from a stats file's optional `daily`, the last RELEASE_DAILY_DAYS days up to
// `today`, with the downloads since it was written (`added`, per file) spread evenly from the day it was written
// (`updated`) to `today`: a file not rewritten for days doesn't put them all on today. Null without a `daily`.
function releaseDaily(daily, added, updated, today) {
  if (!isTable(daily)) return null;
  const from = addDays(today, -RELEASE_DAILY_DAYS);
  const out = Object.create(null);
  const add = (day, name, n) => {
    if (!n) return;
    out[day] ??= Object.create(null);
    out[day][name] = (out[day][name] ?? 0) + n;
  };
  for (const [day, files] of Object.entries(daily)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day <= from || day > today || !isTable(files)) continue;
    for (const [name, n] of Object.entries(files))
      if (Number.isFinite(n) && n > 0 && !isStatsFile(name)) add(day, name, n);
  }
  const written = typeof updated === "string" ? updated.slice(0, 10) : "";
  const start = /^\d{4}-\d{2}-\d{2}$/.test(written) && written > from && written <= today ? written : today;
  const span = Math.round((Date.parse(today) - Date.parse(start)) / 86_400_000) + 1;
  for (const [name, n] of Object.entries(added)) {
    for (let d = 0; d < span; d += 1) add(addDays(start, d), name, n / span);
  }
  return Object.fromEntries(Object.entries(out).map(([day, files]) => [day, { ...files }]));
}

export async function releaseStats(fullName, tag, token, today = new Date().toISOString().slice(0, 10)) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const base = `https://api.github.com/repos/${fullName}`;
  let release;
  try {
    release = await get(`${base}/releases/tags/${encodeURIComponent(tag)}`, { headers });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404)
      throw new Error(`no release tagged ${tag} in ${fullName}`, { cause: e });
    throw e;
  }
  const assets = release.assets ?? [];
  const file = assets.find((a) => a.name === STATS_ASSET);
  if (!file) throw new Error(`no ${STATS_ASSET} in release ${tag}`);
  const stats = JSON.parse(
    await get(`${base}/releases/assets/${file.id}`, {
      headers: { ...headers, Accept: "application/octet-stream" },
      raw: true,
    }),
  );
  const totals = stats?.totals?.files;
  if (!isTable(totals)) throw new Error(`${STATS_ASSET} in release ${tag} has no totals.files`);
  // Null prototype: asset names are arbitrary, `constructor` included.
  const files = Object.assign(
    Object.create(null),
    Object.fromEntries(Object.entries(totals).filter(([name, n]) => Number.isFinite(n) && !isStatsFile(name))),
  );
  const known = new Map(
    Object.entries(isTable(stats.assets) ? stats.assets : {})
      .filter(([, seen]) => Number.isFinite(seen?.count))
      .map(([name, seen]) => [seen.id, { name, count: seen.count }]),
  );
  let live = 0;
  const added = Object.create(null);
  for (const a of assets) {
    if (isStatsFile(a.name) || !Number.isFinite(a.download_count)) continue;
    const seen = known.get(a.id);
    const more = seen ? Math.max(0, a.download_count - seen.count) : a.download_count;
    if (!more) continue;
    const name = seen?.name ?? a.name;
    files[name] = (files[name] ?? 0) + more;
    added[name] = (added[name] ?? 0) + more;
    live += more;
  }
  const daily = releaseDaily(stats.daily, added, stats.updated, today);
  return {
    updated: stats.updated ?? null,
    files: { ...files },
    total: Object.values(files).reduce((n, c) => n + c, 0),
    live,
    ...(daily && { daily }),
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

  const out = {
    collected_at: new Date().toISOString().replace(/\.\d+Z$/, "+00:00"),
    // From 0.5.1: every public repo of the org, configured or not, so a new one can be spotted.
    org_repos: await safe(() => orgRepos(org.github, token)),
    repos: {},
  };
  // The channels a product or community project publishes to, onto its snapshot entry. `home` is the repo, as
  // owner/name, for release stats without a `repo` of their own; `homePublic`, whether this run has already found it
  // public. `label` names the product or project in logs.
  const addChannels = async (entry, ch, owner, { home, homePublic, label }) => {
    if (ch.npm.length) entry.npm = await safe(() => summed(npm, ch.npm));
    if (ch.pypi.length) entry.pypi = await safe(() => summed(pypi, ch.pypi));
    if (ch.ghcr.length) entry.ghcr = await safe(() => summed((image) => ghcr(owner, image), ch.ghcr));
    if (ch.haDomains.length && !haInstalls.error) entry.ha_installs = haTotal(haInstalls, ch.haDomains);
    if (ch.releaseStats.length) {
      const stats = Object.create(null);
      for (const { name, tags, repo } of ch.releaseStats) {
        const fullName = releaseStatsRepo(repo, owner, home);
        // Read only from a repo confirmed public. A private one is left out, and no log names it (public repos' Actions
        // logs are public); a failed check is an error per tag, keyed by the artefact rather than the repo.
        if (!homePublic || !sameRepo(fullName, home)) {
          let visible;
          try {
            visible = await isPublic(fullName, token, `${label} artefacts.${name}`);
          } catch (e) {
            for (const tag of tags) stats[`artefacts.${name}:${tag}`] = { error: `repo lookup failed: ${e.message}` };
            continue;
          }
          if (!visible) {
            console.warn(`hq-stats: ${label} artefacts.${name}: its repo isn't public or can't be seen; skipped`);
            continue;
          }
        }
        for (const tag of tags) {
          const key = releaseStatsKey(fullName, home, tag);
          if (!(key in stats)) stats[key] = await safe(() => releaseStats(fullName, tag, token, today));
        }
      }
      if (Object.keys(stats).length) entry.release_stats = { ...stats };
    }
  };
  for (const product of cfg.products) {
    let home = null;
    let homeName = null;
    for (const name of product.repos) {
      const gh = await safe(() => github(org.github, name, token, { sources: cfg.trafficSources }));
      if (gh === null) continue;
      out.repos[name] = { github: gh };
      // From 0.5.1. Per repo, not per product: each repo has its own settings, workflows and advisories.
      if (!gh.error) out.repos[name].security = await safe(() => securityPosture(`${org.github}/${name}`, token));
      home ??= out.repos[name];
      homeName ??= name;
    }
    if (!home) continue;
    // How the platform rates it (Home Assistant's quality scale, the SignalK plugin registry): src/health.js.
    const rated = await productHealth(org.github, homeName, product, health);
    if (rated) home.health = rated;
    const ch = channels(product);
    await addChannels(home, ch, org.github, {
      home: `${org.github}/${product.repos[0]}`,
      homePublic: homeName === product.repos[0] && !home.github.error,
      label: product.id,
    });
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
    await addChannels(entry, channels(e), e.repo.split("/")[0], {
      home: e.repo,
      homePublic: !gh.error,
      label: `community.${e.id}`,
    });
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
      ...(v?.error && k !== "release_stats" ? [`${n}.${k}`] : []), // its tags are checked below, and one can be "error"
      ...(k === "github"
        ? ["views", "clones", "issue_types", "issue_oldest", "discussions", "traffic_sources"]
            .filter((t) => v?.[t]?.error)
            .map((t) => `${n}.github.${t}`)
        : []),
      ...(k === "release_stats"
        ? Object.keys(v)
            .filter((tag) => v[tag]?.error)
            .map((tag) => `${n}.release_stats.${tag}`)
        : []),
    ]),
  );
  if (out.org_repos?.error) errors.unshift("org_repos");
  const shown = path.relative(process.cwd(), dest);
  log(`wrote ${shown.startsWith("..") ? dest : shown}${errors.length ? `; errors: ${errors.join(", ")}` : ""}`);
  return { dest, snapshot: out, errors };
}
