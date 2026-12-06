import { mkdtemp, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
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
