import type { IsoDate } from "../src/calendar.ts";
import { downloadTrainSchedule } from "../src/gtfs/datamall.ts";
import { parseFeedZip, type Feed } from "../src/gtfs/feed.ts";
import { packFeed, unpackFeed } from "../src/gtfs/packed.ts";
import { ServiceDay } from "../src/journey.ts";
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
}

/**
 * The Worker's timetable. The cron keeps LTA's zip in R2 with its parsed
 * feed beside it, and an isolate loads the parsed feed: a few milliseconds of
 * CPU, where parsing the zip took 1.5 s, and isolates start often enough on a
 * quiet Worker that most calls paid it. The zip's etag is rechecked every few
 * minutes so a refresh reaches every isolate.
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
  private days = new Map<IsoDate, ServiceDay>();
  private daysFeed: Feed | undefined;

  constructor(bucket: R2Bucket, accountKey: string | undefined) {
    this.bucket = bucket;
    this.accountKey = accountKey;
  }

  async network(): Promise<{ feed: Feed; net: Network }> {
    let current = this.loaded && (await this.loaded);
    if (current && Date.now() - this.checkedAt > RECHECK_MS) {
      this.checkedAt = Date.now();
      const head = await this.bucket.head(TIMETABLE_KEY).catch(() => null);
      if (head && head.etag !== current.etag) {
        this.forget();
        current = undefined;
      }
    }
    if (current) return current;
    return (this.loaded ??= this.share(this.load()));
  }

  /** The routing state for one service date, kept for the two most recent dates. */
  async day(date: IsoDate): Promise<ServiceDay> {
    const { feed, net } = await this.network();
    // A refresh can swap the feed while a request is between these lines;
    // every cached day must come from the feed it's served with.
    if (this.daysFeed !== feed) {
      this.days.clear();
      this.daysFeed = feed;
    }
    let day = this.days.get(date);
    if (!day) {
      day = new ServiceDay(feed, net, date);
      this.days.set(date, day);
      if (this.days.size > 2) this.days.delete(this.days.keys().next().value!);
    }
    return day;
  }

  /**
   * Download the timetable from DataMall, parse it to check it, and store it
   * in R2. A download or parse that fails leaves R2's zip as it was. This
   * isolate keeps the parsed result, so the check isn't wasted, and requests
   * that arrive meanwhile wait for it rather than parse the old zip again.
   */
  async refresh(): Promise<{ feed: Feed; etag: string }> {
    const zip = await this.download();
    // Two parsed feeds at once crowd a Worker's 128 MB, so let the old one go
    // before parsing. Nothing can run between these two lines.
    this.forget();
    const loaded = await (this.loaded = this.share(this.store(zip)));
    this.checkedAt = Date.now();
    return loaded;
  }

  /**
   * Requests waiting on a load share it, failure included; the next request
   * after a failure starts again.
   */
  private share(p: Promise<Loaded>): Promise<Loaded> {
    p.catch(() => {
      if (this.loaded === p) this.loaded = undefined;
    });
    return p;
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
    return { feed, net: buildNetwork(feed), etag: stored.etag };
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

  private forget(): void {
    this.loaded = undefined;
    this.days.clear();
  }

  private async load(): Promise<Loaded> {
    this.checkedAt = Date.now();
    const started = Date.now();
    // The zip's etag says whether the parsed feed is still the zip's.
    const [zip, packed] = await Promise.all([this.bucket.head(TIMETABLE_KEY), this.bucket.get(PACKED_KEY)]);
    if (!zip) {
      console.log("No timetable in R2; downloading it.");
      return this.store(await this.download());
    }
    const bytes = packed && new Uint8Array(await packed.arrayBuffer());
    const unpacked = bytes ? unpackFeed(bytes) : undefined;
    if (unpacked?.source === zip.etag) {
      console.log(`Loaded the parsed timetable from R2: ${bytes!.length} bytes in ${Date.now() - started} ms.`);
      return { feed: unpacked.feed, net: buildNetwork(unpacked.feed), etag: zip.etag };
    }
    console.log("No parsed timetable for the zip in R2; parsing the zip.");
    const object = await this.bucket.get(TIMETABLE_KEY);
    if (!object) return this.store(await this.download());
    const feed = await parseFeedZip(new Uint8Array(await object.arrayBuffer()));
    // Parsing takes long enough for the cron to have stored a newer zip and
    // its parsed feed; this one must not replace that.
    const now = await this.bucket.head(TIMETABLE_KEY).catch(() => null);
    if (now?.etag === object.etag) await this.storePacked(feed, object.etag);
    return { feed, net: buildNetwork(feed), etag: object.etag };
  }
}
