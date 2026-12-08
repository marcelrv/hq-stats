# Data formats

hq-stats writes two kinds of file. Both are public by design and versioned with the package: a breaking change
to either is a major version of `@rhizomatics/hq-stats`. Adding fields is not breaking; ignore what you don't know.

Dates are `YYYY-MM-DD` in UTC. A **daily series** is an object from date to that day's figure.

## Daily snapshot: `<data_dir>/YYYY-MM-DD.json`

Written by `hq-stats collect`, one per day, keys sorted. Holds raw counters as the sources report them; the
aggregate turns them into series.

```jsonc
{
  "collected_at": "2026-11-19T04:23:00+00:00",
  "repos": {
    "<repo>": {
      "github": {
        "description": "…",
        "archived": false, // from 0.1.0
        "stars": 25,
        "forks": 3,
        "watchers": 4,
        "open_issues_and_prs": 7,
        "views": [{ "timestamp": "2026-11-05T00:00:00Z", "count": 12, "uniques": 4 }], // last 14 days
        "clones": [{ "timestamp": "2026-11-05T00:00:00Z", "count": 30, "uniques": 9 }], // last 14 days
        "release_assets": { "<tag>": { "<asset name>": 123 } }, // lifetime download counts, latest 100 releases
      },
      "npm": { "last_week": 120, "last_month": 480 },
      "pypi": { "last_day": 10, "last_week": 70, "last_month": 300 },
      "ghcr": { "total": 88551 }, // lifetime pulls
      "ha_installs": 96, // Home Assistant installs reporting the integration
      "release_stats": {
        // from 0.5.0: per tag of a release_stats artefact, from its download-stats.json (below); a tag in another
        // repo than the product's first is keyed "<owner>/<repo>:<tag>", and only read when that repo is public. When checking
        // that failed, each of its tags is { "error" } under "artefacts.<name>:<tag>"
        "<tag>": {
          "updated": "2026-11-22T21:10:03Z", // when the file was written
          "files": { "<asset name>": 87 }, // lifetime downloads per file: the file's totals plus `live`
          "total": 130,
          "live": 7, // downloads since the file was written (below)
          // from 0.6.0, when the file has a `daily`: its last 366 days, with `live` spread from `updated` to the read
          "daily": { "2026-11-22": { "<asset name>": 5 } },
        },
      },
      "health": {
        // from 0.4.0: how its platform rates it, when it does (src/health.js)
        "homeassistant": {
          "domain": "<domain>",
          "declared": "silver", // manifest.json's quality_scale, or null
          "assessed": "silver", // what quality_scale.yaml adds up to, or null below bronze
          "next": { "tier": "gold", "todo": ["diagnostics"] }, // null at platinum
          "assessment_url": "https://github.com/…/quality_scale.yaml",
        },
        "signalk": {
          "package": "@scope/plugin",
          "version": "1.2.0",
          "score": 95, // out of 100
          "badges": ["compatible", "tested"],
          "test_status": "passing",
          "plugin_ci": "ok",
          "last_tested": "2026-11-18T09:28:13Z",
          "url": "https://signalk.org/signalk-plugin-registry/#…",
        },
      },
      "goatcounter": {
        "site": "<code>",
        "daily": { "2026-11-18": 7 }, // the 14 complete days before the snapshot
        "top_pages_30d": [{ "path": "/", "title": "…", "count": 9 }],
      },
    },
  },
}
```

- `repos` is keyed by repo, not product. A product's channel objects (`npm`, `pypi`, `ghcr`, `ha_installs`,
  `goatcounter`) are on its first public repo's entry; `build` puts a product of several repos together again.
- `community` (from 0.2.0, only when there are community projects): one entry per community project, keyed by its
  id, holding `github` (`description`, `archived`, `license`, `stars`, `forks`,
  `latest_release` as `{ tag, date, url }` or null, `release_assets`) and the same channel objects as a repo
  (`npm`, `pypi`, `ghcr`, `ha_installs`). No traffic or page views.
- Only public repos appear, ours or community. A channel appears only if the product has an artefact it counts.
- A source that failed is `{ "error": "<message>" }` in place of its object (also `views` and `clones` on their
  own, e.g. without traffic access, and each tag of `release_stats`, e.g. a missing release or
  `download-stats.json`).
- GitHub traffic and GoatCounter windows overlap from one snapshot to the next; the latest snapshot to mention a
  day wins, and a snapshot's own day is ignored as partial.

## Release download stats: `download-stats.json`

From 0.5.0. A rolling release (one whose assets are replaced on every upload, keeping their download URLs) loses
its download counts each time: GitHub deletes the old asset and counts the new one from zero. So its publishing
workflow keeps running totals in an asset of the release itself, `download-stats.json`, updated just before each
upload. `hq-stats collect` reads it for every tag of a `release_stats` artefact.

```jsonc
{
  "release": "nws-currents-latest",
  "updated": "2026-11-22T21:10:03Z",
  "totals": {
    "all": 123,
    "files": { "some_region_currents.grb2": 80, "other_region_currents.grb2": 43 }, // lifetime, only ever goes up
  },
  "daily": { "2026-11-22": { "some_region_currents.grb2": 5 } }, // optional: downloads per day and file
  "assets": { "some_region_currents.grb2": { "id": 123456, "count": 3 } }, // each asset's id and count when written
}
```

- `totals.files` is what hq-stats uses: each file's downloads over all its uploads, **including** the
  `assets[name].count` of the asset live when the file was written.
- `daily` (optional, from 0.6.0) gives each file's downloads per day, so the product page's periods per file (the
  last 365, 30 and 7 days and the last day) are right from the first read, including downloads from before
  hq-stats read the release. Without it they come from the difference between hq-stats' own reads.
- `assets` lets hq-stats add the downloads since the file was written. Uploading replaces the assets just after,
  so most have new ids: an asset whose id isn't in `assets` adds its whole `download_count` (under its own name),
  and one whose id is (not replaced since) adds its `download_count` minus `count` (under the name recorded).
- Files named `download-stats*.json` (the file itself, a backup) are bookkeeping: never counted, in `totals.files`
  or live. Reading the file through the API may count as a download of it.
- How to update it: for each asset except those, add its `download_count` minus the `count` recorded for the same
  id, or its whole `download_count` when its id is new (the file was replaced); then record each asset's id and
  count.
  [release_download_stats.py](https://github.com/marcelrv/signalk-router-data/blob/main/scripts/release_download_stats.py)
  does this in stdlib Python with the `gh` CLI, run by the workflow just before `gh release upload --clobber`.

In `stats.json` the tags' totals are summed into one `releases` channel, turned into daily figures like GHCR's.

Each tag also has an entry in its component's `releaseFiles` (an empty list without `release_stats`): `latest` is
the latest read, and each file has its lifetime `downloads` and `last1` … `last365`, the downloads in the 1, 7, 30
and 365 days up to `latest`. With a `daily` in the latest read they come from it, so even the first read has them,
and `since` is its first day. Without one they come from the difference between reads: null with a single read,
and `since` is the first read. A period longer than the history counts what is known.

## Aggregate: `stats.json`

Written by `hq-stats build`. What the pages show, and the interface for your own pages. TypeScript types are in
[src/astro/types.ts](../src/astro/types.ts).

```jsonc
{
  "format": 2, // 1 before 0.3.0
  "generatedAt": "2026-11-19T06:00:00.000Z",
  "org": { "name": "My Org", "github": "my-org" },
  "snapshotDate": "2026-11-19", // the latest snapshot
  "firstSnapshot": "2026-09-12", // the earliest date with data (legacy history included)
  "pageViewsSince": "2026-11-17", // the first snapshot with GoatCounter data, or null
  "notes": ["…"], // sources missing at build, one sentence each
  "components": [/* every public, unarchived product, except those on an org line */],
  "websites": [/* every product with a `website` artefact, org lines included */],
  "community": [/* from 0.2.0: community projects, never counted in the components or any total */],
}
```

### Component

| Field                                           | Meaning                                                                                                                                                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `description`, `url`                      | the product's slug, its GitHub description (its first repo's) and URL                                                                                                                                                   |
| `line`                                          | from format 2: its product line, or null                                                                                                                                                                                |
| `family`                                        | the same as `line` (format 1's name for it); dropped at 1.0                                                                                                                                                             |
| `repos`                                         | from format 2: its public repos; GitHub figures are summed across them                                                                                                                                                  |
| `major`                                         | `significance = "major"`                                                                                                                                                                                                |
| `channels`                                      | download channels with data: `hacs`, `npm`, `pypi`, `ghcr`, `releases`                                                                                                                                                  |
| `downloads`                                     | daily series per channel. HACS, GHCR and releases are lifetime counters turned into daily figures (a gap between snapshots is spread evenly; a drop counts as zero). npm and PyPI are the registries' own daily figures |
| `kpis.downloads7`, `kpis.downloads30`           | all channels, the 7 and 30 days to `snapshotDate`                                                                                                                                                                       |
| `kpis.totals`                                   | lifetime per channel where known (`npm`: the last 18 months)                                                                                                                                                            |
| `kpis.stars`, `kpis.starsChange7`               | stars now, and the change over 7 days                                                                                                                                                                                   |
| `kpis.haInstalls`                               | Home Assistant installs reporting today                                                                                                                                                                                 |
| `kpis.views7`, `kpis.views30`                   | website page views, or null without a website                                                                                                                                                                           |
| `kpis.clones14`, `kpis.repoViews14`             | GitHub clones and repo page views, last 14 days                                                                                                                                                                         |
| `stars`, `haInstalls`                           | daily series                                                                                                                                                                                                            |
| `clones`, `repoViews`                           | per day: `{ "count": n, "uniques": n }`; uniques are per day                                                                                                                                                            |
| `pageViews`, `topPages`, `website`, `analytics` | the product's website, if it has one (as in Website below)                                                                                                                                                              |
| `haVersions`                                    | Home Assistant installs by version, or null                                                                                                                                                                             |
| `hacsVersions`                                  | `[{ version, downloads, last7 }]`: release zip downloads by tag, lifetime and last 7 days                                                                                                                               |
| `releaseFiles`                                  | from 0.6.0, per `release_stats` tag: `[{ release, since, latest, files: [{ file, downloads, last1, last7, last30, last365 }] }]`, all time and the days to `latest`; see below                                          |
| `health`                                        | from 0.4.0: its platform's rating from the latest snapshot that has one, as in the snapshot (`homeassistant`, `signalk`), or null                                                                                       |

### Website

| Field               | Meaning                                                          |
| ------------------- | ---------------------------------------------------------------- |
| `id`, `description` | the product the site belongs to                                  |
| `line`, `family`    | its line (`family` from format 1, dropped at 1.0)                |
| `product`           | a product's site (not on an org line, not `experimental`)        |
| `analytics`         | the GoatCounter dashboard                                        |
| `daily`             | page views per day, from the first day any site counted a view   |
| `views7`, `views30` | page views over 7 and 30 days, or null before any were collected |
| `topPages`          | `[{ path, title, count }]`, last 30 days                         |

### Community project

From 0.2.0. Projects other people have built on the org's products, or recommended to be used with them (`community.toml`), from public
sources only. Kept apart from `components`: nothing here is added to any of the org's figures.

| Field                                                 | Meaning                                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `id`, `name`, `url`                                   | its key in `community.toml`, the repo's name and its GitHub URL                           |
| `author`, `authorUrl`                                 | the author's GitHub login (from `author`, else the repo's owner) and profile URL          |
| `extends`                                             | the org's product it builds on or goes with, or null                                      |
| `relation`                                            | from 0.3.1: `extends` (built on it) or `recommended` (recommended to use with it)         |
| `line`                                                | from format 2: that product's line, or its own `line`, or null                            |
| `description`, `license`, `archived`, `latestRelease` | from GitHub; `latestRelease` is `{ tag, date, url }` for the latest full release, or null |
| `channels`, `downloads`                               | as for a component                                                                        |
| `kpis.downloads7`, `kpis.downloads30`                 | all channels; null until there's a daily figure (lifetime counters need two snapshots)    |
| `kpis.totals`, `kpis.stars`, `kpis.starsChange7`      | as for a component                                                                        |
| `kpis.haInstalls`                                     | Home Assistant installs reporting today, if the project has an `ha_domain`                |
| `stars`                                               | daily series                                                                              |
