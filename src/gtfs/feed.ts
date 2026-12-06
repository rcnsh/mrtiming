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

  const rows = table("stop_times.txt").map((r) => ({
    tripId: r.trip_id!,
    seq: Number(r.stop_sequence),
    st: {
      stopId: r.stop_id!,
      arrival: parseGtfsTime(r.arrival_time!),
      departure: parseGtfsTime(r.departure_time!),
    },
  }));
  rows.sort((a, b) => (a.tripId === b.tripId ? a.seq - b.seq : a.tripId < b.tripId ? -1 : 1));
  const stopTimes = new Map<string, StopTime[]>();
  for (const { tripId, st } of rows) {
    let list = stopTimes.get(tripId);
    if (!list) stopTimes.set(tripId, (list = []));
    list.push(st);
  }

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

/** `H:MM:SS` or `HH:MM:SS`, possibly past 24:00, to seconds. */
export function parseGtfsTime(s: string): number {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`bad GTFS time: ${JSON.stringify(s)}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
