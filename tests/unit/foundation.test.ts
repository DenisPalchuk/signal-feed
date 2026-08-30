import { describe, expect, it, vi } from "vitest";
import type { ApplicationBindings } from "../../src/init";
import { createApplication } from "../../src/init";
import { withErrorHandling } from "../../src/routers/middlewares/errors.middleware";
import { withRequestId } from "../../src/routers/middlewares/request-id.middleware";
import { createRouteDispatcher } from "../../src/routers/router";
import type { Logger } from "../../src/shared/logger";

const silentLogger: Logger = {
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

function bindings(): ApplicationBindings {
  return {
    APP_ENV: "test",
    APP_VERSION: "foundation-test",
    FEED_FETCH_TIMEOUT_MS: "8000",
    MAX_FEED_RESPONSE_BYTES: "524288",
    MAX_FEEDS_PER_RUN: "40",
    MAX_ITEMS_PER_FEED: "200",
    POLL_CONCURRENCY: "5",
    POLL_LEASE_SECONDS: "600",
    DB: new Proxy({} as D1Database, {
      get() {
        throw new Error("health must not access D1");
      },
    }),
  };
}

describe("layered Worker foundation", () => {
  it("serves health through the composition root without accessing D1", async () => {
    const response = await createApplication(bindings(), silentLogger).fetch(
      new Request("https://signal-feed.test/healthz"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", version: "foundation-test" });
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns stable JSON envelopes for unknown routes and methods", async () => {
    const app = createApplication(bindings(), silentLogger);
    const notFound = await app.fetch(new Request("https://signal-feed.test/missing"));
    const wrongMethod = await app.fetch(
      new Request("https://signal-feed.test/healthz", { method: "POST" }),
    );

    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toMatchObject({
      error: { code: "NOT_FOUND", message: "Route not found" },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
    expect(await wrongMethod.json()).toMatchObject({
      error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" },
    });
  });

  it("matches native URLPattern parameters", async () => {
    const dispatch = createRouteDispatcher([
      {
        method: "GET",
        path: "/feeds/:feedId",
        handler: (_request, context) => Response.json(context.params),
      },
    ]);
    const fetch = withRequestId(withErrorHandling(dispatch, silentLogger));
    const response = await fetch(new Request("https://signal-feed.test/feeds/feed-123"));

    expect(await response.json()).toEqual({ feedId: "feed-123" });
  });

  it("does not expose unexpected error details", async () => {
    const dispatch = createRouteDispatcher([
      {
        method: "GET",
        path: "/explode",
        handler: () => {
          throw new Error("database password is secret");
        },
      },
    ]);
    const response = await withRequestId(withErrorHandling(dispatch, silentLogger))(
      new Request("https://signal-feed.test/explode"),
    );
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(body).toContain("INTERNAL_ERROR");
    expect(body).not.toContain("database password");
    expect(body).not.toContain("secret");
  });
});
