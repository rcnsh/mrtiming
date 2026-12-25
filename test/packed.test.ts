import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseFeed, parseFeedZip, type Feed } from "../src/gtfs/feed.ts";
import { packFeed, unpackFeed } from "../src/gtfs/packed.ts";
import { unzip } from "../src/gtfs/zip.ts";
import { fixtureFeed, fixtureFiles, fixtureZip, toBytes } from "./fixture.ts";

describe("unzip", () => {
  it("reads deflated and stored entries, and only the ones asked for", async () => {
    const files = fixtureFiles();
    for (const level of [0, 6] as const) {
      const zip = zipSync(toBytes(files), { level });
      const all = await unzip(zip);
      expect(Object.keys(all).sort()).toEqual(Object.keys(files).sort());
      expect(new TextDecoder().decode(all["stop_times.txt"])).toBe(files["stop_times.txt"]);
      expect(Object.keys(await unzip(zip, (name) => name === "feed_info.txt"))).toEqual(["feed_info.txt"]);
    }
  });

  it("parses a feed zip the same as its files, wherever they sit in the zip", async () => {
    const nested = Object.fromEntries(Object.entries(toBytes(fixtureFiles())).map(([name, b]) => [`gtfs/${name}`, b]));
    expect(await parseFeedZip(zipSync(nested))).toEqual(fixtureFeed());
  });

  it("takes the later of two entries with one name, every time", async () => {
    const files = toBytes(fixtureFiles());
    const big = strToU8("trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" + "AA_WD_0,7:00:59,7:00:59,AA1_A,1\n".repeat(20_000));
    const zip = zipSync({ "a/stop_times.txt": big, ...Object.fromEntries(Object.entries(files).map(([name, b]) => [`b/${name}`, b])) });
    for (let i = 0; i < 3; i++) expect(await parseFeedZip(zip)).toEqual(fixtureFeed());
  });

  it("fails a damaged zip once, where the caller can catch it", async () => {
    const zip = fixtureZip();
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
    const zip = fixtureZip();
    await expect(unzip(strToU8("not a zip"))).rejects.toThrow(/not a zip file/);
    await expect(unzip(new Uint8Array(0))).rejects.toThrow(/not a zip file/);
    await expect(unzip(zip.subarray(0, zip.length - 30))).rejects.toThrow(/not a zip file/);
  });

  it("says a zip is damaged when an entry won't inflate or fails its checksum", async () => {
    const garbled = fixtureZip();
    // Past the first entry's 30-byte header and its name: an impossible deflate block.
    garbled.fill(0xff, 30 + "agency.txt".length, 30 + "agency.txt".length + 8);
    await expect(unzip(garbled)).rejects.toThrow(/zip file is damaged: can't inflate agency.txt/);
    const flipped = zipSync(toBytes(fixtureFiles()), { level: 0 });
    flipped[30 + "agency.txt".length]! ^= 1;
    await expect(unzip(flipped)).rejects.toThrow(/agency.txt doesn't match its checksum/);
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
    const empty: Feed = {
      ...bare,
      trips: [],
      stopTimes: { tripStart: new Uint32Array(1), stop: new Uint16Array(0), arrival: new Int32Array(0), departure: new Int32Array(0) },
    };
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
    for (const header of [{}, null, { tripIds: 3, rows: 0 }, { tripIds: [], rows: 0 }]) {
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
