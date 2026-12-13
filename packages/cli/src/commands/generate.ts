// ─────────────────────────────────────────────────────────────────────────────
// gately-auth generate — generate D1 migration SQL
// ─────────────────────────────────────────────────────────────────────────────

import { writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";

interface GenerateOptions {
  config?: string;
  output?: string;
  /** Comma-separated plugin names, e.g. "admin,username" */
  plugins?: string;
}

/** Plugins that ship a migration, with a fixed file number so re-running
 *  generate recognises files it already wrote. */
const PLUGIN_MIGRATIONS: Record<string, string> = {
  admin: "1001",
  username: "1002",
};

interface Migration {
  /** File name written to the user's migrations folder */
  file: string;
  sql: string;
}

export async function generate(opts: GenerateOptions): Promise<void> {
  const outputDir = resolve(process.cwd(), opts.output ?? "./migrations");
  mkdirSync(outputDir, { recursive: true });

  const migrations = [...getCoreMigrations(), ...getPluginMigrations(opts.plugins)];

  for (const { file, sql } of migrations) {
    const target = join(outputDir, file);
    if (!existsSync(target)) {
      writeFileSync(target, sql);
      console.log(chalk.green("✓") + " Created " + chalk.cyan(file));
    } else {
      console.log(chalk.dim("  Skipped (already exists): " + file));
    }
  }

  console.log(
    "\n" + chalk.green("✓") + " Migration files written to " + chalk.cyan(outputDir) +
    "\n\nRun " + chalk.cyan("gately-auth migrate --local") + " to apply.\n"
  );
}

/** "0001_initial_schema.sql" → "0001_gately_auth_initial.sql" (name kept for existing projects) */
function targetName(source: string): string {
  const match = /^(\d+)_(.+)\.sql$/.exec(source);
  if (!match) return source;
  const rest = match[2] === "initial_schema" ? "initial" : match[2];
  return `${match[1]}_gately_auth_${rest}.sql`;
}

function getPluginMigrations(list: string | undefined): Migration[] {
  const names = (list ?? "").split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
  if (names.length === 0) return [];

  const dir = findMigrationsDir();
  return names.map((name) => {
    const number = PLUGIN_MIGRATIONS[name];
    if (!number) {
      throw new Error(
        `No migration for plugin "${name}". Plugins with migrations: ${Object.keys(PLUGIN_MIGRATIONS).join(", ")}`
      );
    }
    const source = dir ? join(dir, "plugins", `${name}.sql`) : null;
    if (!source || !existsSync(source)) {
      throw new Error(`Couldn't find the ${name} plugin migration. Is @gately/auth-core installed?`);
    }
    return { file: `${number}_gately_auth_plugin_${name}.sql`, sql: readFileSync(source, "utf-8") };
  });
}

function findMigrationsDir(): string | null {
  const candidates = [
    // Monorepo: packages/cli/dist/commands → packages/core/migrations
    fileURLToPath(new URL("../../../core/migrations", import.meta.url)),
    resolve(process.cwd(), "node_modules/@gately/auth-core/migrations"),
  ];
  return candidates.find((dir) => existsSync(dir)) ?? null;
}

function getCoreMigrations(): Migration[] {
  const candidates = [
    // Monorepo: packages/cli/dist/commands → packages/core/migrations
    fileURLToPath(new URL("../../../core/migrations", import.meta.url)),
    resolve(process.cwd(), "node_modules/@gately/auth-core/migrations"),
  ];

  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    if (files.length === 0) continue;
    return files.map((f) => ({ file: targetName(f), sql: readFileSync(join(dir, f), "utf-8") }));
  }

  return [
    { file: "0001_gately_auth_initial.sql", sql: getCoreSchema() },
    { file: "0002_gately_auth_atomic_store.sql", sql: ATOMIC_STORE_SCHEMA },
  ];
}

const ATOMIC_STORE_SCHEMA = `-- gately-auth atomic store (generated)
-- One-time tokens, attempt counters and rate limits

CREATE TABLE IF NOT EXISTS ga_atomic (
  key         TEXT     NOT NULL PRIMARY KEY,
  value       TEXT,
  count       INTEGER  NOT NULL DEFAULT 0,
  expires_at  INTEGER  NOT NULL
);
CREATE INDEX IF NOT EXISTS ga_atomic_expires ON ga_atomic (expires_at);
`;

function getCoreSchema(): string {
  // Fallback when the package migrations folder can't be found
  return `-- gately-auth core schema (generated)
-- Run: gately-auth migrate --local

CREATE TABLE IF NOT EXISTS ga_users (
  id              TEXT     NOT NULL PRIMARY KEY,
  email           TEXT     NOT NULL UNIQUE COLLATE NOCASE,
  name            TEXT,
  image           TEXT,
  email_verified  INTEGER  NOT NULL DEFAULT 0,
  created_at      INTEGER  NOT NULL,
  updated_at      INTEGER  NOT NULL
);
CREATE INDEX IF NOT EXISTS ga_users_email ON ga_users (email);

CREATE TABLE IF NOT EXISTS ga_sessions (
  id           TEXT    NOT NULL PRIMARY KEY,
  user_id      TEXT    NOT NULL REFERENCES ga_users(id) ON DELETE CASCADE,
  token        TEXT    NOT NULL UNIQUE,
  expires_at   INTEGER NOT NULL,
  ip_address   TEXT,
  user_agent   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ga_sessions_token   ON ga_sessions (token);
CREATE INDEX IF NOT EXISTS ga_sessions_user_id ON ga_sessions (user_id);
CREATE INDEX IF NOT EXISTS ga_sessions_expires ON ga_sessions (expires_at);

CREATE TABLE IF NOT EXISTS ga_accounts (
  id                      TEXT    NOT NULL PRIMARY KEY,
  user_id                 TEXT    NOT NULL REFERENCES ga_users(id) ON DELETE CASCADE,
  provider_id             TEXT    NOT NULL,
  account_id              TEXT    NOT NULL,
  password                TEXT,
  access_token            TEXT,
  refresh_token           TEXT,
  access_token_expires_at INTEGER,
  id_token                TEXT,
  scope                   TEXT,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  UNIQUE (provider_id, account_id)
);
CREATE INDEX IF NOT EXISTS ga_accounts_user_id  ON ga_accounts (user_id);
CREATE INDEX IF NOT EXISTS ga_accounts_provider ON ga_accounts (provider_id, account_id);

CREATE TABLE IF NOT EXISTS ga_verifications (
  id          TEXT    NOT NULL PRIMARY KEY,
  identifier  TEXT    NOT NULL,
  value       TEXT    NOT NULL,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ga_verifications_identifier ON ga_verifications (identifier);
CREATE INDEX IF NOT EXISTS ga_verifications_expires    ON ga_verifications (expires_at);
`;
}
