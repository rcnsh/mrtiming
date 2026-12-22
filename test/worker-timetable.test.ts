import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { R2Bucket, R2Object, R2ObjectBody } from "../worker/env.ts";
import { unpackFeed } from "../src/gtfs/packed.ts";
import { PACKED_KEY, R2Timetable, TIMETABLE_KEY } from "../worker/timetable.ts";
import { DATE_WEEKDAY, fixtureFiles } from "./fixture.ts";

function fixtureZip(): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(fixtureFiles()).map(([name, text]) => [name, strToU8(text)])));
}

/** An in-memory bucket that counts reads of each key and versions each put. */
class FakeBucket implements R2Bucket {
  objects = new Map<string, { bytes: Uint8Array; meta: R2Object }>();
  reads = new Map<string, number>();
  /** Keys whose puts fail. */
  refuse = new Set<string>();
  /** Delay each put, to land requests while one is in flight. */
  putDelayMs = 0;
  private version = 0;

  async get(key: string): Promise<R2ObjectBody | null> {
    this.reads.set(key, (this.reads.get(key) ?? 0) + 1);
    const o = this.objects.get(key);
    if (!o) return null;
    const bytes = o.bytes;
    return { ...o.meta, arrayBuffer: async () => bytes.slice().buffer };
  }
  async head(key: string): Promise<R2Object | null> {
    return this.objects.get(key)?.meta ?? null;
  }
  async put(key: string, bytes: Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<R2Object> {
    if (this.putDelayMs) await new Promise((r) => setTimeout(r, this.putDelayMs));
    if (this.refuse.has(key)) throw new Error(`put ${key} refused`);
    const meta: R2Object = { etag: `v${++this.version}`, uploaded: new Date(), customMetadata: options?.customMetadata ?? {} };
    this.objects.set(key, { bytes, meta });
    return meta;
  }
}

/** fetch answering DataMall's link request and then the zip download. */
function fakeDataMall(zip: () => Uint8Array) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/GTFSScheduleTrain")) {
      expect((init?.headers as Record<string, string>).AccountKey).toBe("key");
      return Response.json({ value: [{ link: "https://s3.example/gtfs.zip" }] });
    }
    return new Response(zip().slice());
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("R2Timetable", () => {
  it("parses the zip from R2 once and serves days from it", async () => {
    const bucket = new FakeBucket();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    const source = new R2Timetable(bucket, undefined);
    const [a, b] = await Promise.all([source.network(), source.network()]);
    expect(a).toBe(b);
    expect(a.net.stations.size).toBeGreaterThan(0);
    expect(await source.day(DATE_WEEKDAY)).toBe(await source.day(DATE_WEEKDAY));
    expect(bucket.reads.get(TIMETABLE_KEY)).toBe(1);
  });

  it("stores the parsed feed, so the next isolate never reads the zip", async () => {
    const bucket = new FakeBucket();
    const zip = await bucket.put(TIMETABLE_KEY, fixtureZip());
    const first = await new R2Timetable(bucket, undefined).network();
    expect(unpackFeed(bucket.objects.get(PACKED_KEY)!.bytes)?.source).toBe(zip.etag);

    bucket.reads.clear();
    const next = new R2Timetable(bucket, undefined);
    const second = await next.network();
    expect(bucket.reads.get(TIMETABLE_KEY)).toBeUndefined();
    expect(second.feed).toEqual(first.feed);
    expect([...second.net.stations.keys()]).toEqual([...first.net.stations.keys()]);
    const a = await next.day(DATE_WEEKDAY);
    expect(a.router.tt.patterns).toEqual((await new R2Timetable(bucket, undefined).day(DATE_WEEKDAY)).router.tt.patterns);
  });

  it("parses the zip again when the parsed feed is for another zip, or isn't one", async () => {
    const bucket = new FakeBucket();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    await new R2Timetable(bucket, undefined).network();

    // The zip was replaced and its parsed feed never written.
    const newer = await bucket.put(TIMETABLE_KEY, fixtureZip());
    bucket.reads.clear();
    await new R2Timetable(bucket, undefined).network();
    expect(bucket.reads.get(TIMETABLE_KEY)).toBe(1);
    expect(unpackFeed(bucket.objects.get(PACKED_KEY)!.bytes)?.source).toBe(newer.etag);

    // Not a parsed feed at all, then one with the right prefix and nothing usable after it.
    const prefix = bucket.objects.get(PACKED_KEY)!.bytes.slice(0, 16);
    new DataView(prefix.buffer).setUint32(8, 2, true);
    prefix.set([0x7b, 0x7d], 12);
    for (const junk of [new Uint8Array([1, 2, 3]), prefix]) {
      await bucket.put(PACKED_KEY, junk);
      bucket.reads.clear();
      expect((await new R2Timetable(bucket, undefined).network()).net.stations.size).toBe(5);
      expect(bucket.reads.get(TIMETABLE_KEY)).toBe(1);
    }
  });

  it("doesn't store a parsed feed for a zip that was replaced while it parsed", async () => {
    const bucket = new FakeBucket();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    // The zip is replaced after this isolate has read it and before it stores its parse.
    const get = bucket.get.bind(bucket);
    bucket.get = async (key) => {
      const object = await get(key);
      if (key === TIMETABLE_KEY) {
        const newer = await bucket.put(TIMETABLE_KEY, fixtureZip());
        await bucket.put(PACKED_KEY, strToU8(`parsed feed of ${newer.etag}`));
      }
      return object;
    };
    expect((await new R2Timetable(bucket, undefined).network()).net.stations.size).toBe(5);
    expect(new TextDecoder().decode(bucket.objects.get(PACKED_KEY)!.bytes)).toMatch(/^parsed feed of v\d+$/);
  });

  it("still answers when the parsed feed can't be stored", async () => {
    const bucket = new FakeBucket();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    bucket.refuse.add(PACKED_KEY);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await new R2Timetable(bucket, undefined).network()).net.stations.size).toBe(5);
    expect(logged).toHaveBeenCalledWith(expect.stringMatching(/Couldn't store the parsed timetable/));
    logged.mockRestore();
  });

  it("reloads once R2 has a newer zip, checking only every few minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const bucket = new FakeBucket();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    const source = new R2Timetable(bucket, undefined);
    const first = await source.network();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    vi.advanceTimersByTime(60_000);
    expect(await source.network()).toBe(first);
    vi.advanceTimersByTime(10 * 60_000);
    expect(await source.network()).not.toBe(first);
    expect(bucket.reads.get(TIMETABLE_KEY)).toBe(2);
  });

  it("without a zip in R2 or a key, says the key is missing, and tries again on the next call", async () => {
    const bucket = new FakeBucket();
    const source = new R2Timetable(bucket, undefined);
    await expect(source.network()).rejects.toThrow(/no LTA_ACCOUNT_KEY/);
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    await expect(source.network()).resolves.toBeDefined();
  });

  it("refresh downloads from DataMall, stores the zip with its feed dates, and keeps the parse", async () => {
    vi.stubGlobal("fetch", fakeDataMall(fixtureZip));
    const bucket = new FakeBucket();
    const source = new R2Timetable(bucket, "key");
    const { feed, etag } = await source.refresh();
    const stored = await bucket.head(TIMETABLE_KEY);
    expect(stored?.etag).toBe(etag);
    expect(stored?.customMetadata?.feedEndDate).toBe(feed.feedEndDate);
    expect((await source.network()).feed).toBe(feed);
    expect(bucket.reads.size).toBe(0);
    expect(unpackFeed(bucket.objects.get(PACKED_KEY)!.bytes)).toEqual({ feed, source: etag });
  });

  it("keeps R2's zip when the download is broken", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/GTFSScheduleTrain") ? Response.json({ value: [{ link: "https://s3.example/x" }] }) : new Response("not a zip"),
      ),
    );
    const bucket = new FakeBucket();
    const good = await bucket.put(TIMETABLE_KEY, fixtureZip());
    const source = new R2Timetable(bucket, "key");
    await expect(source.refresh()).rejects.toThrow();
    expect((await bucket.head(TIMETABLE_KEY))?.etag).toBe(good.etag);
    await expect(source.network()).resolves.toBeDefined();
  });

  it("makes requests during a refresh wait for it, not parse the old zip again", async () => {
    vi.stubGlobal("fetch", fakeDataMall(fixtureZip));
    const bucket = new FakeBucket();
    await bucket.put(TIMETABLE_KEY, fixtureZip());
    const source = new R2Timetable(bucket, "key");
    await source.day(DATE_WEEKDAY);
    bucket.putDelayMs = 50;
    const refreshing = source.refresh();
    await new Promise((r) => setTimeout(r, 10));
    const day = await source.day(DATE_WEEKDAY);
    const { feed } = await refreshing;
    expect(bucket.reads.get(TIMETABLE_KEY)).toBe(1);
    expect(day.feed).toBe(feed);
    expect(await source.day(DATE_WEEKDAY)).toBe(day);
  });
});
