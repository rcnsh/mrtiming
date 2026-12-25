import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { addDays, fromYmd, mondayFirstWeekday } from "../src/calendar.ts";
import { parseFeedZip } from "../src/gtfs/feed.ts";
import { arriveByJourney, parseClock, ServiceDay, typicalJourney } from "../src/journey.ts";
import { buildNetwork, resolveStation, type Network } from "../src/network.ts";
import { plainPareto } from "./plain-raptor.ts";

// Runs against LTA's real feed once `pnpm cli fetch` has saved it. The repo
// ships no LTA data, so CI without a key skips this.
const zip = "data/gtfs-train.zip";

describe.skipIf(!existsSync(zip))("real GTFS Schedule (Train) feed", () => {
  // Vitest runs a skipped suite's body to collect its tests, so the feed loads
  // in beforeAll, which doesn't run when the suite is skipped.
  let net!: Network;
  let day!: ServiceDay;
  beforeAll(async () => {
    const feed = await parseFeedZip(readFileSync(zip));
    net = buildNetwork(feed);
    // A Monday inside the feed, so weekday service runs.
    const end = fromYmd(feed.feedEndDate!);
    day = new ServiceDay(feed, net, addDays(end, -14 - mondayFirstWeekday(end)));
  });

  it("finds what a plain search from each start finds, sharing searches across a window", () => {
    // Station pairs and times picked by a fixed stride, including the first
    // and last trains, where waits hit the 30 min cap.
    const stations = [...net.stations.values()];
    for (let i = 0; i < 60; i++) {
      const from = stations[(i * 37) % stations.length]!;
      const to = stations[(i * 91 + 13) % stations.length]!;
      if (from === to) continue;
      const at = [5 * 3600 + 600, 8 * 3600, 13 * 3600 + 1234, 23 * 3600 + 2400][i % 4]! + i * 61;
      const starts = Array.from({ length: 60 }, (_, k) => at - 900 + k * 30);
      const opts = i % 5 === 4 ? { maxWaitSec: 6 * 3600 } : {};
      const each = day.router.paretoEach(from.platformIds, to.platformIds, starts, opts);
      for (const [k, start] of starts.entries()) expect(each[k]).toEqual(plainPareto(day.router.tt, net, from.platformIds, to.platformIds, start, opts));
    }
  });

  it("has every line and the known interchanges", () => {
    for (const line of ["NS", "EW", "NE", "CC", "CG", "DT", "TE", "BP", "SK", "PG"]) expect(net.lines.has(line)).toBe(true);
    expect(resolveStation(net, "dhoby ghaut").codes).toEqual(["CC1", "NE6", "NS24"]);
    expect(resolveStation(net, "choa chu kang").codes).toEqual(["NS4", "BP1"]);
  });

  it("estimates walks that separate quick changes from long ones", () => {
    const walk = (station: string, a: string, b: string) => {
      const ps = resolveStation(net, station).platformIds.map((id) => net.platforms.get(id)!);
      const from = ps.find((p) => p.code === a)!;
      const to = ps.find((p) => p.code === b)!;
      return net.transfers.get(from.id)!.find((t) => t.to === to.id)!.sec;
    };
    expect(walk("city hall", "NS25", "EW13")).toBe(30); // cross-platform
    expect(walk("bayfront", "CC34", "DT16")).toBe(30); // cross-platform
    expect(walk("tampines", "EW2", "DT32")).toBeGreaterThan(6 * 60); // long corridor, elevated to underground
    expect(walk("little india", "NE7", "DT12")).toBeGreaterThan(walk("dhoby ghaut", "NS24", "CC1"));
  });

  it("times Clementi to Bugis on the EW line at the weekday peak", () => {
    const j = typicalJourney(day, resolveStation(net, "EW23"), resolveStation(net, "bugis"), { at: parseClock("08:00") });
    expect(j.route.map((l) => l.kind === "ride" && l.line)).toEqual(["EW"]);
    expect(j.durationSec.median).toBeGreaterThan(25 * 60);
    expect(j.durationSec.median).toBeLessThan(35 * 60);
  });

  it("tells Circle line directions apart and picks the faster one", () => {
    // Clockwise and anticlockwise both reach Dakota with no change; anticlockwise is ~4 min faster.
    const j = typicalJourney(day, resolveStation(net, "kent ridge"), resolveStation(net, "dakota"), { at: parseClock("08:00") });
    expect(j.route).toMatchObject([{ kind: "ride", line: "CC", towards: "Anticlockwise" }]);
  });

  it("doesn't count staying on a train split into two trips as a change", () => {
    const j = typicalJourney(day, resolveStation(net, "somerset"), resolveStation(net, "telok blangah"), { at: parseClock("23:00") });
    // The run handed between two trips at Prince Edward Road stays one ride on the Marina Bay route.
    const viaMarinaBay = [j, ...j.alternatives].find((o) => o.route.some((l) => l.kind === "transfer" && l.at.id === "marina-bay"));
    expect(viaMarinaBay?.changes).toBe(1);
  });

  it("never shows an alternative faster than the route it recommends", () => {
    for (const [a, b, at] of [["marsiling", "bayfront", "20:11:39"], ["riviera", "prince edward road", "11:36:43"], ["fort canning", "caldecott", "16:16"]]) {
      const j = typicalJourney(day, resolveStation(net, a!), resolveStation(net, b!), { at: parseClock(at!) });
      for (const alt of j.alternatives) expect(alt.durationSec.median).toBeGreaterThanOrEqual(j.durationSec.median);
    }
  });

  it("changes between same-name MRT and LRT stations", () => {
    const j = typicalJourney(day, resolveStation(net, "senja"), resolveStation(net, "yew tee"), { at: parseClock("09:00") });
    expect(j.route.flatMap((l) => (l.kind === "ride" ? [l.line] : []))).toEqual(["BP", "NS"]);
  });

  it("serves a terminus that alternates platforms all day, as one route", () => {
    for (const [a, b] of [["clementi", "tuas link"], ["tuas link", "gul circle"]]) {
      const j = typicalJourney(day, resolveStation(net, a!), resolveStation(net, b!), { at: parseClock("12:00") });
      expect(j.samples).toEqual({ served: 60, total: 60 });
      expect(j.alternatives).toEqual([]);
    }
  });

  it("arrives in time near the first trains", () => {
    for (const by of ["06:11", "06:12", "06:15"]) {
      const j = arriveByJourney(day, resolveStation(net, "esplanade"), resolveStation(net, "marina south pier"), { by: parseClock(by) });
      expect(j.timetableEstimate!.arriveAt).toBeLessThanOrEqual(parseClock(by));
    }
  });
});
