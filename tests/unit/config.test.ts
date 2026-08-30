import { describe, expect, it } from "vitest";
import { loadRuntimeConfig, type ConfigBindings } from "../../src/config";
import { ConfigError } from "../../src/shared/errors";

function validBindings(overrides: Partial<ConfigBindings> = {}): ConfigBindings {
  return {
    APP_ENV: "test",
    APP_VERSION: "test-version",
    FEED_FETCH_TIMEOUT_MS: "8000",
    MAX_FEED_RESPONSE_BYTES: "524288",
    MAX_FEEDS_PER_RUN: "40",
    MAX_ITEMS_PER_FEED: "200",
    POLL_CONCURRENCY: "5",
    POLL_LEASE_SECONDS: "600",
    ...overrides,
  };
}

describe("runtime configuration", () => {
  it("parses all bounded values into an immutable typed config", () => {
    const config = loadRuntimeConfig(validBindings({ ADMIN_API_TOKEN: "  secret-token  " }));

    expect(config).toEqual({
      adminApiToken: "secret-token",
      appEnvironment: "test",
      appVersion: "test-version",
      feedFetchTimeoutMs: 8_000,
      maxFeedResponseBytes: 524_288,
      maxFeedsPerRun: 40,
      maxItemsPerFeed: 200,
      pollConcurrency: 5,
      pollLeaseSeconds: 600,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([
    ["missing", { APP_VERSION: "" }],
    ["non-integer", { POLL_CONCURRENCY: "2.5" }],
    ["unsafe feed count", { MAX_FEEDS_PER_RUN: "41" }],
    ["unknown environment", { APP_ENV: "staging" }],
  ])("rejects %s configuration", (_description, overrides) => {
    expect(() => loadRuntimeConfig(validBindings(overrides))).toThrow(ConfigError);
  });
});
