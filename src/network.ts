import type { Feed } from "./gtfs/feed.ts";
import { accessWalkSec, defaultWalkModel, platformLevel, transferWalkSec, type Point, type WalkModel } from "./walks.ts";

/**
 * A station as a rider sees it: every platform under one name. GTFS joins an
 * interchange's platforms through `parent_station` (NS1_* hang off EW24), but
 * a few same-name stations are separate parents (Choa Chu Kang NS4 and BP1,
 * Bukit Panjang DT1 and BP6), so stations group parents by name.
 */
export interface Station {
  /** Slug of the name: `choa-chu-kang`. */
  id: string;
  name: string;
  /** Station codes, MRT lines first: `["NS4", "BP1"]`. */
  codes: string[];
  lat: number;
  lon: number;
  platformIds: string[];
}

export interface Platform {
  id: string;
  stationId: string;
  /** GTFS parent station id. */
  parent: string;
  /** Station code this platform belongs to (`NS1` at Jurong East). */
  code: string;
  /** Line short names of the trips that stop here (`NS`, `CG`, `SK`). */
  lines: string[];
  lat: number;
  lon: number;
  /** Rough metres above (+) or below (-) street level. */
  level: number;
  /** Estimated walk between the street and this platform, each way. */
  accessSec: number;
}

export interface Line {
  shortName: string;
  longName: string;
  /** Hex without `#`, empty when the feed has none. */
  color: string;
  textColor: string;
}

export interface Network {
  stations: Map<string, Station>;
  platforms: Map<string, Platform>;
  /** Keyed by route short name. */
  lines: Map<string, Line>;
  /** Route id to line short name. */
  routeLine: Map<string, string>;
  /** Platform-to-platform walks inside a station, both directions listed. */
  transfers: Map<string, { to: string; sec: number }[]>;
  walkModel: WalkModel;
}

export function buildNetwork(feed: Feed, walkModel: WalkModel = defaultWalkModel): Network {
  const lines = new Map<string, Line>();
  const routeLine = new Map<string, string>();
  for (const r of feed.routes) {
    routeLine.set(r.id, r.shortName);
    const line = lines.get(r.shortName);
    if (!line) lines.set(r.shortName, { shortName: r.shortName, longName: r.longName, color: r.color, textColor: r.textColor });
    // Take the colour from any of the line's routes that has one.
    else if (!line.color && r.color) Object.assign(line, { color: r.color, textColor: r.textColor });
  }

  // The lines calling at each stop, by the stop's index in the feed.
  const stopLines: (Set<string> | undefined)[] = [];
  const { tripStart, stop } = feed.stopTimes;
  feed.trips.forEach((trip, t) => {
    const line = routeLine.get(trip.routeId) ?? trip.routeId;
    if (!line) return;
    for (let r = tripStart[t]!; r < tripStart[t + 1]!; r++) (stopLines[stop[r]!] ??= new Set()).add(line);
  });
  const platformLines = new Map<string, Set<string>>();
  feed.stops.forEach((s, i) => {
    if (stopLines[i]) platformLines.set(s.id, stopLines[i]);
  });

  const byId = new Map(feed.stops.map((s) => [s.id, s]));
  const entrances = new Map<string, Point[]>();
  for (const s of feed.stops) {
    if (s.locationType !== 2 || !s.parentStation) continue;
    let list = entrances.get(s.parentStation);
    if (!list) entrances.set(s.parentStation, (list = []));
    list.push({ lat: s.lat, lon: s.lon });
  }
  const stations = new Map<string, Station>();
  const platforms = new Map<string, Platform>();
  for (const s of feed.stops) {
    if (s.locationType !== 0 || !platformLines.has(s.id)) continue;
    const parent = byId.get(s.parentStation) ?? s;
    const name = parent.name || s.name;
    const id = slug(name);
    let station = stations.get(id);
    if (!station) {
      station = { id, name, codes: [], lat: parent.lat, lon: parent.lon, platformIds: [] };
      stations.set(id, station);
    }
    station.platformIds.push(s.id);
    if (s.code && !station.codes.includes(s.code)) station.codes.push(s.code);
    const lines = [...platformLines.get(s.id)!].sort();
    const ownLine = lines.find((l) => s.code.startsWith(l)) ?? lines[0]!;
    const place = { lat: s.lat, lon: s.lon, parent: parent.id, level: platformLevel(s.code, ownLine) };
    platforms.set(s.id, {
      id: s.id,
      stationId: id,
      code: s.code,
      lines,
      ...place,
      accessSec: accessWalkSec(place, entrances.get(parent.id) ?? [], walkModel),
    });
  }
  for (const st of stations.values()) st.codes.sort(compareCodes);

  const transfers = new Map<string, { to: string; sec: number }[]>();
  for (const st of stations.values()) {
    for (const a of st.platformIds) {
      const list: { to: string; sec: number }[] = [];
      for (const b of st.platformIds) {
        if (a !== b) list.push({ to: b, sec: transferWalkSec(platforms.get(a)!, platforms.get(b)!, walkModel) });
      }
      transfers.set(a, list);
    }
  }

  return { stations, platforms, lines, routeLine, transfers, walkModel };
}

/** MRT codes (two letters and a number) before LRT codes, then natural order. */
function compareCodes(a: string, b: string): number {
  const mrt = (c: string) => (/^[A-Z]{2}\d+$/.test(c) && !/^(BP|SE|SW|PE|PW)\d/.test(c) ? 0 : 1);
  return mrt(a) - mrt(b) || a.localeCompare(b, "en", { numeric: true });
}

export function slug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Find a station by code (`EW23`, case-insensitive), id or name. Names match
 * exactly, then by prefix, then as a substring, then within a small edit
 * distance. Throws with the candidates when nothing or several match.
 */
export function resolveStation(net: Network, query: string): Station {
  const q = query.trim();
  if (!q) throw new StationLookupError(query, []);
  const all = [...net.stations.values()];
  const upper = q.toUpperCase();
  const byCode = all.filter((s) => s.codes.includes(upper));
  if (byCode.length === 1) return byCode[0]!;

  const key = slug(q);
  const exact = net.stations.get(key);
  if (exact) return exact;

  const tiers: ((s: Station) => boolean)[] = [
    (s) => s.id.startsWith(key),
    (s) => s.id.includes(key),
    (s) => editDistance(s.id, key) <= Math.max(1, Math.floor(key.length / 5)),
  ];
  for (const match of tiers) {
    const hits = all.filter(match);
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new StationLookupError(query, hits);
  }
  throw new StationLookupError(query, []);
}

export class StationLookupError extends Error {
  readonly candidates: Station[];
  constructor(query: string, candidates: Station[]) {
    super(
      candidates.length
        ? `"${query}" matches several stations: ${candidates.map((s) => `${s.name} (${s.codes.join("/")})`).join(", ")}`
        : `no station matches "${query}"`,
    );
    this.name = "StationLookupError";
    this.candidates = candidates;
  }
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}
