import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { IsoDate } from "../calendar.ts";
import { downloadTrainSchedule } from "../gtfs/datamall.ts";
import { parseCsv } from "../gtfs/csv.ts";
import { parseFeedZip, type Feed } from "../gtfs/feed.ts";
import { packFeed, unpackFeed } from "../gtfs/packed.ts";
import { unzip } from "../gtfs/zip.ts";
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
/** A temporary file this old belongs to a run that died, not one still writing. */
const STALE_TMP_MS = 10 * 60_000;

/**
 * Loads LTA's train timetable from a local zip, downloading it when missing
 * or older than `maxAgeMs`, and keeps the parsed network and recent service
 * days in memory for a long-running process such as the MCP server. A failed
 * refresh keeps serving the zip it has.
 *
 * The zip is parsed once: the parsed feed is saved beside it
 * (`timetable.bin`, see `packFeed`) and later runs load that instead, which
 * is most of what a one-question CLI run used to spend. The saved feed names
 * the zip's size and time, so replacing the zip by hand rebuilds it.
 */
export class FeedStore {
  readonly dataDir: string;
  readonly zipPath: string;
  /** The parsed feed, saved so the zip is parsed once. */
  readonly packedPath: string;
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
    this.packedPath = join(this.dataDir, "timetable.bin");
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
      text = Object.values(await unzip(zip, (name) => name.endsWith("feed_info.txt")))[0];
    } catch {
      return { mtimeMs, feedEndDate: undefined, unreadable: true };
    }
    const feedEndDate = text ? parseCsv(new TextDecoder().decode(text))[0]?.feed_end_date || undefined : undefined;
    return { mtimeMs, feedEndDate };
  }

  /** Download the timetable now and drop anything cached in memory. */
  async download(): Promise<{ zip: Uint8Array; feed: Feed }> {
    const fetched = await this.fetchToDisk();
    this.loaded = undefined;
    this.days.clear();
    return fetched;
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

  /** Download the zip, parse it to check it, and save both it and the parsed feed. */
  private async fetchToDisk(): Promise<{ zip: Uint8Array; feed: Feed; mtimeMs: number }> {
    if (!this.accountKey) throw new Error("no LTA DataMall key: run `mrtiming setup`, or set LTA_ACCOUNT_KEY");
    const zip = await downloadTrainSchedule(this.accountKey);
    const feed = await parseFeedZip(zip); // refuse to replace a good zip with a broken one
    await mkdir(this.dataDir, { recursive: true });
    await replaceFile(this.zipPath, zip);
    const { size, mtimeMs } = await stat(this.zipPath);
    await this.savePacked(feed, zipTag(size, mtimeMs));
    return { zip, feed, mtimeMs };
  }

  private isOld(mtimeMs: number): boolean {
    return Date.now() - mtimeMs > this.maxAgeMs;
  }

  private async load(): Promise<{ feed: Feed; net: Network; mtimeMs: number }> {
    let on: { size: number; mtimeMs: number } | undefined;
    try {
      on = await stat(this.zipPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    let fetched: { feed: Feed; mtimeMs: number } | undefined;
    if (on && this.isOld(on.mtimeMs) && this.accountKey) {
      this.lastRefreshTry = Date.now();
      try {
        this.log("Timetable is over a day old; refreshing it.");
        fetched = await this.fetchToDisk();
      } catch (e) {
        this.log(`Refresh failed, using the timetable from ${new Date(on.mtimeMs).toISOString()}: ${(e as Error).message}`);
      }
    }
    if (!on) {
      this.log(`No timetable at ${this.zipPath}; downloading it.`);
      fetched = await this.fetchToDisk();
    }
    if (fetched) return { feed: fetched.feed, net: buildNetwork(fetched.feed, this.walkModel), mtimeMs: fetched.mtimeMs };

    const tag = zipTag(on!.size, on!.mtimeMs);
    let feed = await this.readPacked(tag);
    if (!feed) {
      feed = await parseFeedZip(await readFile(this.zipPath));
      await this.savePacked(feed, tag);
    }
    return { feed, net: buildNetwork(feed, this.walkModel), mtimeMs: on!.mtimeMs };
  }

  /** The saved parse of the zip `tag` names, or undefined when there's none to trust. */
  private async readPacked(tag: string): Promise<Feed | undefined> {
    try {
      const packed = unpackFeed(await readFile(this.packedPath));
      return packed?.source === tag ? packed.feed : undefined;
    } catch {
      return undefined;
    }
  }

  /** Best effort: without it the next run parses the zip again, as this one did. */
  private async savePacked(feed: Feed, tag: string): Promise<void> {
    try {
      await replaceFile(this.packedPath, packFeed(feed, tag));
    } catch {
      // A cache directory that can't be written is not a reason to fail the answer.
    }
  }
}

/** Identifies a zip on disk without reading it. */
function zipTag(size: number, mtimeMs: number): string {
  return `${size}:${Math.floor(mtimeMs)}`;
}

/**
 * Write through a temporary name, so a reader never sees half a file. The
 * name has the process id in it because two runs can save at once; a run
 * killed mid-write leaves its file behind, so old ones are cleared first.
 */
async function replaceFile(path: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(path);
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.startsWith(`${basename(path)}.`) || !name.endsWith(".tmp")) continue;
    const left = join(dir, name);
    const age = Date.now() - (await stat(left).then((s) => s.mtimeMs, () => Date.now()));
    if (age > STALE_TMP_MS) await rm(left, { force: true });
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, bytes);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
