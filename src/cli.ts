#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { sep } from "node:path";
import { parseArgs } from "node:util";
import { fromYmd } from "./calendar.ts";
import {
  format,
  type ColorLevel,
  parseClock,
  resolveStation,
  singaporeClock,
  singaporeToday,
  StationLookupError,
  toJson,
  typicalJourney,
  arriveByJourney,
} from "./index.ts";
import type { Network, Station } from "./network.ts";
import { configPath, resolveAccountKey, saveAccountKey, type KeySource } from "./node/config.ts";
import { askSecret, choose, confirm, interactive } from "./node/prompt.ts";
import { FeedStore } from "./node/store.ts";

// package.json sits one level up from both src/cli.ts and the built dist/cli.js.
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const KEY_URL = "https://datamall.lta.gov.sg/content/datamall/en/request-for-api.html";

const USAGE = `Usage:
  mrtiming                               status and help
  mrtiming time <from> <to> [options]    typical journey time between stations, or when to leave
  mrtiming walks <station>               estimated walks inside a station
  mrtiming setup                         save your LTA DataMall key
  mrtiming fetch                         download the timetable now
  mrtiming mcp                           run as an MCP server on stdio, for agents

Options for time:
  --at HH:MM          leave at this time of day (default: now in Singapore)
  --by HH:MM          arrive by this time instead: says when to leave
  --early MIN         with --by, extra minutes wanted at the destination (default 0)
  --date YYYY-MM-DD   calendar date (default: today in Singapore)
  --json              print the answer as JSON

Stations are codes (EW23) or names ("clementi").
e.g. mrtiming time clementi bugis --at 08:00
     mrtiming time clementi bugis --by 09:00`;

async function main(argv: string[]): Promise<number | "serving"> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      at: { type: "string" },
      by: { type: "string" },
      early: { type: "string" },
      date: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  const [cmd, ...rest] = positionals;
  if (values.help || cmd === "help") {
    console.log(USAGE);
    return 0;
  }

  // Before the saved key is read, so it can replace a config file that's broken.
  if (cmd === "setup") return setup();

  const key = await resolveAccountKey();
  const store = new FeedStore({ accountKey: key?.key });

  if (cmd === undefined) return status(store, key?.source);

  if (cmd === "mcp") {
    // Start loading the timetable now so the first tool call is quick.
    store.network().catch((e: Error) => console.error(`mrtiming: ${e.message}`));
    // Loaded here because the MCP SDK takes a third of a one-question run's start-up.
    const [{ StdioServerTransport }, { createMcpServer }] = await Promise.all([
      import("@modelcontextprotocol/sdk/server/stdio.js"),
      import("./mcp.ts"),
    ]);
    await createMcpServer(store, VERSION).connect(new StdioServerTransport());
    return "serving";
  }

  if (cmd === "fetch") {
    const { zip, feed } = await store.download();
    console.log(`Saved ${tilde(store.zipPath)} (${(zip.length / 1e6).toFixed(1)} MB), data to ${isoDate(feed.feedEndDate)}`);
    return 0;
  }

  if (cmd === "time") {
    if (rest.length !== 2) return usageError();
    const now = new Date();
    const day = await store.day(values.date ?? singaporeToday(now));
    const from = await pickStation(day.net, rest[0]!);
    const to = await pickStation(day.net, rest[1]!);
    if (values.at !== undefined && values.by !== undefined) throw new Error("give --at or --by, not both");
    if (values.early !== undefined && values.by === undefined) throw new Error("--early only goes with --by");
    const earlyMin = Number(values.early ?? 0);
    if (!Number.isFinite(earlyMin) || earlyMin < 0 || earlyMin > 120) throw new Error(`--early takes minutes from 0 to 120, got ${JSON.stringify(values.early)}`);
    const answer = values.by !== undefined
      ? arriveByJourney(day, from, to, { by: parseClock(values.by), earlySec: Math.round(earlyMin * 60) })
      : typicalJourney(day, from, to, { at: parseClock(values.at ?? singaporeClock(now)) });
    console.log(values.json ? JSON.stringify(toJson(answer), null, 2) : format(answer, { color: colorLevel(), lines: day.net.lines }));
    return 0;
  }

  if (cmd === "walks") {
    if (rest.length !== 1) return usageError();
    const { net } = await store.network();
    console.log(describeWalks(net, await pickStation(net, rest[0]!)));
    return 0;
  }

  console.error(`unknown command: ${cmd}`);
  return usageError();
}

/**
 * What stdout takes: none when piped or under `NO_COLOR`, 24-bit where the
 * terminal says so. `FORCE_COLOR` (1 to 3) forces it, for `| less -R`.
 */
function colorLevel(): ColorLevel {
  if (process.env.NO_COLOR) return "none";
  const force = process.env.FORCE_COLOR;
  if (force !== undefined) {
    if (force === "0" || force === "false") return "none";
    return force === "3" ? "truecolor" : "basic";
  }
  const out = process.stdout;
  if (!out.isTTY || !out.hasColors()) return "none";
  return out.hasColors(2 ** 24) ? "truecolor" : "basic";
}

function usageError(): number {
  console.error(USAGE);
  return 1;
}

/** What plain `mrtiming` prints: whether it's ready to answer, then how to use it. */
async function status(store: FeedStore, keySource: KeySource | undefined): Promise<number> {
  const info = await store.info();
  const keyLine =
    keySource === "env" ? "found (LTA_ACCOUNT_KEY)" : keySource === "config" ? `found (${tilde(configPath())})` : "not set";
  const timetableLine = info?.unreadable
    ? "unreadable; run `mrtiming fetch` to download it again"
    : info
    ? `data to ${isoDate(info.feedEndDate)}, downloaded ${ago(info.mtimeMs)}`
    : keySource
      ? "not downloaded yet; the first question downloads it"
      : "not downloaded yet";
  console.log(`mrtiming ${VERSION}: Singapore MRT and LRT journey times\n`);
  console.log(`  LTA key      ${keyLine}`);
  console.log(`  Timetable    ${timetableLine}\n`);
  if (!keySource) {
    if (interactive() && (await confirm("Add your LTA DataMall key now?"))) return setup();
    console.log(`  Get a free key at ${KEY_URL}\n  then run \`mrtiming setup\` or set LTA_ACCOUNT_KEY.\n`);
  }
  console.log(USAGE.replace("Usage:\n", ""));
  return 0;
}

/** Ask for a DataMall key, prove it works by downloading the timetable, then save it. */
async function setup(): Promise<number> {
  if (!interactive()) {
    console.error("`mrtiming setup` asks for your key, so run it in a terminal; or set LTA_ACCOUNT_KEY instead.");
    return 1;
  }
  console.log(`Get a free LTA DataMall key at ${KEY_URL}`);
  const key = await askSecret("Paste your AccountKey (hidden): ");
  if (!key) {
    console.error("No key entered; nothing saved.");
    return 1;
  }
  process.stdout.write("Checking it by downloading the timetable... ");
  try {
    const { feed } = await new FeedStore({ accountKey: key }).download();
    console.log(`done, data to ${isoDate(feed.feedEndDate)}.`);
  } catch (e) {
    console.log("failed.");
    console.error(`${(e as Error).message}\nNothing saved. Check the key and try again.`);
    return 1;
  }
  console.log(`Saved to ${tilde(await saveAccountKey(key))}`);
  if (process.env.LTA_ACCOUNT_KEY) console.log("Note: LTA_ACCOUNT_KEY is also set in your environment and takes precedence.");
  console.log("Try: mrtiming time clementi bugis");
  return 0;
}

/** Resolve a station; at a terminal, offer a numbered choice when the name is ambiguous. */
async function pickStation(net: Network, query: string): Promise<Station> {
  try {
    return resolveStation(net, query);
  } catch (e) {
    if (!(e instanceof StationLookupError) || e.candidates.length < 2 || !interactive()) throw e;
    console.log(`"${query}" could be:`);
    const picked = await choose("Which one?", e.candidates, (s) => `${s.name} (${s.codes.join("/")})`);
    if (!picked) throw e;
    return picked;
  }
}

/** Each line's street-to-platform walk, then every change between lines, one direction per pair. */
function describeWalks(net: Network, station: Station): string {
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  // One platform per line and code: opposite directions share a position in the feed.
  const reps = new Map<string, string>();
  for (const id of station.platformIds) {
    const p = net.platforms.get(id)!;
    const k = `${p.code} ${p.lines.join("/")}`;
    if (!reps.has(k)) reps.set(k, id);
  }
  const lines = [`${station.name} (${station.codes.join("/")})`, "Street to platform:"];
  for (const [k, id] of reps) {
    const p = net.platforms.get(id)!;
    lines.push(`  ${k.padEnd(14)} ${fmt(p.accessSec)}  (level ${p.level > 0 ? "+" : ""}${p.level} m)`);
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

function tilde(path: string): string {
  const home = homedir();
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

function isoDate(ymd: string | undefined): string {
  return ymd ? fromYmd(ymd) : "unknown";
}

function ago(ms: number): string {
  const min = Math.round((Date.now() - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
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
