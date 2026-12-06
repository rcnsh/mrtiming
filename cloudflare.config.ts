// The Worker (remote MCP at /mcp). Deploy with scripts/deploy, which supplies
// the hostname: it stays out of the repo so each self-hoster sets their own.
import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

const domain = process.env.MRTIMING_DOMAIN ?? "";

export default defineConfig({
  worker: {
    name: "mrtiming",
    compatibilityDate: "2026-12-01",
    entrypoint,
    ...(domain ? { domains: [domain] } : {}),
    workersDev: false,
    previewUrls: false,
    // 03:00 in Singapore, after the last trains.
    triggers: [triggers.scheduled({ schedule: "0 19 * * *" })],
    env: {
      TIMETABLE: bindings.r2({ name: "mrtiming" }),
      LTA_ACCOUNT_KEY: bindings.secret(),
    },
    observability: { enabled: true },
  },
});
