import { mkdir, mkdtemp, readdir, readFile, stat, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unpackFeed } from "../src/gtfs/packed.ts";
import { FeedStore } from "../src/node/store.ts";
import { DATE_WEEKDAY, fixtureFiles, fixtureZip } from "./fixture.ts";

async function dirWithZip(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mrtiming-"));
  await writeFile(join(dir, "gtfs-train.zip"), fixtureZip());
  return dir;
}

describe("FeedStore", () => {
  it("loads the zip once and reuses service days", async () => {
    const store = new FeedStore({ dataDir: await dirWithZip() });
    const a = await store.network();
    expect(await store.network()).toBe(a);
    expect(a.net.stations.has("yew")).toBe(true);
    expect(await store.day(DATE_WEEKDAY)).toBe(await store.day(DATE_WEEKDAY));
  });

  it("saves the parsed feed and loads that on later runs, not the zip", async () => {
    const dir = await dirWithZip();
    const zipPath = join(dir, "gtfs-train.zip");
    // A whole-second time, which utimes can set again exactly.
    const when = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    await utimes(zipPath, when, when);
    const first = await new FeedStore({ dataDir: dir }).network();
    const packedPath = join(dir, "timetable.bin");
    expect(unpackFeed(await readFile(packedPath))?.feed).toEqual(first.feed);

    // Same size and time, so it still looks like the zip that was parsed; a run that read it would fail.
    await writeFile(zipPath, new Uint8Array((await stat(zipPath)).size));
    await utimes(zipPath, when, when);
    const again = await new FeedStore({ dataDir: dir }).network();
    expect(again.feed).toEqual(first.feed);
    expect([...again.net.stations.keys()]).toEqual([...first.net.stations.keys()]);
  });

  it("parses the zip again when it has changed or the saved feed is damaged", async () => {
    const dir = await dirWithZip();
    const zipPath = join(dir, "gtfs-train.zip");
    const packedPath = join(dir, "timetable.bin");
    await new FeedStore({ dataDir: dir }).network();

    await writeFile(packedPath, "not a saved feed");
    expect((await new FeedStore({ dataDir: dir }).network()).net.stations.size).toBe(5);
    expect(unpackFeed(await readFile(packedPath))).toBeDefined();

    // A different zip: the saved feed is for the old one and must not answer for it.
    const { "feed_info.txt": _, ...files } = fixtureFiles();
    await writeFile(zipPath, fixtureZip(files));
    const replaced = await new FeedStore({ dataDir: dir }).network();
    expect(replaced.feed.feedEndDate).toBeUndefined();
    expect(unpackFeed(await readFile(packedPath))?.feed.feedEndDate).toBeUndefined();
  });

  it("answers from a cache directory it can't write to", async () => {
    const dir = await dirWithZip();
    const store = new FeedStore({ dataDir: dir });
    // A directory where the saved feed should go makes saving it fail.
    await mkdir(store.packedPath);
    expect((await store.network()).net.stations.size).toBe(5);
    expect((await readdir(dir)).sort()).toEqual(["gtfs-train.zip", "timetable.bin"]);
  });

  it("clears temporary files a killed run left, and leaves a fresh one alone", async () => {
    const dir = await dirWithZip();
    const old = new Date(Date.now() - 3600_000);
    await writeFile(join(dir, "timetable.bin.111.tmp"), "half a file");
    await utimes(join(dir, "timetable.bin.111.tmp"), old, old);
    await writeFile(join(dir, "timetable.bin.222.tmp"), "another run, still writing");
    await new FeedStore({ dataDir: dir }).network();
    expect((await readdir(dir)).sort()).toEqual(["gtfs-train.zip", "timetable.bin", "timetable.bin.222.tmp"]);
  });

  it("summarises the cached zip without parsing it all", async () => {
    // Its stop times are damaged, so inflating more than feed_info.txt would fail.
    const files = fixtureFiles();
    const zip = zipSync({ "stop_times.txt": strToU8(files["stop_times.txt"]!), "feed_info.txt": strToU8(files["feed_info.txt"]!) });
    zip.fill(0xff, 60, 100);
    const dir = await mkdtemp(join(tmpdir(), "mrtiming-"));
    await writeFile(join(dir, "gtfs-train.zip"), zip);
    const store = new FeedStore({ dataDir: dir });
    expect(await store.info()).toMatchObject({ feedEndDate: "20261231" });
    expect(await new FeedStore({ dataDir: await mkdtemp(join(tmpdir(), "mrtiming-")) }).info()).toBeUndefined();
  });

  it("serves an old zip when it has no key to refresh with", async () => {
    const dir = await dirWithZip();
    const old = new Date(Date.now() - 7 * 86_400_000);
    await utimes(join(dir, "gtfs-train.zip"), old, old);
    const logged: string[] = [];
    const store = new FeedStore({ dataDir: dir, log: (m) => logged.push(m) });
    expect((await store.network()).net.stations.size).toBe(5);
    expect(logged).toEqual([]);
  });

  it("explains a missing zip without a key, and retries next call", async () => {
    const store = new FeedStore({ dataDir: await mkdtemp(join(tmpdir(), "mrtiming-")), log: () => {} });
    await expect(store.network()).rejects.toThrow(/mrtiming setup/);
    await writeFile(store.zipPath, fixtureZip());
    expect((await store.network()).net.stations.size).toBe(5);
  });
});

describe("FeedStore downloads", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const dataMall = (zip: () => Uint8Array) =>
    vi.fn(async (url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal); // a stalled download must end
      return url.endsWith("/GTFSScheduleTrain") ? Response.json({ value: [{ link: "https://s3.example/gtfs.zip" }] }) : new Response(zip().slice());
    });
  const bare = () => {
    const { "feed_info.txt": _, ...files } = fixtureFiles();
    return fixtureZip(files);
  };

  it("makes one download for concurrent first calls that fail", async () => {
    const fetch = vi.fn(async () => new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetch);
    const store = new FeedStore({ dataDir: await mkdtemp(join(tmpdir(), "mrtiming-")), accountKey: "k", log: () => {} });
    const results = await Promise.allSettled([store.network(), store.network(), store.network()]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refreshes an old zip on load, and a day later in a running process", async () => {
    vi.stubGlobal("fetch", dataMall(bare));
    const dir = await dirWithZip();
    const old = new Date(Date.now() - 2 * 86_400_000);
    await utimes(join(dir, "gtfs-train.zip"), old, old);
    const store = new FeedStore({ dataDir: dir, accountKey: "k", log: () => {} });
    const first = await store.day(DATE_WEEKDAY);
    expect(first.feed.feedEndDate).toBeUndefined();

    vi.stubGlobal("fetch", dataMall(fixtureZip));
    expect(await store.day(DATE_WEEKDAY)).toBe(first);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 86_400_000 });
    const [a, b] = await Promise.all([store.day(DATE_WEEKDAY), store.day(DATE_WEEKDAY)]);
    expect(a.feed.feedEndDate).toBe("20261231");
    expect(b).toBe(first); // asked while the refresh ran
    expect(unpackFeed(await readFile(store.packedPath))?.feed).toEqual(a.feed);
  });

  it("keeps the old timetable when a refresh fails or brings a useless feed, and waits to try again", async () => {
    const empty = () => fixtureZip({ ...fixtureFiles(), "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" });
    for (const fetch of [vi.fn(async () => new Response("nope", { status: 500 })), dataMall(empty)]) {
      vi.stubGlobal("fetch", fetch);
      const dir = await dirWithZip();
      const old = new Date(Date.now() - 2 * 86_400_000);
      await utimes(join(dir, "gtfs-train.zip"), old, old);
      const before = await readFile(join(dir, "gtfs-train.zip"));
      const logged: string[] = [];
      const store = new FeedStore({ dataDir: dir, accountKey: "k", log: (m) => logged.push(m) });
      expect((await store.network()).net.stations.size).toBe(5);
      const calls = fetch.mock.calls.length;
      expect((await store.network()).net.stations.size).toBe(5);
      expect(fetch).toHaveBeenCalledTimes(calls);
      expect(logged.at(-1)).toMatch(/^Refresh failed, using the timetable from/);
      expect(await readFile(join(dir, "gtfs-train.zip"))).toEqual(before);
    }
  });
});
