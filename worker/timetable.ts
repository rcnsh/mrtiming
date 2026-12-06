import type { IsoDate } from "../src/calendar.ts";
import { downloadTrainSchedule } from "../src/gtfs/datamall.ts";
import { parseFeedZip, type Feed } from "../src/gtfs/feed.ts";
import { ServiceDay } from "../src/journey.ts";
import type { TimetableSource } from "../src/mcp.ts";
import { buildNetwork, type Network } from "../src/network.ts";
import type { R2Bucket } from "./env.ts";

/** The R2 key of LTA's timetable zip, as downloaded and checked. */
export const TIMETABLE_KEY = "gtfs-train.zip";

/** How often a warm isolate asks R2 whether the cron stored a newer zip. */
const RECHECK_MS = 10 * 60_000;

interface Loaded {
  feed: Feed;
  net: Network;
  etag: string;
}

/**
 * The Worker's timetable: the zip the cron keeps in R2, parsed once per
 * isolate (about 0.4 s and 60 MB at peak, 30 MB kept) and rechecked against
 * R2's etag every few minutes so a refresh reaches every isolate. When R2 is
 * empty, as on the first request after a deploy, it downloads the zip itself.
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

  /** Parse a downloaded zip, which also checks it, then store it in R2. */
  private async store(zip: Uint8Array): Promise<Loaded> {
    const feed = parseFeedZip(zip);
    const stored = await this.bucket.put(TIMETABLE_KEY, zip, {
      customMetadata: { feedVersion: feed.feedVersion ?? "", feedEndDate: feed.feedEndDate ?? "" },
    });
    return { feed, net: buildNetwork(feed), etag: stored.etag };
  }

  private forget(): void {
    this.loaded = undefined;
    this.days.clear();
  }

  private async load(): Promise<Loaded> {
    this.checkedAt = Date.now();
    const object = await this.bucket.get(TIMETABLE_KEY);
    if (!object) {
      console.log("No timetable in R2; downloading it.");
      return this.store(await this.download());
    }
    const feed = parseFeedZip(new Uint8Array(await object.arrayBuffer()));
    return { feed, net: buildNetwork(feed), etag: object.etag };
  }
}
