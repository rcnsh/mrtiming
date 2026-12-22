<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rcnsh/mrtiming/main/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/rcnsh/mrtiming/main/assets/logo-light.svg" height="64" alt="mrtiming">
  </picture>
</p>

<p align="center">Singapore MRT and LRT journey times, for you and your agents.</p>

<p align="center">
  <a href="https://github.com/rcnsh/mrtiming/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-009645" alt="MIT license"></a>
  <a href="https://www.npmjs.com/package/mrtiming"><img src="https://img.shields.io/npm/v/mrtiming?color=D42E12" alt="npm version"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522-6b6f73" alt="Node 22 or later">
</p>

## About

How long does it take to get from X to Y on the Singapore MRT? mrtiming answers from the command line, as an MCP server so agents can ask too, and as a TypeScript library.

```
$ npx mrtiming time clementi bugis --at 08:00 --date 2026-12-07
Clementi → Bugis                         Mon 7 Dec · 08:00

32 min  usually 30–34 · no changes

  08:02  ● Clementi EW23
         ┃   EW  towards Pasir Ris · 11 stops · 26 min
  08:28  ● Bugis EW12

Leave the entrance at 08:00, out at street level about 08:30

Walk times are estimates · timetable, not live trains
```

- Every MRT and LRT station, from LTA's official GTFS timetable
- Typical street-to-street times with an honest range (median, p10 to p90), plus the next timetabled departure
- Alternative routes: fewer changes, or nearly as fast
- Arrive-by: when to leave to be there in time nine times in ten (`--by 09:00`), with no guessed buffer
- Walks inside stations estimated from LTA's platform and entrance positions; `mrtiming walks dhoby` shows them

Coming next: coordinate-to-coordinate journeys, routing around disruptions with LTA's live service alerts, and a REST API on the Worker. [docs/design.md](https://github.com/rcnsh/mrtiming/blob/main/docs/design.md) has the full design.

## Quick start

mrtiming is on npm as [`mrtiming`](https://www.npmjs.com/package/mrtiming). It runs on your own free [LTA DataMall](https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html) key and Node 22 or later.

```sh
npx mrtiming setup                    # paste your key; it's checked and saved
npx mrtiming time "jurong east" "punggol coast" --at 08:00
npx mrtiming time clementi bugis --by 09:00   # when to leave to arrive by 09:00
npx mrtiming                          # status: key, timetable, commands
```

`setup` saves the key to `~/.config/mrtiming/config.json`; setting `LTA_ACCOUNT_KEY` works too and takes precedence. The timetable is downloaded on first use to `~/.cache/mrtiming` (set `MRTIMING_DATA` to move it) and refreshed daily.

## MCP server

Two read-only tools: `journey_time` (`from`, `to`, and optional `at` or `arrive_by` as HH:MM, `early_minutes` with `arrive_by`, and `date` as YYYY-MM-DD) and `find_station`. Add it to your client as a stdio server:

```json
{
  "mcpServers": {
    "mrtiming": {
      "command": "npx",
      "args": ["-y", "mrtiming", "mcp"],
      "env": { "LTA_ACCOUNT_KEY": "your-key" }
    }
  }
}
```

Leave out `env` if you've run `mrtiming setup`.

### Remote MCP on Cloudflare

Clients that can't start a local process, such as the Claude web and mobile apps (Settings → Connectors → add a custom connector), need a remote server. The repo deploys one to your Cloudflare account as a Worker: the same tools over Streamable HTTP at `/mcp`, with the timetable kept in R2 and refreshed by a daily cron.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/rcnsh/mrtiming)

The button copies the repo to your GitHub or GitLab account, creates the R2 bucket, asks for your DataMall key and deploys the Worker, which then answers at `https://mrtiming.<your-subdomain>.workers.dev/mcp`. Pushes to your copy redeploy it.

To deploy from a clone instead, on a custom domain:

```sh
git clone https://github.com/rcnsh/mrtiming && cd mrtiming && pnpm install
echo 'LTA_ACCOUNT_KEY=your-key' > .dev.vars
echo 'mrtiming.example.com' > .domain.local   # a hostname on a zone in your account
pnpm exec wrangler login                       # once
scripts/deploy
```

The first deploy creates the R2 bucket and the custom domain, and the first request downloads the timetable. The endpoint has no auth: the tools only read the public timetable and your key stays in the Worker. Put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/) in front of it if you want it private.

## Library

```sh
npm install mrtiming
```

```ts
import { buildNetwork, parseFeedZip, resolveStation, ServiceDay, typicalJourney, format } from "mrtiming";

const feed = await parseFeedZip(zipBytes); // LTA's GTFS Schedule (Train) zip; downloadTrainSchedule(key) fetches it
const net = buildNetwork(feed);
const day = new ServiceDay(feed, net, "2026-12-07");
const journey = typicalJourney(day, resolveStation(net, "tampines"), resolveStation(net, "orchard"), { at: 9 * 3600 });
console.log(format(journey));
```

The API is 0.x and may change between minor versions.

## Development

```sh
git clone https://github.com/rcnsh/mrtiming && cd mrtiming
pnpm install
echo 'LTA_ACCOUNT_KEY=your-key' > .dev.vars
pnpm cli fetch && pnpm cli time clementi bugis
pnpm test && pnpm typecheck && pnpm build
```

The pnpm scripts run the TypeScript sources directly and keep the timetable in `data/`. Releases are published from a `v*` tag by GitHub Actions.

## License

MIT
