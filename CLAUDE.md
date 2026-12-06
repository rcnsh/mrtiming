# mrtiming

Singapore MRT and LRT journey-time API and MCP server, self-hosted with your own LTA DataMall key. Read [`docs/design.md`](docs/design.md) before changing scope, the time model, the data sources or the deploy shape: every settled decision and its reason lives there. Update it in the same change when a decision moves.

## State

Design settled; no code yet. The first milestone is one end-to-end station-to-station route with a typical time, which is also when the repo goes public.

## LTA DataMall

- Auth: `AccountKey` header. The key is `LTA_ACCOUNT_KEY` in `.dev.vars` (gitignored).
- The GTFS endpoints (`GTFSScheduleTrain`, `GTFSRealTimeTrainServiceAlerts`, `GTFSRealtimeTrainTripUpdates`) return JSON `value[0].link`, a signed S3 URL that expires after 15 minutes. Fetch the link straight away and keep the file, never the link. The key is lowercase `link`, although the PDF guide shows `Link`.
- The two GTFS-RT `.pb` files are a 15-byte header with no entities when nothing is disrupted. That's normal, not an error.
- The API guide PDF (v6.11) documents every endpoint; the GTFS feeds are sections 2.31 to 2.33.

## GTFS Schedule (Train) shape

- `stops.txt` has three levels: `location_type` 1 is a station, 0 a platform (`NS1_A`, with `platform_code` and `parent_station`), 2 an entrance. An interchange's platforms hang off one parent code (`NS1_*` platforms have parent `EW24`), so join stations through `parent_station`, not `stop_code`.
- Times are per trip to the second and pass 24:00 for after-midnight runs (`24:20:29`).
- `calendar.txt` has per-line services (`SERVICE_WD_CCL`) and one-off dated services (`SERVICE_PH_20261206`), with `calendar_dates.txt` removals. Resolve active services per date; never assume WD/WE/PH alone.
- There's no `transfers.txt` or `pathways.txt`: interchange walk times come from our `calibration` data.
- `feed_info.txt` gives `feed_end_date`. Past it, flag answers as stale.
