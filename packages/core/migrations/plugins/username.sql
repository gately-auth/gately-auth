-- gately-auth username plugin: optional unique usernames on ga_users.
-- SQLite can't add a UNIQUE column with ALTER TABLE, so uniqueness is a
-- unique index (NULLs are allowed more than once, for users without one).

ALTER TABLE ga_users ADD COLUMN username TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS ga_users_username ON ga_users (username);
