import { mkdir, mkdtemp, readdir, readFile, stat, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { unpackFeed } from "../src/gtfs/packed.ts";
import { FeedStore } from "../src/node/store.ts";
import { DATE_WEEKDAY, fixtureFiles } from "./fixture.ts";

async function dirWithZip(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mrtiming-"));
  const files = Object.fromEntries(Object.entries(fixtureFiles()).map(([k, v]) => [k, strToU8(v)]));
  await writeFile(join(dir, "gtfs-train.zip"), zipSync(files));
  return dir;
}

describe("FeedStore", () => {
  it("loads the zip once and reuses service days", async () => {
    const store = new FeedStore({ dataDir: await dirWithZip(), log: () => {} });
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
    const first = await new FeedStore({ dataDir: dir, log: () => {} }).network();
    const packedPath = join(dir, "timetable.bin");
    expect(unpackFeed(await readFile(packedPath))?.feed).toEqual(first.feed);

    // Same size and time, so it still looks like the zip that was parsed; a run that read it would fail.
    await writeFile(zipPath, new Uint8Array((await stat(zipPath)).size));
    await utimes(zipPath, when, when);
    const again = await new FeedStore({ dataDir: dir, log: () => {} }).network();
    expect(again.feed).toEqual(first.feed);
    expect([...again.net.stations.keys()]).toEqual([...first.net.stations.keys()]);
  });

  it("parses the zip again when it has changed or the saved feed is damaged", async () => {
    const dir = await dirWithZip();
    const zipPath = join(dir, "gtfs-train.zip");
    const packedPath = join(dir, "timetable.bin");
    await new FeedStore({ dataDir: dir, log: () => {} }).network();

    await writeFile(packedPath, "not a saved feed");
    expect((await new FeedStore({ dataDir: dir, log: () => {} }).network()).net.stations.size).toBe(5);
    expect(unpackFeed(await readFile(packedPath))).toBeDefined();

    // A different zip: the saved feed is for the old one and must not answer for it.
    const { "feed_info.txt": _, ...files } = fixtureFiles();
    await writeFile(zipPath, zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
    const replaced = await new FeedStore({ dataDir: dir, log: () => {} }).network();
    expect(replaced.feed.feedEndDate).toBeUndefined();
    expect(unpackFeed(await readFile(packedPath))?.feed.feedEndDate).toBeUndefined();
  });

  it("answers from a cache directory it can't write to", async () => {
    const dir = await dirWithZip();
    const store = new FeedStore({ dataDir: dir, log: () => {} });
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
    await new FeedStore({ dataDir: dir, log: () => {} }).network();
    expect((await readdir(dir)).sort()).toEqual(["gtfs-train.zip", "timetable.bin", "timetable.bin.222.tmp"]);
  });

  it("summarises the cached zip without parsing it all", async () => {
    const store = new FeedStore({ dataDir: await dirWithZip(), log: () => {} });
    expect(await store.info()).toMatchObject({ feedEndDate: "20261231" });
    expect(await new FeedStore({ dataDir: await mkdtemp(join(tmpdir(), "mrtiming-")) }).info()).toBeUndefined();
  });

  it("serves an old zip when it has no key to refresh with", async () => {
    const dir = await dirWithZip();
    const old = new Date(Date.now() - 7 * 86_400_000);
    await utimes(join(dir, "gtfs-train.zip"), old, old);
    const store = new FeedStore({ dataDir: dir, log: () => {} });
    expect((await store.network()).net.stations.size).toBe(5);
  });

  it("explains a missing zip without a key, and retries next call", async () => {
    const store = new FeedStore({ dataDir: await mkdtemp(join(tmpdir(), "mrtiming-")), log: () => {} });
    await expect(store.network()).rejects.toThrow(/mrtiming setup/);
    await expect(store.network()).rejects.toThrow(/mrtiming setup/);
  });
});

describe("FeedStore failures", () => {
  it("makes one download for concurrent first calls that fail", async () => {
    let requests = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      requests++;
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    try {
      const store = new FeedStore({ dataDir: await mkdtemp(join(tmpdir(), "mrtiming-")), accountKey: "k", log: () => {} });
      const results = await Promise.allSettled([store.network(), store.network(), store.network()]);
      expect(results.every((r) => r.status === "rejected")).toBe(true);
      expect(requests).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
