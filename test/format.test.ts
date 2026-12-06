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
    expect(lines[2]).toMatch(/^\d+ min  (usually \d+–\d+ · )?2 changes$/);
    const j = journey("xen", "vale", "08:00");
    const rides = j.timetableEstimate!.rides!;
    const clock = (s: number) => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
    expect(text).toContain(`  ${clock(rides[0]!.boardAt)}  ● Xen AA1\n`);
    expect(text).toMatch(new RegExp(`  ${clock(rides[1]!.boardAt)}  ● Yew AA2 → BB1 +walk ~2 min\n`));
    expect(text).toMatch(/┃   BB  towards \S.* · 1 stop · \d+ min/);
    expect(text).toContain(`  ${clock(rides[2]!.alightAt)}  ● Vale LR2\n`);
    expect(text).toMatch(/Leave the entrance at \d\d:\d\d, out at street level about \d\d:\d\d/);
    expect(text.split("\n").at(-1)).toBe("Walk times are estimates · timetable, not live trains");
  });

  it("shows alternatives on one line each", () => {
    const j = journey("xen", "wex", "08:00");
    expect(j.alternatives.length).toBeGreaterThan(0);
    expect(format(j)).toMatch(/^Also  \d+ min \(\d+–\d+\) · (no changes|1 change|\d changes)  /m);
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
    const text = format({ ...j, alternatives: [{ ...j.alternatives[0]!, durationSec: { ...j.durationSec, median: j.durationSec.median + 60 } }] });
    expect(text).toContain("is within 1 min of the fastest route; either is reasonable.");
  });

  it("says when start times went unserved", () => {
    // Past the last AA trip, only some of the window has a train.
    const j = journey("xen", "zed", "23:59");
    expect(j.samples.served).toBeLessThan(j.samples.total);
    expect(format(j)).toMatch(/No train for \d+ of \d+ sampled start times/);
  });
});

describe("format for arrive-by", () => {
  it("leads with when to leave and the latest timetabled run", () => {
    const j = arriveByJourney(day, resolveStation(net, "xen"), resolveStation(net, "wex"), { by: parseClock("08:30"), earlySec: 300 });
    const text = format(j);
    expect(text).toMatch(/^Xen → Wex +Mon 7 Dec · by 08:30\n\nLeave by \d\d:\d\d  to be there by 08:25 \(5 min early\) nine times in ten\n/);
    expect(text).toMatch(/\n\d+ min, usually \d+–\d+ · 1 change · cutting it fine: leave \d\d:\d\d\n/);
    expect(text).toMatch(/Latest timetabled run: leave the entrance at \d\d:\d\d, out at street level about 08:2[0-5]/);
    expect(text).toMatch(/^Also  leave by \d\d:\d\d, \d+ min/m);
    expect(toJson(j)).toMatchObject({ arriveBy: { by: "08:30", earlyMinutes: 5 }, alternatives: [{ leaveBy: expect.stringMatching(/^\d\d:\d\d$/) }] });
  });
});

describe("toJson", () => {
  it("gives each ride's scheduled times as clock times", () => {
    expect(toJson(journey("xen", "yew", "08:00")).timetableEstimate).toEqual({
      leaveAt: "08:00",
      boardAt: "08:00",
      arriveAt: "08:02",
      rides: [{ boardAt: "08:00", alightAt: "08:02" }],
    });
  });
});
