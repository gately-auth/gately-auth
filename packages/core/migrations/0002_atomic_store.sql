-- ─────────────────────────────────────────────────────────────────────────────
-- Atomic store: one-time tokens, attempt counters and rate limits
--
-- These used to live in KV, which is eventually consistent and can't do an
-- atomic read-and-update. D1 writes all go to one primary, so the single
-- statements gately-auth runs against this table are atomic.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_atomic (
  key         TEXT     NOT NULL PRIMARY KEY,
  value       TEXT,
  count       INTEGER  NOT NULL DEFAULT 0,
  expires_at  INTEGER  NOT NULL               -- unix timestamp (seconds)
);

CREATE INDEX IF NOT EXISTS ga_atomic_expires ON ga_atomic (expires_at);
