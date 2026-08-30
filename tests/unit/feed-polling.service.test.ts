import { describe, expect, it, vi } from "vitest";
import type { Article } from "../../src/entities/article";
import type { Feed } from "../../src/entities/feed";
import type { PipelineRun } from "../../src/entities/pipeline-run";
import { FeedError, type ParsedFeedItem } from "../../src/sdk/rss/rss.types";
import { ArticleIngestionService } from "../../src/services/article-ingestion.service";
import { ArticleNormalizationService } from "../../src/services/article-normalization.service";
import { FeedPollingService } from "../../src/services/feed-polling.service";
import type { Logger } from "../../src/shared/logger";

const NOW = "2026-08-30T18:00:00.000Z";

const item: ParsedFeedItem = {
  guid: "story-1",
  url: "https://news.example/story?utm_source=secret",
  title: "A story",
  description: "private description",
  author: "Reporter",
  publishedAt: NOW,
};

function makeFeed(id: string): Feed {
  return {
    id,
    name: `Feed ${id}`,
    rssUrl: `https://${id}.example/feed.xml?private=secret`,
    siteUrl: null,
    category: null,
    language: "en",
    sourceWeight: 1,
    enabled: true,
    etag: null,
    lastModified: null,
    lastPolledAt: null,
    lastSuccessAt: null,
    errorCount: 0,
    lastErrorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function logger(): Logger {
  return {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
}

function normalizationService(): ArticleNormalizationService {
  let nextId = 0;
  return new ArticleNormalizationService({
    now: () => new Date(NOW),
    randomUuid: () => `article-${nextId += 1}`,
  });
}

describe("FeedPollingService", () => {
  it("replays a feed without creating a second logical article", async () => {
    const feed = makeFeed("replay");
    const articleKeys = new Set<string>();
    const articlesDao = {
      insertNew: vi.fn(async (articles: readonly Article[]) => {
        let inserted = 0;
        for (const article of articles) {
          if (!articleKeys.has(article.articleKey)) {
            articleKeys.add(article.articleKey);
            inserted += 1;
          }
        }
        return {
          attempted: articles.length,
          inserted,
          duplicates: articles.length - inserted,
          chunks: 1,
        };
      }),
    };
    const articleIngestionService = new ArticleIngestionService({
      articlesDao,
      normalizationService: normalizationService(),
    });
    let runNumber = 0;
    const service = new FeedPollingService({
      articleIngestionService,
      feedsDao: {
        listEnabled: vi.fn(async () => [feed]),
        bulkUpdatePollOutcomes: vi.fn(async () => 1),
      },
      logger: logger(),
      maxFeedsPerRun: 40,
      pipelineLockDao: {
        acquire: vi.fn(async () => true),
        release: vi.fn(async () => true),
      },
      pipelineRunsDao: {
        create: vi.fn(async () => undefined),
        finish: vi.fn(async () => true),
      },
      pollConcurrency: 5,
      pollLeaseSeconds: 600,
      rssClient: {
        fetchAndParse: vi.fn(async () => ({
          kind: "parsed" as const,
          finalUrl: feed.rssUrl,
          etag: '"v1"',
          lastModified: null,
          items: [item],
        })),
      },
      now: () => new Date(NOW),
      randomUuid: () => `run-${runNumber += 1}`,
    });

    await expect(service.run("CRON")).resolves.toMatchObject({
      runId: "run-1",
      status: "SUCCEEDED",
      itemsNew: 1,
      itemsDuplicate: 0,
    });
    await expect(service.run("MANUAL")).resolves.toMatchObject({
      runId: "run-2",
      trigger: "MANUAL",
      status: "SUCCEEDED",
      itemsNew: 0,
      itemsDuplicate: 1,
    });
    expect(articleKeys).toHaveLength(1);
  });

  it("persists an overlapping run as skipped without selecting or fetching feeds", async () => {
    const listEnabled = vi.fn(async () => [makeFeed("unused")]);
    const fetchAndParse = vi.fn();
    const create = vi.fn(async (_run: PipelineRun) => undefined);
    const log = logger();
    const service = new FeedPollingService({
      articleIngestionService: {
        prepare: vi.fn(),
        insertNew: vi.fn(),
      },
      feedsDao: { listEnabled, bulkUpdatePollOutcomes: vi.fn() },
      logger: log,
      maxFeedsPerRun: 40,
      pipelineLockDao: {
        acquire: vi.fn(async () => false),
        release: vi.fn(async () => true),
      },
      pipelineRunsDao: { create, finish: vi.fn() },
      pollConcurrency: 5,
      pollLeaseSeconds: 600,
      rssClient: { fetchAndParse },
      now: () => new Date(NOW),
      randomUuid: () => "overlap-run",
    });

    await expect(service.run("CRON")).resolves.toMatchObject({
      runId: "overlap-run",
      status: "SKIPPED",
      errorCode: "POLL_ALREADY_RUNNING",
      feedsAttempted: 0,
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      status: "SKIPPED",
      finishedAt: NOW,
    }));
    expect(listEnabled).not.toHaveBeenCalled();
    expect(fetchAndParse).not.toHaveBeenCalled();
  });

  it("isolates a failed feed, inserts first and then advances successful metadata", async () => {
    const good = makeFeed("good");
    const bad = makeFeed("bad");
    const operations: string[] = [];
    const log = logger();
    const finish = vi.fn(async () => true);
    const articleIngestionService = new ArticleIngestionService({
      articlesDao: {
        insertNew: vi.fn(async (articles) => {
          operations.push("insert-articles");
          return {
            attempted: articles.length,
            inserted: articles.length,
            duplicates: 0,
            chunks: 1,
          };
        }),
      },
      normalizationService: normalizationService(),
    });
    const bulkUpdatePollOutcomes = vi.fn(async () => {
      operations.push("update-feeds");
      return 2;
    });
    const service = new FeedPollingService({
      articleIngestionService,
      feedsDao: {
        listEnabled: vi.fn(async () => [good, bad]),
        bulkUpdatePollOutcomes,
      },
      logger: log,
      maxFeedsPerRun: 40,
      pipelineLockDao: {
        acquire: vi.fn(async () => true),
        release: vi.fn(async () => true),
      },
      pipelineRunsDao: {
        create: vi.fn(async () => undefined),
        finish,
      },
      pollConcurrency: 2,
      pollLeaseSeconds: 600,
      rssClient: {
        fetchAndParse: vi.fn(async (target) => {
          if (target.rssUrl === bad.rssUrl) {
            throw new FeedError("FEED_HTTP_5XX", "upstream detail must not be logged");
          }
          return {
            kind: "parsed" as const,
            finalUrl: good.rssUrl,
            etag: '"new"',
            lastModified: null,
            items: [item],
          };
        }),
      },
      now: () => new Date(NOW),
      randomUuid: () => "partial-run",
    });

    await expect(service.run("CRON")).resolves.toMatchObject({
      status: "PARTIAL",
      feedsAttempted: 2,
      feedsSucceeded: 1,
      feedsFailed: 1,
      itemsReceived: 1,
      itemsNew: 1,
      errorCode: "FEED_HTTP_5XX",
    });
    expect(operations).toEqual(["insert-articles", "update-feeds"]);
    expect(bulkUpdatePollOutcomes).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ kind: "success", feedId: "good" }),
      expect.objectContaining({ kind: "failure", feedId: "bad", errorCode: "FEED_HTTP_5XX" }),
    ]));
    expect(finish).toHaveBeenCalledWith("partial-run", expect.objectContaining({
      status: "PARTIAL",
      feedsSucceeded: 1,
      feedsFailed: 1,
      itemsNew: 1,
    }));
    expect(log.warn).toHaveBeenCalledWith("rss_feed_failed", expect.objectContaining({
      feedId: "bad",
      hostname: "bad.example",
      errorCode: "FEED_HTTP_5XX",
    }));
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("secret");
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("upstream detail");
  });

  it("does not advance feed metadata when the article insert fails", async () => {
    const feed = makeFeed("database-failure");
    const bulkUpdatePollOutcomes = vi.fn(async () => 1);
    const finish = vi.fn(async () => true);
    const articleIngestionService = new ArticleIngestionService({
      articlesDao: {
        insertNew: vi.fn(async () => {
          throw new Error("D1 unavailable");
        }),
      },
      normalizationService: normalizationService(),
    });
    const service = new FeedPollingService({
      articleIngestionService,
      feedsDao: {
        listEnabled: vi.fn(async () => [feed]),
        bulkUpdatePollOutcomes,
      },
      logger: logger(),
      maxFeedsPerRun: 40,
      pipelineLockDao: {
        acquire: vi.fn(async () => true),
        release: vi.fn(async () => true),
      },
      pipelineRunsDao: {
        create: vi.fn(async () => undefined),
        finish,
      },
      pollConcurrency: 5,
      pollLeaseSeconds: 600,
      rssClient: {
        fetchAndParse: vi.fn(async () => ({
          kind: "parsed" as const,
          finalUrl: feed.rssUrl,
          etag: '"unsafe-to-advance"',
          lastModified: null,
          items: [item],
        })),
      },
      now: () => new Date(NOW),
      randomUuid: () => "database-run",
    });

    await expect(service.run("CRON")).resolves.toMatchObject({
      status: "FAILED",
      feedsSucceeded: 0,
      feedsFailed: 1,
      itemsReceived: 1,
      itemsNew: 0,
      errorCode: "DATABASE_ERROR",
    });
    expect(bulkUpdatePollOutcomes).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith("database-run", expect.objectContaining({
      status: "FAILED",
      errorCode: "DATABASE_ERROR",
    }));
  });

  it("treats 304 as success without preparing or inserting articles", async () => {
    const feed = makeFeed("not-modified");
    const prepare = vi.fn();
    const insertNew = vi.fn();
    const service = new FeedPollingService({
      articleIngestionService: { prepare, insertNew },
      feedsDao: {
        listEnabled: vi.fn(async () => [feed]),
        bulkUpdatePollOutcomes: vi.fn(async () => 1),
      },
      logger: logger(),
      maxFeedsPerRun: 40,
      pipelineLockDao: {
        acquire: vi.fn(async () => true),
        release: vi.fn(async () => true),
      },
      pipelineRunsDao: {
        create: vi.fn(async () => undefined),
        finish: vi.fn(async () => true),
      },
      pollConcurrency: 5,
      pollLeaseSeconds: 600,
      rssClient: {
        fetchAndParse: vi.fn(async () => ({
          kind: "not-modified" as const,
          etag: '"same"',
          lastModified: null,
        })),
      },
      now: () => new Date(NOW),
      randomUuid: () => "not-modified-run",
    });

    await expect(service.run("CRON")).resolves.toMatchObject({
      status: "SUCCEEDED",
      feedsNotModified: 1,
      itemsReceived: 0,
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(insertNew).not.toHaveBeenCalled();
  });
});
