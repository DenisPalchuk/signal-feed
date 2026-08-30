import { ConfigError } from "./shared/errors";

export const APP_ENVIRONMENTS = ["local", "test", "preview", "production"] as const;

export const APPROVED_LIMITS = Object.freeze({
  feedFetchTimeoutMs: 8_000,
  maxFeedResponseBytes: 524_288,
  maxFeedsPerRun: 40,
  maxItemsPerFeed: 200,
  pollConcurrency: 5,
  pollLeaseSeconds: 600,
});

export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

export type RuntimeConfig = Readonly<{
  adminApiToken: string | null;
  appEnvironment: AppEnvironment;
  appVersion: string;
  feedFetchTimeoutMs: number;
  maxFeedResponseBytes: number;
  maxFeedsPerRun: number;
  maxItemsPerFeed: number;
  pollConcurrency: number;
  pollLeaseSeconds: number;
}>;

export type ConfigBindings = {
  ADMIN_API_TOKEN?: string;
  APP_ENV?: string;
  APP_VERSION?: string;
  FEED_FETCH_TIMEOUT_MS?: string;
  MAX_FEED_RESPONSE_BYTES?: string;
  MAX_FEEDS_PER_RUN?: string;
  MAX_ITEMS_PER_FEED?: string;
  POLL_CONCURRENCY?: string;
  POLL_LEASE_SECONDS?: string;
};

type IntegerBounds = {
  maximum: number;
  minimum: number;
};

function requiredString(bindings: ConfigBindings, field: keyof ConfigBindings): string {
  const value = bindings[field]?.trim();
  if (value === undefined || value.length === 0) {
    throw new ConfigError(field, "a non-empty value is required");
  }
  return value;
}

function boundedInteger(
  bindings: ConfigBindings,
  field: keyof ConfigBindings,
  bounds: IntegerBounds,
): number {
  const raw = requiredString(bindings, field);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < bounds.minimum || value > bounds.maximum) {
    throw new ConfigError(
      field,
      `expected an integer from ${bounds.minimum} through ${bounds.maximum}`,
    );
  }
  return value;
}

function appEnvironment(bindings: ConfigBindings): AppEnvironment {
  const value = requiredString(bindings, "APP_ENV");
  if (!APP_ENVIRONMENTS.some((candidate) => candidate === value)) {
    throw new ConfigError("APP_ENV", `expected one of ${APP_ENVIRONMENTS.join(", ")}`);
  }
  return value as AppEnvironment;
}

export function loadRuntimeConfig(bindings: ConfigBindings): RuntimeConfig {
  const appVersion = requiredString(bindings, "APP_VERSION");
  if (appVersion.length > 64) {
    throw new ConfigError("APP_VERSION", "must contain at most 64 characters");
  }

  const token = bindings.ADMIN_API_TOKEN?.trim() || null;

  return Object.freeze({
    adminApiToken: token,
    appEnvironment: appEnvironment(bindings),
    appVersion,
    feedFetchTimeoutMs: boundedInteger(bindings, "FEED_FETCH_TIMEOUT_MS", {
      minimum: 100,
      maximum: APPROVED_LIMITS.feedFetchTimeoutMs,
    }),
    maxFeedResponseBytes: boundedInteger(bindings, "MAX_FEED_RESPONSE_BYTES", {
      minimum: 1_024,
      maximum: APPROVED_LIMITS.maxFeedResponseBytes,
    }),
    maxFeedsPerRun: boundedInteger(bindings, "MAX_FEEDS_PER_RUN", {
      minimum: 1,
      maximum: APPROVED_LIMITS.maxFeedsPerRun,
    }),
    maxItemsPerFeed: boundedInteger(bindings, "MAX_ITEMS_PER_FEED", {
      minimum: 1,
      maximum: APPROVED_LIMITS.maxItemsPerFeed,
    }),
    pollConcurrency: boundedInteger(bindings, "POLL_CONCURRENCY", {
      minimum: 1,
      maximum: APPROVED_LIMITS.pollConcurrency,
    }),
    pollLeaseSeconds: boundedInteger(bindings, "POLL_LEASE_SECONDS", {
      minimum: 60,
      maximum: APPROVED_LIMITS.pollLeaseSeconds,
    }),
  });
}
