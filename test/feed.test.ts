import { describe, expect, it } from "vitest";
import { parseFeed } from "../src/gtfs/feed.ts";
import { fixtureFiles } from "./fixture.ts";

/** The fixture with stop_times.txt rewritten by `edit`, parsed. */
function withStopTimes(edit: (lines: string[]) => string) {
  const files = fixtureFiles();
  return parseFeed({ ...files, "stop_times.txt": edit(files["stop_times.txt"]!.trimEnd().split("\n")) });
}

describe("stop_times.txt", () => {
  const plain = parseFeed(fixtureFiles()).stopTimes;

  it("reads a BOM, CRLF line ends and blank lines the same as plain text", () => {
    expect(withStopTimes((lines) => "\ufeff" + lines.join("\r\n") + "\r\n\r\n").stopTimes).toEqual(plain);
  });

  it("reads CR-only line ends", () => {
    expect(withStopTimes((lines) => lines.join("\r") + "\r").stopTimes).toEqual(plain);
  });

  it("finds columns by header, in any order", () => {
    const reordered = withStopTimes((lines) =>
      lines
        .map((line) => {
          const f = line.split(",");
          return [f[4], f[3], "x", f[0], f[2], f[1], ...f.slice(5)].join(",");
        })
        .join("\n"),
    );
    expect(reordered.stopTimes).toEqual(plain);
  });

  it("orders each trip by stop_sequence, not file order", () => {
    const reversed = withStopTimes(([header, ...rows]) => [header, ...rows.reverse()].join("\n"));
    expect(reversed.stopTimes).toEqual(plain);
  });

  it("falls back to the full CSV parser for quoted fields", () => {
    expect(withStopTimes((lines) => lines.map((l, i) => (i === 0 ? l : l.replace(/^([^,]*)/, '"$1"'))).join("\n")).stopTimes).toEqual(plain);
  });

  it("groups rows by trip in trips.txt order, as columns", () => {
    const feed = parseFeed(fixtureFiles());
    const t = feed.trips.findIndex((trip) => trip.id === "AA_WD_LATE");
    const rows = Array.from({ length: feed.stopTimes.tripStart[t + 1]! - feed.stopTimes.tripStart[t]! }, (_, i) => feed.stopTimes.tripStart[t]! + i);
    expect(rows.map((r) => feed.stops[feed.stopTimes.stop[r]!]!.id)).toEqual(["AA1_A", "AA2_A", "AA3_A"]);
    expect(rows.map((r) => feed.stopTimes.departure[r])).toEqual([24 * 3600 + 600, 24 * 3600 + 720, 24 * 3600 + 840]);
    expect(feed.stopTimes.tripStart.at(-1)).toBe(feed.stopTimes.stop.length);
  });

  it("orders a trip by stop_sequence when its rows are scattered through the file", () => {
    const shuffled = withStopTimes(([header, ...rows]) => [header, ...rows.filter((_, i) => i % 2), ...rows.filter((_, i) => !(i % 2)).reverse()].join("\n"));
    expect(shuffled.stopTimes).toEqual(plain);
  });

  it("trims spaces around fields and leaves out rows for unknown trips and stops", () => {
    const padded = withStopTimes((lines) =>
      [...lines.map((l, i) => (i === 0 ? l : l.split(",").map((f) => ` ${f}\t`).join(","))), "NO_SUCH_TRIP,7:00:00,7:00:00,AA1_A,1,", "AA_WD_0,7:00:00,7:00:00,NO_SUCH_STOP,9,"].join("\n"),
    );
    expect(padded.stopTimes).toEqual(plain);
  });

  it("reads fields padded with other white space, as the CSV parser does", () => {
    const odd = withStopTimes((lines) => lines.map((l, i) => (i === 0 ? l : l.split(",").map((f, c) => (c < 5 ? `\u00a0${f}\r` : f)).join(","))).join("\n"));
    expect(odd.stopTimes).toEqual(plain);
  });

  it("is as strict about stop_sequence when the file has quoted fields", () => {
    expect(() => withStopTimes((lines) => [...lines, '"AA_WD_0",7:00:00,7:00:00,AA1_A,x,'].join("\n"))).toThrow(/bad GTFS stop_sequence: "x"/);
  });

  it("rejects a time or stop_sequence it can't read", () => {
    expect(() => withStopTimes((lines) => [...lines, "AA_WD_0,7:00,7:00:00,AA1_A,9,"].join("\n"))).toThrow(/bad GTFS time: "7:00"/);
    expect(() => withStopTimes((lines) => [...lines, "AA_WD_0,7:00:00,7:0x:00,AA1_A,9,"].join("\n"))).toThrow(/bad GTFS time: "7:0x:00"/);
    expect(() => withStopTimes((lines) => [...lines, "AA_WD_0,7:00:00,7:00:00,AA1_A,x,"].join("\n"))).toThrow(/bad GTFS stop_sequence: "x"/);
    expect(() => withStopTimes((lines) => [...lines, "AA_WD_0"].join("\n"))).toThrow(/bad GTFS time: ""/);
  });

  it("says which column is missing", () => {
    expect(() => withStopTimes((lines) => lines.map((l) => l.split(",").slice(1).join(",")).join("\n"))).toThrow(
      /stop_times.txt has no trip_id column/,
    );
  });
});
