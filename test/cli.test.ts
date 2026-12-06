import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { fixtureFiles } from "./fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// Runs the real CLI with an isolated config and cache, never the user's.
async function run(args: string[], opts: { key?: string; withTimetable?: boolean; brokenTimetable?: boolean } = {}) {
  const data = await mkdtemp(join(tmpdir(), "mrtiming-data-"));
  if (opts.brokenTimetable) await writeFile(join(data, "gtfs-train.zip"), "not a zip");
  if (opts.withTimetable) {
    const files = Object.fromEntries(Object.entries(fixtureFiles()).map(([k, v]) => [k, strToU8(v)]));
    await writeFile(join(data, "gtfs-train.zip"), zipSync(files));
  }
  const env: NodeJS.ProcessEnv = { ...process.env, MRTIMING_DATA: data, XDG_CONFIG_HOME: await mkdtemp(join(tmpdir(), "mrtiming-cfg-")) };
  delete env.LTA_ACCOUNT_KEY;
  if (opts.key) env.LTA_ACCOUNT_KEY = opts.key;
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: err.stdout + err.stderr };
  }
}

describe("mrtiming CLI", () => {
  it("prints status and help with no arguments instead of starting a server", async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out).toMatch(/LTA key\s+not set/);
    expect(out).toMatch(/Timetable\s+not downloaded yet/);
    expect(out).toContain("mrtiming setup");
    expect(out).toContain("mrtiming mcp");
  });

  it("reports a found key and a cached timetable", async () => {
    const { out } = await run([], { key: "k", withTimetable: true });
    expect(out).toMatch(/LTA key\s+found \(LTA_ACCOUNT_KEY\)/);
    expect(out).toMatch(/Timetable\s+data to 2026-12-31, downloaded just now/);
  });

  it("still prints status and help when the cached timetable is damaged", async () => {
    const { code, out } = await run([], { brokenTimetable: true });
    expect(code).toBe(0);
    expect(out).toMatch(/Timetable\s+unreadable; run `mrtiming fetch`/);
    expect(out).toContain("mrtiming time");
  });

  it("answers time from a cached timetable", async () => {
    const { code, out } = await run(["time", "xen", "zed", "--at", "08:00", "--date", "2026-12-07"], { withTimetable: true });
    expect(code).toBe(0);
    expect(out).toMatch(/^Xen → Zed +Mon 7 Dec · 08:00\n\n\d+ min/);
  });

  it("answers arrive-by and rejects mixed options", async () => {
    const by = await run(["time", "xen", "zed", "--by", "08:30", "--date", "2026-12-07"], { withTimetable: true });
    expect(by.code).toBe(0);
    expect(by.out).toMatch(/^Xen → Zed +Mon 7 Dec · by 08:30\n\nLeave by \d\d:\d\d  to be there by 08:30 nine times in ten/);
    const both = await run(["time", "xen", "zed", "--by", "08:30", "--at", "08:00", "--date", "2026-12-07"], { withTimetable: true });
    expect(both.code).not.toBe(0);
    expect(both.out).toContain("give --at or --by, not both");
    const early = await run(["time", "xen", "zed", "--early", "5", "--date", "2026-12-07"], { withTimetable: true });
    expect(early.out).toContain("--early only goes with --by");
  });

  it("refuses setup without a terminal and explains a missing key", async () => {
    expect((await run(["setup"])).code).toBe(1);
    const missing = await run(["time", "a", "b"]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("run `mrtiming setup`, or set LTA_ACCOUNT_KEY");
  });

  it("rejects unknown commands with usage", async () => {
    const { code, out } = await run(["nope"]);
    expect(code).toBe(1);
    expect(out).toContain("unknown command: nope");
  });
});
