/**
 * Walk times inside stations, estimated from LTA's own data. The GTFS feed
 * gives every platform and entrance a position but no walking times (no
 * `transfers.txt` or `pathways.txt`), so a walk is:
 *
 *   overhead + straight-line distance x detour / walking speed + height climbed x seconds per metre
 *
 * Height comes from a rough platform level per line (elevated, shallow
 * underground, deep). A change between lines goes from one platform to a
 * shared concourse and down or up to the other; an entrance walk goes from
 * street level to the platform. These are estimates, so each one also carries
 * an uncertainty that widens the answer's range.
 *
 * Tune the constants by timing a few real walks of different kinds (a
 * cross-platform change, a long corridor like Tampines, a deep station like
 * Outram Park) against `mrtiming walks <station>`.
 */
export interface WalkModel {
  /** Walking pace in metres per second, allowing for crowds. */
  speedMps: number;
  /** Real path length over straight-line distance (corridors, turns, gates). */
  detour: number;
  /** Fixed cost of a change: off the platform, through the concourse, onto the next. */
  changeOverheadSec: number;
  /** Changing across one platform, or between two at the same spot and level. */
  crossPlatformSec: number;
  /** Seconds per metre of height on escalators and stairs. */
  verticalSecPerMetre: number;
  /** Fixed cost of entering or leaving: fare gates, finding the platform. */
  accessOverheadSec: number;
  /** One standard deviation of a walk estimate: `relative x walk + floorSec`. */
  uncertainty: { relative: number; floorSec: number };
}

export const defaultWalkModel: WalkModel = {
  speedMps: 1.2,
  detour: 1.4,
  changeOverheadSec: 45,
  crossPlatformSec: 30,
  verticalSecPerMetre: 3,
  accessOverheadSec: 30,
  uncertainty: { relative: 0.3, floorSec: 20 },
};

export interface Point {
  lat: number;
  lon: number;
}

export interface PlatformPlace extends Point {
  parent: string;
  /** Metres above (+) or below (-) street level. */
  level: number;
}

/** Concourse levels: below ground for two underground lines, above for two elevated, street level otherwise. */
const UNDERGROUND_CONCOURSE = -8;
const ELEVATED_CONCOURSE = 5;
/** Closer than this, at the same level, counts as across one platform. */
const SAME_SPOT_M = 10;

/**
 * Rough platform level for a station code on a line. Exact depths vary by a
 * few metres; the uncertainty term absorbs that.
 */
export function platformLevel(code: string, line: string): number {
  const n = Number(/\d+/.exec(code)?.[0] ?? NaN);
  switch (line) {
    case "NS": // Braddell (NS18) to Marina South Pier (NS28) run underground
      return n >= 18 && n <= 28 ? -15 : 10;
    case "EW": // Lavender (EW11) to Tiong Bahru (EW17) run underground
      return n >= 11 && n <= 17 ? -15 : 10;
    case "CG": // Changi Airport is underground; Expo and Tanah Merah are elevated
      return n === 2 ? -10 : 10;
    case "DT": // underground end to end
    case "NE":
    case "CC":
      return -25;
    case "TE":
      return -30;
    case "BP":
    case "SK":
    case "PG":
      return 10;
    default:
      return 0;
  }
}

/** Metres between two points; plenty accurate across a station. */
export function distanceM(a: Point, b: Point): number {
  const r = Math.PI / 180;
  const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  const y = (b.lat - a.lat) * r;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}

/** Walking between two platforms of one station. */
export function transferWalkSec(a: PlatformPlace, b: PlatformPlace, m: WalkModel): number {
  const d = distanceM(a, b);
  if (a.parent === b.parent && d < SAME_SPOT_M && Math.abs(a.level - b.level) < 1) return m.crossPlatformSec;
  const concourse =
    a.level < 0 && b.level < 0 ? UNDERGROUND_CONCOURSE : a.level > 0 && b.level > 0 ? ELEVATED_CONCOURSE : 0;
  const climb = Math.abs(a.level - concourse) + Math.abs(b.level - concourse);
  return Math.round(m.changeOverheadSec + (d * m.detour) / m.speedMps + climb * m.verticalSecPerMetre);
}

/**
 * Walking between the street and a platform, from the nearest entrance. An
 * interchange's entrances all hang off one parent station, so the median
 * would mix in the other lines' entrances, often far away; riders use the
 * one by their line, and the detour factor covers its corridor.
 */
export function accessWalkSec(p: PlatformPlace, entrances: Point[], m: WalkModel): number {
  const d = entrances.length ? Math.min(...entrances.map((e) => distanceM(p, e))) : 0;
  return Math.round(m.accessOverheadSec + (d * m.detour) / m.speedMps + Math.abs(p.level) * m.verticalSecPerMetre);
}

/** One standard deviation of a walk estimate. */
export function walkSigma(sec: number, m: WalkModel): number {
  return sec > 0 ? m.uncertainty.relative * sec + m.uncertainty.floorSec : 0;
}
