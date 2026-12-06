import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "../calendar.ts";
import { downloadTrainSchedule } from "../gtfs/datamall.ts";
import { parseCsv } from "../gtfs/csv.ts";
import { parseFeedZip, type Feed } from "../gtfs/feed.ts";
import { strFromU8, unzipSync } from "fflate";
import { ServiceDay } from "../journey.ts";
import { buildNetwork, type Network } from "../network.ts";
import type { WalkModel } from "../walks.ts";

export interface FeedStoreOptions {
  /** Where the timetable zip lives. */
  dataDir?: string;
  /** DataMall key; without it the store only reads an existing zip. */
  accountKey?: string | undefined;
  /** Re-download when the zip is older than this. Default one day. */
  maxAgeMs?: number;
  walkModel?: WalkModel;
  /** Progress messages. Defaults to stderr, which is safe beside a stdio MCP. */
  log?: (msg: string) => void;
}

export function defaultDataDir(): string {
  return process.env.MRTIMING_DATA || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "mrtiming");
}

const RETRY_MS = 3600_000;

/**
 * Loads LTA's train timetable from a local zip, downloading it when missing
 * or older than `maxAgeMs`, and keeps the parsed network and recent service
 * days in memory for a long-running process such as the MCP server. A failed
 * refresh keeps serving the zip it has.
 */
export class FeedStore {
  readonly dataDir: string;
  readonly zipPath: string;
  private readonly accountKey: string | undefined;
  private readonly maxAgeMs: number;
  private readonly walkModel: WalkModel | undefined;
  private readonly log: (msg: string) => void;
  private loaded: Promise<{ feed: Feed; net: Network; mtimeMs: number }> | undefined;
  private lastRefreshTry = 0;
  private days = new Map<IsoDate, ServiceDay>();

  constructor(opts: FeedStoreOptions = {}) {
    this.dataDir = opts.dataDir ?? defaultDataDir();
    this.zipPath = join(this.dataDir, "gtfs-train.zip");
    this.accountKey = opts.accountKey;
    this.maxAgeMs = opts.maxAgeMs ?? 86_400_000;
    this.walkModel = opts.walkModel;
    this.log = opts.log ?? ((m) => console.error(m));
  }

  /**
   * What's cached on disk, without parsing the whole feed: when it was
   * downloaded and the last day it has data for. Undefined when there's no zip.
   */
  async info(): Promise<{ mtimeMs: number; feedEndDate: string | undefined; unreadable?: true } | undefined> {
    let mtimeMs: number;
    let zip: Uint8Array;
    try {
      mtimeMs = (await stat(this.zipPath)).mtimeMs;
      zip = await readFile(this.zipPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    let text: Uint8Array | undefined;
    try {
      text = Object.values(unzipSync(zip, { filter: (f) => f.name.endsWith("feed_info.txt") }))[0];
    } catch {
      return { mtimeMs, feedEndDate: undefined, unreadable: true };
    }
    const feedEndDate = text ? parseCsv(strFromU8(text))[0]?.feed_end_date || undefined : undefined;
    return { mtimeMs, feedEndDate };
  }

  /** Download the timetable now and drop anything cached in memory. */
  async download(): Promise<Uint8Array> {
    const zip = await this.fetchToDisk();
    this.loaded = undefined;
    this.days.clear();
    return zip;
  }

  async network(): Promise<{ feed: Feed; net: Network }> {
    // Callers already waiting on a load share its result, failure included;
    // only the next call after a failure starts a new load.
    const current = this.loaded && (await this.loaded);
    if (current) {
      if (!this.isOld(current.mtimeMs) || !this.accountKey || Date.now() - this.lastRefreshTry < RETRY_MS) return current;
      this.lastRefreshTry = Date.now();
      try {
        this.log("Timetable is over a day old; refreshing it.");
        await this.fetchToDisk();
      } catch (e) {
        this.log(`Refresh failed, keeping the current timetable: ${(e as Error).message}`);
        return current;
      }
      this.loaded = undefined;
      this.days.clear();
    }
    if (!this.loaded) {
      const p = this.load();
      this.loaded = p;
      p.catch(() => {
        if (this.loaded === p) this.loaded = undefined;
      });
    }
    return this.loaded;
  }

  /** The routing state for one service date, kept for the few most recent dates. */
  async day(date: IsoDate): Promise<ServiceDay> {
    const { feed, net } = await this.network();
    let day = this.days.get(date);
    if (!day) {
      day = new ServiceDay(feed, net, date);
      this.days.set(date, day);
      if (this.days.size > 3) this.days.delete(this.days.keys().next().value!);
    }
    return day;
  }

  private async fetchToDisk(): Promise<Uint8Array> {
    if (!this.accountKey) throw new Error("no LTA DataMall key: run `mrtiming setup`, or set LTA_ACCOUNT_KEY");
    const zip = await downloadTrainSchedule(this.accountKey);
    parseFeedZip(zip); // refuse to replace a good zip with a broken one
    await mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.zipPath}.tmp`;
    await writeFile(tmp, zip);
    await rename(tmp, this.zipPath);
    return zip;
  }

  private isOld(mtimeMs: number): boolean {
    return Date.now() - mtimeMs > this.maxAgeMs;
  }

  private async load(): Promise<{ feed: Feed; net: Network; mtimeMs: number }> {
    let zip: Uint8Array | undefined;
    let mtimeMs = Date.now();
    try {
      mtimeMs = (await stat(this.zipPath)).mtimeMs;
      zip = await readFile(this.zipPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (zip && this.isOld(mtimeMs) && this.accountKey) {
      this.lastRefreshTry = Date.now();
      try {
        this.log("Timetable is over a day old; refreshing it.");
        zip = await this.fetchToDisk();
        mtimeMs = Date.now();
      } catch (e) {
        this.log(`Refresh failed, using the timetable from ${new Date(mtimeMs).toISOString()}: ${(e as Error).message}`);
      }
    }
    if (!zip) {
      this.log(`No timetable at ${this.zipPath}; downloading it.`);
      zip = await this.fetchToDisk();
      mtimeMs = Date.now();
    }
    const feed = parseFeedZip(zip);
    return { feed, net: buildNetwork(feed, this.walkModel), mtimeMs };
  }
}

