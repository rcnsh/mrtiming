// Builds the npm package: bundled JavaScript in dist/ (Node won't strip types
// inside node_modules) and type declarations in dist/types/ for the library.
// Dependencies are bundled in, so `npx mrtiming` downloads one small package.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Metafile } from "esbuild";

rmSync("dist", { recursive: true, force: true });

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
} as const;

const { metafile } = await build({ ...common, entryPoints: { cli: "src/cli.ts" }, outdir: "dist", metafile: true });
writeFileSync("dist/THIRD_PARTY_NOTICES.txt", notices(metafile));
await build({ ...common, entryPoints: { index: "src/index.ts" }, outdir: "dist" });

execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], { stdio: "inherit" });
// tsc keeps the sources' .ts import specifiers in declarations; published files are .d.ts beside .js names.
const fix = (dir: string) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) fix(path);
    else if (path.endsWith(".d.ts")) writeFileSync(path, readFileSync(path, "utf8").replace(/((?:from\s+|import\()["']\.{1,2}\/[^"']+)\.ts(["'])/g, "$1.js$2"));
  }
};
fix("dist/types");

/** The licence of every package bundled in: they all ask for it to travel with the code. */
function notices(meta: Metafile): string {
  const bundled = Object.values(meta.outputs).flatMap((o) => Object.entries(o.inputs).filter(([, i]) => i.bytesInOutput > 0).map(([path]) => path));
  const packages = new Set(bundled.flatMap((path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path) ?? []));
  return [...packages]
    .map((dir) => {
      const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string };
      const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
      if (!file) throw new Error(`${name} is bundled but has no licence file`);
      return `${name} ${version}\n\n${readFileSync(join(dir, file), "utf8").trim()}\n`;
    })
    .sort()
    .join(`\n${"-".repeat(72)}\n\n`);
}
