import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configPath, resolveAccountKey, saveAccountKey } from "../src/node/config.ts";

describe("config", () => {
  beforeEach(async () => {
    vi.stubEnv("XDG_CONFIG_HOME", await mkdtemp(join(tmpdir(), "mrtiming-cfg-")));
    vi.stubEnv("LTA_ACCOUNT_KEY", undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("has no key until one is saved or set", async () => {
    expect(await resolveAccountKey()).toBeUndefined();
  });

  it("saves the key readable by its owner only", async () => {
    const path = await saveAccountKey("abc123");
    expect(path).toBe(configPath());
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(path, ".."))).mode & 0o777).toBe(0o700);
    expect(await resolveAccountKey()).toEqual({ key: "abc123", source: "config" });
  });

  it("reports a broken config without quoting it, and setup can replace it", async () => {
    const path = configPath();
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, '{"accountKey": SECRETKEY1234567890}');
    const err = await resolveAccountKey().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("isn't valid JSON");
    expect((err as Error).message).not.toContain("SECRET");
    await saveAccountKey("fixed");
    expect(await resolveAccountKey()).toEqual({ key: "fixed", source: "config" });
  });

  it("treats JSON without a usable key as no key", async () => {
    const path = configPath();
    await mkdir(join(path, ".."), { recursive: true });
    for (const json of ["null", '{"accountKey": 12345}', '{"accountKey": " "}', "[]"]) {
      await writeFile(path, json);
      expect(await resolveAccountKey()).toBeUndefined();
    }
  });

  it("tightens a looser existing config file to owner-only", async () => {
    const path = configPath();
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "{}", { mode: 0o644 });
    await saveAccountKey("k");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("prefers LTA_ACCOUNT_KEY over the saved key", async () => {
    await saveAccountKey("from-file");
    vi.stubEnv("LTA_ACCOUNT_KEY", "from-env");
    expect(await resolveAccountKey()).toEqual({ key: "from-env", source: "env" });
  });
});
