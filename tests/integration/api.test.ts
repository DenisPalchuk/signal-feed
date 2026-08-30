import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplicationBindings } from "../../src/init";
import { createApplication } from "../../src/init";
import type { Logger } from "../../src/shared/logger";

const ADMIN_TOKEN = "test-admin-token-with-enough-entropy";

const silentLogger: Logger = {
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

function bindings(adminApiToken: string | undefined = ADMIN_TOKEN): ApplicationBindings {
  return {
    ADMIN_API_TOKEN: adminApiToken,
    APP_ENV: "test",
    APP_VERSION: "api-test",
    FEED_FETCH_TIMEOUT_MS: "8000",
    MAX_FEED_RESPONSE_BYTES: "524288",
    MAX_FEEDS_PER_RUN: "40",
    MAX_ITEMS_PER_FEED: "200",
    POLL_CONCURRENCY: "5",
    POLL_LEASE_SECONDS: "600",
    DB: env.DB,
  };
}

function apiRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${ADMIN_TOKEN}`);
  return new Request(`https://signal-feed.test${path}`, { ...init, headers });
}

function jsonRequest(path: string, method: string, body: unknown): Request {
  return apiRequest(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("feed administration API", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM articles"),
      env.DB.prepare("DELETE FROM pipeline_locks"),
      env.DB.prepare("DELETE FROM pipeline_runs"),
      env.DB.prepare("DELETE FROM feeds"),
    ]);
  });

  it("fails closed for missing configuration and missing or wrong bearer tokens", async () => {
    const configured = createApplication(bindings(), silentLogger);
    const missing = await configured.fetch(
      new Request("https://signal-feed.test/api/feeds"),
    );
    const wrong = await configured.fetch(new Request("https://signal-feed.test/api/feeds", {
      headers: { authorization: "Bearer wrong-token" },
    }));
    const unconfigured = await createApplication(bindings(""), silentLogger).fetch(
      apiRequest("/api/feeds"),
    );
    const protectedUnknownRoute = await configured.fetch(
      new Request("https://signal-feed.test/api/not-a-route"),
    );

    for (const response of [missing, wrong, unconfigured, protectedUnknownRoute]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      const responseText = await response.text();
      expect(responseText).not.toContain(ADMIN_TOKEN);
      expect(responseText).not.toContain("wrong-token");
      const body = JSON.parse(responseText) as { error: { code: string; requestId: string } };
      expect(body.error.code).toBe("UNAUTHORIZED");
      expect(body.error.requestId).toBe(response.headers.get("x-request-id"));
    }
  });

  it("creates, lists, updates, and soft-disables a normalized feed", async () => {
    const app = createApplication(bindings(), silentLogger);
    const created = await app.fetch(jsonRequest("/api/feeds", "POST", {
      name: " Reuters Technology ",
      rssUrl: "https://EXAMPLE.com:443/feed.xml?b=2&a=1#fragment",
      siteUrl: "https://example.com/#top",
      category: "technology",
      language: "en",
      sourceWeight: 0.75,
    }));
    const feed = await created.json<{ id: string; rssUrl: string }>();

    expect(created.status).toBe(201);
    expect(created.headers.get("location")).toBe(`/api/feeds/${feed.id}`);
    expect(feed.rssUrl).toBe("https://example.com/feed.xml?a=1&b=2");

    const listed = await app.fetch(apiRequest("/api/feeds?enabled=true&limit=1"));
    expect(await listed.json()).toMatchObject({
      feeds: [{ id: feed.id, name: "Reuters Technology", enabled: true }],
      nextCursor: null,
    });

    const updated = await app.fetch(jsonRequest(`/api/feeds/${feed.id}`, "PATCH", {
      name: "Reuters Tech",
      category: null,
      enabled: true,
      sourceWeight: 0.5,
    }));
    expect(await updated.json()).toMatchObject({
      id: feed.id,
      name: "Reuters Tech",
      category: null,
      sourceWeight: 0.5,
      rssUrl: feed.rssUrl,
    });

    const disabled = await app.fetch(apiRequest(`/api/feeds/${feed.id}`, { method: "DELETE" }));
    expect(disabled.status).toBe(204);
    expect(await disabled.text()).toBe("");
    const disabledList = await app.fetch(apiRequest("/api/feeds?enabled=false"));
    expect(await disabledList.json()).toMatchObject({
      feeds: [{ id: feed.id, enabled: false }],
    });
  });

  it("returns conflict, not-found, and explicit validation envelopes", async () => {
    const app = createApplication(bindings(), silentLogger);
    const create = (rssUrl: string) => app.fetch(jsonRequest("/api/feeds", "POST", {
      name: "Example",
      rssUrl,
    }));
    expect((await create("https://EXAMPLE.com:443/feed.xml?b=2&a=1#old")).status).toBe(201);

    const duplicate = await create("https://example.com/feed.xml?a=1&b=2");
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      error: {
        code: "FEED_URL_ALREADY_EXISTS",
        message: "Feed URL is already registered",
      },
    });

    const invalid = await app.fetch(jsonRequest("/api/feeds", "POST", {
      name: "Bad URL",
      rssUrl: "file:///etc/passwd",
    }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });

    const immutableUrl = await app.fetch(jsonRequest(
      "/api/feeds/missing",
      "PATCH",
      { rssUrl: "https://example.com/new.xml" },
    ));
    expect(immutableUrl.status).toBe(400);
    expect(await immutableUrl.text()).toContain("Unexpected field: rssUrl");

    const missing = await app.fetch(apiRequest("/api/feeds/missing", { method: "DELETE" }));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "FEED_NOT_FOUND" } });
  });

  it("paginates feeds with a bounded opaque cursor without overlap", async () => {
    const app = createApplication(bindings(), silentLogger);
    const first = await app.fetch(jsonRequest("/api/feeds", "POST", {
      name: "First",
      rssUrl: "https://example.com/first.xml",
    }));
    const second = await app.fetch(jsonRequest("/api/feeds", "POST", {
      name: "Second",
      rssUrl: "https://example.com/second.xml",
    }));
    const createdIds = new Set([
      (await first.json<{ id: string }>()).id,
      (await second.json<{ id: string }>()).id,
    ]);

    const firstPage = await app.fetch(apiRequest("/api/feeds?limit=1"));
    const firstPageBody = await firstPage.json<{
      feeds: Array<{ id: string }>;
      nextCursor: string;
    }>();
    expect(firstPageBody.feeds).toHaveLength(1);
    expect(firstPageBody.nextCursor).not.toContain(firstPageBody.feeds[0]?.id);

    const secondPage = await app.fetch(apiRequest(
      `/api/feeds?limit=1&cursor=${encodeURIComponent(firstPageBody.nextCursor)}`,
    ));
    const secondPageBody = await secondPage.json<{
      feeds: Array<{ id: string }>;
      nextCursor: null;
    }>();
    expect(secondPageBody.feeds).toHaveLength(1);
    expect(secondPageBody.nextCursor).toBeNull();
    expect(new Set([
      firstPageBody.feeds[0]?.id,
      secondPageBody.feeds[0]?.id,
    ])).toEqual(createdIds);
  });

  it("runs the manual polling path and exposes its traceable recent run", async () => {
    const app = createApplication(bindings(), silentLogger);
    const poll = await app.fetch(apiRequest("/api/pipeline/rss/poll", { method: "POST" }));
    const pollBody = await poll.json<{
      runId: string;
      summary: { status: string; trigger: string };
    }>();

    expect(poll.status).toBe(200);
    expect(pollBody.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(pollBody.summary).toMatchObject({ status: "SUCCEEDED", trigger: "MANUAL" });

    const recent = await app.fetch(apiRequest("/api/pipeline/runs?limit=1"));
    expect(await recent.json()).toMatchObject({
      runs: [{ id: pollBody.runId, status: "SUCCEEDED", trigger: "MANUAL" }],
    });
  });

  it("keeps health public and rejects malformed query and JSON inputs", async () => {
    const app = createApplication(bindings(), silentLogger);
    const health = await app.fetch(new Request("https://signal-feed.test/healthz"));
    expect(health.status).toBe(200);

    const query = await app.fetch(apiRequest("/api/feeds?limit=0"));
    expect(query.status).toBe(400);
    expect(await query.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });

    const malformed = await app.fetch(apiRequest("/api/feeds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json}",
    }));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });
});
