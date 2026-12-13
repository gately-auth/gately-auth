import { defineConfig } from "vitest/config";

// Each package with tests has its own vitest.config.ts; core's runs inside
// the Workers runtime via @cloudflare/vitest-pool-workers.
export default defineConfig({
  test: {
    projects: ["packages/core"],
  },
});
