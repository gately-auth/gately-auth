import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

// Tests run inside workerd (the Workers runtime) with real D1, KV and
// Durable Object bindings, simulated locally by Miniflare.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: "./src/__tests__/test-worker.ts",
      miniflare: {
        compatibilityDate: "2025-09-01",
        compatibilityFlags: ["nodejs_compat"],
        d1Databases: ["AUTH_DB"],
        kvNamespaces: ["AUTH_KV"],
        durableObjects: {
          AUTH_ATOMIC: { className: "GatelyAtomicStore", useSQLite: true },
        },
        bindings: {
          // Core migrations, then every plugin migration
          TEST_MIGRATIONS: [
            ...(await readD1Migrations(path.join(__dirname, "migrations"))),
            ...(await readD1Migrations(path.join(__dirname, "migrations/plugins"))),
          ],
        },
      },
    })),
  ],
  test: {
    name: "core",
    include: ["src/__tests__/**/*.test.ts"],
    setupFiles: ["./src/__tests__/apply-migrations.ts"],
  },
});
