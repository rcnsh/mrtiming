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
    expect([...reversed.stopTimes.keys()]).toEqual([...plain.keys()]);
  });

  it("falls back to the full CSV parser for quoted fields", () => {
    expect(withStopTimes((lines) => lines.map((l, i) => (i === 0 ? l : l.replace(/^([^,]*)/, '"$1"'))).join("\n")).stopTimes).toEqual(plain);
  });

  it("says which column is missing", () => {
    expect(() => withStopTimes((lines) => lines.map((l) => l.split(",").slice(1).join(",")).join("\n"))).toThrow(
      /stop_times.txt has no trip_id column/,
    );
  });
});
