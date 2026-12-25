import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { IsoDate } from "../calendar.ts";
import { downloadTrainSchedule } from "../gtfs/datamall.ts";
import { parseCsv } from "../gtfs/csv.ts";
import { parseFeedZip, type Feed } from "../gtfs/feed.ts";
import { packFeed, unpackFeed } from "../gtfs/packed.ts";
import { unzip } from "../gtfs/zip.ts";
import { cachedDay, type ServiceDay } from "../journey.ts";
import { buildNetwork, type Network } from "../network.ts";

export interface FeedStoreOptions {
  /** Where the timetable zip lives. */
  dataDir?: string;
  /** DataMall key; without it the store only reads an existing zip. */
  accountKey?: string | undefined;
  /** Progress messages. Defaults to stderr, which is safe beside a stdio MCP. */
  log?: (msg: string) => void;
}

export function defaultDataDir(): string {
  return process.env.MRTIMING_DATA || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "mrtiming");
}

/** Re-download a zip older than this. */
const MAX_AGE_MS = 86_400_000;
/** After a failed refresh, wait this long to try again. */
const RETRY_MS = 3600_000;
/** A temporary file this old belongs to a run that died, not one still writing. */
const STALE_TMP_MS = 10 * 60_000;

interface Loaded {
  feed: Feed;
  net: Network;
  mtimeMs: number;
  /** Service days built from this feed. */
  days: Map<IsoDate, ServiceDay>;
}

/**
 * Loads LTA's train timetable from a local zip, downloading it when missing
 * or over a day old, and keeps the parsed network and recent service
 * days in memory for a long-running process such as the MCP server. A failed
 * refresh keeps serving the zip it has.
 *
 * The zip is parsed once: the parsed feed is saved beside it
 * (`timetable.bin`, see `packFeed`) and later runs load that. It names the
 * zip's size and time, so replacing the zip by hand rebuilds it.
 */
export class FeedStore {
  readonly dataDir: string;
  readonly zipPath: string;
  readonly packedPath: string;
  private readonly accountKey: string | undefined;
  private readonly log: (msg: string) => void;
  private loaded: Promise<Loaded> | undefined;
  private lastRefreshTry = 0;

  constructor(opts: FeedStoreOptions = {}) {
    this.dataDir = opts.dataDir ?? defaultDataDir();
    this.zipPath = join(this.dataDir, "gtfs-train.zip");
    this.packedPath = join(this.dataDir, "timetable.bin");
    this.accountKey = opts.accountKey;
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
    return fetched;
  }

  async network(): Promise<Loaded> {
    // Callers already waiting on a load share its result, failure included;
    // only the next call after a failure starts a new load.
    const current = this.loaded && (await this.loaded);
    if (current) {
      if (!this.isOld(current.mtimeMs) || !this.accountKey || Date.now() - this.lastRefreshTry < RETRY_MS) return current;
      const fetched = await this.refresh(current.mtimeMs);
      if (!fetched) return current;
      this.loaded = Promise.resolve(ready(fetched.feed, fetched.mtimeMs));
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
    return cachedDay(await this.network(), date, 3);
  }

  /** Replace an old zip, or undefined when that fails: the old one still answers. */
  private async refresh(mtimeMs: number): Promise<{ feed: Feed; mtimeMs: number } | undefined> {
    this.lastRefreshTry = Date.now();
    this.log("Timetable is over a day old; refreshing it.");
    try {
      return await this.fetchToDisk();
    } catch (e) {
      this.log(`Refresh failed, using the timetable from ${new Date(mtimeMs).toISOString()}: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** Download the zip, parse it to check it, and save both it and the parsed feed. */
  private async fetchToDisk(): Promise<{ zip: Uint8Array; feed: Feed; mtimeMs: number }> {
    if (!this.accountKey) throw new Error("no LTA DataMall key: run `mrtiming setup`, or set LTA_ACCOUNT_KEY");
    const zip = await downloadTrainSchedule(this.accountKey);
    const feed = await parseFeedZip(zip); // refuse to replace a good zip with a broken one
    await mkdir(this.dataDir, { recursive: true });
    const { size, mtimeMs } = await replaceFile(this.zipPath, zip);
    await this.savePacked(feed, zipTag(size, mtimeMs));
    return { zip, feed, mtimeMs };
  }

  private isOld(mtimeMs: number): boolean {
    return Date.now() - mtimeMs > MAX_AGE_MS;
  }

  private async load(): Promise<Loaded> {
    let on: { size: number; mtimeMs: number } | undefined;
    try {
      on = await stat(this.zipPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    let fetched: { feed: Feed; mtimeMs: number } | undefined;
    if (on && this.isOld(on.mtimeMs) && this.accountKey) fetched = await this.refresh(on.mtimeMs);
    if (!on) {
      this.log(`No timetable at ${this.zipPath}; downloading it.`);
      fetched = await this.fetchToDisk();
    }
    if (fetched) return ready(fetched.feed, fetched.mtimeMs);

    const tag = zipTag(on!.size, on!.mtimeMs);
    let feed = await this.readPacked(tag);
    if (!feed) {
      feed = await parseFeedZip(await readFile(this.zipPath));
      await this.savePacked(feed, tag);
    }
    return ready(feed, on!.mtimeMs);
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

function ready(feed: Feed, mtimeMs: number): Loaded {
  return { feed, net: buildNetwork(feed), mtimeMs, days: new Map() };
}

/** Identifies a zip on disk without reading it. */
function zipTag(size: number, mtimeMs: number): string {
  return `${size}:${Math.floor(mtimeMs)}`;
}

/**
 * Write through a temporary name, so a reader never sees half a file. The
 * name has the process id in it because two runs can save at once; a run
 * killed mid-write leaves its file behind, so old ones are cleared first.
 * Returns the size and time of the file written: read afterwards, they could
 * be those of another run's file.
 */
async function replaceFile(path: string, bytes: Uint8Array): Promise<{ size: number; mtimeMs: number }> {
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
    const written = await stat(tmp);
    await rename(tmp, path);
    return written;
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
