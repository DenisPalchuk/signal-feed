export const INITIAL_SCHEMA_MIGRATION = "0001_initial.sql";

export const INITIAL_SCHEMA_TABLES = [
  "articles",
  "feeds",
  "pipeline_locks",
  "pipeline_runs",
] as const;

export const INITIAL_SCHEMA_INDEXES = [
  "articles_feed_published_idx",
  "articles_status_first_seen_idx",
  "articles_url_hash_idx",
  "feeds_due_idx",
  "feeds_rss_url_unique",
  "pipeline_runs_started_idx",
] as const;
