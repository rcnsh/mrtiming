import { describe, expect, it } from "vitest";
import { activeServices } from "../src/calendar.ts";
import { parseCsv } from "../src/gtfs/csv.ts";
import { parseFeed, parseGtfsTime } from "../src/gtfs/feed.ts";
import { arriveByJourney, NoServiceError, parseClock, quantile, ServiceDay, typicalJourney } from "../src/journey.ts";
import { buildNetwork, resolveStation, StationLookupError } from "../src/network.ts";
import { DATE_HOLIDAY, DATE_WEEKDAY, fixtureFeed, fixtureFiles, fixtureWalks } from "./fixture.ts";
import { plainPareto } from "./plain-raptor.ts";
const feed = fixtureFeed();
const net = buildNetwork(feed, fixtureWalks);
/** The same network with a minute's walk in and out of every station. */
const netIn = buildNetwork(feed, { ...fixtureWalks, accessOverheadSec: 60 });
const station = (q: string) => resolveStation(net, q);
const clock = parseClock;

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
  });

  it("groups an interchange's platforms through parent_station", () => {
    expect(station("yew")).toMatchObject({ id: "yew", codes: ["AA2", "BB1"], platformIds: ["AA2_A", "BB1_A"] });
  });

  it("joins same-name stations with separate parents, and skips entrances", () => {
    expect(station("wex").platformIds.sort()).toEqual(["BB2_A", "DD2_A", "LR1_A"]);
    expect(net.platforms.has("AA2_EA")).toBe(false);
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
    expect(station("val").id).toBe("vale");
    expect(station("Xenn").id).toBe("xen");
  });
  it("throws with candidates when ambiguous or unknown", () => {
    expect(() => station("e")).toThrow(StationLookupError);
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
    // Wex 07:07, linked walk 5 min to the LRT, LR 07:12 -> Vale 07:14.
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
      rides: [{ boardAt: clock("08:05"), alightAt: clock("08:07") }],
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
      rides: [{ boardAt: clock("08:25"), alightAt: clock("08:27") }],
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

  it("doesn't tell anyone to leave after the last train, or for a route that can't make it", () => {
    // AA's last morning trip leaves Xen at 09:00; the late 23:55 is the next.
    const j = arriveByJourney(day, station("xen"), station("zed"), { by: clock("10:00") });
    expect(j.timetableEstimate!.boardAt).toBe(clock("09:00"));
    expect(j.arriveBy!.leaveTypical).toBeLessThanOrEqual(clock("08:59"));
    expect(j.arriveBy!.leaveBy).toBeLessThanOrEqual(j.arriveBy!.leaveTypical);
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
    // Tuesday 2027-01-05 steps back to 2026-12-29, not past 2026-12-08's holiday.
    expect(new ServiceDay(feed, net, "2027-01-05").timetableDate).toBe("2026-12-29");
    expect(new ServiceDay(feed, net, "2026-12-15").timetableDate).toBe("2026-12-15");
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

  it("matches the plain search under a tight wait cap and a ride limit", () => {
    const router = new ServiceDay(feed, netIn, DATE_WEEKDAY).router;
    const starts = Array.from({ length: 80 }, (_, i) => clock("06:50") + i * 45);
    for (const opts of [{ maxWaitSec: 150 }, { maxWaitSec: 0 }, { maxRides: 1 }, { maxRides: 2, maxWaitSec: 6 * 3600 }]) {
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
    const stop = (code: string, name: string) => [`${code},${code},${name},1.3,103.8,1,,`, `${code}_A,${code},${name},1.3,103.8,0,A,${code}`];
    const call = (trip: string, at: string, stopId: string, seq: number) => `${trip},${at},${at},${stopId},${seq}`;
    const small = parseFeed({
      "stops.txt": ["stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,platform_code,parent_station", ...stop("A1", "Ash"), ...stop("P1", "Pine"), ...stop("B1", "Birch"), ...stop("C1", "Cedar")].join("\n"),
      "routes.txt": "route_id,route_short_name,route_long_name\nX,X,Fast\nY,Y,Slow\nL,L,Local\n",
      "trips.txt": "route_id,service_id,trip_id,trip_headsign\nX,D,X1,Birch\nY,D,Y1,Pine\nL,D,L1,Cedar\nL,D,L2,Cedar\n",
      "stop_times.txt": [
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        call("X1", "7:01:00", "A1_A", 1),
        call("X1", "7:03:00", "B1_A", 2),
        call("Y1", "7:02:00", "A1_A", 1),
        call("Y1", "7:30:00", "P1_A", 2),
        ...[["L1", 0], ["L2", 35]].flatMap(([trip, min]) => [
          call(trip as string, `7:${String(min as number).padStart(2, "0")}:00`, "P1_A", 1),
          call(trip as string, `7:${String((min as number) + 5).padStart(2, "0")}:00`, "B1_A", 2),
          call(trip as string, `7:${String((min as number) + 15).padStart(2, "0")}:00`, "C1_A", 3),
        ]),
      ].join("\n"),
      "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nD,1,1,1,1,1,1,1,20260101,20261231\n",
    });
    const smallNet = buildNetwork(small, fixtureWalks);
    const { router } = new ServiceDay(small, smallNet, DATE_WEEKDAY);
    const [ash, cedar] = [resolveStation(smallNet, "ash").platformIds, resolveStation(smallNet, "cedar").platformIds];
    const best = router.earliestArrival(ash, cedar, clock("07:00"))!;
    expect(best.arrive).toBe(clock("07:15"));
    expect(best.legs.map((l) => l.kind === "ride" && l.tripId)).toEqual(["X1", "L1"]);
    expect(router.pareto(ash, cedar, clock("07:00"))).toEqual(plainPareto(router.tt, smallNet, ash, cedar, clock("07:00")));
  });

  it("times a fixed route with follow", () => {
    const it = day.router.follow([{ from: "DD1_A", to: "DD2_A" }], clock("07:04"))!;
    expect(it.arrive).toBe(clock("07:22"));
    expect(day.router.follow([{ from: "AA1_A", to: "AA2_A" }, { from: "BB1_A", to: "BB2_A" }], clock("07:00"))!.arrive).toBe(clock("07:07"));
  });

  it("lists a route with fewer changes as an alternative", () => {
    const j = typicalJourney(day, station("xen"), station("wex"), { at: clock("08:00") });
    expect(j.changes).toBe(1);
    expect(j.route.filter((l) => l.kind === "ride").map((l) => l.kind === "ride" && l.line)).toEqual(["AA", "BB"]);
    expect(j.alternatives).toHaveLength(1);
    expect(j.alternatives[0]).toMatchObject({ changes: 0, route: [{ kind: "ride", line: "DD" }] });
    expect(j.alternatives[0]!.durationSec.median).toBeGreaterThan(j.durationSec.median);
    expect(j.routeShare + j.alternatives[0]!.routeShare).toBeCloseTo(1);
  });

  it("drops alternatives that are slower without saving a change", () => {
    const j = typicalJourney(day, station("xen"), station("yew"), { at: clock("08:00") });
    expect(j.alternatives).toEqual([]);
  });
});
