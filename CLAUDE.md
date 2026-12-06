# mrtiming

Singapore MRT and LRT journey-time API and MCP server, self-hosted with your own LTA DataMall key. Read [`docs/design.md`](docs/design.md) before changing scope, the time model, the data sources or the deploy shape: every settled decision and its reason lives there. Update it in the same change when a decision moves.

## State

Core library, CLI and stdio MCP server work end to end: station-to-station typical time (median, p10 to p90) with alternative routes, on the real feed. Walks inside stations come from the walk model in `src/walks.ts` (positions and rough depths from the feed, seven constants); there is deliberately no per-station corrections file. Arrive-by (`--by`, `arrive_by`) says when to leave, with the journey's p90 as the margin (`arriveByJourney`). Not built yet: coordinates, disruptions and a REST API. Packaged for npm as `mrtiming` (CLI, MCP server via `mrtiming mcp`, library); plain `mrtiming` prints status and help. The Worker (`worker/`) serves the same MCP tools remotely at `/mcp`, with the timetable in R2; the author's instance is deployed with `scripts/deploy`.

## Layout and commands

- `src/gtfs/` reads the feed (`datamall.ts` downloads, `feed.ts` parses, `csv.ts`). `calendar.ts` resolves services, `walks.ts` the walk model, `network.ts` builds stations and their walks, `timetable.ts` the per-date RAPTOR patterns, `router.ts` RAPTOR (`pareto`, `earliestArrival`) and fixed-route timing (`follow`), `journey.ts` the typical time, `format.ts` the text answer (timeline, ANSI colour from the feed's line colours) and JSON, `mcp.ts` the MCP server (transport-agnostic), `node/store.ts` the Node feed cache, `node/config.ts` the saved DataMall key, `node/prompt.ts` terminal prompts, `cli.ts` the CLI and stdio entry.
- `pnpm cli fetch` saves the feed to `data/gtfs-train.zip`; `pnpm cli time clementi bugis --at 08:00 --date 2026-12-07` answers; `pnpm mcp` runs the MCP server; `pnpm cli walks <station>` prints the estimated walks. The pnpm scripts set `MRTIMING_DATA=data`; outside them the default is `~/.cache/mrtiming`. `pnpm test`, `pnpm typecheck`.
- In MCP mode stdout is the protocol: log to stderr only. Prompts only ever run when `interactive()` (stdin and stdout are terminals), never under `mcp`.
- `pnpm build` (`scripts/build.ts`) bundles `dist/cli.js` and `dist/index.js` with esbuild, dependencies inlined, and writes declarations to `dist/types` with tsc (rewriting `.ts` import specifiers to `.js`). Runtime packages live in `devDependencies` because they're bundled; the published package has none. `pnpm-workspace.yaml` approves esbuild's install script, which pnpm otherwise refuses.
- Releasing: bump `version` in package.json, commit and push, then tag `v<version>` (annotated: `git tag -a`) and push the tag; `.github/workflows/release.yml` publishes with provenance (`prepublishOnly` typechecks, tests and builds). npm trusts that workflow (trusted publishing, `npm trust list mrtiming`), so there's no token and no 2FA prompt. Don't also `npm publish` by hand: the tag run then fails on a version that already exists. `ci.yml` runs on every push and PR. Check a release locally with `npm pack` and install the tarball in an empty directory.
- Node runs the `.ts` sources directly (type stripping), so use only erasable syntax: no parameter properties, enums or namespaces. Imports keep the `.ts` extension.
- `assets/` holds the logo: `icon.svg` (the mark, also T3's project icon, the MCP server's `icons` entry as `ICON_SVG` in `mcp.ts`, kept equal by a test) and `logo-light.svg`/`logo-dark.svg` (mark plus wordmark, used by the README). The wordmark is Space Grotesk Bold converted to outlines, so it renders without the font.
- `worker/` is the Cloudflare Worker: `index.ts` (stateless Streamable HTTP MCP at `/mcp`, status at `/`, the daily cron), `timetable.ts` (`R2Timetable`: the zip in R2, parsed once per isolate, etag rechecked every 10 min), `env.ts` (hand-written runtime types, so the repo keeps one Node tsconfig). `public/` holds its favicons, served as static assets (made from `assets/icon.svg` with `magick`; regenerate them when the mark changes). Claude's connector list shows the domain's favicon, and without one it fell back to the parent domain's. Config is `wrangler.jsonc`; Wrangler bundles `worker/index.ts` itself, and `pnpm exec wrangler dev` runs it locally with `.dev.vars`. It's outside `src/`, so it's in neither the npm package nor its declarations.
- Deploying: `scripts/deploy` runs `wrangler deploy --domain <host> --secrets-file .dev.vars` (uploads `LTA_ACCOUNT_KEY`) from a gitignored copy of `wrangler.jsonc` with `workers_dev` off, then curls the domain. The hostname comes from `MRTIMING_DOMAIN` or the gitignored `.domain.local`; never put it in the repo. Nothing deploys from CI.
- The README's Deploy to Cloudflare button copies the repo, provisions from `wrangler.jsonc`, asks for the secrets in `.dev.vars.example` (described by `cloudflare.bindings` in package.json) and runs `npx wrangler deploy` in Workers Builds. It also prefills the build command with the `build` script (the npm package build, which the Worker doesn't need but which passes on the Node 24 that `.node-version` pins; it needs a Node that strips types). Its deploys have no custom domain, which is why `wrangler.jsonc` keeps `workers_dev: true` and `scripts/deploy` flips it. Don't add a `deploy` script to package.json: the button would run it in place of `wrangler deploy`.
- The Worker's memory is 128 MB: a parsed feed keeps about 30 MB and parsing peaks near 60 MB, which is why `parseStopTimes` in `feed.ts` reads line by line. Don't route stop_times.txt back through `parseCsv`.
- `test/fixture.ts` is a hand-checkable mini feed in LTA's shape. `test/real-feed.test.ts` runs against `data/gtfs-train.zip` and skips when it's absent.

## LTA DataMall

- Auth: `AccountKey` header. The key is `LTA_ACCOUNT_KEY` in `.dev.vars` (gitignored).
- The GTFS endpoints (`GTFSScheduleTrain`, `GTFSRealTimeTrainServiceAlerts`, `GTFSRealtimeTrainTripUpdates`) return JSON `value[0].link`, a signed S3 URL that expires after 15 minutes. Fetch the link straight away and keep the file, never the link. The key is lowercase `link`, although the PDF guide shows `Link`.
- The two GTFS-RT `.pb` files are a 15-byte header with no entities when nothing is disrupted. That's normal, not an error.
- The API guide PDF (v6.11) documents every endpoint; the GTFS feeds are sections 2.31 to 2.33.

## GTFS Schedule (Train) shape

- `stops.txt` has three levels: `location_type` 1 is a station, 0 a platform (`NS1_A`, with `platform_code` and `parent_station`), 2 an entrance. An interchange's platforms hang off one parent code (`NS1_*` platforms have parent `EW24`), so join stations through `parent_station`, not `stop_code`.
- Times are per trip to the second and pass 24:00 for after-midnight runs (`24:20:29`).
- `calendar.txt` has per-line services (`SERVICE_WD_CCL`) and one-off dated services (`SERVICE_PH_20261206`), with `calendar_dates.txt` removals. Resolve active services per date; never assume WD/WE/PH alone.
- There's no `transfers.txt` or `pathways.txt`: walk times come from the walk model (`src/walks.ts`). Each line's platforms at an interchange have their own coordinates, and entrances are `location_type` 2.
- `feed_info.txt` gives `feed_end_date`. Past it, flag answers as stale.
