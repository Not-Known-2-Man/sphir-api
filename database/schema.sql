-- PostgreSQL schema. Run against an existing database:
--   psql "$DATABASE_URL" -f database/schema.sql

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL       PRIMARY KEY,
  email         VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255),
  first_name    VARCHAR(100) NOT NULL DEFAULT '',
  last_name     VARCHAR(100) NOT NULL DEFAULT '',
  token         VARCHAR(255),
  uid           VARCHAR(255),
  client        VARCHAR(255),
  is_guest      BOOLEAN      NOT NULL DEFAULT false,
  username      VARCHAR(30),
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(30);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_idx ON users (lower(username)) WHERE username IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_username_pattern_idx ON users (lower(username) text_pattern_ops);

CREATE TABLE IF NOT EXISTS folders (
  id          SERIAL       PRIMARY KEY,
  user_id     INT          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        VARCHAR(255) NOT NULL,
  description TEXT         NOT NULL,
  privacy     VARCHAR(50)  NOT NULL DEFAULT 'private',
  is_default  BOOLEAN      NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- "Unfiled Cards": every user has exactly one default collection (created at sign-up and by the
-- startup migration). It cannot be deleted or renamed; cards without a collection live in it.
ALTER TABLE folders ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS folders_one_default_per_user ON folders (user_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS businesses (
  id          SERIAL       PRIMARY KEY,
  user_id     INT          NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  folder_id   INT                   REFERENCES folders(id) ON DELETE SET NULL,
  title       VARCHAR(255) NOT NULL,
  description TEXT         NOT NULL,
  website     TEXT         NOT NULL DEFAULT '',
  email       VARCHAR(255) NOT NULL DEFAULT '',
  tags        JSONB        NOT NULL,
  og_image    TEXT         NOT NULL DEFAULT '',
  price       TEXT         NOT NULL DEFAULT '',
  link_key    TEXT         NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Additive upgrades for databases created before og_image and price existed.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS og_image TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS price TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS link_key TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS site TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS published TEXT NOT NULL DEFAULT '';
-- Card privacy: a card is visible to others only when unlocked and in a public collection.
-- Every card, existing ones included, starts locked.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS content_kind TEXT;
-- Temporary clip: a card in no collection that is deleted at this time unless saved to a collection.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS clip_expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS businesses_clip_expires_idx ON businesses (clip_expires_at) WHERE clip_expires_at IS NOT NULL;
-- Public share link: random token per shared card or collection, created on first share.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS share_token TEXT UNIQUE;
ALTER TABLE folders ADD COLUMN IF NOT EXISTS share_token TEXT UNIQUE;
CREATE INDEX IF NOT EXISTS businesses_link_key_idx ON businesses (link_key);

-- Extra collections of a card; the primary one stays in businesses.folder_id.
CREATE TABLE IF NOT EXISTS business_folders (
  business_id INT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  folder_id   INT NOT NULL REFERENCES folders(id)    ON DELETE CASCADE,
  position    INT NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, folder_id)
);

-- Images uploaded from the web (POST /api/v1/images); served publicly by random UUID.
CREATE TABLE IF NOT EXISTS images (
  id         UUID PRIMARY KEY,
  user_id    INT  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime       TEXT NOT NULL,
  data       BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Related links between cards and collections (S3, S4, S6).
CREATE TABLE IF NOT EXISTS related_links (
  id          SERIAL      PRIMARY KEY,
  user_id     INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id     INT         NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  target_kind TEXT        NOT NULL CHECK (target_kind IN ('card', 'collection')),
  target_id   INT         NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (card_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS related_links_target_idx ON related_links (target_kind, target_id);
CREATE INDEX IF NOT EXISTS related_links_user_idx ON related_links (user_id);

-- Follows and pending follow requests (Followers P6a T1).
CREATE TABLE IF NOT EXISTS follows (
  follower_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followed_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'approved')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, followed_id),
  CHECK (follower_id <> followed_id)
);
CREATE INDEX IF NOT EXISTS follows_followed_status_idx ON follows (followed_id, status);

-- Hidden content (S3): set by operator script; visible only to the owner.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE folders    ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;

-- User blocks (S2).
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);
CREATE INDEX IF NOT EXISTS blocks_blocked_idx ON blocks (blocked_id);

-- Content reports (S3). Survives deletion of the reported card or collection via ON DELETE SET NULL.
CREATE TABLE IF NOT EXISTS reports (
  id               SERIAL      PRIMARY KEY,
  reporter_id      INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_user_id INT         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type      VARCHAR(20) NOT NULL CHECK (target_type IN ('profile', 'collection', 'card')),
  collection_id    INT                  REFERENCES folders(id)    ON DELETE SET NULL,
  card_id          INT                  REFERENCES businesses(id) ON DELETE SET NULL,
  reported_title   TEXT        NOT NULL DEFAULT '',
  reason           VARCHAR(30) NOT NULL CHECK (reason IN ('spam', 'harassment', 'sexual', 'violence', 'illegal', 'other')),
  details          TEXT        NOT NULL DEFAULT '',
  status           VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'hidden', 'dismissed')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at        TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS reports_open_profile_uniq
  ON reports (reporter_id, reported_user_id) WHERE status = 'open' AND target_type = 'profile';
CREATE UNIQUE INDEX IF NOT EXISTS reports_open_collection_uniq
  ON reports (reporter_id, collection_id) WHERE status = 'open' AND target_type = 'collection' AND collection_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reports_open_card_uniq
  ON reports (reporter_id, card_id) WHERE status = 'open' AND target_type = 'card' AND card_id IS NOT NULL;
