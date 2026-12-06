<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" height="64" alt="mrtiming">
  </picture>
</p>

<p align="center">Singapore MRT and LRT journey times, for you and your agents.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-009645" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A524-D42E12" alt="Node 24 or later">
  <img src="https://img.shields.io/badge/status-early-6b6f73" alt="Status: early">
</p>

## About

How long does it take to get from X to Y on the Singapore MRT? mrtiming answers from the command line and as an MCP server, so agents can ask too.

```
$ pnpm cli time clementi bugis --at 08:00 --date 2026-12-07
Clementi -> Bugis, Mon, 7 Dec 08:00: 32 min (30-34)
  EW  Clementi (EW23) -> Bugis (EW12), 11 stops, 26 min, towards Pasir Ris
Timetable estimate: leave 08:00, board 08:02, arrive about 08:30
```

- Every MRT and LRT station, from LTA's official GTFS timetable
- Typical street-to-street times with an honest range (median, p10 to p90), plus the next timetabled departure
- Alternative routes: fewer changes, or nearly as fast
- Walks inside stations estimated from LTA's platform and entrance positions; `pnpm cli walks dhoby` shows them

Coming next: arrive-by, coordinate-to-coordinate journeys, routing around disruptions with LTA's live service alerts, and an HTTP API on Cloudflare Workers. [docs/design.md](docs/design.md) has the full design.

## Self-hosting

mrtiming runs on your own free [LTA DataMall](https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html) key. You'll need Node 24 or later and pnpm.

```sh
git clone https://github.com/rcnsh/mrtiming && cd mrtiming
pnpm install
echo 'LTA_ACCOUNT_KEY=your-key' > .dev.vars
pnpm cli fetch
pnpm cli time "jurong east" "punggol coast" --at 08:00
```

`pnpm cli fetch` saves the timetable to `data/`. Outside the pnpm scripts it's cached in `~/.cache/mrtiming` (set `MRTIMING_DATA` to change that) and refreshed daily.

## MCP server

It has two tools: `journey_time` (`from`, `to`, and optional `at` as HH:MM and `date` as YYYY-MM-DD) and `find_station`. Add it to your client as a stdio server:

```json
{
  "mcpServers": {
    "mrtiming": {
      "command": "node",
      "args": ["/path/to/mrtiming/src/cli.ts"],
      "env": { "LTA_ACCOUNT_KEY": "your-key" }
    }
  }
}
```

The server downloads the timetable the first time it's used.

## License

MIT
