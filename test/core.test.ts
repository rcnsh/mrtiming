import { describe, expect, it } from "vitest";
import { activeServices } from "../src/calendar.ts";
import { parseCsv } from "../src/gtfs/csv.ts";
import { parseGtfsTime } from "../src/gtfs/feed.ts";
import { NoServiceError, parseClock, quantile, ServiceDay, typicalJourney } from "../src/journey.ts";
import { buildNetwork, resolveStation, StationLookupError } from "../src/network.ts";
import { DATE_HOLIDAY, DATE_WEEKDAY, fixtureFeed, fixtureWalks } from "./fixture.ts";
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
