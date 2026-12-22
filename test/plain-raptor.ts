import type { Network } from "../src/network.ts";
import type { Itinerary, Leg, SearchOptions } from "../src/router.ts";
import { firstTripAtOrAfter, type Timetable } from "../src/timetable.ts";

const NONE = 0;
const ORIGIN = 1;
const RIDE = 2;
const WALK = 3;

/**
 * RAPTOR from one start time, written the plain way: fresh labels for every
 * search, a trip lookup at every stop, nothing shared between searches. It is
 * the search `Router` had before it was made faster, kept as the reference
 * the fast one is checked against. Don't optimise it.
 */
export function plainPareto(tt: Timetable, net: Network, origin: string[], destination: string[], start: number, opts: SearchOptions = {}): Itinerary[] {
  const n = tt.platformIds.length;
  const transfers = tt.platformIds.map((id) => (net.transfers.get(id) ?? []).map((t) => ({ to: tt.platformIndex.get(t.to)!, sec: t.sec })));
  const access = Int32Array.from(tt.platformIds, (id) => net.platforms.get(id)?.accessSec ?? 0);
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
