-- gately-auth admin plugin: lets admins disable (ban) accounts.
-- Disabled accounts can't sign in by any method and their sessions stop working.

ALTER TABLE ga_users ADD COLUMN account_disabled INTEGER NOT NULL DEFAULT 0; -- boolean: 0|1
