import { retryTransient } from "../../shared/async";
import { FeedsmithParser } from "./rss.parser";
import {
  FeedError,
  type FeedFetchResult,
  type FeedFetchTarget,
  type FeedParser,
} from "./rss.types";

const ACCEPT = [
  "application/atom+xml",
  "application/feed+json",
  "application/json",
  "application/rdf+xml",
  "application/rss+xml",
  "application/xml",
  "text/xml",
].join(", ");
const SUPPORTED_CONTENT_TYPES = new Set([
  "application/atom+xml",
  "application/feed+json",
  "application/json",
  "application/rdf+xml",
  "application/rss+xml",
  "application/xml",
  "text/json",
  "text/xml",
]);

type FeedFetchAttemptResult =
  | Omit<Extract<FeedFetchResult, { kind: "not-modified" }>, "telemetry">
  | Omit<Extract<FeedFetchResult, { kind: "parsed" }>, "telemetry">;

export type RssClientOptions = {
  fetchFn?: typeof fetch;
  parser?: FeedParser;
  maxAttempts?: number;
  maxItemsPerFeed: number;
  maxResponseBytes: number;
  requestTimeoutMs: number;
  totalRetryBudgetMs: number;
  userAgent: string;
  delay?: (milliseconds: number) => Promise<void>;
  now?: () => number;
};

function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function httpError(response: Response, now: number): FeedError {
  if (response.status >= 300 && response.status < 400) {
    return new FeedError("FEED_REDIRECTED", "Feed URL redirected");
  }
  if (response.status === 429) {
    return new FeedError("FEED_RATE_LIMITED", "Feed server rate limited the request", {
      retryable: true,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), now),
    });
  }
  if (response.status === 408 || response.status === 425) {
    return new FeedError("FEED_HTTP_4XX", `Feed request failed with status ${response.status}`, {
      retryable: true,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), now),
    });
  }
  if (response.status >= 500) {
    return new FeedError("FEED_HTTP_5XX", `Feed request failed with status ${response.status}`, {
      retryable: true,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), now),
    });
  }
  return new FeedError("FEED_HTTP_4XX", `Feed request failed with status ${response.status}`);
}

async function readBoundedBody(
  response: Response,
  maximumBytes: number,
  onBytesReceived: (bytes: number) => void,
): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/u.test(declaredLength)) {
    if (Number(declaredLength) > maximumBytes) {
      await response.body?.cancel();
      throw new FeedError("FEED_TOO_LARGE", "Feed response exceeded the byte limit");
    }
  }

  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let received = 0;
  let document = "";

  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throw new FeedError("FEED_NETWORK_ERROR", "Feed response stream failed", {
          cause: error,
          retryable: true,
        });
      }
      if (chunk.done) {
        break;
      }
      received += chunk.value.byteLength;
      onBytesReceived(chunk.value.byteLength);
      if (received > maximumBytes) {
        await reader.cancel();
        throw new FeedError("FEED_TOO_LARGE", "Feed response exceeded the byte limit");
      }
      try {
        document += decoder.decode(chunk.value, { stream: true });
      } catch (error) {
        throw new FeedError("FEED_PARSE_ERROR", "Feed response was not valid UTF-8", {
          cause: error,
        });
      }
    }
    try {
      document += decoder.decode();
    } catch (error) {
      throw new FeedError("FEED_PARSE_ERROR", "Feed response was not valid UTF-8", {
        cause: error,
      });
    }
    return document;
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Preserve the original stream/decode failure.
    }
    if (error instanceof FeedError) {
      throw error;
    }
    throw new FeedError("FEED_NETWORK_ERROR", "Feed response stream failed", {
      cause: error,
      retryable: true,
    });
  } finally {
    reader.releaseLock();
  }
}

export class RssClient {
  readonly #delay: ((milliseconds: number) => Promise<void>) | undefined;
  readonly #fetch: typeof fetch;
  readonly #maxAttempts: number;
  readonly #maxItemsPerFeed: number;
  readonly #maxResponseBytes: number;
  readonly #now: () => number;
  readonly #parser: FeedParser;
  readonly #requestTimeoutMs: number;
  readonly #totalRetryBudgetMs: number;
  readonly #userAgent: string;

  constructor(options: RssClientOptions) {
    this.#fetch = options.fetchFn ?? fetch;
    this.#parser = options.parser ?? new FeedsmithParser();
    this.#maxAttempts = options.maxAttempts ?? 3;
    this.#maxItemsPerFeed = options.maxItemsPerFeed;
    this.#maxResponseBytes = options.maxResponseBytes;
    this.#requestTimeoutMs = options.requestTimeoutMs;
    this.#totalRetryBudgetMs = options.totalRetryBudgetMs;
    this.#userAgent = options.userAgent;
    this.#delay = options.delay;
    this.#now = options.now ?? Date.now;
  }

  async fetchAndParse(target: FeedFetchTarget): Promise<FeedFetchResult> {
    let attempts = 0;
    let bytesReceived = 0;
    try {
      const result = await retryTransient<FeedFetchAttemptResult>(
        async ({ attempt, remainingMs }) => {
          attempts = attempt;
          return this.#fetchAttempt(
            target,
            remainingMs,
            (bytes) => {
              bytesReceived += bytes;
            },
          );
        },
        {
          maxAttempts: this.#maxAttempts,
          totalBudgetMs: this.#totalRetryBudgetMs,
          shouldRetry: (error) => error instanceof FeedError && error.retryable,
          retryDelayMs: (error, attempt) =>
            error instanceof FeedError && error.retryAfterMs !== null
              ? error.retryAfterMs
              : 100 * 2 ** (attempt - 1),
          ...(this.#delay === undefined ? {} : { delay: this.#delay }),
          now: this.#now,
        },
      );
      return {
        ...result,
        telemetry: { attempts, retries: Math.max(0, attempts - 1), bytesReceived },
      };
    } catch (error) {
      if (error instanceof FeedError) {
        throw new FeedError(error.code, error.message, {
          cause: error.cause,
          retryable: error.retryable,
          retryAfterMs: error.retryAfterMs,
          telemetry: { attempts, retries: Math.max(0, attempts - 1), bytesReceived },
        });
      }
      throw error;
    }
  }

  async #fetchAttempt(
    target: FeedFetchTarget,
    remainingMs: number,
    onBytesReceived: (bytes: number) => void,
  ): Promise<FeedFetchAttemptResult> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(this.#requestTimeoutMs, remainingMs),
    );
    const headers = new Headers({ Accept: ACCEPT, "User-Agent": this.#userAgent });
    if (target.etag !== null) {
      headers.set("If-None-Match", target.etag);
    }
    if (target.lastModified !== null) {
      headers.set("If-Modified-Since", target.lastModified);
    }

    let response: Response;
    try {
      response = await this.#fetch(target.rssUrl, {
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      if (controller.signal.aborted) {
        throw new FeedError("FEED_TIMEOUT", "Feed request timed out", {
          cause: error,
          retryable: true,
        });
      }
      throw new FeedError("FEED_NETWORK_ERROR", "Feed request failed", {
        cause: error,
        retryable: true,
      });
    }

    try {
      const etag = response.headers.get("etag");
      const lastModified = response.headers.get("last-modified");
      if (response.status === 304) {
        await response.body?.cancel();
        return {
          kind: "not-modified",
          etag: etag ?? target.etag,
          lastModified: lastModified ?? target.lastModified,
        };
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw httpError(response, this.#now());
      }

      const contentType = response.headers.get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (contentType === undefined || !SUPPORTED_CONTENT_TYPES.has(contentType)) {
        await response.body?.cancel();
        throw new FeedError(
          "FEED_UNSUPPORTED_CONTENT",
          "Feed response content type is unsupported",
        );
      }

      const document = await readBoundedBody(
        response,
        this.#maxResponseBytes,
        onBytesReceived,
      );
      return {
        kind: "parsed",
        finalUrl: response.url || target.rssUrl,
        etag,
        lastModified,
        items: this.#parser.parse(document, this.#maxItemsPerFeed),
      };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new FeedError("FEED_TIMEOUT", "Feed request timed out", {
          cause: error,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}
