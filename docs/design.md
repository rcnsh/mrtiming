# mrtiming design

Every settled decision, with its reason. Change a decision here when it changes; don't keep the old one.

## What it is

An MRT and LRT journey-time API and MCP server for Singapore. Open source (MIT), self-hosted: each instance uses its owner's own [LTA DataMall](https://datamall.lta.gov.sg/) AccountKey. Users are the author and their agents, and anyone who self-hosts it. Public sign-ups are out of scope.

## The answer

The headline is the **typical journey time** for a time of day and day type, as a median and a p10 to p90 range:

> Clementi to Bugis, weekday 08:00: 32 min (30 to 34)

An optional field gives the next departure and arrival from the timetable ("leave 08:02, arrive about 08:27"), always labelled as a timetable estimate. It is never a live countdown: DataMall has no live train positions.

## Inputs

- Station to station, by station code (`EW23`) or fuzzy name ("clementi").
- Coordinates to coordinates, adding a walk to and from the best station entrance.
- "Depart at" or "arrive by".
- No geocoding. A calling agent turns addresses into coordinates itself.

## Scope

- MRT and LRT (NS, EW, NE, CC, CG, DT, TE, BP, SK, PG). No buses, except bridging buses and shuttles announced during a disruption.
- Routing: fastest route, plus up to three alternatives when they are worth listing. No crowd-aware or step-free routing in v1; both were cut to hold scope.

## Data sources

Official DataMall only. Unofficial next-train endpoints (operator sites, app scraping) are ruled out: fragile, with unclear terms.

| Feed | Used for |
|---|---|
| GTFS Schedule (Train) | The timetable and network graph |
| GTFS Realtime Train Service Alerts, Train Service Alerts | Disruptions, affected stretches, bridging buses and shuttles |
| GTFS Realtime Train Trip Updates | Delays and cancellations, only published during disruptions |
| Station Crowd Density real time and forecast | Boarding slowdown at crowded stations (not built yet) |

The repo ships no LTA data. Each instance downloads it with its own key, so nothing is redistributed.

## Model

Journey time = walk to platform + platform wait + in-vehicle time + interchange walks + walk out.

- **In-vehicle time** comes from GTFS `stop_times` and is reliable.
- **Platform wait** comes from the headway at that time, not the exact scheduled departure: trains run to headway, so a scheduled time like 08:02:14 is false precision.
- **Walks inside stations** (street to platform, and between platforms at a change) are estimated by a walk model from the feed's own positions; see [Walk times](#walk-times). The feed has no `transfers.txt` or `pathways.txt`.
- **Crowding** adds boarding time when the crowd level is `h`. Not built yet.

### How the typical time is computed

- **Stations group platforms by name.** Interchange platforms join through `parent_station`, but two interchanges are separate same-name parents in the feed (Choa Chu Kang NS4 and BP1, Bukit Panjang DT1 and BP6). A station id is the name's slug (`choa-chu-kang`).
- **Routing is RAPTOR** over one service date's timetable, grouped into patterns (trips with the same stops in the same order, split where one would overtake another). Round k finds the earliest arrival with at most k trains, so one search gives the fastest journey for each number of changes. That's what makes "33 min with two changes, or 34 with one" possible; a plain earliest-arrival search (the connection scan it replaced) only finds the fastest and favours extra changes whenever walk times are cheap. A* and similar goal-directed searches don't help: the network is about 200 stations, and an answer takes about 1 ms. Journeys are capped at five trains; a sixth only ever appears late at night when the network is closing.
- The previous service day's trips from 16:00 on are included, shifted back a day, which covers its after-24:00 runs and journeys that start the evening before (an arrive-by just after midnight can ask for 2 hours to spare, and its search looks 4 hours before that).
- **The typical time samples start times** every 30 s across ±15 min of the requested time. Each sample's RAPTOR result (one journey per number of changes) adds candidate routes. Every candidate is then timed along its own path at every sampled start (`Router.follow`), so a route's median and p10 to p90 describe riding that route (a route is its lines between station codes in one direction, so clockwise and anticlockwise round the Circle line are different routes, while a terminus that sends alternate trains from two platforms, or a line whose trains sometimes skip a stop, is one: a rider takes whichever leaves next. The other way round a loop is told from a skipped stop by its time, at least twice as long. Where one train hands over to another of its line is part of the timing, not of the route), and the platform wait comes from the headway at that hour rather than from one scheduled departure.
- **Sampled starts share a search when it would run the same** (`Router.paretoEach`). A search depends on its start only through which train the rider boards at each origin platform, and 30 s earlier usually boards the same ones, so about a quarter of a window's 60 starts need a search; the rest reuse the journeys of the start after them. The answers are the same as searching every start: tests check it against the plain search it replaced (`test/plain-raptor.ts`), on the fixture and the real feed. Range RAPTOR (one search for the window, keeping labels from later starts) was tried first and is faster still, but it changed about 2% of answers: it settles two trains arriving at the same second differently, which the LRT loops do every few minutes, and it lets a kept journey wait past the 30 min cap near the first train.
- **The answer is the route with the lowest median,** plus up to three alternatives. An alternative is listed if it needs fewer changes than every faster listed route, or is within 3 min of the fastest; nothing more than 20 min or 50% slower is listed. Choosing between "fastest" and "fewer changes" is left to the caller, which knows the rider.
- **Any one wait is capped at 30 min,** at the origin or at a change, so a query after last train finds nothing instead of waiting for the morning's first train. If fewer than half the sampled start times have a train, the answer is "no regular service" rather than a median of the few that do. The search keeps the earliest arrival at each platform, so around the first trains it can miss a journey that only keeps to the cap by reaching a change later; timing a route tries the later trains too (`Router.follow`), so such a journey counts once any start in the window turns its route up.
- **Arrive-by has no fixed buffer.** "Leave by" is the target minus the journey's p90, so the rider makes it nine times in ten; "cutting it fine" is the target minus the median. A flat 5 min would be too much for one stop at noon and too little for two changes late at night, and the spread already knows which. It starts from the timetable: a binary search over the four hours before the target finds the latest start, by any route, that gets there (with no cap on waiting, arrival only grows with the start), and the typical time is sampled around that departure, with narrower windows near the first and last train. Then the timetable bounds the spread: leave-by is never after the latest run of the route that makes it, less the walks' 90th-percentile margin (after the last train there's nothing to catch), and never before the train ahead of that run, less the same margin (leaving earlier gains nothing, and near the first train the spread counts waits for trains not yet running); at that floor "cutting it fine" is the latest run itself. Only routes with a run that makes it are considered, so near the first train a faster route that isn't running yet doesn't win, and alternatives get the same ceiling. Leaving the evening before an after-midnight target names the day. A target before any train gets there is an error naming when the first one does. Extra time at the destination is opt-in (`--early`, `early_minutes`), default 0.
- Changing trains at the same platform is free. A ride that continues on the same line from the same platform within 60 s counts as the same train, not a change, because the feed sometimes splits one run into two trips. Other walks come from the walk model.

## Walk times

Walks are estimated, not measured, and there is no shipped file of per-station corrections. Timing every change in Singapore by hand isn't feasible (36 line pairs at interchanges, each way, plus every station's entrances), and a corrections file would go stale as LTA opens stations. A model over LTA's data covers every station the day it appears in the feed.

- **Inputs from the feed:** each platform's position (an interchange's lines have their own coordinates) and each station's entrances (`location_type` 2).
- **Platform level** is a rough table per line in `src/walks.ts`: elevated, NS/EW underground through town, deep (NE, CC, DT), very deep (TE). Exact depths vary by a few metres; the uncertainty term absorbs that.
- **A change** costs a fixed overhead, plus straight-line distance x detour factor / walking speed, plus the climb from one platform to a shared concourse and on to the other (below ground for two underground lines, above for two elevated, street level otherwise). Two platforms at the same spot and level under one parent are a cross-platform change, 30 s.
- **Street to platform** walks from the nearest entrance: an interchange's entrances all hang off one parent, so the median would mix in the other lines' entrances.
- **Seven constants** (walking speed, detour, change overhead, cross-platform time, seconds per metre of climb, entry overhead, uncertainty) live in `defaultWalkModel`. They're tuned by timing a few walks of different kinds against `mrtiming walks <station>`, not by recording stations one at a time.
- **Uncertainty widens the range.** Each estimated walk carries a standard deviation of 30% of its length plus 20 s; a journey's walks combine as independent, and each sampled run is spread by its own deviation before taking p10, median and p90. So the range covers both the wait for a train and the walk estimates.
- **Known weak spots:** stations whose platforms sit close together but the path between them is long or deep (HarbourFront NE to CC) come out short. And the feed gives a line's two directions the same position, so switching to the opposite platform always counts as cross-platform, even at side-platform stations where it means going via the concourse; this only matters for the rare route that doubles back. The uncertainty term is the safeguard for both.
- **No OSM or third-party data.** OSM's indoor station mapping in Singapore is patchy, and routing over it would complicate self-hosting; Google's transfer times can't be used under its terms.

## Accuracy

Targets for the write-up: median absolute error of 2 min or less on real trips, and at least 80% of trips landing inside the stated p10 to p90 range. The second matters more: it tests whether the ranges are honest. They're checked by riding a sample of trips, not by an in-app logging feature.

## Disruptions

When an alert or trip update arrives, re-route around the affected stretch and add the bridging bus or shuttle as a leg with an estimated time. Attaching a warning alone is not enough. Each disruption is also a test case.

## Shape

- One npm package, `mrtiming`, that is three things: a CLI, an MCP server and a library (0.x, so its API may still change; the Worker uses it too).
- **Plain `npx mrtiming` prints status and help**: whether a DataMall key was found, whether the timetable is cached and how old it is, then the commands. People try the bare command first, and a server waiting silently on stdin looks broken. Detecting a terminal versus a pipe was rejected as magic: `mrtiming | head` would start a server, and a client that runs commands in a pseudo-terminal would get help text.
- **Agents run `npx -y mrtiming mcp`.** MCP configs are copied from the README, so the extra argument costs nothing.
- **The CLI answers one question per command and exits**, the same for people, scripts and agents. There is no interactive mode. Prompts appear only at a terminal, in two places: `mrtiming setup` (and plain `mrtiming` when no key is found) asks for the DataMall key, checks it by downloading the timetable, and saves it to `~/.config/mrtiming/config.json` (owner-only permissions; `LTA_ACCOUNT_KEY` takes precedence); and an ambiguous station name offers a numbered choice. Without a terminal, ambiguity is an error listing the candidates.
- **The text answer is a timeline**: the time and its range first, then the next timetabled run as stations down the page with a clock time at each (boarding at the origin and every change, arriving at the destination), the line ridden between them, alternatives on one line each, and one footer line for the standing caveats. Caveats that change what to do (a close second route, unserved start times, a stale timetable) are shown in full, so a client that shows only the text still gets them. Picked from three mockups (timeline, a one-line strip per route, a rich-style boxed table): it reads like a station board, and a box breaks in narrow terminals and pipes. Colour is plain ANSI with no library: line colours come from the feed's `route_color` and `route_text_color`, in 24-bit where the terminal says it takes it, otherwise the basic terminal colour nearest in hue (greys to bright black; TE's brown shares CC's yellow there), and none when stdout isn't a terminal or `NO_COLOR` is set. Uncoloured, the text is the same character for character, and it's what the MCP `journey_time` text carries.
- **Published as bundled JavaScript.** Node won't strip types inside `node_modules`, so `scripts/build.ts` bundles `dist/cli.js` and `dist/index.js` with esbuild, with every dependency inlined (the MCP SDK alone pulls in Express, Hono and AJV), so `npx` downloads one package of about 300 kB with no dependencies. `tsc` writes declarations to `dist/types`. Development still runs the `.ts` sources directly. Node 22 or later.
- **Releases** go out from a `v*` tag through GitHub Actions with npm provenance, authorised by npm trusted publishing (the workflow's OIDC identity, so no stored token and no 2FA prompt); CI typechecks, tests and builds pushes to `main` and PRs, and runs a journey and the MCP server from the built CLI on Node 22.0.0. The package carries the licences of what it bundles.
- Wrappers:
  - local MCP over stdio: `npx -y mrtiming mcp`, with the key from `mrtiming setup` or `LTA_ACCOUNT_KEY`, nothing to host. Two read-only tools: `journey_time` (text answer plus structured JSON in whole minutes and `HH:MM` times, with caveats as `notes` sentences because some clients, Claude Code among them, show the model only the JSON) and `find_station` (candidates for an ambiguous name). The timetable zip lives in `$MRTIMING_DATA`, default `~/.cache/mrtiming`, so it works from any directory, and is re-downloaded when over a day old; a failed refresh keeps serving the old zip.
  - **The zip is parsed once, and the parsed feed is kept beside it** (`timetable.bin`, written by `packFeed`): a 12-byte prefix, a JSON header with the small tables, then the stop_times columns as raw arrays that are used where they lie. Loading it takes about 2 ms where parsing the zip takes 130, which is most of a one-question CLI run (0.47 s with it, 0.13 s without). It is a cache of the zip, never a source: it names the zip it came from (size and time on disk, the etag in R2) and its format version, and anything that doesn't match is ignored and rebuilt. The format carries the parsed feed and nothing derived from it, so the network and each day's timetable are still built on load (about 15 ms) and there is one thing to keep in step, the `Feed` type.
  - The server factory (`createMcpServer`) takes a narrow timetable source rather than files, so the Worker serves the same tools from R2.
  - **Remote MCP on a Cloudflare Worker** (`worker/`), for clients that can't start a local process: the Claude web and mobile apps take only a remote server. Same two tools at `https://<domain>/mcp` over Streamable HTTP, stateless (a server per request, plain JSON answers), because the tools are pure functions of the timetable. GET and DELETE on `/mcp` answer 405: with no session a GET stream would never carry a message, only hold a request open. `GET /` is a status page: version and the stored timetable's download time and feed dates. The Worker serves the mrtiming mark as its favicon (`public/`), because Claude's connector list shows the domain's favicon and otherwise falls back to the parent domain's; the MCP server info also carries the mark as an inline SVG in `icons`, so a client that reads that gets it without fetching anything.
  - **The Worker keeps LTA's zip in R2 with its parsed feed beside it.** A daily cron (03:00 Singapore, after the last trains) downloads the zip, parses it to check it, and stores it with its feed dates as metadata, then stores the parsed feed (`timetable.bin`, the same format as the local cache) naming the zip's etag; a failed download or parse leaves both as they were. An isolate loads the parsed feed and asks R2 for the zip's etag every 10 minutes, so a refresh reaches every isolate; if R2 fails then, it keeps answering from what it has. Parsing in each isolate was the first design, on a guess that it cost 0.4 s; measured on the deployed Worker it was 1.5 s of CPU and 2.5 s of waiting, and a quiet Worker starts isolates so often that a third of calls paid it. An isolate parses the zip itself only when the parsed feed is missing or is for another zip or format (the first request after a deploy that changes the format), and stores it for the rest. When R2 has no zip, as after a first deploy, the first request downloads one.
  - **stop_times.txt is read from its bytes into columns.** It is 22 MB and 400k rows. Going through `parseCsv` held every row as an array and a record at once, over 100 MB at peak against a Worker's 128 MB, and an object per row kept 30 MB. The reader never makes a line or a field into a string: times are read digit by digit, an id is looked up as text only the first time it's seen, and the rows land in four typed arrays (4 MB). The zip is inflated by the platform's `DecompressionStream`, a third of the time of a JavaScript inflate, with a small reader for the zip's directory, so there is no zip dependency.
  - **No auth and no rate limit.** The tools are read-only over public timetable data, and the DataMall key stays in the Worker (the cron uses it once a day), so an open endpoint gives nothing away. Cost is the only exposure: a call takes a few milliseconds of CPU, and Cloudflare's DDoS protection covers floods. The Workers rate-limiting binding was tried and dropped: it is approximate by design and let 450 requests from one IP through against a limit of 60 a minute. Put Cloudflare Access or OAuth in front if that changes.
  - **Wrangler, configured by `wrangler.jsonc`.** The Worker was first deployed with `cf` from `cloudflare.config.ts`, but the Deploy to Cloudflare button reads only a Wrangler config, and keeping both meant two descriptions of one Worker plus `cf`, `vite` and the Cloudflare Vite plugin (both pre-release) only to build it. Wrangler bundles the Worker itself and covers everything the deploy needs.
  - **Deploy by hand** with `scripts/deploy` (`wrangler deploy --domain`). The hostname comes from `MRTIMING_DOMAIN` or a gitignored `.domain.local`, so each self-hoster sets their own and none is in the repo; the script refuses to run without one. `wrangler.jsonc` leaves `workers_dev` unset, which Wrangler reads as off when there's a custom domain, so that domain is the only address.
  - **A Deploy to Cloudflare button** in the README, for people who want the remote server without cloning: it copies the repo to their GitHub or GitLab, creates the bucket, asks for the DataMall key and deploys with Workers Builds. A button deploy has no custom domain, so there Wrangler turns `workers.dev` on.
  - A REST API on the Worker is not built yet.
- A Docker image only if someone asks.

## Feed staleness

GTFS Schedule (Train) is version `0.1` and its data ends at the `feed_end_date` (`20261231` when first checked). If LTA hasn't republished by then, keep serving the last graph and flag every answer as stale: a date past the calendar's end uses the latest same-weekday date the feed covers that has no one-off dated service or exception, and the answer names that date. A date before the calendar starts is an error.
