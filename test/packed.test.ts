import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseFeed, parseFeedZip } from "../src/gtfs/feed.ts";
import { packFeed, unpackFeed } from "../src/gtfs/packed.ts";
import { unzip } from "../src/gtfs/zip.ts";
import { fixtureFeed, fixtureFiles } from "./fixture.ts";

const bytes = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]));

describe("unzip", () => {
  it("reads deflated and stored entries, and only the ones asked for", async () => {
    const files = fixtureFiles();
    for (const level of [0, 6] as const) {
      const zip = zipSync(bytes(files), { level });
      const all = await unzip(zip);
      expect(Object.keys(all).sort()).toEqual(Object.keys(files).sort());
      expect(new TextDecoder().decode(all["stop_times.txt"])).toBe(files["stop_times.txt"]);
      expect(Object.keys(await unzip(zip, (name) => name === "feed_info.txt"))).toEqual(["feed_info.txt"]);
    }
  });

  it("parses a feed zip the same as its files, wherever they sit in the zip", async () => {
    const nested = Object.fromEntries(Object.entries(bytes(fixtureFiles())).map(([name, b]) => [`gtfs/${name}`, b]));
    expect(await parseFeedZip(zipSync(nested))).toEqual(fixtureFeed());
  });

  it("takes the later of two entries with one name, every time", async () => {
    const files = bytes(fixtureFiles());
    const big = strToU8("trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" + "AA_WD_0,7:00:59,7:00:59,AA1_A,1\n".repeat(20_000));
    const zip = zipSync({ "a/stop_times.txt": big, ...Object.fromEntries(Object.entries(files).map(([name, b]) => [`b/${name}`, b])) });
    for (let i = 0; i < 3; i++) expect(await parseFeedZip(zip)).toEqual(fixtureFeed());
  });

  it("fails a damaged zip once, where the caller can catch it", async () => {
    const zip = zipSync(bytes(fixtureFiles()));
    const view = new DataView(zip.buffer);
    // Zero one entry's data and the next entry's header: the directory read
    // and an inflate would each fail.
    let second = 4;
    while (view.getUint32(second, true) !== 0x04034b50) second++;
    const twice = zip.slice();
    twice.fill(0, second - 60, second + 40);
    await expect(unzip(twice)).rejects.toThrow(/zip file is damaged/);
    // Give an inflate left running the time to fail unheard, which the test runner reports.
    await new Promise((r) => setTimeout(r, 50));

    // A directory that says an entry is longer than it inflates to.
    let entry = zip.length - 22;
    while (view.getUint32(entry, true) !== 0x02014b50) entry--;
    const wrongSize = zip.slice();
    new DataView(wrongSize.buffer).setUint32(entry + 24, view.getUint32(entry + 24, true) + 1, true);
    await expect(unzip(wrongSize)).rejects.toThrow(/is \d+ bytes, expected \d+/);
  });

  it("rejects what isn't a whole zip", async () => {
    const zip = zipSync(bytes(fixtureFiles()));
    await expect(unzip(strToU8("not a zip"))).rejects.toThrow(/not a zip file/);
    await expect(unzip(new Uint8Array(0))).rejects.toThrow(/not a zip file/);
    await expect(unzip(zip.subarray(0, zip.length - 30))).rejects.toThrow(/not a zip file/);
    // The directory is intact but the data it points at is not.
    const damaged = zip.slice();
    damaged.fill(0, 0, 400);
    await expect(parseFeedZip(damaged)).rejects.toThrow();
  });
});

describe("packFeed", () => {
  const feed = fixtureFeed();

  it("round-trips a feed and its source", () => {
    expect(unpackFeed(packFeed(feed, "etag-1"))).toEqual({ feed, source: "etag-1" });
  });

  it("keeps a feed with no feed_info.txt, and one with no stop times", () => {
    const { "feed_info.txt": _, ...files } = fixtureFiles();
    const bare = parseFeed(files);
    expect(unpackFeed(packFeed(bare))?.feed).toEqual(bare);
    const empty = parseFeed({ ...files, "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" });
    expect(empty.stopTimes.stop).toHaveLength(0);
    expect(unpackFeed(packFeed(empty))?.feed).toEqual(empty);
  });

  it("reads columns from memory that isn't aligned", () => {
    const packed = packFeed(feed, "s");
    for (const shift of [1, 2, 3]) {
      const moved = new Uint8Array(packed.length + shift);
      moved.set(packed, shift);
      expect(unpackFeed(moved.subarray(shift))?.feed).toEqual(feed);
      // A Node Buffer's slice() is a view, not a copy.
      const buffer = Buffer.alloc(packed.length + shift);
      buffer.set(packed, shift);
      expect(unpackFeed(buffer.subarray(shift))?.feed).toEqual(feed);
    }
  });

  it("keeps a stop with no coordinates as it was parsed", () => {
    const files = fixtureFiles();
    const noPlace = parseFeed({ ...files, "stops.txt": files["stops.txt"]!.replace("LR2,LR2,Vale,1.34,103.84", "LR2,LR2,Vale,north,east") });
    expect(noPlace.stops.find((s) => s.id === "LR2")?.lat).toBeNaN();
    expect(unpackFeed(packFeed(noPlace))?.feed).toEqual(noPlace);
  });

  it("refuses a file with the right prefix and the wrong contents", () => {
    const withHeader = (header: unknown) => {
      const json = strToU8(JSON.stringify(header));
      const out = new Uint8Array(12 + Math.ceil(json.length / 4) * 4 + 4);
      out.set(packFeed(feed).subarray(0, 8));
      new DataView(out.buffer).setUint32(8, json.length, true);
      out.set(json, 12);
      return out;
    };
    for (const header of [{}, null, [], { tripIds: [], rows: 0.4 }, { tripIds: 3, rows: 0 }, { tripIds: [], rows: 0 }]) {
      expect(unpackFeed(withHeader(header))).toBeUndefined();
    }
    const notJson = packFeed(feed).slice();
    notJson[12] = 0x21;
    expect(unpackFeed(notJson)).toBeUndefined();
  });

  it("refuses a file of the right length whose columns point outside the feed", () => {
    const packed = packFeed(feed);
    const rows = feed.stopTimes.stop.length;
    const badStop = packed.slice();
    new DataView(badStop.buffer).setUint16(badStop.length - 2, 60_000, true);
    expect(unpackFeed(badStop)).toBeUndefined();
    const badStart = packed.slice();
    // tripStart sits before the two time columns and the stop column.
    const tripStart = badStart.length - rows * 10 - (feed.trips.length + 1) * 4;
    new DataView(badStart.buffer).setUint32(tripStart + 4, rows + 5, true);
    expect(unpackFeed(badStart)).toBeUndefined();
  });

  it("refuses other formats, other versions and cut-short files", () => {
    const packed = packFeed(feed);
    expect(unpackFeed(new Uint8Array(0))).toBeUndefined();
    expect(unpackFeed(strToU8("PK\u0003\u0004 a zip, say"))).toBeUndefined();
    expect(unpackFeed(packed.subarray(0, packed.length - 2))).toBeUndefined();
    expect(unpackFeed(packed.subarray(0, 40))).toBeUndefined();
    const nextVersion = packed.slice();
    new DataView(nextVersion.buffer).setUint32(4, 99, true);
    expect(unpackFeed(nextVersion)).toBeUndefined();
  });
});
