import { activeServices, addDays, type IsoDate } from "./calendar.ts";
import type { Feed } from "./gtfs/feed.ts";
import type { Network } from "./network.ts";

const DAY = 86_400;
/**
 * How far before midnight the previous day's trips are kept: an arrive-by
 * just after midnight can ask for 2 hours to spare, and its search looks 4
 * hours before that, then samples around what it finds.
 */
const LOOKBACK = 8 * 3600;

/**
 * One service date's trains grouped for RAPTOR. A pattern is a set of trips
 * that call at the same platforms in the same order and never overtake each
 * other, so the first catchable trip at any stop is found by binary search.
 *
 * Times are seconds after midnight of that date, negative before it. The
 * previous service day's trips are included if they run after 16:00, shifted
 * back a day, which covers its after-24:00 runs and journeys that start the
 * evening before.
 */
export interface Timetable {
  platformIds: string[];
  platformIndex: Map<string, number>;
  patterns: Pattern[];
  /** Per platform: every (pattern, position) that calls there. */
  stopPatterns: { pattern: number; index: number }[][];
}

export interface Pattern {
  line: string;
  /** Platform indices in calling order. */
  stops: number[];
  tripIds: string[];
  headsigns: string[];
  /** Row-major by trip: `dep[trip * stops.length + i]`. Trips ascend at every stop. */
  dep: Int32Array;
  arr: Int32Array;
}

interface RawTrip {
  id: string;
  headsign: string;
  line: string;
  stops: number[];
  dep: number[];
  arr: number[];
}

export function buildTimetable(feed: Feed, net: Network, date: IsoDate): Timetable {
  const today = activeServices(feed, date);
  const yesterday = activeServices(feed, addDays(date, -1));
  const platformIds = [...net.platforms.keys()];
  const platformIndex = new Map(platformIds.map((id, i) => [id, i]));

  // Each feed stop's platform index, or -1 for one no train calls at.
  const platformOf = Int32Array.from(feed.stops, (s) => platformIndex.get(s.id) ?? -1);
  const { tripStart, stop, arrival, departure } = feed.stopTimes;

  const groups = new Map<string, RawTrip[]>();
  const add = (t: number, line: string, headsign: string, offset: number) => {
    const stops: number[] = [];
    const dep: number[] = [];
    const arr: number[] = [];
    for (let r = tripStart[t]!; r < tripStart[t + 1]!; r++) {
      const p = platformOf[stop[r]!]!;
      if (p < 0) continue;
      stops.push(p);
      dep.push(departure[r]! + offset);
      arr.push(arrival[r]! + offset);
    }
    if (stops.length < 2) return;
    if (dep[dep.length - 2]! < -LOOKBACK) return;
    const raw: RawTrip = { id: feed.trips[t]!.id, headsign, line, stops, dep, arr };
    const key = `${line}|${stops.join(",")}`;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(raw);
  };
  feed.trips.forEach((trip, t) => {
    const line = net.routeLine.get(trip.routeId) ?? trip.routeId;
    if (!line) return;
    if (today.has(trip.serviceId)) add(t, line, trip.headsign, 0);
    if (yesterday.has(trip.serviceId)) add(t, line, trip.headsign, -DAY);
  });

  const patterns: Pattern[] = [];
  for (const trips of groups.values()) {
    trips.sort((a, b) => a.dep[0]! - b.dep[0]!);
    // Split off trips that would overtake, so every pattern stays FIFO.
    const lanes: RawTrip[][] = [];
    for (const t of trips) {
      const lane = lanes.find((l) => {
        const last = l[l.length - 1]!;
        return t.dep.every((d, i) => d >= last.dep[i]! && t.arr[i]! >= last.arr[i]!);
      });
      if (lane) lane.push(t);
      else lanes.push([t]);
    }
    for (const lane of lanes) {
      const n = lane[0]!.stops.length;
      const dep = new Int32Array(lane.length * n);
      const arr = new Int32Array(lane.length * n);
      lane.forEach((t, j) => {
        dep.set(t.dep, j * n);
        arr.set(t.arr, j * n);
      });
      patterns.push({
        line: lane[0]!.line,
        stops: lane[0]!.stops,
        tripIds: lane.map((t) => t.id),
        headsigns: lane.map((t) => t.headsign),
        dep,
        arr,
      });
    }
  }

  const stopPatterns: { pattern: number; index: number }[][] = platformIds.map(() => []);
  patterns.forEach((p, pi) => p.stops.forEach((s, index) => stopPatterns[s]!.push({ pattern: pi, index })));
  return { platformIds, platformIndex, patterns, stopPatterns };
}

/** First trip of `p` leaving position `i` at or after `time`, or `p.tripIds.length`. */
export function firstTripAtOrAfter(p: Pattern, i: number, time: number): number {
  const n = p.stops.length;
  let lo = 0;
  let hi = p.tripIds.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (p.dep[mid * n + i]! < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
