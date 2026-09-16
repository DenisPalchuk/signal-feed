import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ARTICLE_INSERT_MAX_JSON_BYTES,
  ArticlesDao,
} from "../../src/dao/articles.dao";
import { FeedsDao } from "../../src/dao/feeds.dao";
import { PipelineLockDao } from "../../src/dao/pipeline-lock.dao";
import { PipelineRunsDao } from "../../src/dao/pipeline-runs.dao";
import {
  INITIAL_SCHEMA_INDEXES,
  INITIAL_SCHEMA_TABLES,
} from "../../src/db/migrations";
import type { Article } from "../../src/entities/article";
import type { Feed } from "../../src/entities/feed";
import type { PipelineRun } from "../../src/entities/pipeline-run";

const CREATED_AT = "2026-08-30T18:00:00.000Z";

function makeFeed(id: string, overrides: Partial<Feed> = {}): Feed {
  return {
    id,
    name: `Feed ${id}`,
    rssUrl: `https://example.com/${id}.xml`,
    siteUrl: "https://example.com",
    category: "technology",
    language: "en",
    sourceWeight: 1,
    enabled: true,
    etag: null,
    lastModified: null,
    lastPolledAt: null,
    lastSuccessAt: null,
    errorCount: 0,
    lastErrorCode: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makeArticle(index: number, feedId = "feed-1", overrides: Partial<Article> = {}): Article {
  return {
    id: `article-${index}`,
    articleKey: `key-${index}`,
    feedId,
    guid: `guid-${index}`,
    url: `https://example.com/articles/${index}`,
    normalizedUrl: `https://example.com/articles/${index}`,
    urlHash: `hash-${index}`,
    title: `Article ${index}`,
    normalizedTitle: `article ${index}`,
    rssDescription: null,
    author: null,
    language: "en",
    publishedAt: CREATED_AT,
    firstSeenAt: CREATED_AT,
    status: "NEW",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makeRun(id: string, startedAt = CREATED_AT): PipelineRun {
  return {
    id,
    trigger: "CRON",
    status: "RUNNING",
    feedsAttempted: 0,
    feedsSucceeded: 0,
    feedsFailed: 0,
    itemsReceived: 0,
    itemsNew: 0,
    itemsDuplicate: 0,
    startedAt,
    finishedAt: null,
    errorCode: null,
  };
}

describe("D1 persistence layer", () => {
  const articlesDao = new ArticlesDao({ db: env.DB });
  const feedsDao = new FeedsDao({ db: env.DB });
  const locksDao = new PipelineLockDao({ db: env.DB });
  const runsDao = new PipelineRunsDao({ db: env.DB });

  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM articles"),
      env.DB.prepare("DELETE FROM pipeline_locks"),
      env.DB.prepare("DELETE FROM pipeline_runs"),
      env.DB.prepare("DELETE FROM feeds"),
    ]);
  });

  it("creates the reviewed tables and indexes with checked constraints", async () => {
    const schema = await env.DB.prepare(
      `SELECT type, name FROM sqlite_schema
       WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'`,
    ).all<{ name: string; type: "index" | "table" }>();
    const names = new Set(schema.results.map(({ name }) => name));

    for (const table of INITIAL_SCHEMA_TABLES) {
      expect(names.has(table), `missing table ${table}`).toBe(true);
    }
    for (const index of INITIAL_SCHEMA_INDEXES) {
      expect(names.has(index), `missing index ${index}`).toBe(true);
    }

    await expect(feedsDao.createIfAbsent(makeFeed("bad-weight", { sourceWeight: 1.1 }))).rejects.toThrow(
      /CHECK constraint failed/,
    );
    await expect(
      env.DB.prepare(
        `INSERT INTO pipeline_runs (
          id, trigger, status, feeds_attempted, feeds_succeeded, feeds_failed,
          items_received, items_new, items_duplicate, started_at
        ) VALUES ('bad-run', 'TIMER', 'RUNNING', 0, 0, 0, 0, 0, 0, ?)`,
      )
        .bind(CREATED_AT)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("maps feeds and rejects duplicate registry URLs", async () => {
    const feed = makeFeed("feed-1", { enabled: false, errorCount: 2 });
    await feedsDao.createIfAbsent(feed);

    await expect(feedsDao.createIfAbsent(makeFeed("feed-2", { rssUrl: feed.rssUrl })))
      .resolves.toBe(false);
    expect(await feedsDao.findById(feed.id)).toEqual(feed);
    expect(await feedsDao.listEnabled(10)).toEqual([]);
  });

  it("bounds enabled-feed selection and applies concurrent partial updates without lost fields", async () => {
    await Promise.all([
      feedsDao.createIfAbsent(makeFeed("feed-1")),
      feedsDao.createIfAbsent(makeFeed("feed-2")),
      feedsDao.createIfAbsent(makeFeed("feed-3")),
    ]);

    expect(await feedsDao.listEnabled(2)).toHaveLength(2);
    await Promise.all([
      feedsDao.updateFields("feed-1", { name: "Renamed" }, "2026-08-30T18:01:00.000Z"),
      feedsDao.updateFields("feed-1", { category: "science" }, "2026-08-30T18:01:00.000Z"),
    ]);
    expect(await feedsDao.findById("feed-1")).toMatchObject({
      name: "Renamed",
      category: "science",
    });
  });

  it("bulk-inserts new articles and reports a complete replay as duplicates", async () => {
    await feedsDao.createIfAbsent(makeFeed("feed-1"));
    const articles = Array.from({ length: 25 }, (_, index) => makeArticle(index));

    expect(await articlesDao.insertNew(articles)).toEqual({
      attempted: 25,
      inserted: 25,
      duplicates: 0,
      chunks: 1,
    });
    expect(await articlesDao.insertNew(articles)).toEqual({
      attempted: 25,
      inserted: 0,
      duplicates: 25,
      chunks: 1,
    });

    const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM articles").first<{
      count: number;
    }>();
    expect(row?.count).toBe(25);
  });

  it("ignores duplicate keys inside a batch and under concurrent replay", async () => {
    await feedsDao.createIfAbsent(makeFeed("feed-1"));
    const duplicateInput = [makeArticle(1), makeArticle(2, "feed-1", { articleKey: "key-1" })];
    expect(await articlesDao.insertNew(duplicateInput)).toMatchObject({
      attempted: 2,
      inserted: 1,
      duplicates: 1,
    });

    const replay = Array.from({ length: 10 }, (_, index) => makeArticle(index + 100));
    const results = await Promise.all([
      articlesDao.insertNew(replay),
      articlesDao.insertNew(replay),
    ]);
    expect(results.reduce((total, result) => total + result.inserted, 0)).toBe(10);

    const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM articles").first<{
      count: number;
    }>();
    expect(row?.count).toBe(11);
  });

  it("splits bounded article payloads into predictable chunks", async () => {
    await feedsDao.createIfAbsent(makeFeed("feed-1"));
    const description = "x".repeat(Math.floor(ARTICLE_INSERT_MAX_JSON_BYTES / 2));
    const articles = [0, 1, 2].map((index) => makeArticle(index, "feed-1", {
      rssDescription: description,
    }));

    expect(await articlesDao.insertNew(articles)).toMatchObject({
      attempted: 3,
      inserted: 3,
      duplicates: 0,
      chunks: 3,
    });
  });

  it("reports rows committed before a later article chunk fails", async () => {
    await feedsDao.createIfAbsent(makeFeed("feed-1"));
    const description = "x".repeat(Math.floor(ARTICLE_INSERT_MAX_JSON_BYTES / 2));
    const articles = [
      makeArticle(1, "feed-1", { rssDescription: description }),
      makeArticle(2, "missing-feed", { rssDescription: description }),
    ];

    await expect(articlesDao.insertNew(articles)).rejects.toMatchObject({
      result: { attempted: 1, inserted: 1, duplicates: 0, chunks: 1 },
    });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM articles").first())
      .toMatchObject({ count: 1 });
  });

  it("enforces the article foreign key", async () => {
    await expect(articlesDao.insertNew([makeArticle(1, "missing-feed")])).rejects.toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });

  it("bulk-updates successful and failed feed outcomes", async () => {
    await feedsDao.createIfAbsent(makeFeed("success", {
      errorCount: 3,
      lastErrorCode: "FEED_TIMEOUT",
    }));
    await feedsDao.createIfAbsent(makeFeed("failure", {
      etag: "old-etag",
      lastModified: "old-modified",
      lastSuccessAt: CREATED_AT,
    }));
    const polledAt = "2026-08-30T18:15:00.000Z";

    expect(await feedsDao.bulkUpdatePollOutcomes([
      {
        kind: "success",
        feedId: "success",
        polledAt,
        etag: "new-etag",
        lastModified: null,
      },
      {
        kind: "failure",
        feedId: "failure",
        polledAt,
        errorCode: "FEED_PARSE_ERROR",
      },
    ])).toBe(2);

    expect(await feedsDao.findById("success")).toMatchObject({
      errorCount: 0,
      etag: "new-etag",
      lastErrorCode: null,
      lastModified: null,
      lastPolledAt: polledAt,
      lastSuccessAt: polledAt,
    });
    expect(await feedsDao.findById("failure")).toMatchObject({
      errorCount: 1,
      etag: "old-etag",
      lastErrorCode: "FEED_PARSE_ERROR",
      lastModified: "old-modified",
      lastPolledAt: polledAt,
      lastSuccessAt: CREATED_AT,
    });
  });

  it("acquires, renews, expires, and owner-checks the atomic lease", async () => {
    const now = "2026-08-30T18:00:00.000Z";
    const firstLease = "2026-08-30T18:10:00.000Z";
    const secondLease = "2026-08-30T18:20:00.000Z";

    expect(await locksDao.acquire("rss-polling", "owner-1", now, firstLease)).toBe(true);
    expect(await locksDao.acquire("rss-polling", "owner-2", now, secondLease)).toBe(false);
    expect(await locksDao.acquire("rss-polling", "owner-1", now, secondLease)).toBe(true);
    expect(await locksDao.release("rss-polling", "owner-2")).toBe(false);
    expect(
      await locksDao.acquire(
        "rss-polling",
        "owner-2",
        "2026-08-30T18:20:00.000Z",
        "2026-08-30T18:30:00.000Z",
      ),
    ).toBe(true);
    expect(await locksDao.release("rss-polling", "owner-2")).toBe(true);
  });

  it("allows exactly one owner to win a concurrent lease acquisition", async () => {
    const acquisitions = await Promise.all([
      locksDao.acquire(
        "rss-polling",
        "owner-1",
        "2026-08-30T18:00:00.000Z",
        "2026-08-30T18:10:00.000Z",
      ),
      locksDao.acquire(
        "rss-polling",
        "owner-2",
        "2026-08-30T18:00:00.000Z",
        "2026-08-30T18:10:00.000Z",
      ),
    ]);

    expect(acquisitions.filter(Boolean)).toHaveLength(1);
  });

  it("persists and completes typed pipeline runs once", async () => {
    await runsDao.create(makeRun("older", "2026-08-30T17:00:00.000Z"));
    await runsDao.create(makeRun("current"));
    const completion = {
      status: "PARTIAL" as const,
      feedsAttempted: 2,
      feedsSucceeded: 1,
      feedsFailed: 1,
      itemsReceived: 3,
      itemsNew: 2,
      itemsDuplicate: 1,
      finishedAt: "2026-08-30T18:00:01.000Z",
      errorCode: "FEED_PARSE_ERROR",
    };

    expect(await runsDao.finish("current", completion)).toBe(true);
    expect(await runsDao.finish("current", completion)).toBe(false);
    expect(await runsDao.listRecent(1)).toEqual([
      {
        ...makeRun("current"),
        ...completion,
      },
    ]);
  });
});
