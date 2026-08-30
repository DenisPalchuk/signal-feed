import type { Feed } from "../entities/feed";
import type {
  PipelineRun,
  PipelineRunStatus,
  PipelineTrigger,
} from "../entities/pipeline-run";
import type { FeedsDao, FeedPollOutcome } from "../dao/feeds.dao";
import type { PipelineLockDao } from "../dao/pipeline-lock.dao";
import type { PipelineRunsDao, PipelineRunCompletion } from "../dao/pipeline-runs.dao";
import type { RssClient } from "../sdk/rss/rss.client";
import { FeedError, type FeedErrorCode, type FeedFetchResult } from "../sdk/rss/rss.types";
import { mapConcurrent } from "../shared/async";
import type { Logger } from "../shared/logger";
import type { ArticleIngestionService, PreparedFeedArticles } from "./article-ingestion.service";

const POLLING_LOCK_NAME = "rss-polling";

export type PollingErrorCode = FeedErrorCode | "FEED_NO_VALID_ITEMS" | "DATABASE_ERROR" | "POLL_ALREADY_RUNNING";

export type FeedPollingSummary = {
  runId: string;
  trigger: PipelineTrigger;
  status: Exclude<PipelineRunStatus, "RUNNING">;
  feedsAttempted: number;
  feedsSucceeded: number;
  feedsFailed: number;
  feedsNotModified: number;
  itemsReceived: number;
  itemsValid: number;
  itemsSkipped: number;
  itemsNew: number;
  itemsDuplicate: number;
  errorCode: PollingErrorCode | null;
};

type FeedPollingDependencies = {
  articleIngestionService: Pick<ArticleIngestionService, "prepare" | "insertNew">;
  feedsDao: Pick<FeedsDao, "listEnabled" | "bulkUpdatePollOutcomes">;
  logger: Logger;
  maxFeedsPerRun: number;
  pipelineLockDao: Pick<PipelineLockDao, "acquire" | "release">;
  pipelineRunsDao: Pick<PipelineRunsDao, "create" | "finish">;
  pollConcurrency: number;
  pollLeaseSeconds: number;
  rssClient: Pick<RssClient, "fetchAndParse">;
  now?: () => Date;
  randomUuid?: () => string;
};

type SuccessfulFeed = {
  feed: Feed;
  fetchResult: FeedFetchResult;
  prepared: PreparedFeedArticles;
};

type ProcessedFeed =
  | { kind: "success"; value: SuccessfulFeed }
  | {
      kind: "failure";
      errorCode: PollingErrorCode;
      itemsReceived: number;
      itemsSkipped: number;
    };

function hostname(rssUrl: string): string {
  try {
    return new URL(rssUrl).hostname;
  } catch {
    return "invalid";
  }
}

function feedErrorCode(error: unknown): PollingErrorCode {
  return error instanceof FeedError ? error.code : "FEED_PARSE_ERROR";
}

function initialSummary(runId: string, trigger: PipelineTrigger): FeedPollingSummary {
  return {
    runId,
    trigger,
    status: "SUCCEEDED",
    feedsAttempted: 0,
    feedsSucceeded: 0,
    feedsFailed: 0,
    feedsNotModified: 0,
    itemsReceived: 0,
    itemsValid: 0,
    itemsSkipped: 0,
    itemsNew: 0,
    itemsDuplicate: 0,
    errorCode: null,
  };
}

function pipelineRun(summary: FeedPollingSummary, startedAt: string): PipelineRun {
  return {
    id: summary.runId,
    trigger: summary.trigger,
    status: summary.status === "SKIPPED" ? "SKIPPED" : "RUNNING",
    feedsAttempted: summary.feedsAttempted,
    feedsSucceeded: summary.feedsSucceeded,
    feedsFailed: summary.feedsFailed,
    itemsReceived: summary.itemsReceived,
    itemsNew: summary.itemsNew,
    itemsDuplicate: summary.itemsDuplicate,
    startedAt,
    finishedAt: summary.status === "SKIPPED" ? startedAt : null,
    errorCode: summary.errorCode,
  };
}

function completion(summary: FeedPollingSummary, finishedAt: string): PipelineRunCompletion {
  return {
    status: summary.status,
    feedsAttempted: summary.feedsAttempted,
    feedsSucceeded: summary.feedsSucceeded,
    feedsFailed: summary.feedsFailed,
    itemsReceived: summary.itemsReceived,
    itemsNew: summary.itemsNew,
    itemsDuplicate: summary.itemsDuplicate,
    finishedAt,
    errorCode: summary.errorCode,
  };
}

export class FeedPollingService {
  readonly #articleIngestionService: FeedPollingDependencies["articleIngestionService"];
  readonly #feedsDao: FeedPollingDependencies["feedsDao"];
  readonly #logger: Logger;
  readonly #maxFeedsPerRun: number;
  readonly #now: () => Date;
  readonly #pipelineLockDao: FeedPollingDependencies["pipelineLockDao"];
  readonly #pipelineRunsDao: FeedPollingDependencies["pipelineRunsDao"];
  readonly #pollConcurrency: number;
  readonly #pollLeaseSeconds: number;
  readonly #randomUuid: () => string;
  readonly #rssClient: FeedPollingDependencies["rssClient"];

  constructor(dependencies: FeedPollingDependencies) {
    this.#articleIngestionService = dependencies.articleIngestionService;
    this.#feedsDao = dependencies.feedsDao;
    this.#logger = dependencies.logger;
    this.#maxFeedsPerRun = dependencies.maxFeedsPerRun;
    this.#pipelineLockDao = dependencies.pipelineLockDao;
    this.#pipelineRunsDao = dependencies.pipelineRunsDao;
    this.#pollConcurrency = dependencies.pollConcurrency;
    this.#pollLeaseSeconds = dependencies.pollLeaseSeconds;
    this.#rssClient = dependencies.rssClient;
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUuid = dependencies.randomUuid ?? (() => crypto.randomUUID());
  }

  async run(trigger: PipelineTrigger): Promise<FeedPollingSummary> {
    const runId = this.#randomUuid();
    const started = this.#now();
    const startedAt = started.toISOString();
    const summary = initialSummary(runId, trigger);
    let leaseAcquired = false;
    let feedMetadataPersisted = false;

    this.#logger.info("rss_poll_started", { runId, trigger });

    const leaseUntil = new Date(started.getTime() + this.#pollLeaseSeconds * 1_000).toISOString();
    leaseAcquired = await this.#pipelineLockDao.acquire(
      POLLING_LOCK_NAME,
      runId,
      startedAt,
      leaseUntil,
    );

    if (!leaseAcquired) {
      summary.status = "SKIPPED";
      summary.errorCode = "POLL_ALREADY_RUNNING";
      await this.#pipelineRunsDao.create(pipelineRun(summary, startedAt));
      this.#logFinished(summary, started.getTime(), 0);
      return summary;
    }

    try {
      await this.#pipelineRunsDao.create(pipelineRun(summary, startedAt));
      const feeds = await this.#feedsDao.listEnabled(this.#maxFeedsPerRun);
      summary.feedsAttempted = feeds.length;

      const processed = await mapConcurrent(feeds, this.#pollConcurrency, async (feed) =>
        this.#processFeed(feed, runId),
      );
      const successful = processed.flatMap((result) =>
        result.kind === "success" ? [result.value] : [],
      );
      const failures = processed.flatMap((result) =>
        result.kind === "failure" ? [result.errorCode] : [],
      );

      summary.feedsSucceeded = successful.length;
      summary.feedsFailed = failures.length;
      summary.feedsNotModified = successful.filter(
        ({ fetchResult }) => fetchResult.kind === "not-modified",
      ).length;
      summary.itemsReceived = processed.reduce(
        (total, result) => total + (result.kind === "success"
          ? result.value.prepared.itemsReceived
          : result.itemsReceived),
        0,
      );
      summary.itemsValid = successful.reduce((total, { prepared }) => total + prepared.itemsValid, 0);
      summary.itemsSkipped = processed.reduce(
        (total, result) => total + (result.kind === "success"
          ? result.value.prepared.itemsSkipped
          : result.itemsSkipped),
        0,
      );

      const articles = successful.flatMap(({ prepared }) => prepared.articles);
      const insertResult = articles.length === 0
        ? { attempted: 0, inserted: 0, duplicates: 0, chunks: 0 }
        : await this.#articleIngestionService.insertNew(articles);
      summary.itemsNew = insertResult.inserted;
      summary.itemsDuplicate = insertResult.duplicates;

      const polledAt = this.#now().toISOString();
      const outcomes: FeedPollOutcome[] = [
        ...successful.map(({ feed, fetchResult }) => ({
          kind: "success" as const,
          feedId: feed.id,
          polledAt,
          etag: fetchResult.etag,
          lastModified: fetchResult.lastModified,
        })),
        ...processed.flatMap((result, index) =>
          result.kind === "failure"
            ? [{
                kind: "failure" as const,
                feedId: (feeds[index] as Feed).id,
                polledAt,
                errorCode: result.errorCode,
              }]
            : [],
        ),
      ];
      const updatedFeeds = await this.#feedsDao.bulkUpdatePollOutcomes(outcomes);
      if (updatedFeeds !== outcomes.length) {
        throw new Error("Not all feed poll outcomes were persisted");
      }
      feedMetadataPersisted = true;

      summary.status = failures.length === 0
        ? "SUCCEEDED"
        : successful.length === 0
          ? "FAILED"
          : "PARTIAL";
      summary.errorCode = failures[0] ?? null;

      const finishedAt = this.#now().toISOString();
      if (!(await this.#pipelineRunsDao.finish(runId, completion(summary, finishedAt)))) {
        throw new Error("Pipeline run could not be completed");
      }
      this.#logFinished(summary, started.getTime(), insertResult.chunks);
      return summary;
    } catch (error) {
      summary.status = "FAILED";
      if (!feedMetadataPersisted) {
        summary.feedsSucceeded = 0;
        summary.feedsFailed = summary.feedsAttempted;
      }
      summary.errorCode = "DATABASE_ERROR";
      const finishedAt = this.#now().toISOString();

      try {
        if (!(await this.#pipelineRunsDao.finish(runId, completion(summary, finishedAt)))) {
          throw new Error("Pipeline run could not be marked failed");
        }
      } catch (finishError) {
        this.#logger.error("rss_poll_persistence_failed", {
          runId,
          trigger,
          errorCode: "DATABASE_ERROR",
        });
        throw finishError;
      }

      this.#logger.error("rss_poll_database_failed", {
        runId,
        trigger,
        errorCode: "DATABASE_ERROR",
      });
      this.#logFinished(summary, started.getTime(), 0);
      return summary;
    } finally {
      try {
        await this.#pipelineLockDao.release(POLLING_LOCK_NAME, runId);
      } catch {
        this.#logger.error("rss_poll_lease_release_failed", {
          runId,
          trigger,
          errorCode: "DATABASE_ERROR",
        });
      }
    }
  }

  async #processFeed(feed: Feed, runId: string): Promise<ProcessedFeed> {
    const startedAt = this.#now().getTime();
    try {
      const fetchResult = await this.#rssClient.fetchAndParse({
        rssUrl: feed.rssUrl,
        etag: feed.etag,
        lastModified: feed.lastModified,
      });
      const prepared = fetchResult.kind === "parsed"
        ? await this.#articleIngestionService.prepare(feed, fetchResult.items)
        : { articles: [], itemsReceived: 0, itemsSkipped: 0, itemsValid: 0 };

      if (prepared.itemsReceived > 0 && prepared.itemsValid === 0) {
        this.#logFeedFailure(feed, runId, startedAt, "FEED_NO_VALID_ITEMS");
        return {
          kind: "failure",
          errorCode: "FEED_NO_VALID_ITEMS",
          itemsReceived: prepared.itemsReceived,
          itemsSkipped: prepared.itemsSkipped,
        };
      }
      return { kind: "success", value: { feed, fetchResult, prepared } };
    } catch (error) {
      const errorCode = feedErrorCode(error);
      this.#logFeedFailure(feed, runId, startedAt, errorCode);
      return { kind: "failure", errorCode, itemsReceived: 0, itemsSkipped: 0 };
    }
  }

  #logFeedFailure(
    feed: Feed,
    runId: string,
    startedAt: number,
    errorCode: PollingErrorCode,
  ): void {
    this.#logger.warn("rss_feed_failed", {
      runId,
      feedId: feed.id,
      hostname: hostname(feed.rssUrl),
      durationMs: Math.max(0, this.#now().getTime() - startedAt),
      errorCode,
    });
  }

  #logFinished(summary: FeedPollingSummary, startedMs: number, d1Chunks: number): void {
    this.#logger.info("rss_poll_finished", {
      ...summary,
      durationMs: Math.max(0, this.#now().getTime() - startedMs),
      d1Chunks,
    });
  }
}
