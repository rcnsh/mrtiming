import { unzipSync, strFromU8 } from "fflate";
import { parseCsv } from "./csv.ts";

/** The parts of a GTFS Schedule feed mrtiming reads, already typed. */
export interface Feed {
  stops: Stop[];
  routes: Route[];
  trips: Trip[];
  /** Grouped by trip, in stop_sequence order. */
  stopTimes: Map<string, StopTime[]>;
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

export interface StopTime {
  stopId: string;
  /** Seconds after midnight of the service day; can pass 86400. */
  arrival: number;
  departure: number;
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
export function parseFeedZip(zip: Uint8Array): Feed {
  const files: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(unzipSync(zip))) {
    files[name.split("/").pop()!] = strFromU8(bytes);
  }
  return parseFeed(files);
}

/** Parse a GTFS feed from its text files, keyed by file name (`stops.txt`). */
export function parseFeed(files: Record<string, string>): Feed {
  const table = (name: string, required = true) => {
    const text = files[name];
    if (text === undefined) {
      if (required) throw new Error(`GTFS feed is missing ${name}`);
      return [];
    }
    return parseCsv(text);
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

  const stopTimesText = files["stop_times.txt"];
  if (stopTimesText === undefined) throw new Error("GTFS feed is missing stop_times.txt");
  const stopTimes = parseStopTimes(stopTimesText, stops, trips);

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

/**
 * stop_times.txt grouped by trip in stop_sequence order, trips in id order.
 *
 * It's about 22 MB and 400k rows, so it's read line by line instead of through
 * `parseCsv`, which holds every row as an array and a record at once (over
 * 100 MB at peak, too much for a Worker's 128 MB). Ids are swapped for the
 * equal strings from stops.txt and trips.txt, because a substring of the big
 * text can keep all 22 MB of it alive.
 */
function parseStopTimes(text: string, stops: Stop[], trips: Trip[]): Map<string, StopTime[]> {
  const byTrip = new Map<string, { seq: number; st: StopTime }[]>();
  const stopIds = new Map(stops.map((s) => [s.id, s.id]));
  const tripIds = new Map(trips.map((t) => [t.id, t.id]));
  const add = (tripId: string, seq: string, stopId: string, arrival: string, departure: string) => {
    const trip = tripIds.get(tripId) ?? flat(tripId);
    let list = byTrip.get(trip);
    if (!list) byTrip.set(trip, (list = []));
    list.push({
      seq: Number(seq),
      st: { stopId: stopIds.get(stopId) ?? flat(stopId), arrival: parseGtfsTime(arrival), departure: parseGtfsTime(departure) },
    });
  };

  if (text.includes('"') || (text.includes("\r") && !text.includes("\n"))) {
    // Quoted fields and old Mac line ends (CR only) need the full CSV parser;
    // LTA's feed has neither today.
    for (const r of parseCsv(text)) add(r.trip_id!, r.stop_sequence!, r.stop_id!, r.arrival_time!, r.departure_time!);
  } else {
    const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    let pos = text.indexOf("\n", start);
    if (pos < 0) pos = text.length;
    const header = text.slice(start, pos).replace(/\r$/, "").split(",").map((h) => h.trim());
    const col = (name: string) => {
      const i = header.indexOf(name);
      if (i < 0) throw new Error(`stop_times.txt has no ${name} column`);
      return i;
    };
    const trip = col("trip_id");
    const seq = col("stop_sequence");
    const stop = col("stop_id");
    const arr = col("arrival_time");
    const dep = col("departure_time");
    const fields: string[] = [];
    for (pos++; pos < text.length; ) {
      let end = text.indexOf("\n", pos);
      if (end < 0) end = text.length;
      const lineEnd = text.charCodeAt(end - 1) === 13 ? end - 1 : end;
      if (lineEnd > pos) {
        fields.length = 0;
        for (let p = pos; ; ) {
          let c = text.indexOf(",", p);
          if (c < 0 || c > lineEnd) c = lineEnd;
          fields.push(text.slice(p, c).trim());
          if (c === lineEnd) break;
          p = c + 1;
        }
        add(fields[trip] ?? "", fields[seq] ?? "", fields[stop] ?? "", fields[arr] ?? "", fields[dep] ?? "");
      }
      pos = end + 1;
    }
  }

  const out = new Map<string, StopTime[]>();
  for (const id of [...byTrip.keys()].sort()) {
    out.set(id, byTrip.get(id)!.sort((a, b) => a.seq - b.seq).map((r) => r.st));
  }
  return out;
}

/** A copy of a string that doesn't share memory with the text it was cut from. */
function flat(s: string): string {
  return (" " + s).slice(1);
}

/** `H:MM:SS` or `HH:MM:SS`, possibly past 24:00, to seconds. */
export function parseGtfsTime(s: string): number {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`bad GTFS time: ${JSON.stringify(s)}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
