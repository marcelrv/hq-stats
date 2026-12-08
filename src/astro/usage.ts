import { config, stats as raw } from "virtual:hq-stats";
import type { ReleaseFile, ReleaseFiles, Stats } from "./types";

const stats = raw as Stats;
// Product lines in display order as [id, name], then the org's own lines (its sites, HQ itself).
export const LINES = config.lines;
export const ORG_LINES = config.orgLines;
/** @deprecated 0.2's name for LINES */
export const FAMILIES = LINES;
export const ORG = config.org;

// A link inside the Usage pages: `path` is relative to where they're mounted (e.g. '/', 'page-views/').
export const usageHref = (path = "/") =>
  `${import.meta.env.BASE_URL.replace(/\/$/, "")}${config.base}/${path.replace(/^\//, "")}`;

export type Daily = Record<string, number>;
export type { CommunityProject, Component, Website } from "./types";
export type Channel = "hacs" | "npm" | "pypi" | "ghcr" | "releases";

// Channel order is the categorical slot order (validated as adjacent pairs for stacked bars).
export const CHANNELS: { id: Channel; label: string; slot: number; note: string }[] = [
  {
    id: "hacs",
    label: "HACS / Marketplace",
    slot: 1,
    note: "release zip downloads by HACS (the Home Assistant Marketplace from 2026.11): installs and updates, not unique users",
  },
  { id: "npm", label: "npm", slot: 2, note: "npm registry downloads, including the SignalK app store, CI and mirrors" },
  { id: "pypi", label: "PyPI", slot: 3, note: "PyPI downloads without mirrors (pypistats.org)" },
  { id: "ghcr", label: "Container pulls", slot: 4, note: "GitHub Container Registry pulls" },
  {
    id: "releases",
    label: "Release downloads",
    slot: 5,
    note: "downloads of rolling GitHub release assets (download-stats.json)",
  },
];

export const data = stats;
export const lineLabel = (line: string) => [...LINES, ...ORG_LINES].find(([l]) => l === line)?.[1] ?? line;
/** @deprecated 0.2's name for lineLabel */
export const familyLabel = lineLabel;
// A component's or website's line; stats.json from before 0.3 only has `family`.
export const lineOf = (x: { line?: string | null; family?: string | null }) => x.line ?? x.family ?? null;

export type ChartSpec = {
  type: "bar" | "line";
  stacked?: boolean;
  horizontal?: boolean; // bars along the x axis, one labelled row per category (long names)
  labels: string[];
  datasets: {
    label: string;
    slot: number;
    data: (number | null)[];
    type?: "bar" | "line";
    extra?: (string | null)[];
  }[];
  yLabel?: string;
};

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

function weekStart(date: string) {
  const t = Date.parse(date);
  return iso(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY);
}

function dateRange(from: string, to: string) {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY) out.push(iso(t));
  return out;
}

// Stacked series (downloads by channel, page views by kind of site). Weekly buckets run Monday to Sunday;
// the current, incomplete week is left out. Daily view covers the last 90 days.
export function stackedSpecs(groups: { label: string; slot: number; daily: Daily }[], unit: string) {
  const present = groups.filter((g) => Object.keys(g.daily).length);
  const allDates = present.flatMap((g) => Object.keys(g.daily)).sort();
  if (!allDates.length) return null;
  const last = allDates.at(-1)!;
  const days = dateRange(allDates[0], last);

  const lastFullWeek = iso(Date.parse(weekStart(last)) - 7 * DAY);
  const weeks = [...new Set(days.map(weekStart))].filter((w) => w <= lastFullWeek);
  const weekly: ChartSpec = {
    type: "bar",
    stacked: true,
    labels: weeks,
    datasets: present.map((g) => {
      const sums: Record<string, number> = {};
      for (const [d, v] of Object.entries(g.daily)) sums[weekStart(d)] = (sums[weekStart(d)] ?? 0) + v;
      return { label: g.label, slot: g.slot, data: weeks.map((w) => (w in sums ? Math.round(sums[w]) : null)) };
    }),
    yLabel: `${unit} per week`,
  };
  const recent = days.slice(-90);
  const daily: ChartSpec = {
    type: "bar",
    stacked: true,
    labels: recent,
    datasets: present.map((g) => ({
      label: g.label,
      slot: g.slot,
      data: recent.map((d) => (d in g.daily ? Math.round(g.daily[d]) : null)),
    })),
    yLabel: `${unit} per day`,
  };
  // Too few full weeks for a weekly chart to say anything: show daily only.
  return { weekly: weeks.length >= 2 ? weekly : null, daily, groups: present.map((g) => g.label) };
}

// Downloads across channels are additive, so they stack.
export function downloadsSpecs(series: Partial<Record<Channel, Daily>>) {
  const channels = CHANNELS.filter((c) => series[c.id] && Object.keys(series[c.id]!).length);
  const specs = stackedSpecs(
    channels.map((c) => ({ label: c.label, slot: c.slot, daily: series[c.id]! })),
    "Downloads",
  );
  return specs && { weekly: specs.weekly ?? specs.daily, daily: specs.daily, channels: channels.map((c) => c.id) };
}

// Page views: product websites (docs sites) and the org's own (www, the HQ site), stacked.
export const VIEWS_NOTE =
  "Page views counted by GoatCounter on each website: cookieless, bots excluded, and one count per page per visitor session, so a reload or return visit the same day may not count again";

export const REPO_VIEWS_NOTE =
  "Views of each product's repo on github.com, from GitHub's traffic API: one count per page load, with unique visitors counted per day";

// GitHub repo page views per component, as a page-views source alongside the websites. GitHub reports views and
// unique visitors per day; the 7- and 30-day visitor figures add up the days, so someone who comes back on another
// day counts again. Days run to the day before the snapshot, as the snapshot's own day is partial.
export function repoViewRows() {
  const today = stats.snapshotDate;
  if (!today) return [];
  const from = (days: number) => iso(Date.parse(today) - days * DAY);
  const total = (series: Record<string, { count: number; uniques: number }>, days: number, key: "count" | "uniques") =>
    Object.entries(series)
      .filter(([d]) => d > from(days) && d <= today)
      .reduce((n, [, v]) => n + v[key], 0);
  return stats.components
    .map((c) => {
      const series = c.repoViews as Record<string, { count: number; uniques: number }>;
      if (!Object.keys(series).length) return null;
      return {
        id: c.id,
        url: c.url,
        daily: Object.fromEntries(Object.entries(series).map(([d, v]) => [d, v.count])) as Daily,
        views7: total(series, 7, "count"),
        views30: total(series, 30, "count"),
        visitors7: total(series, 7, "uniques"),
        visitors30: total(series, 30, "uniques"),
      };
    })
    .filter((r) => r !== null)
    .sort((a, b) => b.views30 - a.views30);
}

export function pageViewSpecs(sites: { product: boolean; daily: Daily }[], repos: { daily: Daily }[] = []) {
  const sum = (list: { daily: Daily }[]) => {
    const out: Daily = {};
    for (const s of list) for (const [d, v] of Object.entries(s.daily)) out[d] = (out[d] ?? 0) + v;
    return out;
  };
  // GitHub traffic goes back further than GoatCounter: start the chart where the websites' counting did.
  const firstSiteDay = sites.flatMap((s) => Object.keys(s.daily)).sort()[0];
  const repoDaily = Object.fromEntries(Object.entries(sum(repos)).filter(([d]) => !firstSiteDay || d >= firstSiteDay));
  return stackedSpecs(
    [
      { label: "Product sites", slot: 1, daily: sum(sites.filter((s) => s.product)) },
      { label: "Organisation sites", slot: 2, daily: sum(sites.filter((s) => !s.product)) },
      { label: "GitHub repos", slot: 3, daily: repoDaily },
    ],
    "Page views",
  );
}

export function viewsViews(specs: { weekly: ChartSpec | null; daily: ChartSpec }): Record<string, ChartSpec> {
  return specs.weekly ? { Weekly: specs.weekly, Daily: specs.daily } : { Daily: specs.daily };
}

// The org-wide view: every component's channels added together, per channel. Pass `stats.community` for the
// community projects' own view; the two are never added together.
export function combinedDownloads(list: { downloads: Partial<Record<Channel, Daily>> }[] = stats.components) {
  const combined: Partial<Record<Channel, Daily>> = {};
  for (const c of list) {
    for (const [channel, daily] of Object.entries(c.downloads) as [Channel, Daily][]) {
      const target = (combined[channel] ??= {});
      for (const [d, v] of Object.entries(daily)) target[d] = (target[d] ?? 0) + v;
    }
  }
  return combined;
}

export function lineSpec(series: Daily, label: string, yLabel: string): ChartSpec | null {
  const dates = Object.keys(series).sort();
  if (dates.length < 2) return null;
  return { type: "line", labels: dates, datasets: [{ label, slot: 1, data: dates.map((d) => series[d]) }], yLabel };
}

// GitHub traffic per day: a count as bars and its unique visitors or cloners as a line.
export function trafficSpec(
  series: Record<string, { count: number; uniques: number }>,
  labels: [string, string] = ["Clones", "Unique cloners"],
): ChartSpec | null {
  const dates = Object.keys(series).sort();
  if (dates.length < 2) return null;
  return {
    type: "bar",
    labels: dates,
    datasets: [
      { label: labels[0], slot: 1, data: dates.map((d) => series[d].count) },
      { label: labels[1], slot: 2, type: "line", data: dates.map((d) => series[d].uniques) },
    ],
    yLabel: "Per day",
  };
}

function versionKey(v: string) {
  return v
    .replace(/^v/i, "")
    .split(/[.\-+]/)
    .map((p) => (/^\d+$/.test(p) ? p.padStart(6, "0") : `~${p}`))
    .join(".");
}
const byVersion = (a: string, b: string) => {
  const ka = versionKey(a);
  const kb = versionKey(b);
  // A pre-release (beta1) sorts before its release: compare numerically, then let shorter win.
  const pa = ka.split(".");
  const pb = kb.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === undefined) return pb[i].startsWith("~") ? 1 : -1;
    if (pb[i] === undefined) return pa[i].startsWith("~") ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
};

// Oldest to newest, the newest `limit - 1` versions and the rest folded into "Older".
function foldVersions<T extends { version: string; value: number }>(rows: T[], limit: number) {
  const sorted = [...rows].sort((a, b) => byVersion(a.version, b.version));
  if (sorted.length <= limit) return sorted;
  const older = sorted.slice(0, sorted.length - limit + 1);
  return [
    { ...older[0], version: "Older", value: older.reduce((s, r) => s + r.value, 0) },
    ...sorted.slice(-(limit - 1)),
  ];
}

export function hacsVersionSpec(
  rows: { version: string; downloads: number; last7: number | null }[],
): ChartSpec | null {
  if (!rows.length) return null;
  const folded = foldVersions(
    rows.map((r) => ({ ...r, value: r.downloads })),
    16,
  );
  return {
    type: "bar",
    labels: folded.map((r) => r.version),
    datasets: [
      {
        label: "Downloads",
        slot: 1,
        data: folded.map((r) => r.value),
        extra: folded.map((r) => (r.version !== "Older" && r.last7 != null ? `${r.last7} in the last 7 days` : null)),
      },
    ],
    yLabel: "Downloads, all time",
  };
}

// The windows each rolling release's chart can show, besides all time.
const FILE_WINDOWS = [
  { name: "Last 365 days", key: "last365", days: 365 },
  { name: "Last 30 days", key: "last30", days: 30 },
  { name: "Last 7 days", key: "last7", days: 7 },
  { name: "Last day", key: "last1", days: 1 },
] as const;

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

// One rolling release's files as a chart per window, most downloaded first in each: all time, with the last
// 7 days on hover, then each window once there are two reads, with the all-time figure on hover. A window
// longer than the history counts from its start, and the caption says so when that leaves downloads out.
export function releaseFileViews(r: ReleaseFiles): { views: Record<string, ChartSpec>; caption: string } | null {
  if (!r.files.length) return null;
  const spec = (value: (f: ReleaseFile) => number, extra: (f: ReleaseFile) => string | null, yLabel: string) => {
    const files = [...r.files].sort((a, b) => value(b) - value(a) || b.downloads - a.downloads);
    return {
      type: "bar",
      horizontal: true,
      labels: files.map((f) => f.file),
      datasets: [{ label: "Downloads", slot: 5, data: files.map(value), extra: files.map(extra) }],
      yLabel,
    } satisfies ChartSpec;
  };
  const views: Record<string, ChartSpec> = {
    "All time": spec(
      (f) => f.downloads,
      (f) => (f.last7 != null ? `${f.last7} in the last 7 days` : null),
      "Downloads, all time",
    ),
  };
  const windowed = r.files.every((f) => FILE_WINDOWS.every((w) => f[w.key] != null));
  if (windowed) {
    for (const w of FILE_WINDOWS) {
      views[w.name] = spec(
        (f) => f[w.key] ?? 0,
        (f) => `${fmt(f.downloads)} all time`,
        `Downloads, ${w.name.toLowerCase()}`,
      );
    }
  }
  const history = daysBetween(r.since, r.latest);
  const caption =
    "Downloads of each file in this rolling release, from its download-stats.json." +
    (!windowed
      ? ` Only one reading so far (${r.latest}), so only the all-time totals; the other periods follow from the next one.`
      : history < 365 && r.files.some((f) => (f.last365 ?? 0) < f.downloads)
        ? ` Counted from ${r.since}, so a period longer than that shows only the downloads since then.`
        : "");
  return { views, caption };
}

export function haVersionSpec(versions: Record<string, number> | null): ChartSpec | null {
  if (!versions || !Object.keys(versions).length) return null;
  const folded = foldVersions(
    Object.entries(versions).map(([version, value]) => ({ version, value })),
    12,
  );
  return {
    type: "bar",
    labels: folded.map((r) => r.version),
    datasets: [{ label: "Installations", slot: 1, data: folded.map((r) => r.value) }],
    yLabel: "Installations reporting",
  };
}

export const fmt = (n: number | null | undefined) =>
  n == null ? "–" : new Intl.NumberFormat("en-GB").format(Math.round(n));
export const signed = (n: number | null | undefined) => (n == null ? "" : n > 0 ? `+${n}` : n < 0 ? `${n}` : "±0");
