import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { singaporeClock, singaporeToday, type IsoDate } from "./calendar.ts";
import { format, toJson } from "./format.ts";
import type { Feed } from "./gtfs/feed.ts";
import { parseClock, typicalJourney, type ServiceDay } from "./journey.ts";
import { resolveStation, StationLookupError, type Network, type Station } from "./network.ts";

/**
 * Where the server gets its timetable. The Node `FeedStore` reads a local
 * zip; the Worker will read from R2. Keeping this narrow lets both serve the
 * same tools.
 */
export interface TimetableSource {
  network(): Promise<{ feed: Feed; net: Network }>;
  day(date: IsoDate): Promise<ServiceDay>;
}

const VERSION = "0.0.0";

const INSTRUCTIONS = `Singapore MRT and LRT journey times from LTA's official GTFS timetable.
journey_time gives the typical door-to-door time (station entrance to exit) as a median with a p10 to p90 range, the route, and the next timetabled departure. Times are Singapore time. It is a timetable model: there are no live train positions, so never present the estimate as a live countdown.
Each answer's notes list its caveats (estimated walk times, a stale timetable, start or end of service, a close second route); pass on the ones that matter to the user.
Stations are station codes (EW23) or names ("clementi", typos tolerated). Use find_station when a name is ambiguous. MRT and LRT only, no buses.`;

export function createMcpServer(source: TimetableSource): McpServer {
  const server = new McpServer({ name: "mrtiming", version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "journey_time",
    {
      title: "MRT journey time",
      description:
        "Typical journey time between two Singapore MRT or LRT stations at a time of day: median and p10 to p90 minutes, the route with changes, and the next timetabled departure.",
      inputSchema: {
        from: z.string().min(1).describe('Origin station: code ("EW23") or name ("clementi")'),
        to: z.string().min(1).describe('Destination station: code ("DT14") or name ("bugis")'),
        at: z
          .string()
          .regex(/^\d{1,2}:\d{2}$/)
          .optional()
          .describe("Departure time of day, HH:MM in Singapore time. Default: now"),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Service date, YYYY-MM-DD. Default: today in Singapore. Weekday, Saturday, Sunday and public-holiday timetables differ"),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, at, date }) =>
      run(async () => {
        const { net } = await source.network();
        const origin = resolveStation(net, from);
        const destination = resolveStation(net, to);
        const day = await source.day(date ?? singaporeToday());
        const journey = typicalJourney(day, origin, destination, { at: parseClock(at ?? singaporeClock()) });
        return { content: [{ type: "text", text: format(journey) }], structuredContent: toJson(journey) };
      }),
  );

  server.registerTool(
    "find_station",
    {
      title: "Find MRT station",
      description:
        "Look up Singapore MRT and LRT stations by code or name (partial names and typos work). Returns each match's id, name, codes and lines.",
      inputSchema: {
        query: z.string().min(1).describe('Station code ("NS24") or name, full or partial ("dhoby", "marina")'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ query }) =>
      run(async () => {
        const { net } = await source.network();
        const stations = findStations(net, query).map((s) => describeStation(net, s));
        const text = stations.length
          ? stations.map((s) => `${s.name} (${s.codes.join("/")}): ${s.lines.join(", ")}`).join("\n")
          : `No station matches "${query}".`;
        return { content: [{ type: "text", text }], structuredContent: { stations } };
      }),
  );

  return server;
}

/** The one station a query names, or every candidate when it's ambiguous. */
export function findStations(net: Network, query: string): Station[] {
  try {
    return [resolveStation(net, query)];
  } catch (e) {
    if (e instanceof StationLookupError) return e.candidates;
    throw e;
  }
}

function describeStation(net: Network, s: Station) {
  const lines = new Set<string>();
  for (const id of s.platformIds) for (const l of net.platforms.get(id)!.lines) lines.add(l);
  return {
    id: s.id,
    name: s.name,
    codes: s.codes,
    lines: [...lines].sort().map((l) => {
      const line = net.lines.get(l);
      return line ? `${l} (${line.longName})` : l;
    }),
  };
}

/** Turn thrown errors into tool errors the calling agent can read and act on. */
async function run(
  fn: () => Promise<{ content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown> }>,
) {
  try {
    return await fn();
  } catch (e) {
    return { content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}
