// Tests run in Node. Without this file Vitest would load vite.config.ts, whose
// Cloudflare plugin is only for building and running the Worker.
import { defineConfig } from "vitest/config";

export default defineConfig({});
