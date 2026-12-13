// ─────────────────────────────────────────────────────────────────────────────
// Atomic stores — strongly consistent storage for one-time tokens, attempt
// counters and rate limits.
//
// Why not KV: KV is eventually consistent (writes can take ~60s to reach other
// locations) and has no atomic read-modify-write. A "get, then delete" token
// can be redeemed twice, and a "read, add one, write" counter under-counts
// when requests arrive in parallel.
// ─────────────────────────────────────────────────────────────────────────────

import type { AtomicStore, KVStore } from "../types/index.js";

const nowSeconds = () => Math.floor(Date.now() / 1000);

// ── D1 ────────────────────────────────────────────────────────────────────────
// Every write goes to the database's single primary, and each statement below
// is atomic in SQLite. Requires the ga_atomic table (migration 0002).

export function createD1AtomicStore(db: D1Database, table = "ga_atomic"): AtomicStore {
  return {
    async put(key, value, ttl) {
      await db
        .prepare(
          `INSERT INTO ${table} (key, value, count, expires_at) VALUES (?1, ?2, 0, ?3)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value, count = 0, expires_at = excluded.expires_at`
        )
        .bind(key, value, nowSeconds() + ttl)
        .run();
    },

    async get(key) {
      const row = await db
        .prepare(`SELECT value FROM ${table} WHERE key = ?1 AND expires_at > ?2`)
        .bind(key, nowSeconds())
        .first<{ value: string | null }>();
      return row?.value ?? null;
    },

    async take(key) {
      // DELETE … RETURNING reads and removes the row in one statement, so of
      // several concurrent callers only one gets the row back.
      const row = await db
        .prepare(`DELETE FROM ${table} WHERE key = ?1 RETURNING value, expires_at`)
        .bind(key)
        .first<{ value: string | null; expires_at: number }>();
      if (!row || row.expires_at <= nowSeconds()) return null;
      return row.value;
    },

    async increment(key, ttl) {
      const now = nowSeconds();
      // In SQLite, every expression in the SET clause sees the row's old
      // values, so both CASEs test the same (pre-update) expiry.
      const row = await db
        .prepare(
          `INSERT INTO ${table} (key, value, count, expires_at) VALUES (?1, NULL, 1, ?2)
           ON CONFLICT(key) DO UPDATE SET
             count = CASE WHEN ${table}.expires_at <= ?3 THEN 1 ELSE ${table}.count + 1 END,
             expires_at = CASE WHEN ${table}.expires_at <= ?3 THEN excluded.expires_at ELSE ${table}.expires_at END
           RETURNING count, expires_at`
        )
        .bind(key, now + ttl, now)
        .first<{ count: number; expires_at: number }>();
      if (!row) throw new Error("gately-auth: atomic increment returned no row");
      return { count: row.count, expiresAt: row.expires_at };
    },

    async delete(key) {
      await db.prepare(`DELETE FROM ${table} WHERE key = ?1`).bind(key).run();
    },
  };
}

/** Delete expired rows. Call from a scheduled() handler. */
export async function purgeExpiredD1Atomic(db: D1Database, table = "ga_atomic"): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM ${table} WHERE expires_at <= ?1`)
    .bind(nowSeconds())
    .run();
  return result.meta.changes ?? 0;
}

// ── KV fallback (NOT atomic) ──────────────────────────────────────────────────
// Only used when no D1 database or Durable Object is available. It keeps
// existing setups working but has the races described above; gatelyAuth logs
// a warning when it falls back to this.

export function createKVAtomicStoreUnsafe(kv: KVStore): AtomicStore {
  const minTtl = (ttl: number) => Math.max(ttl, 60); // KV's minimum TTL

  return {
    async put(key, value, ttl) {
      await kv.set(key, value, { ttl: minTtl(ttl) });
    },
    async get(key) {
      return kv.get(key);
    },
    async take(key) {
      const value = await kv.get(key);
      if (value !== null) await kv.delete(key);
      return value;
    },
    async increment(key, ttl) {
      const now = nowSeconds();
      const raw = await kv.get(key);
      let state: { count: number; expiresAt: number } | null = null;
      try {
        state = raw ? (JSON.parse(raw) as { count: number; expiresAt: number }) : null;
      } catch {
        state = null;
      }
      const next =
        state && state.expiresAt > now
          ? { count: state.count + 1, expiresAt: state.expiresAt }
          : { count: 1, expiresAt: now + ttl };
      await kv.set(key, JSON.stringify(next), { ttl: minTtl(next.expiresAt - now) });
      return next;
    },
    async delete(key) {
      await kv.delete(key);
    },
  };
}

// ── In-memory (tests and local development) ───────────────────────────────────
// Atomic within a single isolate: each operation completes synchronously
// between awaits.

export function createInMemoryAtomicStore(): AtomicStore {
  const store = new Map<string, { value: string | null; count: number; expiresAt: number }>();

  const live = (key: string) => {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowSeconds()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    async put(key, value, ttl) {
      store.set(key, { value, count: 0, expiresAt: nowSeconds() + ttl });
    },
    async get(key) {
      return live(key)?.value ?? null;
    },
    async take(key) {
      const entry = live(key);
      store.delete(key);
      return entry?.value ?? null;
    },
    async increment(key, ttl) {
      const entry = live(key);
      if (!entry) {
        const created = { value: null, count: 1, expiresAt: nowSeconds() + ttl };
        store.set(key, created);
        return { count: 1, expiresAt: created.expiresAt };
      }
      entry.count += 1;
      return { count: entry.count, expiresAt: entry.expiresAt };
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

// ── Resolution ────────────────────────────────────────────────────────────────

let warnedUnsafe = false;

/**
 * The atomic store to use for a config: `options.atomic` if set, otherwise
 * D1 when `db` came from createD1Adapter, otherwise the unsafe KV fallback
 * (with a one-time warning).
 */
export function resolveAtomicStore(options: {
  atomic?: AtomicStore;
  db: unknown;
  kv: KVStore;
}): AtomicStore {
  if (options.atomic) return options.atomic;

  const d1 = (options.db as { d1?: D1Database } | null)?.d1;
  if (d1) return createD1AtomicStore(d1);

  if (!warnedUnsafe) {
    warnedUnsafe = true;
    console.warn(
      "[gately-auth] No atomic store configured and `db` is not a D1 adapter. " +
        "Falling back to KV, which can't enforce one-time tokens or attempt " +
        "limits under concurrent requests. Pass `atomic` in your config."
    );
  }
  return createKVAtomicStoreUnsafe(options.kv);
}
