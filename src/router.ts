import type { Network } from "./network.ts";
import { firstTripAtOrAfter, type Timetable } from "./timetable.ts";

export type Leg =
  | {
      kind: "ride";
      line: string;
      headsign: string;
      tripId: string;
      fromPlatform: string;
      toPlatform: string;
      /** Seconds after midnight of the timetable date. */
      depart: number;
      arrive: number;
      stops: number;
    }
  | { kind: "transfer"; fromPlatform: string; toPlatform: string; sec: number };

export interface Itinerary {
  /** When the rider is at the origin station's street level. */
  start: number;
  /** When the rider is back at street level at the destination. */
  arrive: number;
  /** Street to the first platform, and the last platform to the street. */
  accessSec: number;
  egressSec: number;
  legs: Leg[];
}

/** A route as the platforms each ride boards and leaves from. */
export type RouteSpec = { from: string; to: string }[];

export interface SearchOptions {
  /**
   * Caps any one wait for a train, at the origin or at a change, so a query
   * after the last train finds nothing instead of waiting for the first train
   * of the morning. Default 30 minutes.
   */
  maxWaitSec?: number;
  /** Most trains in one journey. Default 5 (four changes). */
  maxRides?: number;
}

const NONE = 0;
const ORIGIN = 1;
const RIDE = 2;
const WALK = 3;

/**
 * RAPTOR over one service date. Round k finds the earliest arrival using at
 * most k trains, so one search yields the fastest journey for each number of
 * changes. Times run street to street: each platform's own walk from the
 * entrance at the origin and to the exit at the destination counts, so a deep
 * platform costs more than a shallow one. Changing trains at the same
 * platform is free; moving between platforms costs the station's transfer
 * walk, and walks don't count as rides.
 */
export class Router {
  readonly tt: Timetable;
  private readonly n: number;
  private readonly transfers: { to: number; sec: number }[][];
  private readonly access: Int32Array;
  private readonly pairCache = new Map<string, { pattern: number; from: number; to: number }[]>();

  constructor(tt: Timetable, net: Network) {
    this.tt = tt;
    this.n = tt.platformIds.length;
    this.transfers = tt.platformIds.map((id) =>
      (net.transfers.get(id) ?? []).map((t) => ({ to: tt.platformIndex.get(t.to)!, sec: t.sec })),
    );
    this.access = Int32Array.from(tt.platformIds, (id) => net.platforms.get(id)?.accessSec ?? 0);
  }

  /** The earliest arrival with any number of changes, or undefined when nothing gets there. */
  earliestArrival(origin: string[], destination: string[], start: number, opts: SearchOptions = {}): Itinerary | undefined {
    return this.pareto(origin, destination, start, opts).at(-1);
  }

  /**
   * The fastest journey for each number of rides that beats every journey
   * with fewer: ascending rides, strictly earlier arrivals.
   */
  pareto(origin: string[], destination: string[], start: number, opts: SearchOptions = {}): Itinerary[] {
    const { tt, n, transfers, access } = this;
    const maxWait = opts.maxWaitSec ?? 1800;
    const K = (opts.maxRides ?? 5) + 1;

    const arr = new Float64Array(K * n).fill(Infinity);
    const best = new Float64Array(n).fill(Infinity);
    const kind = new Uint8Array(K * n);
    // A walk can improve a platform after a train reached it in the same
    // round; the ride label stays so walks that started there still unwind.
    const hasRide = new Uint8Array(K * n);
    const labPattern = new Int32Array(K * n);
    const labTrip = new Int32Array(K * n);
    const labBoard = new Int32Array(K * n);
    const labAlight = new Int32Array(K * n);
    const walkFrom = new Int32Array(K * n);
    const walkSec = new Int32Array(K * n);

    const dest = new Set(destination.map((p) => tt.platformIndex.get(p)!));
    // Pruning compares platform arrivals plus the shortest exit walk against
    // the best street-level arrival found so far.
    let minEgress = Infinity;
    for (const d of dest) minEgress = Math.min(minEgress, access[d]!);
    let marked = new Set<number>();
    for (const p of origin) {
      const i = tt.platformIndex.get(p)!;
      const ready = start + access[i]!;
      arr[i] = ready;
      best[i] = ready;
      kind[i] = ORIGIN;
      marked.add(i);
      if (dest.has(i)) return [{ start, arrive: start, accessSec: 0, egressSec: 0, legs: [] }];
    }

    let bestTarget = Infinity;
    const found: { round: number; stop: number }[] = [];
    let lastFound = Infinity;
    for (let k = 1; k < K && marked.size > 0; k++) {
      const row = k * n;
      const prevRow = (k - 1) * n;
      arr.copyWithin(row, prevRow, prevRow + n);

      const queue = new Map<number, number>();
      for (const s of marked) {
        for (const { pattern, index } of tt.stopPatterns[s]!) {
          const q = queue.get(pattern);
          if (q === undefined || index < q) queue.set(pattern, index);
        }
      }

      const rode: number[] = [];
      for (const [pi, first] of queue) {
        const pat = tt.patterns[pi]!;
        const len = pat.stops.length;
        let trip = -1;
        let board = -1;
        for (let i = first; i < len; i++) {
          const s = pat.stops[i]!;
          if (trip >= 0) {
            const a = pat.arr[trip * len + i]!;
            if (a < best[s]! && a + minEgress < bestTarget) {
              arr[row + s] = a;
              best[s] = a;
              kind[row + s] = RIDE;
              hasRide[row + s] = 1;
              labPattern[row + s] = pi;
              labTrip[row + s] = trip;
              labBoard[row + s] = board;
              labAlight[row + s] = i;
              rode.push(s);
              if (dest.has(s)) bestTarget = Math.min(bestTarget, a + access[s]!);
            }
          }
          const at = arr[prevRow + s]!;
          if (at === Infinity || i === len - 1) continue;
          if (trip >= 0 && at > pat.dep[trip * len + i]!) continue;
          const t = firstTripAtOrAfter(pat, i, at);
          if (t < pat.tripIds.length && (trip < 0 || t < trip) && pat.dep[t * len + i]! - at <= maxWait) {
            trip = t;
            board = i;
          }
        }
      }

      const next = new Set<number>();
      // Walk from ride arrivals only, so a walk never chains onto another walk.
      const rideArrivals = rode.map((s) => [s, arr[row + s]!] as const);
      for (const [s, a] of rideArrivals) {
        next.add(s);
        if (dest.has(s)) continue;
        for (const { to, sec } of transfers[s]!) {
          const t = a + sec;
          if (t < best[to]! && t + minEgress < bestTarget) {
            arr[row + to] = t;
            best[to] = t;
            kind[row + to] = WALK;
            walkFrom[row + to] = s;
            walkSec[row + to] = sec;
            next.add(to);
          }
        }
      }
      marked = next;

      let roundBest = Infinity;
      let roundStop = -1;
      for (const d of dest) {
        if (kind[row + d] === RIDE && arr[row + d]! + access[d]! < roundBest) {
          roundBest = arr[row + d]! + access[d]!;
          roundStop = d;
        }
      }
      // A destination platform with a long exit walk can pass the pruning
      // test without beating an earlier round at street level.
      if (roundStop >= 0 && roundBest < lastFound) {
        found.push({ round: k, stop: roundStop });
        lastFound = roundBest;
      }
    }

    const unwind = (round: number, stop: number): Leg[] => {
      const legs: Leg[] = [];
      let k = round;
      let s = stop;
      let afterWalk = false;
      for (;;) {
        if (!afterWalk) while (k > 0 && kind[k * n + s] === NONE) k--;
        const at = k * n + s;
        const what = afterWalk ? (hasRide[at] ? RIDE : NONE) : kind[at];
        afterWalk = false;
        if (what === ORIGIN) break;
        if (what === NONE) throw new Error("router: broken journey chain");
        if (what === WALK) {
          legs.push({ kind: "transfer", fromPlatform: tt.platformIds[walkFrom[at]!]!, toPlatform: tt.platformIds[s]!, sec: walkSec[at]! });
          s = walkFrom[at]!;
          afterWalk = true;
          continue;
        }
        const pat = tt.patterns[labPattern[at]!]!;
        const len = pat.stops.length;
        const trip = labTrip[at]!;
        const b = labBoard[at]!;
        const a = labAlight[at]!;
        legs.push({
          kind: "ride",
          line: pat.line,
          headsign: pat.headsigns[trip]!,
          tripId: pat.tripIds[trip]!,
          fromPlatform: tt.platformIds[pat.stops[b]!]!,
          toPlatform: tt.platformIds[s]!,
          depart: pat.dep[trip * len + b]!,
          arrive: pat.arr[trip * len + a]!,
          stops: a - b,
        });
        s = pat.stops[b]!;
        k--;
      }
      return legs.reverse();
    };

    return found.map(({ round, stop }) => {
      const legs = unwind(round, stop);
      const first = legs.find((l) => l.kind === "ride")!;
      return {
        start,
        arrive: arr[round * n + stop]! + access[stop]!,
        accessSec: access[tt.platformIndex.get(first.fromPlatform)!]!,
        egressSec: access[stop]!,
        legs,
      };
    });
  }

  /**
   * The earliest arrival when the rider keeps to one route: each ride takes
   * the first train between its two platforms, whichever service pattern it
   * belongs to. Used to time a route across many start times.
   */
  follow(route: RouteSpec, start: number, opts: SearchOptions = {}): Itinerary | undefined {
    const { tt, access } = this;
    const maxWait = opts.maxWaitSec ?? 1800;
    const legs: Leg[] = [];
    if (!route[0]) return undefined;
    let here = tt.platformIndex.get(route[0].from)!;
    const accessSec = access[here]!;
    let t = start + accessSec;
    for (const ride of route) {
      const from = tt.platformIndex.get(ride.from)!;
      const to = tt.platformIndex.get(ride.to)!;
      if (from !== here) {
        const sec = this.transfers[here]!.find((x) => x.to === from)?.sec;
        if (sec === undefined) return undefined;
        legs.push({ kind: "transfer", fromPlatform: tt.platformIds[here]!, toPlatform: ride.from, sec });
        t += sec;
      }
      let bestLeg: Leg | undefined;
      for (const c of this.callsBetween(from, to)) {
        const pat = tt.patterns[c.pattern]!;
        const len = pat.stops.length;
        const trip = firstTripAtOrAfter(pat, c.from, t);
        if (trip >= pat.tripIds.length || pat.dep[trip * len + c.from]! - t > maxWait) continue;
        const arrive = pat.arr[trip * len + c.to]!;
        if (!bestLeg || arrive < (bestLeg as { arrive: number }).arrive) {
          bestLeg = {
            kind: "ride",
            line: pat.line,
            headsign: pat.headsigns[trip]!,
            tripId: pat.tripIds[trip]!,
            fromPlatform: ride.from,
            toPlatform: ride.to,
            depart: pat.dep[trip * len + c.from]!,
            arrive,
            stops: c.to - c.from,
          };
        }
      }
      if (!bestLeg || bestLeg.kind !== "ride") return undefined;
      legs.push(bestLeg);
      t = bestLeg.arrive;
      here = to;
    }
    const egressSec = access[here]!;
    return { start, arrive: t + egressSec, accessSec, egressSec, legs };
  }

  /** Every pattern that calls at `from` and later at `to`, with both positions. */
  private callsBetween(from: number, to: number) {
    const key = `${from}>${to}`;
    let calls = this.pairCache.get(key);
    if (!calls) {
      calls = [];
      for (const { pattern, index } of this.tt.stopPatterns[from]!) {
        const stops = this.tt.patterns[pattern]!.stops;
        const j = stops.indexOf(to, index + 1);
        if (j > index) calls.push({ pattern, from: index, to: j });
      }
      this.pairCache.set(key, calls);
    }
    return calls;
  }
}

/** The platforms a journey's rides use, which identify its route. */
export function routeSpec(legs: Leg[]): RouteSpec {
  return legs.flatMap((l) => (l.kind === "ride" ? [{ from: l.fromPlatform, to: l.toPlatform }] : []));
}
