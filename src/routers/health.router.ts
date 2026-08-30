import type { RuntimeConfig } from "../config";
import type { RouteDefinition } from "./router";

export function createHealthRoutes(config: RuntimeConfig): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/healthz",
      handler: () => Response.json({ status: "ok", version: config.appVersion }),
    },
  ];
}
