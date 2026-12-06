// Builds the npm package: bundled JavaScript in dist/ (Node won't strip types
// inside node_modules) and type declarations in dist/types/ for the library.
// Dependencies are bundled in, so `npx mrtiming` downloads one small package.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  logLevel: "warning",
} as const;

await build({
  ...common,
  entryPoints: { cli: "src/cli.ts" },
  outdir: "dist",
  // Some bundled dependencies are CommonJS and call require().
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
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
