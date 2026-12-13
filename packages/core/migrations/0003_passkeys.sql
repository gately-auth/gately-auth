-- ─────────────────────────────────────────────────────────────────────────────
-- Passkeys (WebAuthn credentials) — used by the passkeys plugin
-- public_key holds the credential's COSE public key, base64url-encoded,
-- prefixed with "cose:".
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_passkeys (
  id             TEXT     NOT NULL PRIMARY KEY,
  user_id        TEXT     NOT NULL REFERENCES ga_users(id) ON DELETE CASCADE,
  credential_id  TEXT     NOT NULL UNIQUE,     -- base64url
  public_key     TEXT     NOT NULL,
  counter        INTEGER  NOT NULL DEFAULT 0,
  device_type    TEXT,                         -- "singleDevice" | "multiDevice"
  backed_up      INTEGER  NOT NULL DEFAULT 0,  -- boolean: 0|1
  transports     TEXT,                         -- JSON array
  created_at     INTEGER  NOT NULL,
  last_used_at   INTEGER
);

CREATE INDEX IF NOT EXISTS ga_passkeys_user_id ON ga_passkeys (user_id);
