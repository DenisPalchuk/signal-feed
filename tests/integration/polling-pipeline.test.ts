import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ArticlesDao } from "../../src/dao/articles.dao";
import { FeedsDao } from "../../src/dao/feeds.dao";
import { PipelineLockDao } from "../../src/dao/pipeline-lock.dao";
import { PipelineRunsDao } from "../../src/dao/pipeline-runs.dao";
import type { Feed } from "../../src/entities/feed";
import { createApplication } from "../../src/init";
import { ArticleIngestionService } from "../../src/services/article-ingestion.service";
import { ArticleNormalizationService } from "../../src/services/article-normalization.service";
import { FeedPollingService } from "../../src/services/feed-polling.service";
import type { Logger } from "../../src/shared/logger";

const NOW = "2026-08-30T18:00:00.000Z";

const silentLogger: Logger = {
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

function makeFeed(): Feed {
  return {
    id: "feed-replay",
    name: "Replay feed",
    rssUrl: "https://example.com/feed.xml",
    siteUrl: "https://example.com",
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

describe("polling pipeline with D1", () => {
  const articlesDao = new ArticlesDao({ db: env.DB });
  const feedsDao = new FeedsDao({ db: env.DB });
  const pipelineLockDao = new PipelineLockDao({ db: env.DB });
  const pipelineRunsDao = new PipelineRunsDao({ db: env.DB });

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
    vi.clearAllMocks();
  });

  it("stores one row across replay and persists matching run counters", async () => {
    await feedsDao.create(makeFeed());
    let runNumber = 0;
    const service = new FeedPollingService({
      articleIngestionService: new ArticleIngestionService({
        articlesDao,
        normalizationService: new ArticleNormalizationService({
          now: () => new Date(NOW),
        }),
      }),
      feedsDao,
      logger: silentLogger,
      maxFeedsPerRun: 40,
      pipelineLockDao,
      pipelineRunsDao,
      pollConcurrency: 5,
      pollLeaseSeconds: 600,
      rssClient: {
        fetchAndParse: vi.fn(async () => ({
          kind: "parsed" as const,
          finalUrl: "https://example.com/feed.xml",
          etag: '"version-1"',
          lastModified: null,
          items: [{
            guid: "stable-guid",
            url: "https://example.com/story?utm_source=replay",
            title: "Stable story",
            description: null,
            author: null,
            publishedAt: NOW,
          }],
        })),
      },
      now: () => new Date(NOW),
      randomUuid: () => `run-${runNumber += 1}`,
    });

    expect(await service.run("CRON")).toMatchObject({ itemsNew: 1, itemsDuplicate: 0 });
    expect(await service.run("MANUAL")).toMatchObject({ itemsNew: 0, itemsDuplicate: 1 });

    const articleCount = await env.DB
      .prepare("SELECT COUNT(*) AS count FROM articles")
      .first<{ count: number }>();
    expect(articleCount?.count).toBe(1);
    expect(await pipelineRunsDao.listRecent(10)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "run-1", status: "SUCCEEDED", itemsNew: 1 }),
      expect.objectContaining({ id: "run-2", status: "SUCCEEDED", itemsDuplicate: 1 }),
    ]));
    expect(await feedsDao.findById("feed-replay")).toMatchObject({
      etag: '"version-1"',
      errorCount: 0,
      lastSuccessAt: NOW,
    });
  });

  it("executes the exported scheduled application path and persists its run", async () => {
    await createApplication(env, silentLogger).scheduled({} as ScheduledController);

    expect(await pipelineRunsDao.listRecent(1)).toEqual([
      expect.objectContaining({ trigger: "CRON", status: "SUCCEEDED", feedsAttempted: 0 }),
    ]);
  });
});
