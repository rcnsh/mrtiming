#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "node:util";
import { format, parseClock, parseFeedZip, resolveStation, singaporeClock, singaporeToday, toJson, typicalJourney } from "./index.ts";
import { createMcpServer } from "./mcp.ts";
import { FeedStore } from "./node/store.ts";
import type { Network, Station } from "./network.ts";

/** Each line's street-to-platform walk, then every change between lines, one direction per pair. */
function describeWalks(net: Network, station: Station): string {
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  // One platform per line and code: opposite directions share a position in the feed.
  const reps = new Map<string, string>();
  for (const id of station.platformIds) {
    const p = net.platforms.get(id)!;
    const key = `${p.code} ${p.lines.join("/")}`;
    if (!reps.has(key)) reps.set(key, id);
  }
  const lines = [`${station.name} (${station.codes.join("/")})`, "Street to platform:"];
  for (const [key, id] of reps) {
    const p = net.platforms.get(id)!;
    lines.push(`  ${key.padEnd(14)} ${fmt(p.accessSec)}  (level ${p.level > 0 ? "+" : ""}${p.level} m)`);
  }
  const keys = [...reps.keys()];
  if (keys.length > 1) lines.push("Changes:");
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const sec = net.transfers.get(reps.get(keys[i]!)!)!.find((t) => t.to === reps.get(keys[j]!))!.sec;
      lines.push(`  ${keys[i]} <-> ${keys[j]}: ${fmt(sec)}`);
    }
  }
  return lines.join("\n");
}

const USAGE = `Usage:
  mrtiming                               run the MCP server on stdio (same as "mrtiming mcp")
  mrtiming fetch                         download LTA's GTFS train timetable
  mrtiming time <from> <to> [options]    typical journey time between stations
  mrtiming walks <station>               estimated walks inside a station, to check against real ones

Options for time:
  --at HH:MM          time of day (default: now in Singapore)
  --date YYYY-MM-DD   service date (default: today in Singapore)
  --json              print the answer as JSON

Stations are codes (EW23) or names ("clementi"). Set LTA_ACCOUNT_KEY to
download the timetable; it's kept in $MRTIMING_DATA (default
~/.cache/mrtiming) and refreshed when over a day old.`;

async function main(argv: string[]): Promise<number | "serving"> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      at: { type: "string" },
      date: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const [cmd = "mcp", ...rest] = positionals;
  const store = new FeedStore({ accountKey: process.env.LTA_ACCOUNT_KEY || undefined });

  if (cmd === "mcp") {
    if (process.stdin.isTTY) console.error("mrtiming MCP server on stdio. Run `mrtiming --help` for the CLI.");
    // Start loading the timetable now so the first tool call is quick.
    store.network().catch((e: Error) => console.error(`mrtiming: ${e.message}`));
    await createMcpServer(store).connect(new StdioServerTransport());
    return "serving";
  }

  if (cmd === "fetch") {
    const zip = await store.download();
    const feed = parseFeedZip(zip);
    console.log(`Saved ${store.zipPath} (${(zip.length / 1e6).toFixed(1)} MB), feed ${feed.feedVersion ?? "?"}, data to ${feed.feedEndDate ?? "?"}`);
    return 0;
  }

  if (cmd === "time") {
    if (rest.length !== 2) {
      console.error(USAGE);
      return 1;
    }
    const { net } = await store.network();
    const from = resolveStation(net, rest[0]!);
    const to = resolveStation(net, rest[1]!);
    const day = await store.day(values.date ?? singaporeToday());
    const answer = typicalJourney(day, from, to, { at: parseClock(values.at ?? singaporeClock()) });
    console.log(values.json ? JSON.stringify(toJson(answer), null, 2) : format(answer));
    return 0;
  }

  if (cmd === "walks") {
    if (rest.length !== 1) {
      console.error(USAGE);
      return 1;
    }
    const { net } = await store.network();
    console.log(describeWalks(net, resolveStation(net, rest[0]!)));
    return 0;
  }

  console.error(`unknown command: ${cmd}\n\n${USAGE}`);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== "serving") process.exit(code);
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
