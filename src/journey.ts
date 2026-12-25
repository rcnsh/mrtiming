import { addDays, timetableDateFor, toYmd, type IsoDate } from "./calendar.ts";
import type { Feed } from "./gtfs/feed.ts";
import type { Network, Station } from "./network.ts";
import { MAX_WAIT_SEC, Router, type Itinerary, type Leg, type Ride, type Route } from "./router.ts";
import { buildTimetable } from "./timetable.ts";
import { walkSigma, type WalkModel } from "./walks.ts";

/**
 * Everything a query needs for one service date: the network, its timetable
 * and a router. Build once per date and reuse it across queries.
 */
export class ServiceDay {
  readonly feed: Feed;
  readonly net: Network;
  readonly date: IsoDate;
  /** The date whose timetable is used: `date`, or a stand-in past the feed's end. */
  readonly timetableDate: IsoDate;
  readonly router: Router;
  constructor(feed: Feed, net: Network, date: IsoDate) {
    this.feed = feed;
    this.net = net;
    this.date = date;
    this.timetableDate = timetableDateFor(feed, date);
    this.router = new Router(buildTimetable(feed, net, this.timetableDate), net);
  }
}

/** The service day for a date out of `days`, built when it isn't there; past `keep` days the oldest goes. */
export function cachedDay(from: { feed: Feed; net: Network; days: Map<IsoDate, ServiceDay> }, date: IsoDate, keep: number): ServiceDay {
  const { feed, net, days } = from;
  let day = days.get(date);
  if (!day) {
    day = new ServiceDay(feed, net, date);
    days.set(date, day);
    if (days.size > keep) days.delete(days.keys().next().value!);
  }
  return day;
}

export interface TypicalOptions {
  /** Seconds after midnight. */
  at: number;
  /** Half-width of the sampled window around `at`. Default 15 minutes. */
  windowSec?: number;
}

export interface TypicalJourney {
  from: StationRef;
  to: StationRef;
  date: IsoDate;
  /** Seconds after midnight the answer is for. */
  at: number;
  /**
   * Seconds on `route` from street level at the origin to street level at the
   * destination. The range covers both the wait for a train and the
   * uncertainty in estimated walk times.
   */
  durationSec: Spread;
  /** The route with the lowest median time. */
  route: RouteLeg[];
  changes: number;
  /** Share of sampled start times where `route` is the fastest, 0 to 1. */
  routeShare: number;
  /** Other routes worth knowing, fastest first: fewer changes, or nearly as fast. */
  alternatives: RouteOption[];
  /**
   * The next timetabled run of `route` from `at`: when to be at the entrance
   * and the scheduled arrival. A timetable estimate, never a live countdown.
   */
  timetableEstimate: TimetableEstimate | undefined;
  /** Start times in the window with a train on `route`, out of all sampled. */
  samples: { served: number; total: number };
  /** True when the date is past the feed's last day of data. */
  stale: boolean;
  /** The date whose timetable answered; differs from `date` only when stale. */
  timetableDate: IsoDate;
  /**
   * Set for an arrive-by question. `at` is then the departure the typical
   * time was sampled around, and `timetableEstimate` the latest run that
   * arrives in time.
   */
  arriveBy?: ArriveBy;
}

export interface ArriveBy {
  /** When the rider asked to arrive, seconds after midnight. */
  by: number;
  /** Extra time they asked to have at the destination. */
  earlySec: number;
  /** Leave the origin's street level by this to arrive in time nine times in ten (the p90 time). */
  leaveBy: number;
  /** Leaving at this arrives in time about half the time (the median). */
  leaveTypical: number;
  /**
   * True when the leave-by time comes from the timetable rather than the
   * journey's spread: near the first train, where the spread counts waits
   * for trains that aren't running yet.
   */
  fromTimetable: boolean;
}

export interface TimetableEstimate {
  /** At the origin's street level. */
  leaveAt: number;
  /** On the first train. */
  boardAt: number;
  /** Back at street level at the destination. */
  arriveAt: number;
  /**
   * Scheduled boarding and alighting for each ride in `route`, in order, and
   * where that train is bound and how many stops it takes, which can differ
   * from the typical one's.
   * Absent in the rare run whose trips split differently from `route`.
   */
  rides?: { boardAt: number; alightAt: number; towards: string; stops: number }[];
}

export interface Spread {
  p10: number;
  median: number;
  p90: number;
}

export interface RouteOption {
  durationSec: Spread;
  route: RouteLeg[];
  changes: number;
  routeShare: number;
  /** For an arrive-by question: when to leave on this route to make it nine times in ten. */
  leaveBy?: number;
}

export interface StationRef {
  id: string;
  name: string;
  codes: string[];
}

export type RouteLeg =
  | { kind: "ride"; line: string; towards: string; from: StationRef & { code: string }; to: StationRef & { code: string }; stops: number; rideSec: number }
  | { kind: "transfer"; at: StationRef; fromLine: string; toLine: string; walkSec: number };

/** Alternatives slower than the best by more than this, or by half, aren't worth listing. */
const MAX_EXTRA_SEC = 20 * 60;
/** An alternative this close to the best is listed even with more changes. */
const NEAR_TIE_SEC = 3 * 60;
const MAX_ALTERNATIVES = 3;

/**
 * The typical journey time from station to station around a time of day.
 *
 * Trains run to headway, so the answer isn't one scheduled departure. It
 * samples start times across a window around `at` and, at each, asks the
 * router for the fastest journey with each number of changes. Every route
 * that turns up is then timed along its own path at every sampled start, so
 * each route's median and p10 to p90 describe riding that route. The platform
 * wait falls out of the headway at that hour.
 */
export function typicalJourney(day: ServiceDay, from: Station, to: Station, opts: TypicalOptions): TypicalJourney {
  return typical(day, from, to, opts).journey;
}

function typical(
  day: ServiceDay,
  from: Station,
  to: Station,
  opts: TypicalOptions,
  usable: (ways: Route[]) => boolean = () => true,
): { journey: TypicalJourney; ways: Route[]; altWays: Route[][] } {
  const { net, router } = day;
  const window = opts.windowSec ?? 15 * 60;
  if (from.id === to.id) throw new Error(`${from.name} is both the origin and the destination`);

  const starts: number[] = [];
  for (let start = opts.at - window; start < opts.at + window; start += 30) starts.push(start);

  // Every way of riding each route that turns up. Most starts share the
  // search of the start after them, so its journeys are looked at once.
  const candidates = new Map<string, Route[]>();
  for (const found of new Set(router.paretoEach(from.platformIds, to.platformIds, starts))) {
    for (const { legs } of found) {
      const route = router.route(legs);
      const ways = candidates.get(route.key);
      if (!ways) candidates.set(route.key, [route]);
      else if (!ways.some((w) => w.id === route.id)) ways.push(route);
    }
  }

  const timed = [...candidates.values()].filter(usable).flatMap((ways) => {
    const runs = starts.map((start) => {
      const it = router.follow(ways, start);
      return it && { total: it.arrive - start, sigma: journeySigma(it, net.walkModel), legs: it.legs };
    });
    const served = runs.filter((r) => r !== undefined);
    // Near first or last train only part of the window has service; a median
    // of the few served start times would pass for a typical time.
    if (served.length < starts.length / 2) return [];
    const totals = served.map((r) => r.total).sort((a, b) => a - b);
    const median = quantile(totals, 0.5);
    const durationSec = spread(served);
    // A line's trains can run through or hand over on the way, so show what most starts get.
    const shapes = Map.groupBy(served, (r) => joinRides(r.legs).rides.map((l) => `${l.line} ${net.platforms.get(l.toPlatform)!.code}`).join());
    const usual = [...shapes.values()].reduce((a, b) => (b.length > a.length ? b : a));
    const representative = usual.reduce((a, b) => (Math.abs(b.total - median) < Math.abs(a.total - median) ? b : a));
    const { route } = describe(representative.legs, net);
    const changes = route.filter((l) => l.kind === "transfer").length;
    return [{ ways, runs, served: served.length, durationSec, route, changes, wins: 0 }];
  });
  if (timed.length === 0) throw new NoServiceError(from, to, day.date, opts.at);

  starts.forEach((_, i) => {
    let winner: (typeof timed)[number] | undefined;
    for (const t of timed) {
      const r = t.runs[i];
      if (!r) continue;
      const w = winner?.runs[i];
      if (!w || r.total < w.total || (r.total === w.total && t.changes < winner!.changes)) winner = t;
    }
    if (winner) winner.wins++;
  });

  // Rank and filter on the median the answer shows, which includes walk uncertainty.
  const shown = (t: (typeof timed)[number]) => t.durationSec.median;
  timed.sort((a, b) => shown(a) - shown(b) || a.changes - b.changes);
  const [best, ...rest] = timed as [(typeof timed)[number], ...typeof timed];
  const kept = [best];
  for (const t of rest) {
    if (shown(t) > Math.min(shown(best) * 1.5, shown(best) + MAX_EXTRA_SEC)) continue;
    const fewerChanges = kept.every((k) => t.changes < k.changes);
    if (fewerChanges || shown(t) - shown(best) <= NEAR_TIE_SEC) kept.push(t);
    if (kept.length > MAX_ALTERNATIVES) break;
  }

  const option = (t: (typeof timed)[number]): RouteOption => ({
    durationSec: t.durationSec,
    route: t.route,
    changes: t.changes,
    routeShare: t.wins / starts.length,
  });
  const primary = option(best);
  const journey: TypicalJourney = {
    from: ref(from),
    to: ref(to),
    date: day.date,
    at: opts.at,
    ...primary,
    alternatives: kept.slice(1).map(option),
    timetableEstimate: estimate(router.follow(best.ways, opts.at), best.route, net),
    samples: { served: best.served, total: starts.length },
    stale: day.timetableDate !== day.date || (day.feed.feedEndDate !== undefined && toYmd(day.date) > day.feed.feedEndDate),
    timetableDate: day.timetableDate,
  };
  return { journey, ways: best.ways, altWays: kept.slice(1).map((t) => t.ways) };
}

/** When a run boards its first train, and when that means leaving the street. */
function boarding(run: Itinerary): { leaveAt: number; boardAt: number } {
  const boardAt = run.legs.find((l) => l.kind === "ride")!.depart;
  return { leaveAt: boardAt - run.accessSec, boardAt };
}

/** One timetabled run of `route` as the answer's estimate, with each ride's times when the run splits its trips the same way. */
function estimate(run: Itinerary | undefined, route: RouteLeg[], net: Network): TimetableEstimate | undefined {
  if (!run) return undefined;
  const shown = describe(run.legs, net);
  const sameShape =
    shown.route.length === route.length &&
    shown.route.every((l, i) => {
      const b = route[i]!;
      return l.kind === b.kind && (l.kind !== "ride" || (b.kind === "ride" && l.line === b.line && l.to.code === b.to.code));
    });
  return {
    ...boarding(run),
    arriveAt: run.arrive,
    ...(sameShape && { rides: shown.rides.map((r) => ({ boardAt: r.depart, alightAt: r.arrive, towards: r.headsign, stops: r.stops })) }),
  };
}

export interface ArriveByOptions {
  /** Seconds after midnight to be out at street level at the destination. */
  by: number;
  /** Extra time wanted at the destination before `by`, in seconds. Default 0. */
  earlySec?: number;
}

/**
 * When to leave to arrive by a time. The journey's own spread is the margin:
 * leaving `p90` before the target makes it nine times in ten, leaving the
 * median before makes it about half the time, so there's no fixed buffer
 * unless the rider asks for one (`earlySec`). The typical time depends on
 * the hour, so it's sampled around a first guess at the departure and then
 * again around the refined one. The timetable estimate is the latest run
 * that arrives in time.
 */
export function arriveByJourney(day: ServiceDay, from: Station, to: Station, opts: ArriveByOptions): TypicalJourney {
  const earlySec = opts.earlySec ?? 0;
  const target = opts.by - earlySec;
  const { router, net } = day;

  // The latest start from the origin, by any route, that still gets there in
  // time. With no cap on waiting, arrival only grows with the start, so a
  // binary search over the four hours before the target finds it.
  const arrival = (start: number) => router.earliestArrival(from.platformIds, to.platformIds, start, { maxWaitSec: 6 * 3600 })?.arrive ?? Infinity;
  let lo = target - 4 * 3600;
  if (arrival(lo) > target) {
    const first = arrival(lo);
    const when = Number.isFinite(first) ? `; the first train gets there about ${formatClock(Math.ceil(first / 60) * 60)}` : "";
    throw new NoServiceError(from, to, day.date, target, `no train gets from ${from.name} to ${to.name} by ${clockAndDate(day.date, target)}${when}`);
  }
  let hi = target;
  while (hi - lo > 30) {
    const mid = Math.floor((lo + hi) / 2);
    if (arrival(mid) <= target) lo = mid;
    else hi = mid;
  }
  const latestStart = lo;

  // No route gets there from later than `latestStart`, so search back from it.
  const latestOn = (ways: Route[]): Itinerary | undefined => {
    for (let start = latestStart; start >= latestStart - 60 * 60; start -= 30) {
      const it = router.follow(ways, start, { maxWaitSec: 6 * 3600 });
      if (it && it.arrive <= target) return it;
    }
    return undefined;
  };
  // Near the first train the fastest route may have none that arrives in time.
  const makesIt = (ways: Route[]) => latestOn(ways) !== undefined;

  // Sample the typical time around the departure it implies; near the last or
  // first train, where most of a wide window has no service, narrow it.
  let result: ReturnType<typeof typical> | undefined;
  for (const [at, windowSec] of [
    [latestStart - 10 * 60, 15 * 60],
    [latestStart - 3 * 60, 5 * 60],
    [latestStart, 60],
  ] as const) {
    try {
      result = typical(day, from, to, { at, windowSec }, makesIt);
      break;
    } catch (e) {
      if (!(e instanceof NoServiceError)) throw e;
    }
  }
  if (!result) throw new NoServiceError(from, to, day.date, latestStart);
  // Centre the sample on the leave-by time itself where that's earlier.
  const centre = target - result.journey.durationSec.p90;
  if (centre < latestStart - 10 * 60) {
    try {
      result = typical(day, from, to, { at: centre }, makesIt);
    } catch (e) {
      if (!(e instanceof NoServiceError)) throw e;
    }
  }

  const { journey } = result;
  const margin = (it: Itinerary) => Math.round(Z90 * journeySigma(it, net.walkModel));

  const latest = latestOn(result.ways)!;
  const timetableEstimate = estimate(latest, journey.route, net)!;
  let leaveBy = target - journey.durationSec.p90;
  let leaveTypical = target - journey.durationSec.median;
  let fromTimetable = false;
  // Leaving before the train ahead of the latest run that makes it gains
  // nothing: its margin is a whole train. Near the first train there's no
  // train ahead, and the spread (waits for trains not yet running) would
  // say to leave far too early.
  const ahead = runBefore(day, result.ways, timetableEstimate);
  const floor = (ahead ?? timetableEstimate.leaveAt) - margin(latest);
  if (floor > leaveBy) {
    leaveBy = floor;
    leaveTypical = timetableEstimate.leaveAt;
    fromTimetable = true;
  }
  // Nor is it after the latest run, less the walks' margin: later than that
  // misses it, and near the last train there's nothing after it.
  leaveBy = Math.min(leaveBy, timetableEstimate.leaveAt - margin(latest));
  leaveTypical = Math.min(Math.max(leaveTypical, leaveBy), timetableEstimate.leaveAt);

  // Each alternative gets the same limit.
  const alternatives = journey.alternatives.map((a, i) => {
    const run = latestOn(result.altWays[i]!)!;
    return { ...a, leaveBy: Math.min(target - a.durationSec.p90, boarding(run).leaveAt - margin(run)) };
  });

  return {
    ...journey,
    alternatives,
    timetableEstimate,
    arriveBy: { by: opts.by, earlySec, leaveBy, leaveTypical, fromTimetable },
  };
}

/** When to leave for the route's timetabled run before `run`, if one is within the time a rider would wait. */
function runBefore(day: ServiceDay, ways: Route[], run: TimetableEstimate): number | undefined {
  for (let start = run.leaveAt - 30; start >= run.leaveAt - MAX_WAIT_SEC; start -= 30) {
    const it = day.router.follow(ways, start);
    if (!it) continue;
    const { leaveAt, boardAt } = boarding(it);
    if (boardAt < run.boardAt) return leaveAt;
  }
  return undefined;
}

/** The standard normal's 90th percentile. */
const Z90 = 1.2816;

/** Standard normal quantiles at the middle of nine equal slices, for spreading a run by its uncertainty. */
const Z9 = [-1.593, -0.967, -0.589, -0.282, 0, 0.282, 0.589, 0.967, 1.593];

/**
 * p10, median and p90 over sampled runs, each spread by its own walk-time
 * uncertainty into nine points at normal quantiles.
 */
function spread(runs: { total: number; sigma: number }[]): Spread {
  const values = runs.flatMap((r) => Z9.map((z) => r.total + z * r.sigma)).sort((a, b) => a - b);
  return {
    p10: Math.round(quantile(values, 0.1)),
    median: Math.round(quantile(values, 0.5)),
    p90: Math.round(quantile(values, 0.9)),
  };
}

/** Combined standard deviation of a journey's estimated walks, taken as independent. */
function journeySigma(it: Itinerary, m: WalkModel): number {
  let v = walkSigma(it.accessSec, m) ** 2 + walkSigma(it.egressSec, m) ** 2;
  for (const l of it.legs) if (l.kind === "transfer") v += walkSigma(l.sec, m) ** 2;
  return Math.sqrt(v);
}

export class NoServiceError extends Error {
  constructor(from: Station, to: Station, date: IsoDate, at: number, message?: string) {
    super(message ?? `no regular trains from ${from.name} to ${to.name} around ${clockAndDate(date, at)} (outside service hours)`);
    this.name = "NoServiceError";
  }
}

/** Linear-interpolated quantile of an ascending array. */
export function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function formatClock(sec: number): string {
  const s = ((Math.round(sec) % 86_400) + 86_400) % 86_400;
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
}

/** A time on a service date, on the day before when it's negative. */
function clockAndDate(date: IsoDate, sec: number): string {
  return `${formatClock(sec)} on ${sec < 0 ? addDays(date, -1) : date}`;
}

/** `08:00`, `8:00` or `08:00:30` to seconds after midnight. */
export function parseClock(s: string): number {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) throw new Error(`expected a time like 08:00, got ${JSON.stringify(s)}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

function ref(s: Station): StationRef {
  return { id: s.id, name: s.name, codes: s.codes };
}

/**
 * A ride that continues on the same line from the platform the last one
 * reached, within this long, is the same train: the feed sometimes splits one
 * run into two trips. A longer wait is a real change of train.
 */
const SAME_TRAIN_SEC = 60;

/** The trains a rider sees, with each split one joined up, and the walk before every one after the first. */
function joinRides(legs: Leg[]): { rides: Ride[]; walks: number[] } {
  const rides: Ride[] = [];
  const walks: number[] = [];
  let walk = 0;
  for (const l of legs) {
    if (l.kind === "transfer") {
      walk += l.sec;
      continue;
    }
    const last = rides.at(-1);
    if (last && last.line === l.line && last.toPlatform === l.fromPlatform && l.depart - last.arrive <= SAME_TRAIN_SEC) {
      rides[rides.length - 1] = { ...l, fromPlatform: last.fromPlatform, depart: last.depart, stops: last.stops + l.stops };
    } else {
      if (last) walks.push(walk);
      rides.push(l);
    }
    walk = 0;
  }
  return { rides, walks };
}

/** The route as the answer shows it, with the ride behind each one shown. */
function describe(legs: Leg[], net: Network): { route: RouteLeg[]; rides: Ride[] } {
  const station = (platformId: string) => {
    const p = net.platforms.get(platformId)!;
    return { ...ref(net.stations.get(p.stationId)!), code: p.code };
  };
  const { rides, walks } = joinRides(legs);
  const route: RouteLeg[] = [];
  for (const [i, leg] of rides.entries()) {
    if (i > 0) {
      const { code: _code, ...at } = station(leg.fromPlatform);
      route.push({ kind: "transfer", at, fromLine: rides[i - 1]!.line, toLine: leg.line, walkSec: walks[i - 1]! });
    }
    route.push({
      kind: "ride",
      line: leg.line,
      towards: leg.headsign,
      from: station(leg.fromPlatform),
      to: station(leg.toPlatform),
      stops: leg.stops,
      rideSec: leg.arrive - leg.depart,
    });
  }
  return { route, rides };
}
