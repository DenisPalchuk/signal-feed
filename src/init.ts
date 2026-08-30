import { loadRuntimeConfig, type ConfigBindings } from "./config";
import { createHealthRoutes } from "./routers/health.router";
import { withErrorHandling } from "./routers/middlewares/errors.middleware";
import { withRequestId, type FetchHandler } from "./routers/middlewares/request-id.middleware";
import { createRouteDispatcher } from "./routers/router";
import { consoleLogger, type Logger } from "./shared/logger";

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
): Application {
  const config = loadRuntimeConfig(bindings);
  const dispatch = createRouteDispatcher([...createHealthRoutes(config)]);
  const fetch = withRequestId(withErrorHandling(dispatch, logger));

  return {
    fetch,
    async scheduled(controller) {
      logger.info("scheduled_handler_pending", {
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      });
    },
  };
}
