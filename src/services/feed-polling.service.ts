import type { Feed } from "../entities/feed";
import {
  PartialArticleInsertError,
  type ArticleInsertResult,
} from "../dao/articles.dao";
import type {
  PipelineRun,
  PipelineRunStatus,
  PipelineTrigger,
} from "../entities/pipeline-run";
import type { FeedsDao, FeedPollOutcome } from "../dao/feeds.dao";
import type { PipelineLockDao } from "../dao/pipeline-lock.dao";
import type { PipelineRunsDao, PipelineRunCompletion } from "../dao/pipeline-runs.dao";
import type { RssClient } from "../sdk/rss/rss.client";
import {
  FeedError,
  type FeedErrorCode,
  type FeedFetchResult,
  type FeedFetchTelemetry,
} from "../sdk/rss/rss.types";
import { mapConcurrent } from "../shared/async";
import type { Logger } from "../shared/logger";
import { noopTracer, traceAsync, type Tracer } from "../shared/tracing";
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
  fetchAttempts: number;
  retryCount: number;
  bytesReceived: number;
  errorCounts: Partial<Record<PollingErrorCode, number>>;
  d1QueryCount: number;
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
  tracer?: Tracer;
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
      telemetry: FeedFetchTelemetry;
    };

const EMPTY_FETCH_TELEMETRY: FeedFetchTelemetry = {
  attempts: 0,
  retries: 0,
  bytesReceived: 0,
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

function feedTelemetry(error: unknown): FeedFetchTelemetry {
  return error instanceof FeedError ? error.telemetry : EMPTY_FETCH_TELEMETRY;
}

function incrementErrorCount(summary: FeedPollingSummary, errorCode: PollingErrorCode): void {
  summary.errorCounts[errorCode] = (summary.errorCounts[errorCode] ?? 0) + 1;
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
    fetchAttempts: 0,
    retryCount: 0,
    bytesReceived: 0,
    errorCounts: {},
    d1QueryCount: 0,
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
  readonly #tracer: Tracer;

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
    this.#tracer = dependencies.tracer ?? noopTracer;
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUuid = dependencies.randomUuid ?? (() => crypto.randomUUID());
  }

  async run(trigger: PipelineTrigger): Promise<FeedPollingSummary> {
    const runId = this.#randomUuid();
    const started = this.#now();

    return traceAsync(
      this.#tracer,
      "pipeline.rss.poll",
      { "pipeline.name": "rss-ingestion", "pipeline.run_id": runId, "pipeline.trigger": trigger },
      async (span) => {
        const summary = await this.#run(trigger, runId, started);
        span.setAttribute("pipeline.status", summary.status);
        span.setAttribute("pipeline.feeds.attempted", summary.feedsAttempted);
        span.setAttribute("pipeline.feeds.failed", summary.feedsFailed);
        span.setAttribute("pipeline.items.received", summary.itemsReceived);
        span.setAttribute("pipeline.items.new", summary.itemsNew);
        span.setAttribute("pipeline.items.duplicate", summary.itemsDuplicate);
        span.setAttribute("pipeline.fetch.attempts", summary.fetchAttempts);
        span.setAttribute("pipeline.fetch.retries", summary.retryCount);
        span.setAttribute("pipeline.fetch.bytes_received", summary.bytesReceived);
        span.setAttribute("pipeline.d1.query_count", summary.d1QueryCount);
        if (summary.errorCode !== null) {
          span.setAttribute("pipeline.error_code", summary.errorCode);
        }
        return summary;
      },
    );
  }

  async #run(
    trigger: PipelineTrigger,
    runId: string,
    started: Date,
  ): Promise<FeedPollingSummary> {
    const startedAt = started.toISOString();
    const summary = initialSummary(runId, trigger);
    let leaseAcquired = false;
    let feedMetadataPersisted = false;
    let d1Chunks = 0;

    this.#logger.info("rss_poll_started", { runId, trigger });

    const leaseUntil = new Date(started.getTime() + this.#pollLeaseSeconds * 1_000).toISOString();
    summary.d1QueryCount += 1;
    leaseAcquired = await traceAsync(
      this.#tracer,
      "pipeline.lock.acquire",
      { "pipeline.run_id": runId, "lock.name": POLLING_LOCK_NAME },
      async (span) => {
        const acquired = await this.#pipelineLockDao.acquire(
          POLLING_LOCK_NAME,
          runId,
          startedAt,
          leaseUntil,
        );
        span.setAttribute("lock.acquired", acquired);
        return acquired;
      },
    );

    if (!leaseAcquired) {
      summary.status = "SKIPPED";
      summary.errorCode = "POLL_ALREADY_RUNNING";
      incrementErrorCount(summary, summary.errorCode);
      summary.d1QueryCount += 1;
      await traceAsync(
        this.#tracer,
        "pipeline.run.create",
        { "pipeline.run_id": runId, "pipeline.status": summary.status },
        async () => this.#pipelineRunsDao.create(pipelineRun(summary, startedAt)),
      );
      this.#logFinished(summary, started.getTime(), 0);
      return summary;
    }

    try {
      summary.d1QueryCount += 1;
      await traceAsync(
        this.#tracer,
        "pipeline.run.create",
        { "pipeline.run_id": runId },
        async () => this.#pipelineRunsDao.create(pipelineRun(summary, startedAt)),
      );
      summary.d1QueryCount += 1;
      const feeds = await traceAsync(
        this.#tracer,
        "pipeline.feeds.select",
        { "pipeline.run_id": runId, "feeds.limit": this.#maxFeedsPerRun },
        async (span) => {
          const selected = await this.#feedsDao.listEnabled(this.#maxFeedsPerRun);
          span.setAttribute("feeds.selected", selected.length);
          return selected;
        },
      );
      summary.feedsAttempted = feeds.length;

      const processed = await traceAsync(
        this.#tracer,
        "pipeline.feeds.process",
        {
          "pipeline.run_id": runId,
          "feeds.count": feeds.length,
          "feeds.concurrency": this.#pollConcurrency,
        },
        async () => mapConcurrent(feeds, this.#pollConcurrency, async (feed) =>
          this.#processFeed(feed, runId),
        ),
      );
      const successful = processed.flatMap((result) =>
        result.kind === "success" ? [result.value] : [],
      );
      const failures = processed.flatMap((result) =>
        result.kind === "failure" ? [result.errorCode] : [],
      );

      for (const result of processed) {
        const telemetry = result.kind === "success"
          ? result.value.fetchResult.telemetry
          : result.telemetry;
        summary.fetchAttempts += telemetry.attempts;
        summary.retryCount += telemetry.retries;
        summary.bytesReceived += telemetry.bytesReceived;
        if (result.kind === "failure") {
          incrementErrorCount(summary, result.errorCode);
        }
      }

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
      if (articles.length > 0) {
        summary.d1QueryCount += 1;
      }
      let insertResult: ArticleInsertResult;
      try {
        insertResult = await traceAsync(
          this.#tracer,
          "pipeline.articles.persist",
          { "pipeline.run_id": runId, "articles.input_count": articles.length },
          async (span) => {
            const result = articles.length === 0
              ? { attempted: 0, inserted: 0, duplicates: 0, chunks: 0 }
              : await this.#articleIngestionService.insertNew(articles);
            span.setAttribute("articles.inserted", result.inserted);
            span.setAttribute("articles.duplicates", result.duplicates);
            span.setAttribute("d1.chunks", result.chunks);
            return result;
          },
        );
        if (insertResult.chunks > 1) {
          summary.d1QueryCount += insertResult.chunks - 1;
        }
        d1Chunks = insertResult.chunks;
      } catch (error) {
        if (error instanceof PartialArticleInsertError) {
          summary.itemsNew = error.result.inserted;
          summary.itemsDuplicate = error.result.duplicates;
          summary.d1QueryCount += error.result.chunks;
          d1Chunks = error.result.chunks;
        }
        throw error;
      }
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
      if (outcomes.length > 0) {
        summary.d1QueryCount += 1;
      }
      const updatedFeeds = await traceAsync(
        this.#tracer,
        "pipeline.feed_outcomes.persist",
        { "pipeline.run_id": runId, "feed_outcomes.count": outcomes.length },
        async (span) => {
          const updated = await this.#feedsDao.bulkUpdatePollOutcomes(outcomes);
          span.setAttribute("feed_outcomes.updated", updated);
          return updated;
        },
      );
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
      summary.d1QueryCount += 1;
      const runFinished = await traceAsync(
        this.#tracer,
        "pipeline.run.finish",
        { "pipeline.run_id": runId, "pipeline.status": summary.status },
        async () => this.#pipelineRunsDao.finish(runId, completion(summary, finishedAt)),
      );
      if (!runFinished) {
        throw new Error("Pipeline run could not be completed");
      }
      return summary;
    } catch (error) {
      summary.status = "FAILED";
      if (!feedMetadataPersisted) {
        summary.feedsSucceeded = 0;
        summary.feedsFailed = summary.feedsAttempted;
      }
      summary.errorCode = "DATABASE_ERROR";
      incrementErrorCount(summary, summary.errorCode);
      const finishedAt = this.#now().toISOString();

      try {
        summary.d1QueryCount += 1;
        const runFailed = await traceAsync(
          this.#tracer,
          "pipeline.run.finish",
          { "pipeline.run_id": runId, "pipeline.status": summary.status },
          async () => this.#pipelineRunsDao.finish(runId, completion(summary, finishedAt)),
        );
        if (!runFailed) {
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
      return summary;
    } finally {
      try {
        summary.d1QueryCount += 1;
        await traceAsync(
          this.#tracer,
          "pipeline.lock.release",
          { "pipeline.run_id": runId, "lock.name": POLLING_LOCK_NAME },
          async (span) => {
            const released = await this.#pipelineLockDao.release(POLLING_LOCK_NAME, runId);
            span.setAttribute("lock.released", released);
            return released;
          },
        );
      } catch {
        this.#logger.error("rss_poll_lease_release_failed", {
          runId,
          trigger,
          errorCode: "DATABASE_ERROR",
        });
      }
      this.#logFinished(summary, started.getTime(), d1Chunks);
    }
  }

  async #processFeed(feed: Feed, runId: string): Promise<ProcessedFeed> {
    const startedAt = this.#now().getTime();
    return traceAsync(
      this.#tracer,
      "pipeline.feed.process",
      {
        "pipeline.run_id": runId,
        "feed.id": feed.id,
        "feed.hostname": hostname(feed.rssUrl),
      },
      async (span) => {
        try {
          const fetchResult = await traceAsync(
            this.#tracer,
            "pipeline.feed.fetch_and_parse",
            { "pipeline.run_id": runId, "feed.id": feed.id },
            async (fetchSpan) => {
              const result = await this.#rssClient.fetchAndParse({
                rssUrl: feed.rssUrl,
                etag: feed.etag,
                lastModified: feed.lastModified,
              });
              fetchSpan.setAttribute("feed.result", result.kind);
              fetchSpan.setAttribute("feed.fetch_attempts", result.telemetry.attempts);
              fetchSpan.setAttribute("feed.retry_count", result.telemetry.retries);
              fetchSpan.setAttribute("feed.bytes_received", result.telemetry.bytesReceived);
              return result;
            },
          );
          let prepared: PreparedFeedArticles;
          if (fetchResult.kind === "parsed") {
            prepared = await traceAsync(
              this.#tracer,
              "pipeline.articles.normalize",
              {
                "pipeline.run_id": runId,
                "feed.id": feed.id,
                "articles.input_count": fetchResult.items.length,
              },
              async (normalizeSpan) => {
                const result = await this.#articleIngestionService.prepare(feed, fetchResult.items);
                normalizeSpan.setAttribute("articles.valid", result.itemsValid);
                normalizeSpan.setAttribute("articles.skipped", result.itemsSkipped);
                return result;
              },
            );
          } else {
            prepared = { articles: [], itemsReceived: 0, itemsSkipped: 0, itemsValid: 0 };
          }

          span.setAttribute("feed.result", fetchResult.kind);
          span.setAttribute("articles.received", prepared.itemsReceived);
          span.setAttribute("articles.valid", prepared.itemsValid);
          span.setAttribute("articles.skipped", prepared.itemsSkipped);

          if (prepared.itemsReceived > 0 && prepared.itemsValid === 0) {
            span.setAttribute("feed.status", "failed");
            span.setAttribute("feed.error_code", "FEED_NO_VALID_ITEMS");
            this.#logFeedFailure(
              feed,
              runId,
              startedAt,
              "FEED_NO_VALID_ITEMS",
              fetchResult.telemetry.attempts,
            );
            return {
              kind: "failure",
              errorCode: "FEED_NO_VALID_ITEMS",
              itemsReceived: prepared.itemsReceived,
              itemsSkipped: prepared.itemsSkipped,
              telemetry: fetchResult.telemetry,
            };
          }
          span.setAttribute("feed.status", "succeeded");
          return { kind: "success", value: { feed, fetchResult, prepared } };
        } catch (error) {
          const errorCode = feedErrorCode(error);
          const telemetry = feedTelemetry(error);
          span.setAttribute("feed.status", "failed");
          span.setAttribute("feed.error_code", errorCode);
          this.#logFeedFailure(feed, runId, startedAt, errorCode, telemetry.attempts);
          return {
            kind: "failure",
            errorCode,
            itemsReceived: 0,
            itemsSkipped: 0,
            telemetry,
          };
        }
      },
    );
  }

  #logFeedFailure(
    feed: Feed,
    runId: string,
    startedAt: number,
    errorCode: PollingErrorCode,
    attempt: number,
  ): void {
    this.#logger.warn("rss_feed_failed", {
      runId,
      feedId: feed.id,
      hostname: hostname(feed.rssUrl),
      durationMs: Math.max(0, this.#now().getTime() - startedAt),
      attempt,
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
