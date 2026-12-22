import type { Feed, Trip } from "./feed.ts";

/**
 * A parsed feed as one binary file, so a process can load a timetable it has
 * already parsed without reading the zip again. Parsing LTA's zip takes about
 * 0.1 s on a laptop and 1.5 s of a Worker's CPU; loading this takes a few
 * milliseconds, because the stop_times columns are used where they lie.
 *
 * Layout, little-endian:
 *   "MRTF", version (u32), header length (u32), header (JSON, padded to 4 bytes),
 *   then the stop_times columns: tripStart (u32), arrival (i32), departure (i32), stop (u16).
 *
 * It's a cache, not an archive: the zip stays the source, and a file from
 * another version of this format is ignored and rebuilt. Bump `VERSION` when
 * the layout changes, when the `Feed` it carries changes, or when the parser
 * starts making something different of the same zip: nothing else tells a
 * saved feed from before a parsing fix apart from one after it.
 */
const MAGIC = 0x4654524d; // "MRTF"
const VERSION = 1;

interface Header {
  /** Names what the feed was parsed from, so a stale file can be told from a current one. */
  source: string;
  rows: number;
  stops: Feed["stops"];
  routes: Feed["routes"];
  tripIds: string[];
  /** Trips repeat a few route, service and headsign values, so each is a table and an index per trip. */
  tripRoutes: Interned;
  tripServices: Interned;
  tripHeadsigns: Interned;
  calendar: Feed["calendar"];
  calendarDates: Feed["calendarDates"];
  feedEndDate?: string;
  feedVersion?: string;
}

interface Interned {
  values: string[];
  index: number[];
}

function intern(all: string[]): Interned {
  const seen = new Map<string, number>();
  const values: string[] = [];
  const index = all.map((v) => {
    let i = seen.get(v);
    if (i === undefined) seen.set(v, (i = values.push(v) - 1));
    return i;
  });
  return { values, index };
}

/**
 * Serialise a parsed feed. `source` is whatever identifies the zip it came
 * from (an etag, a size and time); `unpackFeed` hands it back.
 */
export function packFeed(feed: Feed, source = ""): Uint8Array {
  const { tripStart, stop, arrival, departure } = feed.stopTimes;
  const header: Header = {
    source,
    rows: stop.length,
    stops: feed.stops,
    routes: feed.routes,
    tripIds: feed.trips.map((t) => t.id),
    tripRoutes: intern(feed.trips.map((t) => t.routeId)),
    tripServices: intern(feed.trips.map((t) => t.serviceId)),
    tripHeadsigns: intern(feed.trips.map((t) => t.headsign)),
    calendar: feed.calendar,
    calendarDates: feed.calendarDates,
    ...(feed.feedEndDate !== undefined && { feedEndDate: feed.feedEndDate }),
    ...(feed.feedVersion !== undefined && { feedVersion: feed.feedVersion }),
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const body = 12 + Math.ceil(json.length / 4) * 4;
  const out = new Uint8Array(body + tripStart.byteLength + arrival.byteLength + departure.byteLength + stop.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, VERSION, true);
  view.setUint32(8, json.length, true);
  out.set(json, 12);
  let at = body;
  for (const column of [tripStart, arrival, departure, stop]) {
    out.set(new Uint8Array(column.buffer, column.byteOffset, column.byteLength), at);
    at += column.byteLength;
  }
  return out;
}

/**
 * Read a feed written by `packFeed`. Undefined when the bytes aren't one, or
 * are from another version of the format, or are cut short: the caller then
 * parses the zip. The feed's columns are views of `bytes` where its memory
 * allows, so don't change `bytes` afterwards.
 */
export function unpackFeed(bytes: Uint8Array): { feed: Feed; source: string } | undefined {
  try {
    return unpack(bytes);
  } catch {
    // Right prefix, wrong shape inside: not a file this version wrote.
    return undefined;
  }
}

function unpack(bytes: Uint8Array): { feed: Feed; source: string } | undefined {
  if (bytes.length < 12) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== VERSION) return undefined;
  const jsonLength = view.getUint32(8, true);
  if (12 + jsonLength > bytes.length) return undefined;
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + jsonLength))) as Header;
  const trips = header.tripIds.length;
  const rows = header.rows;
  let at = 12 + Math.ceil(jsonLength / 4) * 4;
  if (!Number.isInteger(rows) || bytes.length !== at + (trips + 1) * 4 + rows * 10) return undefined;
  // A typed array can only sit on memory aligned to its element size. A file
  // read whole starts aligned; anything else is copied.
  const column = <T>(make: (buffer: ArrayBufferLike, offset: number, length: number) => T, width: number, length: number): T => {
    const start = at;
    at += length * width;
    return (bytes.byteOffset + start) % width === 0
      ? make(bytes.buffer, bytes.byteOffset + start, length)
      : make(new Uint8Array(bytes.subarray(start, at)).buffer, 0, length); // a copy; a Node Buffer's slice() isn't one
  };
  const stopTimes = {
    tripStart: column((b, o, n) => new Uint32Array(b, o, n), 4, trips + 1),
    arrival: column((b, o, n) => new Int32Array(b, o, n), 4, rows),
    departure: column((b, o, n) => new Int32Array(b, o, n), 4, rows),
    stop: column((b, o, n) => new Uint16Array(b, o, n), 2, rows),
  };
  // A file of the right length can still be damaged; one that would index
  // outside the feed's own tables is refused, and the zip parsed again.
  const { tripStart, stop } = stopTimes;
  if (tripStart[0] !== 0 || tripStart[trips] !== rows) return undefined;
  for (let t = 0; t < trips; t++) if (tripStart[t]! > tripStart[t + 1]!) return undefined;
  const stops = header.stops.length;
  for (let r = 0; r < rows; r++) if (stop[r]! >= stops) return undefined;
  const { tripRoutes, tripServices, tripHeadsigns } = header;
  return {
    source: header.source,
    feed: {
      // JSON has no NaN: a stop with no coordinates comes back as null.
      stops: header.stops.map((s) => ({ ...s, lat: s.lat ?? NaN, lon: s.lon ?? NaN })),
      routes: header.routes,
      trips: header.tripIds.map(
        (id, i): Trip => ({
          id,
          routeId: tripRoutes.values[tripRoutes.index[i]!]!,
          serviceId: tripServices.values[tripServices.index[i]!]!,
          headsign: tripHeadsigns.values[tripHeadsigns.index[i]!]!,
        }),
      ),
      stopTimes,
      calendar: header.calendar,
      calendarDates: header.calendarDates,
      feedEndDate: header.feedEndDate,
      feedVersion: header.feedVersion,
    },
  };
}
