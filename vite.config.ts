// Only for `cf dev` and `cf deploy`, which build the Worker through Vite.
// The npm package is built by scripts/build.ts.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
});
