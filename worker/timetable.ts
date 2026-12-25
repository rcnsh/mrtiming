import type { IsoDate } from "../src/calendar.ts";
import { downloadTrainSchedule } from "../src/gtfs/datamall.ts";
import { parseFeedZip, type Feed } from "../src/gtfs/feed.ts";
import { packFeed, unpackFeed } from "../src/gtfs/packed.ts";
import { cachedDay, type ServiceDay } from "../src/journey.ts";
import type { TimetableSource } from "../src/mcp.ts";
import { buildNetwork, type Network } from "../src/network.ts";
import type { R2Bucket } from "./env.ts";

/** The R2 key of LTA's timetable zip, as downloaded and checked. */
export const TIMETABLE_KEY = "gtfs-train.zip";

/**
 * The R2 key of the parsed feed (`packFeed`), written whenever the zip is.
 * It's derived from the zip and names the zip's etag; one that names another
 * etag, or is from another version of the format, is rebuilt from the zip.
 */
export const PACKED_KEY = "timetable.bin";

/** How often a warm isolate asks R2 whether the cron stored a newer zip. */
const RECHECK_MS = 10 * 60_000;

interface Loaded {
  feed: Feed;
  net: Network;
  etag: string;
  /** Service days built from this feed. */
  days: Map<IsoDate, ServiceDay>;
}

/**
 * The Worker's timetable. The cron keeps LTA's zip in R2 with its parsed
 * feed beside it, and an isolate loads the parsed feed, because parsing the
 * zip costs about 1.5 s of CPU. The zip's etag is rechecked every few minutes
 * so a refresh reaches every isolate.
 *
 * An isolate parses the zip itself only when the parsed feed is missing or
 * doesn't match the zip (the first request after a deploy that changes the
 * format), and then stores it for the rest. When R2 has no zip either, as on
 * the first request of a new deployment, it downloads one.
 */
export class R2Timetable implements TimetableSource {
  private readonly bucket: R2Bucket;
  private readonly accountKey: string | undefined;
  private loaded: Promise<Loaded> | undefined;
  private checkedAt = 0;

  constructor(bucket: R2Bucket, accountKey: string | undefined) {
    this.bucket = bucket;
    this.accountKey = accountKey;
  }

  async network(): Promise<Loaded> {
    const loading = this.loaded;
    if (!loading) return this.wait((this.loaded = this.load()));
    const current = await this.wait(loading);
    if (Date.now() - this.checkedAt <= RECHECK_MS) return current;
    this.checkedAt = Date.now();
    let newer: Loaded | undefined;
    try {
      const head = await this.bucket.head(TIMETABLE_KEY);
      if (!head || head.etag === current.etag) return current;
      newer = await this.loadPacked(head.etag);
    } catch (e) {
      console.error(`Couldn't check R2 for a newer timetable: ${e instanceof Error ? e.message : String(e)}`);
      return current;
    }
    // A refresh in this isolate may have replaced the timetable meanwhile.
    if (this.loaded === loading) {
      this.loaded = newer
        ? Promise.resolve(newer)
        : this.load().catch((e) => {
            console.error(`Couldn't load the newer timetable: ${e instanceof Error ? e.message : String(e)}`);
            return current;
          });
    }
    return this.wait((this.loaded ??= this.load()));
  }

  /** The routing state for one service date, kept for the two most recent dates. */
  async day(date: IsoDate): Promise<ServiceDay> {
    return cachedDay(await this.network(), date, 2);
  }

  /**
   * Download the timetable from DataMall, parse it to check it, and store it
   * in R2. A download or parse that fails leaves R2's zip as it was. This
   * isolate keeps the parsed result, so the check isn't wasted, and requests
   * that arrive meanwhile wait for it rather than parse the old zip again; if
   * it fails they get R2's.
   */
  async refresh(): Promise<{ feed: Feed; etag: string }> {
    const zip = await this.download();
    // Two parsed feeds at once crowd a Worker's 128 MB, so let the old one go
    // before parsing. Nothing can run between these lines.
    this.loaded = undefined;
    const storing = this.store(zip);
    const serving = (this.loaded = storing.catch(() => this.load()));
    try {
      const stored = await storing;
      this.checkedAt = Date.now();
      return stored;
    } catch (e) {
      await this.wait(serving).catch(() => {});
      throw e;
    }
  }

  /**
   * Requests waiting on a load share it, failure included; the next request
   * after a failure starts again. A load can also fail for one waiter alone:
   * the runtime abandons it when the request that started it ends.
   */
  private async wait(p: Promise<Loaded>): Promise<Loaded> {
    try {
      return await p;
    } catch (e) {
      if (this.loaded === p) this.loaded = undefined;
      throw e;
    }
  }

  private async download(): Promise<Uint8Array> {
    if (!this.accountKey) throw new Error("no LTA_ACCOUNT_KEY secret on this Worker");
    return downloadTrainSchedule(this.accountKey);
  }

  /** Parse a downloaded zip, which also checks it, then store it and its parsed feed in R2. */
  private async store(zip: Uint8Array): Promise<Loaded> {
    const feed = await parseFeedZip(zip);
    const stored = await this.bucket.put(TIMETABLE_KEY, zip, {
      customMetadata: { feedVersion: feed.feedVersion ?? "", feedEndDate: feed.feedEndDate ?? "" },
    });
    await this.storePacked(feed, stored.etag);
    return ready(feed, stored.etag);
  }

  /**
   * Best effort: the zip is already stored, and without the parsed feed the
   * next isolate parses the zip and tries this again.
   */
  private async storePacked(feed: Feed, zipEtag: string): Promise<void> {
    try {
      await this.bucket.put(PACKED_KEY, packFeed(feed, zipEtag));
    } catch (e) {
      console.error(`Couldn't store the parsed timetable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The parsed feed of the zip with this etag, or undefined when R2 has none for it. */
  private async loadPacked(zipEtag: string): Promise<Loaded | undefined> {
    const started = Date.now();
    const packed = await this.bucket.get(PACKED_KEY);
    if (!packed) return undefined;
    const bytes = new Uint8Array(await packed.arrayBuffer());
    const unpacked = unpackFeed(bytes);
    if (unpacked?.source !== zipEtag) return undefined;
    console.log(`Loaded the parsed timetable from R2: ${bytes.length} bytes in ${Date.now() - started} ms.`);
    return ready(unpacked.feed, zipEtag);
  }

  private async load(): Promise<Loaded> {
    this.checkedAt = Date.now();
    const zip = await this.bucket.head(TIMETABLE_KEY);
    if (!zip) {
      console.log("No timetable in R2; downloading it.");
      return this.store(await this.download());
    }
    const parsed = await this.loadPacked(zip.etag);
    if (parsed) return parsed;
    console.log("No parsed timetable for the zip in R2; parsing the zip.");
    const object = await this.bucket.get(TIMETABLE_KEY);
    if (!object) return this.store(await this.download());
    const feed = await parseFeedZip(new Uint8Array(await object.arrayBuffer()));
    // Parsing takes long enough for the cron to have stored a newer zip and
    // its parsed feed; this one must not replace that.
    const now = await this.bucket.head(TIMETABLE_KEY).catch(() => null);
    if (now?.etag === object.etag) await this.storePacked(feed, object.etag);
    return ready(feed, object.etag);
  }
}

function ready(feed: Feed, etag: string): Loaded {
  return { feed, net: buildNetwork(feed), etag, days: new Map() };
}
