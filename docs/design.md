# mrtiming design

Decisions settled before any code was written, each with its reason. Change a decision here when it changes; don't keep the old one.

## What it is

An MRT and LRT journey-time API and MCP server for Singapore. Open source (MIT), self-hosted: each instance uses its owner's own [LTA DataMall](https://datamall.lta.gov.sg/) AccountKey. Users are the author and their agents, and anyone who self-hosts it. Public sign-ups are out of scope.

## The answer

The headline is the **typical journey time** for a time of day and day type, as a median and a p10 to p90 range:

> Clementi to Bugis, weekday 08:00: 24 min (21 to 29)

An optional field gives the next departure and arrival from the timetable ("leave 08:02, arrive about 08:27"), always labelled as a timetable estimate. It is never a live countdown: DataMall has no live train positions.

## Inputs

- Station to station, by station code (`EW23`) or fuzzy name ("clementi").
- Coordinates to coordinates, adding a walk to and from the best station entrance.
- "Depart at" or "arrive by".
- No geocoding. A calling agent turns addresses into coordinates itself.

## Scope

- MRT and LRT (NS, EW, NE, CC, CG, DT, TE, BP, SK, PG). No buses, except bridging buses and shuttles announced during a disruption.
- Routing: fastest route, plus 2 to 3 alternatives in every response. No crowd-aware or step-free routing in v1; both were cut to hold scope.

## Data sources

Official DataMall only, behind a pluggable source layer so another source can be added later. Unofficial next-train endpoints (operator sites, app scraping) are ruled out: fragile, with unclear terms.

| Feed | Used for |
|---|---|
| GTFS Schedule (Train) | The timetable and network graph |
| GTFS Realtime Train Service Alerts, Train Service Alerts | Disruptions, affected stretches, bridging buses and shuttles |
| GTFS Realtime Train Trip Updates | Delays and cancellations, only published during disruptions |
| Station Crowd Density real time and forecast | Boarding slowdown at crowded stations |

The repo ships no LTA data. Each instance downloads it with its own key, so nothing is redistributed.

## Model

Journey time = walk to platform + platform wait + in-vehicle time + interchange walks + walk out.

- **In-vehicle time** comes from GTFS `stop_times` and is reliable.
- **Platform wait** comes from the headway at that time, not the exact scheduled departure: trains run to headway, so a scheduled time like 08:02:14 is false precision.
- **Interchange walks** are ours to model. The feed has no `transfers.txt` or `pathways.txt`.
- **Crowding** adds boarding time when the crowd level is `h`.
- **Station walks** use straight-line distance to an entrance times a detour factor. No OSM routing, so self-hosting stays simple.

## Calibration and accuracy

- `calibration` is a versioned data file in the repo: interchange walk times and platform-wait corrections. It starts from the author's own measured trips and improves through PRs, so every instance benefits.
- Trip logging is optional and local to each instance: record a predicted trip, then the actual one. A command exports a summary as a calibration PR.
- **Accuracy targets** for the write-up: median absolute error of 2 min or less across logged trips, and at least 80% of trips landing inside the stated p10 to p90 range. The second target matters more: it tests whether the ranges are honest.

## Disruptions

When an alert or trip update arrives, re-route around the affected stretch and add the bridging bus or shuttle as a leg with an estimated time. Attaching a warning alone is not enough. Each disruption is also an accuracy test case.

## Shape

- One core TypeScript library: graph build, routing, the time model.
- v1 wrappers:
  - local MCP over stdio: `npx mrtiming` with `LTA_ACCOUNT_KEY` set, nothing to host
  - Cloudflare Worker serving REST and remote MCP, with a cron that rebuilds the graph into R2
- A Docker image only if someone asks.

## Feed staleness

GTFS Schedule (Train) is version `0.1` and its data ends at the `feed_end_date` (`20261231` when first checked). If LTA hasn't republished by then, keep serving the last graph and flag every answer as stale.

## Release

Private repo `rcnsh/mrtiming` until the first end-to-end station-to-station route with a time works, then public.
