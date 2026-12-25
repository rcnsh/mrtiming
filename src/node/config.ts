import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Per-user settings saved by `mrtiming setup`, so the CLI and the MCP server
 * find the DataMall key without an environment variable. The file holds a
 * secret, so it's written readable by its owner only.
 */
export function configPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mrtiming", "config.json");
}

/** Whatever JSON the file holds: a person can have edited it. */
async function readConfig(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(configPath(), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    // A JSON parse error quotes part of the file, which holds the key.
    if (e instanceof SyntaxError) throw new Error(`${configPath()} isn't valid JSON; fix it or run \`mrtiming setup\` again`);
    throw new Error(`can't read ${configPath()}: ${(e as Error).message}`);
  }
}

export type KeySource = "env" | "config";

/** The DataMall key from `LTA_ACCOUNT_KEY`, else from the config file. */
export async function resolveAccountKey(): Promise<{ key: string; source: KeySource } | undefined> {
  const env = process.env.LTA_ACCOUNT_KEY?.trim();
  if (env) return { key: env, source: "env" };
  const saved = ((await readConfig()) as { accountKey?: unknown } | null)?.accountKey;
  const key = typeof saved === "string" ? saved.trim() : "";
  return key ? { key, source: "config" } : undefined;
}

export async function saveAccountKey(key: string): Promise<string> {
  const path = configPath();
  const dir = join(path, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify({ accountKey: key }, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, path);
  return path;
}
