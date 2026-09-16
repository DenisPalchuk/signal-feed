PRAGMA foreign_keys = ON;

CREATE TABLE feeds (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rss_url TEXT NOT NULL,
  site_url TEXT,
  category TEXT,
  language TEXT,
  source_weight REAL NOT NULL DEFAULT 1.0
    CHECK (source_weight >= 0 AND source_weight <= 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  etag TEXT,
  last_modified TEXT,
  last_polled_at TEXT,
  last_success_at TEXT,
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX feeds_rss_url_unique ON feeds (rss_url);
CREATE INDEX feeds_due_idx ON feeds (enabled, last_polled_at);

CREATE TABLE articles (
  id TEXT PRIMARY KEY,
  article_key TEXT NOT NULL UNIQUE,
  feed_id TEXT NOT NULL REFERENCES feeds (id),
  guid TEXT,
  url TEXT,
  normalized_url TEXT,
  canonical_url TEXT,
  url_hash TEXT,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  rss_description TEXT,
  author TEXT,
  language TEXT,
  published_at TEXT,
  first_seen_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'NEW' CHECK (status = 'NEW'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX articles_feed_published_idx
  ON articles (feed_id, published_at DESC);
CREATE INDEX articles_status_first_seen_idx
  ON articles (status, first_seen_at);
CREATE INDEX articles_url_hash_idx ON articles (url_hash);

CREATE TABLE pipeline_runs (
  id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL CHECK (trigger IN ('CRON', 'MANUAL')),
  status TEXT NOT NULL
    CHECK (status IN ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'SKIPPED')),
  feeds_attempted INTEGER NOT NULL DEFAULT 0 CHECK (feeds_attempted >= 0),
  feeds_succeeded INTEGER NOT NULL DEFAULT 0 CHECK (feeds_succeeded >= 0),
  feeds_failed INTEGER NOT NULL DEFAULT 0 CHECK (feeds_failed >= 0),
  items_received INTEGER NOT NULL DEFAULT 0 CHECK (items_received >= 0),
  items_new INTEGER NOT NULL DEFAULT 0 CHECK (items_new >= 0),
  items_duplicate INTEGER NOT NULL DEFAULT 0 CHECK (items_duplicate >= 0),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error_code TEXT
);

CREATE INDEX pipeline_runs_started_idx ON pipeline_runs (started_at DESC);

CREATE TABLE pipeline_locks (
  name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  CHECK (length(name) > 0),
  CHECK (length(owner_id) > 0)
);
