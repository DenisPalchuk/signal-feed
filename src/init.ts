import { loadRuntimeConfig, type ConfigBindings } from "./config";
import { ArticlesDao } from "./dao/articles.dao";
import { FeedsDao } from "./dao/feeds.dao";
import { PipelineLockDao } from "./dao/pipeline-lock.dao";
import { PipelineRunsDao } from "./dao/pipeline-runs.dao";
import { createHealthRoutes } from "./routers/health.router";
import { createFeedRoutes } from "./routers/feeds.router";
import { withApiAuth } from "./routers/middlewares/auth.middleware";
import { withErrorHandling } from "./routers/middlewares/errors.middleware";
import { withRequestId, type FetchHandler } from "./routers/middlewares/request-id.middleware";
import { createPipelineRoutes } from "./routers/pipeline.router";
import { createRouteDispatcher } from "./routers/router";
import { RssClient } from "./sdk/rss/rss.client";
import { ArticleIngestionService } from "./services/article-ingestion.service";
import { ArticleNormalizationService } from "./services/article-normalization.service";
import { FeedPollingService } from "./services/feed-polling.service";
import { FeedsService } from "./services/feeds.service";
import { PipelineRunsService } from "./services/pipeline-runs.service";
import { consoleLogger, type Logger } from "./shared/logger";
import { workerTracer } from "./shared/tracing";

export type Application = {
  fetch: FetchHandler;
  scheduled(controller: ScheduledController): Promise<void>;
};

export type ApplicationBindings = ConfigBindings & {
  DB: D1Database;
};

export function createApplication(
  bindings: ApplicationBindings,
  logger: Logger = consoleLogger,
  fetchFn: typeof fetch = fetch,
): Application {
  const config = loadRuntimeConfig(bindings);
  const articlesDao = new ArticlesDao({ db: bindings.DB });
  const feedsDao = new FeedsDao({ db: bindings.DB });
  const pipelineLockDao = new PipelineLockDao({ db: bindings.DB });
  const pipelineRunsDao = new PipelineRunsDao({ db: bindings.DB });
  const articleIngestionService = new ArticleIngestionService({
    articlesDao,
    normalizationService: new ArticleNormalizationService(),
  });
  const rssClient = new RssClient({
    fetchFn,
    maxItemsPerFeed: config.maxItemsPerFeed,
    maxResponseBytes: config.maxFeedResponseBytes,
    requestTimeoutMs: config.feedFetchTimeoutMs,
    totalRetryBudgetMs: config.feedFetchTimeoutMs * 3 + 300,
    userAgent: `signal-feed/${config.appVersion}`,
  });
  const feedPollingService = new FeedPollingService({
    articleIngestionService,
    feedsDao,
    logger,
    maxFeedsPerRun: config.maxFeedsPerRun,
    pipelineLockDao,
    pipelineRunsDao,
    pollConcurrency: config.pollConcurrency,
    pollLeaseSeconds: config.pollLeaseSeconds,
    rssClient,
    tracer: workerTracer,
  });
  const feedsService = new FeedsService({ feedsDao });
  const pipelineRunsService = new PipelineRunsService({ pipelineRunsDao });
  const dispatch = createRouteDispatcher([
    ...createHealthRoutes(config),
    ...createFeedRoutes(feedsService),
    ...createPipelineRoutes({ feedPollingService, pipelineRunsService }),
  ]);
  const fetch = withRequestId(
    withErrorHandling(withApiAuth(dispatch, config.adminApiToken), logger),
  );

  return {
    fetch,
    async scheduled(_controller) {
      await feedPollingService.run("CRON");
    },
  };
}
