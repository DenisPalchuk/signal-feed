import type { Feed } from "../entities/feed";
import type { DaoDependencies } from "./dao.types";

type FeedRow = {
  category: string | null;
  created_at: string;
  enabled: number;
  error_count: number;
  etag: string | null;
  id: string;
  language: string | null;
  last_error_code: string | null;
  last_modified: string | null;
  last_polled_at: string | null;
  last_success_at: string | null;
  name: string;
  rss_url: string;
  site_url: string | null;
  source_weight: number;
  updated_at: string;
};

export type FeedPollSuccess = {
  kind: "success";
  feedId: string;
  polledAt: string;
  etag: string | null;
  lastModified: string | null;
};

export type FeedPollFailure = {
  kind: "failure";
  feedId: string;
  polledAt: string;
  errorCode: string;
};

export type FeedPollOutcome = FeedPollSuccess | FeedPollFailure;

export type FeedListQuery = {
  afterId: string | null;
  enabled: boolean | null;
  limit: number;
};

function mapFeed(row: FeedRow): Feed {
  return {
    id: row.id,
    name: row.name,
    rssUrl: row.rss_url,
    siteUrl: row.site_url,
    category: row.category,
    language: row.language,
    sourceWeight: row.source_weight,
    enabled: row.enabled === 1,
    etag: row.etag,
    lastModified: row.last_modified,
    lastPolledAt: row.last_polled_at,
    lastSuccessAt: row.last_success_at,
    errorCount: row.error_count,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assertUniqueFeedOutcomes(outcomes: readonly FeedPollOutcome[]): void {
  const feedIds = new Set<string>();
  for (const outcome of outcomes) {
    if (feedIds.has(outcome.feedId)) {
      throw new TypeError(`Feed outcome appears more than once: ${outcome.feedId}`);
    }
    feedIds.add(outcome.feedId);
  }
}

export class FeedsDao {
  readonly #db: D1Database;

  constructor({ db }: DaoDependencies) {
    this.#db = db;
  }

  async create(feed: Feed): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO feeds (
          id, name, rss_url, site_url, category, language, source_weight, enabled,
          etag, last_modified, last_polled_at, last_success_at, error_count,
          last_error_code, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        feed.id,
        feed.name,
        feed.rssUrl,
        feed.siteUrl,
        feed.category,
        feed.language,
        feed.sourceWeight,
        feed.enabled ? 1 : 0,
        feed.etag,
        feed.lastModified,
        feed.lastPolledAt,
        feed.lastSuccessAt,
        feed.errorCount,
        feed.lastErrorCode,
        feed.createdAt,
        feed.updatedAt,
      )
      .run();
  }

  async createIfAbsent(feed: Feed): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `INSERT INTO feeds (
          id, name, rss_url, site_url, category, language, source_weight, enabled,
          etag, last_modified, last_polled_at, last_success_at, error_count,
          last_error_code, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(rss_url) DO NOTHING`,
      )
      .bind(
        feed.id,
        feed.name,
        feed.rssUrl,
        feed.siteUrl,
        feed.category,
        feed.language,
        feed.sourceWeight,
        feed.enabled ? 1 : 0,
        feed.etag,
        feed.lastModified,
        feed.lastPolledAt,
        feed.lastSuccessAt,
        feed.errorCount,
        feed.lastErrorCode,
        feed.createdAt,
        feed.updatedAt,
      )
      .run();
    return result.meta.changes === 1;
  }

  async findById(id: string): Promise<Feed | null> {
    const row = await this.#db.prepare("SELECT * FROM feeds WHERE id = ?").bind(id).first<FeedRow>();
    return row === null ? null : mapFeed(row);
  }

  async listEnabled(limit: number): Promise<Feed[]> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("Feed list limit must be a positive integer");
    }

    const result = await this.#db
      .prepare(
        `SELECT * FROM feeds
         WHERE enabled = 1
         ORDER BY last_polled_at IS NOT NULL, last_polled_at, created_at, id
         LIMIT ?`,
      )
      .bind(limit)
      .all<FeedRow>();
    return result.results.map(mapFeed);
  }

  async list(query: FeedListQuery): Promise<Feed[]> {
    if (!Number.isInteger(query.limit) || query.limit < 1) {
      throw new RangeError("Feed list limit must be a positive integer");
    }

    const result = await this.#db
      .prepare(
        `SELECT * FROM feeds
         WHERE (? IS NULL OR enabled = ?)
           AND (? IS NULL OR id > ?)
         ORDER BY id
         LIMIT ?`,
      )
      .bind(
        query.enabled === null ? null : query.enabled ? 1 : 0,
        query.enabled ? 1 : 0,
        query.afterId,
        query.afterId,
        query.limit,
      )
      .all<FeedRow>();
    return result.results.map(mapFeed);
  }

  async update(feed: Feed): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `UPDATE feeds SET
          name = ?, site_url = ?, category = ?, language = ?, source_weight = ?,
          enabled = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        feed.name,
        feed.siteUrl,
        feed.category,
        feed.language,
        feed.sourceWeight,
        feed.enabled ? 1 : 0,
        feed.updatedAt,
        feed.id,
      )
      .run();
    return result.meta.changes === 1;
  }

  async bulkUpdatePollOutcomes(outcomes: readonly FeedPollOutcome[]): Promise<number> {
    if (outcomes.length === 0) {
      return 0;
    }
    assertUniqueFeedOutcomes(outcomes);

    const result = await this.#db
      .prepare(
        `WITH outcomes AS (
          SELECT
            CAST(json_extract(value, '$.feedId') AS TEXT) AS feed_id,
            CAST(json_extract(value, '$.kind') AS TEXT) AS kind,
            CAST(json_extract(value, '$.polledAt') AS TEXT) AS polled_at,
            json_extract(value, '$.etag') AS etag,
            json_extract(value, '$.lastModified') AS last_modified,
            json_extract(value, '$.errorCode') AS error_code
          FROM json_each(?)
        )
        UPDATE feeds AS feed
        SET
          last_polled_at = outcome.polled_at,
          last_success_at = CASE
            WHEN outcome.kind = 'success' THEN outcome.polled_at
            ELSE feed.last_success_at
          END,
          error_count = CASE
            WHEN outcome.kind = 'success' THEN 0
            ELSE feed.error_count + 1
          END,
          last_error_code = CASE
            WHEN outcome.kind = 'success' THEN NULL
            ELSE outcome.error_code
          END,
          etag = CASE WHEN outcome.kind = 'success' THEN outcome.etag ELSE feed.etag END,
          last_modified = CASE
            WHEN outcome.kind = 'success' THEN outcome.last_modified
            ELSE feed.last_modified
          END,
          updated_at = outcome.polled_at
        FROM outcomes AS outcome
        WHERE feed.id = outcome.feed_id`,
      )
      .bind(JSON.stringify(outcomes))
      .run();

    return result.meta.changes;
  }
}
