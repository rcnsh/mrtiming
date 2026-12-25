import { describe, expect, it } from "vitest";
import { activeServices } from "../src/calendar.ts";
import { parseCsv } from "../src/gtfs/csv.ts";
import { parseFeed, parseGtfsTime, type Feed } from "../src/gtfs/feed.ts";
import { format } from "../src/format.ts";
import { arriveByJourney, NoServiceError, parseClock, quantile, ServiceDay, typicalJourney } from "../src/journey.ts";
import { buildNetwork, resolveStation } from "../src/network.ts";
import { DATE_HOLIDAY, DATE_WEEKDAY, fixtureFeed, fixtureFiles, fixtureWalks, tinyFeed } from "./fixture.ts";
import { plainPareto } from "./plain-raptor.ts";

const feed = fixtureFeed();
const net = buildNetwork(feed, fixtureWalks);
/** The same network with a minute's walk in and out of every station. */
const netIn = buildNetwork(feed, { ...fixtureWalks, accessOverheadSec: 60 });
const station = (q: string) => resolveStation(net, q);
const clock = parseClock;
/** A day of a one-case feed, and its stations' platforms by name. */
function tiny(...args: Parameters<typeof tinyFeed>) {
  const f = tinyFeed(...args);
  const n = buildNetwork(f, fixtureWalks);
  return { day: new ServiceDay(f, n, DATE_WEEKDAY), at: (name: string) => resolveStation(n, name) };
}
/** `7:05` from minutes after midnight. */
const hm = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
const every = (from: number, to: number, step: number) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

describe("parseCsv", () => {
  it("handles quotes, CRLF and a BOM", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([{ a: "x, y", b: 'say "hi"' }]);
  });
  it("skips blank trailing lines and pads short rows", () => {
    expect(parseCsv("a,b\n1\n\n")).toEqual([{ a: "1", b: "" }]);
  });
});

describe("parseGtfsTime", () => {
  it("reads single-digit hours and times past midnight", () => {
    expect(parseGtfsTime("5:40:00")).toBe(5 * 3600 + 40 * 60);
    expect(parseGtfsTime("24:20:29")).toBe(24 * 3600 + 20 * 60 + 29);
  });
});

describe("parseClock", () => {
  it("reads times of day, with or without seconds, and nothing past them", () => {
    expect(parseClock("8:05")).toBe(8 * 3600 + 300);
    expect(parseClock("08:00:30")).toBe(8 * 3600 + 30);
    for (const bad of ["24:00", "08:60", "08:00:60", ""]) expect(() => parseClock(bad)).toThrow(/expected a time like 08:00/);
  });
});

describe("activeServices", () => {
  it("applies weekdays, date ranges and calendar_dates exceptions", () => {
    expect([...activeServices(feed, DATE_WEEKDAY)]).toEqual(["WD"]);
    expect([...activeServices(feed, DATE_HOLIDAY)]).toEqual(["HOL"]);
    expect([...activeServices(feed, "2026-12-12")]).toEqual([]); // Saturday
    expect([...activeServices(feed, "2027-01-04")]).toEqual([]); // past end_date
  });
  it("rejects impossible dates", () => {
    expect(() => activeServices(feed, "2026-02-30")).toThrow(/YYYY-MM-DD/);
  });
});

describe("buildNetwork", () => {
  it("leaves out trips on a route with no short name", () => {
    const files = fixtureFiles();
    const unnamed = buildNetwork(parseFeed({ ...files, "routes.txt": files["routes.txt"]!.replace("LR,X,LR,Light Rail", "LR,X,,Light Rail") }), fixtureWalks);
    expect(unnamed.stations.has("vale")).toBe(false);
    expect([...unnamed.platforms.values()].flatMap((p) => p.lines)).not.toContain("");
    // Nor ridden, where such a trip calls at a named line's platforms.
    const noDelta = parseFeed({ ...files, "routes.txt": files["routes.txt"]!.replace("BB_EAST,X,BB", "BB_EAST,X,") , "stop_times.txt": files["stop_times.txt"]!.replaceAll("BB1_A", "AA2_A").replaceAll("BB2_A", "DD2_A") });
    const { router } = new ServiceDay(noDelta, buildNetwork(noDelta, fixtureWalks), DATE_WEEKDAY);
    expect(router.tt.patterns.map((p) => p.line)).not.toContain("");
  });

  it("never counts a missing position as a walk", () => {
    const files = fixtureFiles();
    const blank = buildNetwork(parseFeed({ ...files, "stops.txt": files["stops.txt"]!.replace("AA2_EA,AA2,A,1.31,103.81", "AA2_EA,AA2,A,,") }), { ...fixtureWalks, accessOverheadSec: 60 });
    expect(blank.platforms.get("AA2_A")!.accessSec).toBe(60);
    // Nor may a platform without one: a walk that isn't a number boards the day's first train.
    const lost = files["stops.txt"]!.replace(/^((?:AA2_A|BB1_A),[^,]*,[^,]*),[^,]*,[^,]*/gm, "$1,,");
    expect(lost).not.toBe(files["stops.txt"]);
    const unplaced = buildNetwork(parseFeed({ ...files, "stops.txt": lost }));
    for (const p of unplaced.platforms.values()) expect(p.accessSec).toBeGreaterThan(0);
    for (const t of [...unplaced.transfers.values()].flat()) expect(t.sec).toBeGreaterThan(0);
  });

  it("groups an interchange's platforms through parent_station", () => {
    expect(station("yew")).toMatchObject({ id: "yew", codes: ["AA2", "BB1"], platformIds: ["AA2_A", "BB1_A"] });
  });

  it("joins same-name stations with separate parents", () => {
    expect(station("wex").platformIds.sort()).toEqual(["BB2_A", "DD2_A", "LR1_A"]);
  });

  it("prices walks between platforms with the walk model", () => {
    const walk = (a: string, b: string) => net.transfers.get(a)!.find((t) => t.to === b)!.sec;
    expect(walk("AA2_A", "BB1_A")).toBe(120); // same spot, same parent: across the platform
    expect(walk("BB2_A", "LR1_A")).toBe(300); // separate parents: through the concourse
    expect(netIn.platforms.get("AA1_A")!.accessSec).toBe(60);
  });
});

describe("resolveStation", () => {
  it("finds stations by code, name, prefix and typo", () => {
    expect(station("bb1").id).toBe("yew");
    expect(station("Zed").id).toBe("zed");
    expect(station("x").id).toBe("xen");
    expect(station("Xenn").id).toBe("xen");
    expect(station("Válé").id).toBe("vale");
  });
  it("throws with candidates when ambiguous or unknown", () => {
    expect(() => station("e")).toThrow(expect.objectContaining({ name: "StationLookupError", message: expect.stringMatching(/matches several stations/) }));
    for (const blank of ["", "碧山", "!!!"]) expect(() => station(blank)).toThrow(expect.objectContaining({ candidates: [] }));
    expect(() => station("nowhere")).toThrow(/no station matches/);
  });
});

describe("router", () => {
  const day = new ServiceDay(feed, net, DATE_WEEKDAY);

  it("changes line inside an interchange", () => {
    // Ready 07:00 at Xen: AA 07:00 -> Yew 07:02, walk 2 min, BB 07:04 -> Wex 07:07.
    const it = day.router.earliestArrival(station("xen").platformIds, station("wex").platformIds, clock("07:00"))!;
    expect(it.arrive).toBe(clock("07:07"));
    expect(it.legs.map((l) => l.kind)).toEqual(["ride", "transfer", "ride"]);
  });

  it("walks between same-name stations with separate parents", () => {
    // Wex 07:07, 5 min walk to the LRT, LR 07:12 -> Vale 07:14.
    const it = day.router.earliestArrival(station("xen").platformIds, station("vale").platformIds, clock("07:00"))!;
    expect(it.arrive).toBe(clock("07:14"));
  });

  it("caps waits so a query after the last train finds nothing", () => {
    expect(day.router.earliestArrival(station("xen").platformIds, station("zed").platformIds, clock("09:10"))).toBeUndefined();
    expect(day.router.earliestArrival(station("xen").platformIds, station("zed").platformIds, clock("09:10"), { maxWaitSec: 86_400 })?.arrive).toBe(
      clock("23:59"), // the 23:55
    );
  });

  it("includes the previous service day's trips past 24:00", () => {
    const holiday = new ServiceDay(feed, net, DATE_HOLIDAY);
    const it = holiday.router.earliestArrival(station("xen").platformIds, station("zed").platformIds, clock("00:05"))!;
    expect(it.arrive).toBe(clock("00:14"));
  });

  it("catches the previous evening's trains when starting before midnight", () => {
    // 23:50 the evening before: board the 23:55, not the 24:10.
    const holiday = new ServiceDay(feed, net, DATE_HOLIDAY);
    const it = holiday.router.earliestArrival(station("xen").platformIds, station("zed").platformIds, -600)!;
    expect(it.arrive).toBe(-60);
  });

  it("keeps the full wait cap after walking to another platform", () => {
    // Yew 07:02, 4 min walk to BB, then a 2 min wait for the 07:08.
    const slowWalk = buildNetwork(feed, { ...fixtureWalks, crossPlatformSec: 240 });
    const router = new ServiceDay(feed, slowWalk, DATE_WEEKDAY).router;
    const it = router.earliestArrival(station("xen").platformIds, station("wex").platformIds, clock("07:00"), { maxWaitSec: 150 });
    expect(it?.arrive).toBe(clock("07:11"));
  });
});

describe("typicalJourney", () => {
  const day = new ServiceDay(feed, netIn, DATE_WEEKDAY);

  it("spreads the platform wait across the headway", () => {
    // 1 min in + wait 0..4:30 (5 min headway) + 2 min ride + 1 min out.
    const j = typicalJourney(day, station("xen"), station("yew"), { at: clock("08:00") });
    expect(j.durationSec).toEqual({ p10: 267, median: 375, p90: 483 });
    expect(j.samples).toEqual({ served: 60, total: 60 });
    expect(j.route).toMatchObject([{ kind: "ride", line: "AA", stops: 1, from: { code: "AA1" }, to: { code: "AA2" } }]);
    expect(j.timetableEstimate).toEqual({
      leaveAt: clock("08:04"),
      boardAt: clock("08:05"),
      arriveAt: clock("08:08"),
      rides: [{ boardAt: clock("08:05"), alightAt: clock("08:07"), towards: "Zed", stops: 1 }],
    });
    expect(j.stale).toBe(false);
  });

  it("describes changes as transfer legs", () => {
    const j = typicalJourney(day, station("xen"), station("vale"), { at: clock("08:00") });
    expect(j.route.map((l) => (l.kind === "ride" ? l.line : `change ${l.fromLine}>${l.toLine} ${l.walkSec}s`))).toEqual([
      "AA",
      "change AA>BB 120s",
      "BB",
      "change BB>LR 300s",
      "LR",
    ]);
  });

  it("refuses outside service hours and for a single station", () => {
    expect(() => typicalJourney(day, station("xen"), station("zed"), { at: clock("09:30") })).toThrow(NoServiceError);
    expect(() => typicalJourney(day, station("xen"), station("xen"), { at: clock("08:00") })).toThrow(/both the origin/);
  });

  it("widens the range by the uncertainty of estimated walks", () => {
    const unsure = buildNetwork(feed, { ...fixtureWalks, accessOverheadSec: 60, uncertainty: { relative: 0.5, floorSec: 0 } });
    const j = typicalJourney(new ServiceDay(feed, unsure, DATE_WEEKDAY), station("xen"), station("yew"), { at: clock("08:00") });
    // Same runs as above (267 / 375 / 483) with +-30 s per walk.
    expect(j.durationSec.p10).toBeLessThan(267);
    expect(j.durationSec.p90).toBeGreaterThan(483);
    expect(Math.abs(j.durationSec.median - 375)).toBeLessThanOrEqual(5);
  });

  it("counts the trains from every platform a terminus uses", () => {
    // Trains leave Ash every 10 min from each of two platforms, 5 min apart,
    // and likewise reach Cedar at either: a train every 5 min, one route.
    const { day, at } = tiny({ A1: "Ash", B1: "Birch", C1: "Cedar" }, every(420, 560, 5).map((t, i) => (
      { id: `T${i}`, line: "L", to: "Cedar", calls: [[i % 2 ? "A1_A" : "A1_B", hm(t)], ["B1_A", hm(t + 10)], [i % 2 ? "C1_A" : "C1_B", hm(t + 20)]] }
    )));
    const j = typicalJourney(day, at("ash"), at("cedar"), { at: clock("08:00") });
    expect(j.alternatives).toEqual([]);
    expect(j.samples).toEqual({ served: 60, total: 60 });
    expect(j.durationSec.p90).toBeLessThanOrEqual(25 * 60);
  });

  it("times a route over every place its trains hand over", () => {
    // Trains from Ash stop short at Birch and Cedar in turn; the next train on
    // starts from the same platform 5 min later.
    const { day, at } = tiny({ A1: "Ash", B1: "Birch", C1: "Cedar", D1: "Dale" }, every(420, 560, 20).flatMap((t, i) => [
      { id: `B${i}`, line: "L", to: "Birch", calls: [["A1_A", hm(t)], ["B1_A", hm(t + 5)]] as [string, string][] },
      { id: `BD${i}`, line: "L", to: "Dale", calls: [["B1_A", hm(t + 10)], ["C1_B", hm(t + 15)], ["D1_A", hm(t + 20)]] as [string, string][] },
      { id: `C${i}`, line: "L", to: "Cedar", calls: [["A1_A", hm(t + 10)], ["B1_B", hm(t + 15)], ["C1_A", hm(t + 20)]] as [string, string][] },
      { id: `CD${i}`, line: "L", to: "Dale", calls: [["C1_A", hm(t + 25)], ["D1_A", hm(t + 30)]] as [string, string][] },
    ]));
    const j = typicalJourney(day, at("ash"), at("dale"), { at: clock("08:00") });
    expect(j.alternatives).toEqual([]);
    expect(j.durationSec.p90).toBeLessThanOrEqual(30 * 60);
  });

  it("counts trains that skip a stop, but not the other way round a loop", () => {
    // Every other train from Ash runs past Birch. Dale is next to Ash the other way round.
    const { day, at } = tiny({ A1: "Ash", B1: "Birch", C1: "Cedar", D1: "Dale" }, [
      ...every(420, 560, 5).map((t, i) => ({ id: `T${i}`, line: "L", to: "Dale", calls: (
        [["A1_A", hm(t)], ...(i % 2 ? [] : [["B1_A", hm(t + 5)]]), ["C1_A", hm(t + 10)], ["D1_A", hm(t + 20)]] as [string, string][]
      ) })),
      ...every(420, 560, 30).map((t, i) => ({ id: `R${i}`, line: "L", to: "Dale", calls: [["A1_B", hm(t)], ["D1_B", hm(t + 4)]] as [string, string][] })),
    ]);
    const j = typicalJourney(day, at("ash"), at("cedar"), { at: clock("08:00") });
    expect(j.alternatives).toEqual([]);
    expect(j.durationSec.p90).toBeLessThanOrEqual(15 * 60);
    // Each run counts its own stops: the 08:00 calls at Birch, the 08:05 doesn't.
    for (const [time, stops] of [["08:00", 2], ["08:05", 1]] as const) {
      const next = typicalJourney(day, at("ash"), at("cedar"), { at: clock(time) });
      expect(next.timetableEstimate!.rides).toMatchObject([{ stops }]);
      expect(format(next)).toContain(`${stops} stop${stops === 1 ? "" : "s"} ·`);
    }
    const { router } = day;
    const [direct] = router.pareto(["A1_B"], ["D1_B"], clock("08:00"));
    const [round] = router.pareto(["A1_A"], ["D1_A"], clock("08:00"));
    expect(router.route(direct!.legs).key).not.toBe(router.route(round!.legs).key);
    expect(router.follow([router.route(direct!.legs)], clock("08:05"))!.arrive).toBe(clock("08:34"));
  });

  it("shows a line that mostly runs through as one ride", () => {
    // Two trains in three run through to Cedar; the third stops short at
    // Birch, where the next on leaves 2 min later and is as quick as any.
    const { day, at } = tiny({ A1: "Ash", B1: "Birch", C1: "Cedar" }, every(420, 560, 5).flatMap((t, i): Parameters<typeof tinyFeed>[1] => i % 3 ? [
      { id: `T${i}`, line: "L", to: "Cedar", calls: [["A1_A", hm(t)], ["B1_A", hm(t + 5)], ["C1_A", hm(t + 12)]] },
    ] : [
      { id: `S${i}`, line: "L", to: "Birch", calls: [["A1_A", hm(t)], ["B1_A", hm(t + 5)]] },
      { id: `N${i}`, line: "L", to: "Cedar", calls: [["B1_A", hm(t + 7)], ["C1_A", hm(t + 12)]] },
    ]));
    // Starting where a handover is the run nearest the median.
    for (const time of ["07:55", "08:00", "08:05"]) expect(typicalJourney(day, at("ash"), at("cedar"), { at: clock(time) }).changes).toBe(0);
  });

  it("names where the train it shows is bound, not the typical one", () => {
    const { day, at } = tiny({ A1: "Ash", B1: "Birch", C1: "Cedar" }, every(420, 540, 5).map((t, i) => (
      { id: `T${i}`, line: "L", to: t === 480 ? "Birch" : "Cedar", calls: [["A1_A", hm(t)], ["B1_A", hm(t + 10)], ...(t === 480 ? [] : [["C1_A", hm(t + 20)] as [string, string]])] }
    )));
    const j = typicalJourney(day, at("ash"), at("birch"), { at: clock("08:00") });
    expect(j.route).toMatchObject([{ towards: "Cedar" }]);
    expect(j.timetableEstimate!.rides).toMatchObject([{ boardAt: clock("08:00"), towards: "Birch" }]);
  });

  it("flags dates past the feed's end", () => {
    const late = new ServiceDay({ ...feed, feedEndDate: "20261201" }, net, DATE_WEEKDAY);
    expect(typicalJourney(late, station("xen"), station("zed"), { at: clock("08:00") }).stale).toBe(true);
  });
});

describe("arriveByJourney", () => {
  const day = new ServiceDay(feed, netIn, DATE_WEEKDAY);

  it("leaves the journey's p90 before the target, and its median for cutting it fine", () => {
    const j = arriveByJourney(day, station("xen"), station("yew"), { by: clock("08:30") });
    expect(j.arriveBy).toEqual({
      by: clock("08:30"),
      earlySec: 0,
      leaveBy: clock("08:30") - j.durationSec.p90,
      leaveTypical: clock("08:30") - j.durationSec.median,
      fromTimetable: false,
    });
    // About the same spread as leaving at 08:00 (267 / 375 / 483): the headway doesn't change.
    expect(Math.abs(j.durationSec.p90 - 483)).toBeLessThanOrEqual(10);
    // Sampled around the departure (the 08:25 is the latest that makes it), not the arrival.
    expect(j.at).toBeGreaterThan(clock("08:10"));
    expect(j.at).toBeLessThan(clock("08:25"));
  });

  it("gives the latest timetabled run that arrives in time", () => {
    // AA leaves Xen every 5 min; 1 min in, 2 min ride, 1 min out. The 08:25 is
    // out at 08:28; the 08:30 would be out at 08:33.
    const j = arriveByJourney(day, station("xen"), station("yew"), { by: clock("08:30") });
    expect(j.timetableEstimate).toEqual({
      leaveAt: clock("08:24"),
      boardAt: clock("08:25"),
      arriveAt: clock("08:28"),
      rides: [{ boardAt: clock("08:25"), alightAt: clock("08:27"), towards: "Zed", stops: 1 }],
    });
  });

  it("takes extra minutes off the target when the rider wants them", () => {
    const plain = arriveByJourney(day, station("xen"), station("yew"), { by: clock("08:30") });
    const early = arriveByJourney(day, station("xen"), station("yew"), { by: clock("08:30"), earlySec: 300 });
    expect(early.arriveBy!.earlySec).toBe(300);
    expect(early.arriveBy!.leaveBy).toBe(plain.arriveBy!.leaveBy - 300);
    expect(early.timetableEstimate!.arriveAt).toBeLessThanOrEqual(clock("08:25"));
  });

  it("follows the timetable near the first train, where waits for unrun trains would skew the spread", () => {
    // The 07:05 is out at 07:08, so leave the entrance at 07:04; the 07:00
    // ahead of it is the earliest worth leaving for (06:59). No walk
    // uncertainty in the fixture.
    const j = arriveByJourney(day, station("xen"), station("yew"), { by: clock("07:10") });
    expect(j.arriveBy).toMatchObject({ leaveBy: clock("06:59"), leaveTypical: clock("07:04"), fromTimetable: true });
    // For 07:05 only the first train makes it.
    const first = arriveByJourney(day, station("xen"), station("yew"), { by: clock("07:05") });
    expect(first.arriveBy).toMatchObject({ leaveBy: clock("06:59"), leaveTypical: clock("06:59"), fromTimetable: true });
  });

  it("doesn't tell anyone to leave after the last train", () => {
    // AA's last morning trip leaves Xen at 09:00; the late 23:55 is the next.
    const j = arriveByJourney(day, station("xen"), station("zed"), { by: clock("10:00") });
    expect(j.timetableEstimate!.boardAt).toBe(clock("09:00"));
    expect(j.arriveBy!.leaveTypical).toBeLessThanOrEqual(clock("08:59"));
    expect(j.arriveBy!.leaveBy).toBeLessThanOrEqual(j.arriveBy!.leaveTypical);
  });

  it("limits each alternative to its own last run in time, and drops one that has none", () => {
    // The direct DD first leaves Xen at 07:03 and takes 9 min; its last is the 08:53.
    expect(arriveByJourney(day, station("xen"), station("wex"), { by: clock("07:10") }).alternatives).toEqual([]);
    const late = arriveByJourney(day, station("xen"), station("wex"), { by: clock("09:30") });
    expect(late.alternatives.map((a) => a.leaveBy)).toEqual([clock("08:52")]);
  });

  it("recommends a route that gets there in time over a faster one that can't yet", () => {
    // The express takes 10 min but starts at 07:20; the local, 30 min, runs from 06:30.
    const { day, at } = tiny({ A1: "Ash", B1: "Birch" }, [
      ...every(440, 560, 5).map((t, i) => ({ id: `X${i}`, line: "X", to: "Birch", calls: [["A1_A", hm(t)], ["B1_A", hm(t + 10)]] as [string, string][] })),
      ...every(390, 560, 10).map((t, i) => ({ id: `L${i}`, line: "L", to: "Birch", calls: [["A1_B", hm(t)], ["B1_B", hm(t + 30)]] as [string, string][] })),
    ]);
    const j = arriveByJourney(day, at("ash"), at("birch"), { by: clock("07:29") });
    expect(j.route).toMatchObject([{ line: "L" }]);
    expect(j.timetableEstimate!.arriveAt).toBeLessThanOrEqual(clock("07:29"));
    expect(j.alternatives).toEqual([]);
  });

  it("answers just after midnight as it does the evening before, with time to spare", () => {
    const trips = every(16 * 60, 24 * 60 + 30, 10).map((t, i) => ({ id: `T${i}`, line: "L", to: "Birch", calls: [["A1_A", hm(t)], ["B1_A", hm(t + 10)]] as [string, string][] }));
    const f = tinyFeed({ A1: "Ash", B1: "Birch" }, trips);
    const n = buildNetwork(f, fixtureWalks);
    const ask = (date: string, by: string, earlySec: number) => arriveByJourney(new ServiceDay(f, n, date), resolveStation(n, "ash"), resolveStation(n, "birch"), { by: clock(by), earlySec });
    expect(ask("2026-12-08", "00:00", 7200).arriveBy!.leaveBy + 86_400).toBe(ask("2026-12-07", "22:00", 0).arriveBy!.leaveBy);
  });

  it("names the evening before when a target falls on it", () => {
    expect(() => arriveByJourney(day, station("xen"), station("zed"), { by: clock("00:00"), earlySec: 7200 })).toThrow(/by 22:00 on 2026-12-06/);
  });

  it("refuses a time before any train gets there, saying when the first does", () => {
    expect(() => arriveByJourney(day, station("xen"), station("yew"), { by: clock("06:30") })).toThrow(NoServiceError);
    // The 07:00 is the first, out at 07:03.
    expect(() => arriveByJourney(day, station("xen"), station("yew"), { by: clock("07:02") })).toThrow(
      "no train gets from Xen to Yew by 07:02 on 2026-12-07; the first train gets there about 07:03",
    );
  });

  it("gives each alternative its own leave-by time", () => {
    const j = arriveByJourney(day, station("xen"), station("wex"), { by: clock("08:30") });
    expect(j.alternatives.length).toBeGreaterThan(0);
    for (const a of j.alternatives) expect(a.leaveBy).toBe(clock("08:30") - a.durationSec.p90);
  });
});

describe("quantile", () => {
  it("interpolates linearly", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([7], 0.9)).toBe(7);
  });
});

describe("dates outside the feed", () => {
  it("answers past the feed's end from the last same weekday, flagged stale", () => {
    const day = new ServiceDay(feed, net, "2027-03-01"); // a Monday, calendar ends 2026-12-31
    expect(day.timetableDate).toBe("2026-12-28");
    const j = typicalJourney(day, station("xen"), station("zed"), { at: clock("08:00") });
    expect(j).toMatchObject({ stale: true, timetableDate: "2026-12-28" });
  });

  it("skips stand-in dates with service exceptions", () => {
    expect(new ServiceDay(feed, net, "2027-01-05").timetableDate).toBe("2026-12-29");
    expect(new ServiceDay(feed, net, "9999-12-28").timetableDate).toBe("2026-12-29");
    expect(new ServiceDay(feed, net, "2026-12-15").timetableDate).toBe("2026-12-15");
    const exception: Feed = { ...feed, calendarDates: [...feed.calendarDates, { serviceId: "HOL", date: "20261229", exceptionType: 1 }] };
    expect(new ServiceDay(exception, net, "2027-01-05").timetableDate).toBe("2026-12-22");
    const oneOff: Feed = { ...feed, calendar: [...feed.calendar, { ...feed.calendar[0]!, serviceId: "HOL", startDate: "20261229", endDate: "20261229" }] };
    expect(new ServiceDay(oneOff, net, "2027-01-05").timetableDate).toBe("2026-12-22");
  });

  it("refuses dates before the timetable starts", () => {
    expect(() => new ServiceDay(feed, net, "2025-06-02")).toThrow(/before LTA's timetable starts \(2026-01-01\)/);
  });
});

describe("RAPTOR and alternatives", () => {
  const day = new ServiceDay(feed, net, DATE_WEEKDAY);

  it("returns the fastest journey for each number of rides", () => {
    // Ready 07:00 at Xen: DD 07:03 -> Wex 07:12 with no change, or AA/BB by 07:07 with one.
    const par = day.router.pareto(station("xen").platformIds, station("wex").platformIds, clock("07:00"));
    expect(par.map((it) => [it.legs.filter((l) => l.kind === "ride").length, it.arrive])).toEqual([
      [1, clock("07:12")],
      [2, clock("07:07")],
    ]);
  });

  it("gives every start in a window the journeys a plain search from that start alone finds", () => {
    // The origin has a minute's walk to the platforms, so trains can leave
    // between one sampled start and the next: some starts share a search and
    // some don't.
    const router = new ServiceDay(feed, netIn, DATE_WEEKDAY).router;
    for (const [a, b] of [["xen", "wex"], ["xen", "vale"], ["yew", "wex"], ["xen", "zed"]]) {
      const starts = Array.from({ length: 150 }, (_, i) => clock("06:20") + i * 30 + (i % 7));
      const each = router.paretoEach(station(a!).platformIds, station(b!).platformIds, starts);
      expect(each).toEqual(starts.map((start) => plainPareto(router.tt, netIn, station(a!).platformIds, station(b!).platformIds, start)));
      // Reuse is real: most neighbouring starts share their journeys.
      expect(each.filter((found, i) => i > 0 && found.length > 0 && found[0]!.legs === each[i - 1]![0]?.legs).length).toBeGreaterThan(75);
    }
  });

  it("takes starts in any order", () => {
    const router = new ServiceDay(feed, netIn, DATE_WEEKDAY).router;
    const starts = [clock("07:40"), clock("07:00"), clock("07:20"), clock("07:00"), clock("09:30")];
    const each = router.paretoEach(station("xen").platformIds, station("wex").platformIds, starts);
    expect(each).toEqual(starts.map((start) => plainPareto(router.tt, netIn, station("xen").platformIds, station("wex").platformIds, start)));
    expect(each[4]).toEqual([]);
  });

  it("matches the plain search under a tight wait cap", () => {
    const router = new ServiceDay(feed, netIn, DATE_WEEKDAY).router;
    const starts = Array.from({ length: 80 }, (_, i) => clock("06:50") + i * 45);
    for (const opts of [{ maxWaitSec: 150 }, { maxWaitSec: 0 }, { maxWaitSec: 6 * 3600 }]) {
      for (const [a, b] of [["xen", "wex"], ["xen", "vale"]]) {
        const each = router.paretoEach(station(a!).platformIds, station(b!).platformIds, starts, opts);
        expect(each).toEqual(starts.map((start) => plainPareto(router.tt, netIn, station(a!).platformIds, station(b!).platformIds, start, opts)));
      }
    }
  });

  it("changes to an earlier train of the line it's riding, where a faster line got there first", () => {
    // From Ash, the slow Y line reaches Pine at 07:30 and the fast X line
    // reaches Birch at 07:03. Line L runs Pine, Birch, Cedar: boarding at
    // Pine catches the 07:35, but at Birch the 07:05 ahead of it is still
    // there, and that's the one that reaches Cedar first.
    const small = tinyFeed({ A1: "Ash", P1: "Pine", B1: "Birch", C1: "Cedar" }, [
      { id: "X1", line: "X", to: "Birch", calls: [["A1_A", "7:01"], ["B1_A", "7:03"]] },
      { id: "Y1", line: "Y", to: "Pine", calls: [["A1_A", "7:02"], ["P1_A", "7:30"]] },
      { id: "L1", line: "L", to: "Cedar", calls: [["P1_A", "7:00"], ["B1_A", "7:05"], ["C1_A", "7:15"]] },
      { id: "L2", line: "L", to: "Cedar", calls: [["P1_A", "7:35"], ["B1_A", "7:40"], ["C1_A", "7:50"]] },
    ]);
    const smallNet = buildNetwork(small, fixtureWalks);
    const { router } = new ServiceDay(small, smallNet, DATE_WEEKDAY);
    const [ash, cedar] = [resolveStation(smallNet, "ash").platformIds, resolveStation(smallNet, "cedar").platformIds];
    const best = router.earliestArrival(ash, cedar, clock("07:00"))!;
    expect(best.arrive).toBe(clock("07:15"));
    expect(best.legs.map((l) => l.kind === "ride" && l.tripId)).toEqual(["X1", "L1"]);
    expect(router.pareto(ash, cedar, clock("07:00"))).toEqual(plainPareto(router.tt, smallNet, ash, cedar, clock("07:00")));
  });

  it("times a fixed route with follow", () => {
    const { router } = day;
    const [direct, changing] = router.pareto(station("xen").platformIds, station("wex").platformIds, clock("07:00")).map((it) => router.route(it.legs));
    expect(router.follow([direct!], clock("07:04"))!.arrive).toBe(clock("07:22"));
    expect(router.follow([changing!], clock("07:00"))!.arrive).toBe(clock("07:07"));
    expect(router.follow([direct!, changing!], clock("07:00"))!.arrive).toBe(clock("07:07"));
  });

  it("follows a route by a later train when the first would mean too long a wait at the change", () => {
    // The 06:00 reaches Birch 35 min before the only train on; the 06:20 waits 15.
    const { day, at } = tiny({ A1: "Ash", B1: "Birch", C1: "Cedar" }, [
      { id: "F1", line: "F", to: "Birch", calls: [["A1_A", "6:00"], ["B1_A", "6:05"]] },
      { id: "F2", line: "F", to: "Birch", calls: [["A1_A", "6:20"], ["B1_A", "6:25"]] },
      { id: "G1", line: "G", to: "Cedar", calls: [["B1_A", "6:40"], ["C1_A", "6:50"]] },
    ]);
    const [found] = day.router.pareto(at("ash").platformIds, at("cedar").platformIds, clock("06:10"));
    const it = day.router.follow([day.router.route(found!.legs)], clock("05:58"))!;
    expect(it.legs.map((l) => l.kind === "ride" && l.tripId)).toEqual(["F2", "G1"]);
    // Too early for either: every way of taking it has a wait over the cap.
    expect(day.router.follow([day.router.route(found!.legs)], clock("05:25"))).toBeUndefined();
  });

  it("lists a route with fewer changes as an alternative", () => {
    const j = typicalJourney(day, station("xen"), station("wex"), { at: clock("08:00") });
    expect(j.changes).toBe(1);
    expect(j.route.flatMap((l) => (l.kind === "ride" ? [l.line] : []))).toEqual(["AA", "BB"]);
    expect(j.alternatives).toHaveLength(1);
    expect(j.alternatives[0]).toMatchObject({ changes: 0, route: [{ kind: "ride", line: "DD" }] });
    expect(j.alternatives[0]!.durationSec.median).toBeGreaterThan(j.durationSec.median);
    expect(j.routeShare + j.alternatives[0]!.routeShare).toBeCloseTo(1);
  });

  it("drops alternatives that are slower without saving a change", () => {
    // Around 08:02:30 the direct DD wins, and AA then BB is over 5 min behind.
    const j = typicalJourney(day, station("xen"), station("vale"), { at: clock("08:02:30"), windowSec: 90 });
    expect(j.changes).toBe(1);
    expect(j.routeShare).toBeLessThan(1);
    expect(j.alternatives).toEqual([]);
  });
});
