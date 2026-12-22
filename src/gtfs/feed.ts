import { parseCsv } from "./csv.ts";
import { unzip } from "./zip.ts";

/** The parts of a GTFS Schedule feed mrtiming reads, already typed. */
export interface Feed {
  stops: Stop[];
  routes: Route[];
  trips: Trip[];
  stopTimes: StopTimes;
  calendar: CalendarRow[];
  calendarDates: CalendarDate[];
  /** `YYYYMMDD`, or undefined when the feed has no feed_info.txt. */
  feedEndDate: string | undefined;
  feedVersion: string | undefined;
}

export interface Stop {
  id: string;
  code: string;
  name: string;
  lat: number;
  lon: number;
  /** 0 platform, 1 station, 2 entrance. */
  locationType: number;
  platformCode: string;
  parentStation: string;
}

export interface Route {
  id: string;
  shortName: string;
  longName: string;
  /** Hex without `#`, empty when the feed has none. */
  color: string;
  textColor: string;
}

export interface Trip {
  id: string;
  routeId: string;
  serviceId: string;
  headsign: string;
}

/**
 * stop_times.txt as columns, one row per call, grouped by trip in
 * stop_sequence order. LTA's file has about 400k rows: as columns they take
 * 4 MB and no garbage collection, where an object per row took 30 MB.
 *
 * Rows naming a trip that isn't in trips.txt or a stop that isn't in
 * stops.txt are left out; nothing could use them.
 */
export interface StopTimes {
  /** Trip `i` of `Feed.trips` calls at rows `tripStart[i]` up to (not including) `tripStart[i + 1]`. */
  tripStart: Uint32Array;
  /** Index into `Feed.stops`. */
  stop: Uint16Array;
  /** Seconds after midnight of the service day; can pass 86400. */
  arrival: Int32Array;
  departure: Int32Array;
}

export interface CalendarRow {
  serviceId: string;
  /** Monday first, as in calendar.txt. */
  days: [boolean, boolean, boolean, boolean, boolean, boolean, boolean];
  startDate: string;
  endDate: string;
}

export interface CalendarDate {
  serviceId: string;
  date: string;
  /** 1 added, 2 removed. */
  exceptionType: 1 | 2;
}

/** Unzip a GTFS feed and parse it. */
export async function parseFeedZip(zip: Uint8Array): Promise<Feed> {
  const files: Record<string, Uint8Array> = {};
  for (const [name, bytes] of Object.entries(await unzip(zip, (n) => n.endsWith(".txt")))) files[name.split("/").pop()!] = bytes;
  return parseFeed(files);
}

/** Parse a GTFS feed from its files, as text or bytes, keyed by file name (`stops.txt`). */
export function parseFeed(files: Record<string, string | Uint8Array>): Feed {
  const table = (name: string, required = true) => {
    const file = files[name];
    if (file === undefined) {
      if (required) throw new Error(`GTFS feed is missing ${name}`);
      return [];
    }
    return parseCsv(typeof file === "string" ? file : new TextDecoder().decode(file));
  };

  const stops = table("stops.txt").map(
    (r): Stop => ({
      id: r.stop_id!,
      code: r.stop_code ?? "",
      name: r.stop_name ?? "",
      lat: Number(r.stop_lat),
      lon: Number(r.stop_lon),
      locationType: Number(r.location_type || 0),
      platformCode: r.platform_code ?? "",
      parentStation: r.parent_station ?? "",
    }),
  );

  const routes = table("routes.txt").map(
    (r): Route => ({
      id: r.route_id!,
      shortName: r.route_short_name ?? "",
      longName: r.route_long_name ?? "",
      color: r.route_color ?? "",
      textColor: r.route_text_color ?? "",
    }),
  );

  const trips = table("trips.txt").map(
    (r): Trip => ({
      id: r.trip_id!,
      routeId: r.route_id!,
      serviceId: r.service_id!,
      headsign: r.trip_headsign ?? "",
    }),
  );

  const stopTimesFile = files["stop_times.txt"];
  if (stopTimesFile === undefined) throw new Error("GTFS feed is missing stop_times.txt");
  const stopTimes = parseStopTimes(typeof stopTimesFile === "string" ? new TextEncoder().encode(stopTimesFile) : stopTimesFile, stops, trips);

  const bit = (v: string | undefined) => v === "1";
  const calendar = table("calendar.txt", false).map(
    (r): CalendarRow => ({
      serviceId: r.service_id!,
      days: [
        bit(r.monday),
        bit(r.tuesday),
        bit(r.wednesday),
        bit(r.thursday),
        bit(r.friday),
        bit(r.saturday),
        bit(r.sunday),
      ],
      startDate: r.start_date!,
      endDate: r.end_date!,
    }),
  );

  const calendarDates = table("calendar_dates.txt", false).map(
    (r): CalendarDate => ({
      serviceId: r.service_id!,
      date: r.date!,
      exceptionType: r.exception_type === "1" ? 1 : 2,
    }),
  );

  const info = table("feed_info.txt", false)[0];
  return {
    stops,
    routes,
    trips,
    stopTimes,
    calendar,
    calendarDates,
    feedEndDate: info?.feed_end_date || undefined,
    feedVersion: info?.feed_version || undefined,
  };
}

const LF = 10;
const CR = 13;
const COMMA = 44;
const QUOTE = 34;
const COLON = 58;
const SPACE = 32;
const TAB = 9;

/**
 * stop_times.txt as columns.
 *
 * It's about 22 MB and 400k rows, most of a feed's parse time, so it's read
 * straight from the bytes: no line or field is ever made into a string, times
 * are read digit by digit, and each trip or stop id is looked up as text only
 * the first time it's seen. Going through `parseCsv` instead holds every row
 * as an array and a record at once, over 100 MB at peak against a Worker's
 * 128 MB.
 */
function parseStopTimes(bytes: Uint8Array, stops: Stop[], trips: Trip[]): StopTimes {
  if (stops.length > 0xffff) throw new Error(`stops.txt has ${stops.length} stops; mrtiming reads at most 65535`);
  const stopIndex = new Map(stops.map((s, i) => [s.id, i]));
  const tripIndex = new Map(trips.map((t, i) => [t.id, i]));

  let n = 0;
  let rowTrip = new Int32Array(0);
  let rowSeq = new Float64Array(0);
  let rowStop = new Uint16Array(0);
  let rowArr = new Int32Array(0);
  let rowDep = new Int32Array(0);
  const reserve = (rows: number) => {
    const grown = <T extends Int32Array | Float64Array | Uint16Array>(old: T, fresh: T): T => (fresh.set(old.subarray(0, n) as never), fresh);
    rowTrip = grown(rowTrip, new Int32Array(rows));
    rowSeq = grown(rowSeq, new Float64Array(rows));
    rowStop = grown(rowStop, new Uint16Array(rows));
    rowArr = grown(rowArr, new Int32Array(rows));
    rowDep = grown(rowDep, new Int32Array(rows));
  };
  const add = (trip: number, stop: number, seq: number, arrival: number, departure: number) => {
    if (trip < 0 || stop < 0) return;
    if (n === rowTrip.length) reserve(Math.ceil(n * 1.5) + 1024);
    rowTrip[n] = trip;
    rowSeq[n] = seq;
    rowStop[n] = stop;
    rowArr[n] = arrival;
    rowDep[n] = departure;
    n++;
  };

  if (bytes.includes(QUOTE) || (bytes.includes(CR) && !bytes.includes(LF))) {
    // Quoted fields and old Mac line ends (CR only) need the full CSV parser;
    // LTA's feed has neither today.
    const rows = parseCsv(new TextDecoder().decode(bytes));
    const need = (r: Record<string, string>, name: string) => {
      const v = r[name];
      if (v === undefined) throw new Error(`stop_times.txt has no ${name} column`);
      return v;
    };
    reserve(rows.length);
    for (const r of rows) {
      add(
        tripIndex.get(need(r, "trip_id")) ?? -1,
        stopIndex.get(need(r, "stop_id")) ?? -1,
        parseSequence(need(r, "stop_sequence")),
        parseGtfsTime(need(r, "arrival_time")),
        parseGtfsTime(need(r, "departure_time")),
      );
    }
  } else {
    const text = new TextDecoder();
    let pos = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    let end = bytes.indexOf(LF, pos);
    if (end < 0) end = bytes.length;
    const header = text.decode(bytes.subarray(pos, end)).split(",").map((h) => h.trim());
    const col = (name: string) => {
      const i = header.indexOf(name);
      if (i < 0) throw new Error(`stop_times.txt has no ${name} column`);
      return i;
    };
    const cTrip = col("trip_id");
    const cSeq = col("stop_sequence");
    const cStop = col("stop_id");
    const cArr = col("arrival_time");
    const cDep = col("departure_time");

    // LTA's rows are about 55 bytes; the columns grow if this guess is short.
    reserve(Math.ceil(bytes.length / 48));
    // `trim` below takes off spaces and tabs; an id's first sighting is
    // trimmed as text too, which covers every other kind of white space.
    const tripOf = new ByteLookup(bytes, trips.length, (id) => tripIndex.get(id.trim()) ?? -1);
    const stopOf = new ByteLookup(bytes, stops.length, (id) => stopIndex.get(id.trim()) ?? -1);
    // Where each of the header's columns starts and ends on the current line.
    const columns = header.length;
    const from = new Int32Array(columns);
    const to = new Int32Array(columns);
    /** Narrow a column to its text, without surrounding spaces. Returns its start; `to` is updated. */
    const trim = (c: number) => {
      let a = from[c]!;
      let b = to[c]!;
      while (a < b && (bytes[a] === SPACE || bytes[a] === TAB)) a++;
      while (b > a && (bytes[b - 1] === SPACE || bytes[b - 1] === TAB)) b--;
      to[c] = b;
      return (from[c] = a);
    };
    // A field the fast readers refuse gets one more chance as text, which
    // reads anything the full CSV parser's path would, or throws.
    const field = (c: number) => text.decode(bytes.subarray(from[c]!, to[c]!));

    const size = bytes.length;
    for (pos = end + 1; pos < size; pos = end + 1) {
      // One pass over the line, noting where each field lies.
      let c = 0;
      let start = pos;
      for (end = pos; ; end++) {
        const ch = end < size ? bytes[end]! : LF;
        if (ch !== COMMA && ch !== LF) continue;
        if (c < columns) {
          from[c] = start;
          to[c] = end;
        }
        c++;
        start = end + 1;
        if (ch === LF) break;
      }
      const last = Math.min(c, columns) - 1;
      if (to[last]! > from[last]! && bytes[to[last]! - 1] === CR) to[last]!--;
      if (c === 1 && to[0] === from[0]) continue; // a blank line
      for (; c < columns; c++) from[c] = to[c] = end; // a short line's missing fields are empty

      let arrival = timeAt(bytes, trim(cArr), to[cArr]!);
      if (arrival < 0) arrival = parseGtfsTime(field(cArr));
      let departure = timeAt(bytes, trim(cDep), to[cDep]!);
      if (departure < 0) departure = parseGtfsTime(field(cDep));
      let seq = digitsAt(bytes, trim(cSeq), to[cSeq]!);
      if (seq < 0) seq = parseSequence(field(cSeq));
      add(tripOf.get(trim(cTrip), to[cTrip]!), stopOf.get(trim(cStop), to[cStop]!), seq, arrival, departure);
    }
  }

  // Counting sort into trips.txt order; rows keep file order within a trip.
  const tripStart = new Uint32Array(trips.length + 1);
  for (let r = 0; r < n; r++) tripStart[rowTrip[r]! + 1]!++;
  for (let t = 0; t < trips.length; t++) tripStart[t + 1]! += tripStart[t]!;
  const next = tripStart.slice(0, trips.length);
  const seq = new Float64Array(n);
  const out: StopTimes = { tripStart, stop: new Uint16Array(n), arrival: new Int32Array(n), departure: new Int32Array(n) };
  for (let r = 0; r < n; r++) {
    const at = next[rowTrip[r]!]!++;
    seq[at] = rowSeq[r]!;
    out.stop[at] = rowStop[r]!;
    out.arrival[at] = rowArr[r]!;
    out.departure[at] = rowDep[r]!;
  }
  // GTFS doesn't promise a trip's rows come in stop_sequence order.
  for (let t = 0; t < trips.length; t++) {
    const a = tripStart[t]!;
    const b = tripStart[t + 1]!;
    let sorted = true;
    for (let r = a + 1; r < b && sorted; r++) sorted = seq[r - 1]! <= seq[r]!;
    if (sorted) continue;
    const order = Array.from({ length: b - a }, (_, i) => a + i).sort((x, y) => seq[x]! - seq[y]! || x - y);
    const stop = order.map((r) => out.stop[r]!);
    const arrival = order.map((r) => out.arrival[r]!);
    const departure = order.map((r) => out.departure[r]!);
    out.stop.set(stop, a);
    out.arrival.set(arrival, a);
    out.departure.set(departure, a);
  }
  return out;
}

/**
 * Looks up a run of bytes (an id in the file) without making it a string:
 * the first sighting of each id is decoded and resolved, later ones are
 * matched byte for byte against that first sighting. A hash table with
 * linear probing, sized for the ids the feed declares.
 */
class ByteLookup {
  private readonly bytes: Uint8Array;
  private readonly resolve: (id: string) => number;
  private readonly mask: number;
  /** Per slot: where the first sighting starts (-1 when empty), its length, its value. */
  private readonly start: Int32Array;
  private readonly length: Int32Array;
  private readonly value: Int32Array;
  private used = 0;
  private readonly text = new TextDecoder();
  /** The last lookup: a trip's rows come together, so the same id usually follows. */
  private lastStart = 0;
  private lastLength = -1;
  private lastValue = -1;

  constructor(bytes: Uint8Array, expected: number, resolve: (id: string) => number) {
    this.bytes = bytes;
    this.resolve = resolve;
    let size = 1024;
    while (size < expected * 4) size *= 2;
    this.mask = size - 1;
    this.start = new Int32Array(size).fill(-1);
    this.length = new Int32Array(size);
    this.value = new Int32Array(size);
  }

  get(from: number, to: number): number {
    const { bytes, start, length, mask } = this;
    const len = to - from;
    if (len === this.lastLength) {
      let i = 0;
      while (i < len && bytes[this.lastStart + i] === bytes[from + i]) i++;
      if (i === len) return this.lastValue;
    }
    const v = this.find(from, to);
    this.lastStart = from;
    this.lastLength = len;
    return (this.lastValue = v);
  }

  private find(from: number, to: number): number {
    const { bytes, start, length, mask } = this;
    const len = to - from;
    let h = 0x811c9dc5;
    for (let i = from; i < to; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193);
    for (let slot = h & mask; ; slot = (slot + 1) & mask) {
      const s = start[slot]!;
      if (s < 0) {
        const v = this.resolve(this.text.decode(bytes.subarray(from, to)));
        // A file full of ids the feed never declared would fill the table;
        // past half full, stop remembering and resolve each one.
        if (this.used <= mask >> 1) {
          start[slot] = from;
          length[slot] = len;
          this.value[slot] = v;
          this.used++;
        }
        return v;
      }
      if (length[slot] !== len) continue;
      let i = 0;
      while (i < len && bytes[s + i] === bytes[from + i]) i++;
      if (i === len) return this.value[slot]!;
    }
  }
}

/** `H:MM:SS` or `HH:MM:SS` in `bytes[from..to)` as seconds, or -1 when it isn't one. */
function timeAt(bytes: Uint8Array, from: number, to: number): number {
  const len = to - from;
  if (len !== 7 && len !== 8) return -1;
  let i = from;
  let h = bytes[i++]! - 48;
  if (h < 0 || h > 9) return -1;
  if (len === 8) {
    const d = bytes[i++]! - 48;
    if (d < 0 || d > 9) return -1;
    h = h * 10 + d;
  }
  const m1 = bytes[i + 1]! - 48;
  const m2 = bytes[i + 2]! - 48;
  const s1 = bytes[i + 4]! - 48;
  const s2 = bytes[i + 5]! - 48;
  if (bytes[i] !== COLON || bytes[i + 3] !== COLON || m1 < 0 || m1 > 9 || m2 < 0 || m2 > 9 || s1 < 0 || s1 > 9 || s2 < 0 || s2 > 9) return -1;
  return h * 3600 + (m1 * 10 + m2) * 60 + s1 * 10 + s2;
}

/** The whole number written in `bytes[from..to)`, or -1 when it isn't one. */
function digitsAt(bytes: Uint8Array, from: number, to: number): number {
  if (to === from) return -1;
  let v = 0;
  for (let i = from; i < to; i++) {
    const d = bytes[i]! - 48;
    if (d < 0 || d > 9) return -1;
    v = v * 10 + d;
  }
  return v;
}

/** A stop_sequence: a whole number, which the rows of a trip are ordered by. */
function parseSequence(s: string): number {
  if (!/^\d+$/.test(s.trim())) throw new Error(`bad GTFS stop_sequence: ${JSON.stringify(s)}`);
  return Number(s);
}

/** `H:MM:SS` or `HH:MM:SS`, possibly past 24:00, to seconds. */
export function parseGtfsTime(s: string): number {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`bad GTFS time: ${JSON.stringify(s)}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
