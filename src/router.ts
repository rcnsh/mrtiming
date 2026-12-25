import type { Network } from "./network.ts";
import { firstTripAtOrAfter, type Pattern, type Timetable } from "./timetable.ts";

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

export type Ride = Extract<Leg, { kind: "ride" }>;

export interface Itinerary {
  /** When the rider is back at street level at the destination. */
  arrive: number;
  /** Street to the first platform, and the last platform to the street. */
  accessSec: number;
  egressSec: number;
  legs: Leg[];
}

/** A pattern that serves a ride, with the positions it boards and alights at. */
interface Call {
  pattern: number;
  from: number;
  to: number;
}

/** A route as the lines ridden between stations, whichever platforms and trains serve it. See `Router.route`. */
export interface Route {
  /** The same for journeys a rider would call the same route. */
  key: string;
  /** Tells apart the ways of riding it: where a train hands over to another of its line. */
  id: string;
  /** Every pattern serving each ride. `stay`: it continues from the platform the last ride reached, on the same line. */
  rides: { calls: Call[]; stay: boolean }[];
}

/** Where a train taken along a route gets to, and what came before it. */
interface Arrival {
  stop: number;
  arrive: number;
  call: Call;
  trip: number;
  walkSec: number;
  prev: Arrival | undefined;
}

/**
 * The longest a rider waits for any one train, at the origin or at a change,
 * so a query after the last train finds nothing instead of waiting for the
 * first train of the morning.
 */
export const MAX_WAIT_SEC = 30 * 60;

/** Most trains in one journey: four changes. */
const MAX_RIDES = 5;

export interface SearchOptions {
  /** Default `MAX_WAIT_SEC`. */
  maxWaitSec?: number;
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
  /** Per platform: a number for its station code, shared by the platforms of one code. */
  private readonly codes: Int32Array;

  constructor(tt: Timetable, net: Network) {
    this.tt = tt;
    this.n = tt.platformIds.length;
    this.transfers = tt.platformIds.map((id) =>
      net.transfers.get(id)!.map((t) => ({ to: tt.platformIndex.get(t.to)!, sec: t.sec })),
    );
    this.access = Int32Array.from(tt.platformIds, (id) => net.platforms.get(id)!.accessSec);
    const numbers = new Map<string, number>();
    this.codes = Int32Array.from(tt.platformIds, (id) => {
      const { stationId, code } = net.platforms.get(id)!;
      const name = `${stationId} ${code}`;
      if (!numbers.has(name)) numbers.set(name, numbers.size);
      return numbers.get(name)!;
    });
  }

  /** The earliest arrival with any number of changes, or undefined when nothing gets there. */
  earliestArrival(origin: string[], destination: string[], start: number, opts: SearchOptions = {}): Itinerary | undefined {
    return this.pareto(origin, destination, start, opts).at(-1);
  }

  /**
   * The fastest journey for each number of rides that beats every journey
   * with fewer: ascending rides, strictly earlier arrivals.
   *
   * The wait cap applies after the earliest arrival at each platform. Around
   * the first trains, a journey that only keeps to it by reaching a change
   * later is missed here; `follow` finds it.
   */
  pareto(origin: string[], destination: string[], start: number, opts: SearchOptions = {}): Itinerary[] {
    return this.paretoEach(origin, destination, [start], opts)[0]!;
  }

  /**
   * `pareto` for each of many start times, without searching for the ones
   * that can't differ.
   *
   * A search depends on its start only through when the rider is ready at
   * each origin platform, and that only decides which train they board there
   * (`boardings`). Thirty seconds earlier usually boards the same trains, and
   * then the whole search runs the same and its journeys are reused: across a
   * half-hour window about a quarter of the starts need a search. Starts are
   * taken latest first because the one other place the ready time matters, a
   * train or walk reaching an origin platform before the rider is ready
   * there, can only become true for a later start; a search that saw it is
   * never reused.
   *
   * Starts that share a search share its array of journeys.
   */
  paretoEach(origin: string[], destination: string[], starts: readonly number[], opts: SearchOptions = {}): Itinerary[][] {
    const { tt, n, transfers, access } = this;
    const maxWait = opts.maxWaitSec ?? MAX_WAIT_SEC;
    const K = MAX_RIDES + 1;

    const origins = origin.map((p) => tt.platformIndex.get(p)!);
    const dest = destination.map((p) => tt.platformIndex.get(p)!);
    const isDest = new Uint8Array(n);
    for (const d of dest) isDest[d] = 1;
    if (origins.some((i) => isDest[i])) return starts.map((start) => [{ arrive: start, accessSec: 0, egressSec: 0, legs: [] }]);
    const isOrigin = new Uint8Array(n);
    for (const i of origins) isOrigin[i] = 1;

    // Every place a rider at the origin can board: the train taken at each,
    // and whether the wait for it is allowed, is all of a start a search sees.
    const boardings: { stop: number; pattern: number; index: number }[] = [];
    for (const stop of origins) {
      for (const { pattern, index } of tt.stopPatterns[stop]!) {
        if (index < tt.patterns[pattern]!.stops.length - 1) boardings.push({ stop, pattern, index });
      }
    }
    const boarded = (start: number): Int32Array => {
      const taken = new Int32Array(boardings.length);
      boardings.forEach(({ stop, pattern, index }, b) => {
        const pat = tt.patterns[pattern]!;
        const ready = start + access[stop]!;
        const t = firstTripAtOrAfter(pat, index, ready);
        const allowed = t < pat.tripIds.length && pat.dep[t * pat.stops.length + index]! - ready <= maxWait;
        taken[b] = t * 2 + (allowed ? 1 : 0);
      });
      return taken;
    };

    // One search's labels, per round k and platform s at [k * n + s]. They're
    // allocated once and cleared for each search.
    const arr = new Float64Array(K * n);
    const kind = new Uint8Array(K * n);
    // A walk can improve a platform after a train reached it in the same
    // round; the ride's labels stay so walks that started there still unwind.
    const labPattern = new Int32Array(K * n);
    const labTrip = new Int32Array(K * n);
    const labBoard = new Int32Array(K * n);
    const labAlight = new Int32Array(K * n);
    const walkFrom = new Int32Array(K * n);
    const walkSec = new Int32Array(K * n);
    // Pruning compares platform arrivals plus the shortest exit walk against
    // the best street-level arrival found so far.
    let minEgress = Infinity;
    for (const d of dest) minEgress = Math.min(minEgress, access[d]!);
    // A platform is marked, or a pattern queued, when its entry is the
    // current stamp; the lists beside them keep the order things were added.
    const markedAt = new Int32Array(n);
    const queuedAt = new Int32Array(tt.patterns.length);
    const queueFirst = new Int32Array(tt.patterns.length);
    let stamp = 0;

    const unwind = (round: number, stop: number): Leg[] => {
      const legs: Leg[] = [];
      let k = round;
      let s = stop;
      let afterWalk = false;
      for (;;) {
        if (!afterWalk) while (k > 0 && kind[k * n + s] === NONE) k--;
        const at = k * n + s;
        const what = afterWalk ? RIDE : kind[at];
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
        const board = labBoard[at]!;
        legs.push(this.rideLeg(pat, labTrip[at]!, board, labAlight[at]!));
        s = pat.stops[board]!;
        k--;
      }
      return legs.reverse();
    };

    /** One RAPTOR search. `reachedOrigin` is whether anything got to an origin platform before the rider was ready there. */
    const search = (start: number): { journeys: Itinerary[]; reachedOrigin: boolean } => {
      arr.fill(Infinity);
      kind.fill(NONE);
      let reachedOrigin = false;
      let marked: number[] = [];
      for (const i of origins) {
        arr[i] = start + access[i]!;
        kind[i] = ORIGIN;
        marked.push(i);
      }

      let bestTarget = Infinity;
      const found: { round: number; stop: number }[] = [];
      let lastFound = Infinity;
      for (let k = 1; k < K && marked.length > 0; k++) {
        const row = k * n;
        const prevRow = (k - 1) * n;
        arr.copyWithin(row, prevRow, prevRow + n);

        stamp++;
        const queue: number[] = [];
        for (const s of marked) {
          for (const { pattern, index } of tt.stopPatterns[s]!) {
            if (queuedAt[pattern] !== stamp) {
              queuedAt[pattern] = stamp;
              queueFirst[pattern] = index;
              queue.push(pattern);
            } else if (index < queueFirst[pattern]!) queueFirst[pattern] = index;
          }
        }

        const rode: number[] = [];
        for (const pi of queue) {
          const pat = tt.patterns[pi]!;
          const len = pat.stops.length;
          let trip = -1;
          let board = -1;
          for (let i = queueFirst[pi]!; i < len; i++) {
            const s = pat.stops[i]!;
            if (trip >= 0) {
              const a = pat.arr[trip * len + i]!;
              if (a < arr[row + s]! && a + minEgress < bestTarget) {
                arr[row + s] = a;
                kind[row + s] = RIDE;
                labPattern[row + s] = pi;
                labTrip[row + s] = trip;
                labBoard[row + s] = board;
                labAlight[row + s] = i;
                rode.push(s);
                if (isOrigin[s]) reachedOrigin = true;
                if (isDest[s]) bestTarget = Math.min(bestTarget, a + access[s]!);
              }
            }
            const at = arr[prevRow + s]!;
            if (at === Infinity || i === len - 1) continue;
            if (trip >= 0) {
              // Only a train ahead of the one being ridden is worth changing
              // to, and rarely is one catchable: skip the search.
              if (trip === 0 || pat.dep[(trip - 1) * len + i]! < at) continue;
            }
            const t = firstTripAtOrAfter(pat, i, at);
            if (t < pat.tripIds.length && pat.dep[t * len + i]! - at <= maxWait) {
              trip = t;
              board = i;
            }
          }
        }

        const next: number[] = [];
        const mark = (s: number) => {
          if (markedAt[s] !== stamp) {
            markedAt[s] = stamp;
            next.push(s);
          }
        };
        // Walk from ride arrivals only, so a walk never chains onto another walk.
        const rideArrivals = rode.map((s) => arr[row + s]!);
        rode.forEach((s, r) => {
          mark(s);
          if (isDest[s]) return;
          const a = rideArrivals[r]!;
          for (const { to, sec } of transfers[s]!) {
            const t = a + sec;
            if (t < arr[row + to]! && t + minEgress < bestTarget) {
              arr[row + to] = t;
              kind[row + to] = WALK;
              walkFrom[row + to] = s;
              walkSec[row + to] = sec;
              mark(to);
              if (isOrigin[to]) reachedOrigin = true;
            }
          }
        });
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

      const journeys = found.map(({ round, stop }) => {
        const legs = unwind(round, stop);
        const first = legs.find((l) => l.kind === "ride")!;
        return {
          arrive: arr[round * n + stop]! + access[stop]!,
          accessSec: access[tt.platformIndex.get(first.fromPlatform)!]!,
          egressSec: access[stop]!,
          legs,
        };
      });
      return { journeys, reachedOrigin };
    };

    const out: Itinerary[][] = new Array(starts.length);
    const latestFirst = starts.map((_, i) => i).sort((a, b) => starts[b]! - starts[a]!);
    let last: { taken: Int32Array; journeys: Itinerary[]; reachedOrigin: boolean } | undefined;
    for (const si of latestFirst) {
      const taken = boarded(starts[si]!);
      if (!last || last.reachedOrigin || taken.some((t, b) => t !== last!.taken[b])) last = { taken, ...search(starts[si]!) };
      out[si] = last.journeys;
    }
    return out;
  }

  /**
   * The route a journey takes, for timing at other starts (`follow`). Each
   * ride is a line between two station codes in one direction, not a pair of
   * platforms: a terminus sends alternate trains from two platforms, and a
   * rider takes whichever leaves next.
   */
  route(legs: Leg[]): Route {
    const rides: Route["rides"] = [];
    const ends: string[] = [];
    const shown: string[] = [];
    let last: Ride | undefined;
    for (const leg of legs) {
      if (leg.kind !== "ride") continue;
      const { codes, calls } = this.sameWay(leg);
      const stay = last?.line === leg.line && last.toPlatform === leg.fromPlatform;
      rides.push({ calls, stay });
      ends.push(`${leg.line}:${codes.join(">")}`);
      if (stay) shown.push(`${shown.pop()!}>${codes.slice(1).join(">")}`);
      else shown.push(ends.at(-1)!);
      last = leg;
    }
    return { key: shown.join("|"), id: ends.join("|"), rides };
  }

  /**
   * Every pattern that takes a ride's line between its two stations the same
   * way round, and the station codes on that way. Some trains skip stops, so
   * the way is the fullest service whose stops include all of the ride's, in
   * order, and the patterns are those whose stops are all on it. The long way
   * round a loop can include them too, but takes at least twice as long.
   */
  private sameWay(ride: Ride): { codes: number[]; calls: Call[] } {
    const { tt } = this;
    const here = this.codes[tt.platformIndex.get(ride.fromPlatform)!]!;
    const there = this.codes[tt.platformIndex.get(ride.toPlatform)!]!;
    const all: (Call & { codes: number[]; sec: number })[] = [];
    let ridden: (typeof all)[number] | undefined;
    tt.patterns.forEach((pat, pattern) => {
      if (pat.line !== ride.line) return;
      const at = pat.stops.map((s) => this.codes[s]!);
      for (let from = at.indexOf(here); from >= 0; from = at.indexOf(here, from + 1)) {
        for (let to = at.indexOf(there, from + 1); to >= 0; to = at.indexOf(there, to + 1)) {
          const call = { pattern, from, to, codes: at.slice(from, to + 1), sec: pat.arr[to]! - pat.dep[from]! };
          all.push(call);
          if (
            to - from === ride.stops &&
            tt.platformIds[pat.stops[from]!] === ride.fromPlatform &&
            tt.platformIds[pat.stops[to]!] === ride.toPlatform &&
            pat.tripIds.includes(ride.tripId)
          ) {
            ridden = call;
          }
        }
      }
    });
    const on = (a: (typeof all)[number], way: (typeof all)[number]) => {
      let k = 0;
      for (const code of way.codes) if (code === a.codes[k]) k++;
      return k === a.codes.length && way.sec <= a.sec * 1.5;
    };
    const way = all.reduce((best, c) => (c.codes.length > best.codes.length && on(ridden!, c) ? c : best), ridden!);
    return { codes: way.codes, calls: all.filter((c) => on(c, way)) };
  }

  /**
   * The earliest arrival when the rider keeps to one route, given every way
   * of riding it that's known (they differ in where a split or short-turning
   * train hands over to the next one on the line).
   */
  follow(ways: readonly Route[], start: number, opts: SearchOptions = {}): Itinerary | undefined {
    const maxWait = opts.maxWaitSec ?? MAX_WAIT_SEC;
    let best: Itinerary | undefined;
    for (const { rides } of ways) {
      // The first train each time is the fastest, unless hurrying to a change
      // makes the wait there too long. Then a later train to it may do.
      const it = this.ride(rides, start, maxWait, false) ?? this.ride(rides, start, maxWait, true);
      // Of two that arrive together, the one with fewer trains.
      if (it && (!best || it.arrive < best.arrive || (it.arrive === best.arrive && it.legs.length < best.legs.length))) best = it;
    }
    return best;
  }

  /** `follow` for one way of riding, taking the first train at each boarding or trying every one within the wait cap. */
  private ride(rides: Route["rides"], start: number, maxWait: number, everyTrain: boolean): Itinerary | undefined {
    const { tt, access, transfers } = this;
    let reached: Arrival[] = [];
    for (const [r, { calls, stay }] of rides.entries()) {
      const next = new Map<number | string, Arrival>();
      for (const c of calls) {
        const pat = tt.patterns[c.pattern]!;
        const len = pat.stops.length;
        const board = pat.stops[c.from]!;
        const stop = pat.stops[c.to]!;
        for (const prev of r === 0 ? [undefined] : reached) {
          if (stay && prev!.stop !== board) continue;
          const walkSec = !prev || prev.stop === board ? 0 : transfers[prev.stop]!.find((x) => x.to === board)!.sec;
          const ready = prev ? prev.arrive + walkSec : start + access[board]!;
          for (let trip = firstTripAtOrAfter(pat, c.from, ready); trip < pat.tripIds.length; trip++) {
            if (pat.dep[trip * len + c.from]! - ready > maxWait) break;
            const arrive = pat.arr[trip * len + c.to]!;
            const key = everyTrain ? `${c.pattern}:${trip}:${c.to}` : stop;
            const known = next.get(key);
            if (!known || arrive < known.arrive) next.set(key, { stop, arrive, call: c, trip, walkSec, prev });
            if (!everyTrain) break;
          }
        }
      }
      reached = [...next.values()];
    }
    if (!reached.length) return undefined;
    const last = reached.reduce((a, b) => (b.arrive + access[b.stop]! < a.arrive + access[a.stop]! ? b : a));

    const legs: Leg[] = [];
    let accessSec = 0;
    for (let at: Arrival | undefined = last; at; at = at.prev) {
      const pat = tt.patterns[at.call.pattern]!;
      const board = pat.stops[at.call.from]!;
      legs.push(this.rideLeg(pat, at.trip, at.call.from, at.call.to));
      if (!at.prev) accessSec = access[board]!;
      else if (at.prev.stop !== board) {
        legs.push({ kind: "transfer", fromPlatform: tt.platformIds[at.prev.stop]!, toPlatform: tt.platformIds[board]!, sec: at.walkSec });
      }
    }
    const egressSec = access[last.stop]!;
    return { arrive: last.arrive + egressSec, accessSec, egressSec, legs: legs.reverse() };
  }

  private rideLeg(pat: Pattern, trip: number, from: number, to: number): Ride {
    const { platformIds } = this.tt;
    const len = pat.stops.length;
    return {
      kind: "ride",
      line: pat.line,
      headsign: pat.headsigns[trip]!,
      tripId: pat.tripIds[trip]!,
      fromPlatform: platformIds[pat.stops[from]!]!,
      toPlatform: platformIds[pat.stops[to]!]!,
      depart: pat.dep[trip * len + from]!,
      arrive: pat.arr[trip * len + to]!,
      stops: to - from,
    };
  }
}
