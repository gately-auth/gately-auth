import { applyD1Migrations, env } from "cloudflare:test";

// Runs before each test file; applyD1Migrations skips ones already applied.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
