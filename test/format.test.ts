import { describe, expect, it } from "vitest";
import { direction, format, toJson } from "../src/format.ts";
import { arriveByJourney, parseClock, ServiceDay, typicalJourney } from "../src/journey.ts";
import { buildNetwork, resolveStation } from "../src/network.ts";
import { DATE_WEEKDAY, fixtureFeed, fixtureWalks } from "./fixture.ts";

const feed = fixtureFeed();
const net = buildNetwork(feed, fixtureWalks);
const day = new ServiceDay(feed, net, DATE_WEEKDAY);
const journey = (from: string, to: string, at: string) =>
  typicalJourney(day, resolveStation(net, from), resolveStation(net, to), { at: parseClock(at) });

describe("direction", () => {
  it("phrases terminals, loop directions and LRT loops", () => {
    expect(direction("Pasir Ris")).toBe("towards Pasir Ris");
    expect(direction("Anticlockwise")).toBe("anticlockwise");
    expect(direction("Clockwise")).toBe("clockwise");
    expect(direction("Punggol East Loop (Inner)")).toBe("Punggol East Loop (Inner)");
    expect(direction("Choa Chu Kang Service A")).toBe("Choa Chu Kang Service A");
  });
});

describe("format", () => {
  it("draws the next run as a timeline with clock times at each station", () => {
    const text = format(journey("xen", "vale", "08:00"));
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^Xen → Vale +Mon 7 Dec · 08:00$/);
    expect(lines[2]).toBe("20 min  usually 16–23 · 2 changes");
    expect(text).toContain("  08:00  ● Xen AA1\n");
    expect(text).toMatch(/ {2}08:04 {2}● Yew AA2 → BB1 +walk ~2 min\n/);
    expect(text).toContain("BB  towards Wex · 1 stop · 3 min");
    expect(text).toContain("  08:14  ● Vale LR2\n");
    expect(text).toContain("Leave the entrance at 08:00, out at street level about 08:14");
    expect(text.split("\n").at(-1)).toBe("Walk times are estimates · timetable, not live trains");
  });

  it("shows alternatives on one line each", () => {
    const j = journey("xen", "wex", "08:00");
    expect(j.alternatives.length).toBeGreaterThan(0);
    expect(format(j)).toMatch(/^Also  14 min \(10–18\) · no changes  /m);
  });

  it("stays plain unless asked for colour, then uses the feed's line colours", () => {
    const j = journey("xen", "vale", "08:00");
    expect(format(j)).not.toContain("\x1b[");
    const lines = net.lines;
    const truecolor = format(j, { color: "truecolor", lines });
    expect(truecolor).toContain("\x1b[1;48;2;255;0;0;38;2;255;255;255m AA \x1b[39;49;22m");
    const basic = format(j, { color: "basic", lines });
    expect(basic).toContain("\x1b[1;41;97m AA ");
    expect(basic).not.toContain("38;2;");
    // Without colour the text is the same, character for character.
    expect(truecolor.replace(/\x1b\[[0-9;]*m/g, "")).toBe(format(j));
  });

  it("keeps the close-alternative caveat in the text, for clients that show only the text", () => {
    const j = journey("xen", "wex", "08:00");
    for (const [gap, says] of [[60, 1], [82, 2]] as const) {
      const text = format({ ...j, alternatives: [{ ...j.alternatives[0]!, durationSec: { ...j.durationSec, median: j.durationSec.median + gap } }] });
      expect(text).toContain(`is within ${says} min of the fastest route; either is reasonable.`);
    }
  });

  it("says when start times went unserved", () => {
    // Past the last AA trip, only some of the window has a train.
    const j = journey("xen", "zed", "23:59");
    expect(j.samples.served).toBeLessThan(j.samples.total);
    expect(format(j)).toContain("No train for 7 of 60 sampled start times");
  });

  it("says a date is past this copy of the timetable, and what stands in for it only when something does", () => {
    const j = { ...journey("xen", "zed", "08:00"), stale: true };
    expect(format(j)).toContain("The date is past the end of the LTA timetable this copy has.");
    expect(format({ ...j, timetableDate: "2026-11-30" })).toContain("this copy has, so this uses the timetable for 2026-11-30.");
  });

  it("names the train shown, where it's bound somewhere else than the typical one", () => {
    const j = journey("xen", "yew", "08:00");
    const e = j.timetableEstimate!;
    const turned = { ...j, timetableEstimate: { ...e, rides: [{ ...e.rides![0]!, towards: "Yew" }] } };
    expect(format(turned)).toContain("AA  towards Yew · ");
    expect(toJson(turned).timetableEstimate!.rides![0]!.direction).toBe("towards Yew");
  });
});

describe("format for arrive-by", () => {
  it("leads with when to leave and the latest timetabled run", () => {
    const j = arriveByJourney(day, resolveStation(net, "xen"), resolveStation(net, "wex"), { by: parseClock("08:30"), earlySec: 300 });
    const text = format(j);
    expect(text).toMatch(/^Xen → Wex +Mon 7 Dec · by 08:30\n\nLeave by 08:12  to be there by 08:25 \(5 min early\) nine times in ten\n/);
    expect(text).toContain("\n11 min, usually 8–13 · 1 change · cutting it fine: leave 08:14\n");
    expect(text).toMatch(/Latest timetabled run: leave the entrance at \d\d:\d\d, out at street level about 08:2[0-5]/);
    expect(text).toMatch(/^Also  leave by 08:07, 14 min/m);
    expect(toJson(j)).toMatchObject({
      arriveBy: { by: "08:30", earlyMinutes: 5, leaveBy: "08:12", leaveTypical: "08:14", fromTimetable: false },
      alternatives: [{ leaveBy: "08:07" }],
    });
  });

  it("names the day in text and JSON when leaving the evening before", () => {
    const next = new ServiceDay(feed, net, "2026-12-08");
    // The 23:55 is out at 23:59; the target is a minute after midnight.
    const j = arriveByJourney(next, resolveStation(net, "xen"), resolveStation(net, "zed"), { by: parseClock("00:01") });
    expect(format(j)).toMatch(/Leave by 23:5\d Mon 7 Dec/);
    expect(format(j)).toContain("leave the entrance at 23:55 Mon 7 Dec,");
    expect(toJson(j).notes).toContain("Times before midnight are on the evening before, Mon 7 Dec.");
    expect(toJson(journey("xen", "zed", "08:00")).notes.join()).not.toContain("evening before");
  });

  it("explains in JSON when leave-by follows the timetable rather than the spread", () => {
    const j = arriveByJourney(day, resolveStation(net, "xen"), resolveStation(net, "yew"), { by: parseClock("07:10") });
    expect(toJson(j).arriveBy!.fromTimetable).toBe(true);
    expect(toJson(j).notes.join()).toContain("The leave-by time follows the timetabled run, which takes 2 min;");
  });
});

describe("toJson", () => {
  it("gives each ride's scheduled times as clock times", () => {
    expect(toJson(journey("xen", "yew", "08:00")).timetableEstimate).toEqual({
      leaveAt: "08:00",
      boardAt: "08:00",
      arriveAt: "08:02",
      rides: [{ boardAt: "08:00", alightAt: "08:02", direction: "towards Zed", stops: 1 }],
    });
  });
});
