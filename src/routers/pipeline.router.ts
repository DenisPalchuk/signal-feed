import type { FeedPollingService } from "../services/feed-polling.service";
import type { PipelineRunsService } from "../services/pipeline-runs.service";
import type { RouteDefinition } from "./router";
import { assertQueryKeys, boundedLimit } from "./validation";

export function createPipelineRoutes(dependencies: {
  feedPollingService: Pick<FeedPollingService, "run">;
  pipelineRunsService: Pick<PipelineRunsService, "listRecent">;
}): RouteDefinition[] {
  return [
    {
      method: "POST",
      path: "/api/pipeline/rss/poll",
      async handler() {
        const result = await dependencies.feedPollingService.run("MANUAL");
        const { runId, ...summary } = result;
        return Response.json({ runId, summary });
      },
    },
    {
      method: "GET",
      path: "/api/pipeline/runs",
      async handler(request) {
        const url = new URL(request.url);
        assertQueryKeys(url, ["limit"]);
        const limit = boundedLimit(url.searchParams.get("limit"), 20);
        return Response.json({ runs: await dependencies.pipelineRunsService.listRecent(limit) });
      },
    },
  ];
}
