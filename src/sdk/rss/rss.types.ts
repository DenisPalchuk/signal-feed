export type ParsedFeedItem = {
  guid: string | null;
  url: string | null;
  title: string | null;
  description: string | null;
  author: string | null;
  publishedAt: string | null;
};

export type FeedFetchTarget = {
  rssUrl: string;
  etag: string | null;
  lastModified: string | null;
};

export type FeedFetchTelemetry = {
  attempts: number;
  retries: number;
  bytesReceived: number;
};

export type FeedFetchResult =
  | {
      kind: "not-modified";
      etag: string | null;
      lastModified: string | null;
      telemetry: FeedFetchTelemetry;
    }
  | {
      kind: "parsed";
      finalUrl: string;
      etag: string | null;
      lastModified: string | null;
      items: ParsedFeedItem[];
      telemetry: FeedFetchTelemetry;
    };

export type FeedErrorCode =
  | "FEED_TIMEOUT"
  | "FEED_NETWORK_ERROR"
  | "FEED_HTTP_4XX"
  | "FEED_HTTP_5XX"
  | "FEED_RATE_LIMITED"
  | "FEED_REDIRECTED"
  | "FEED_TOO_LARGE"
  | "FEED_UNSUPPORTED_CONTENT"
  | "FEED_PARSE_ERROR";

export class FeedError extends Error {
  readonly code: FeedErrorCode;
  readonly retryAfterMs: number | null;
  readonly retryable: boolean;
  readonly telemetry: FeedFetchTelemetry;

  constructor(
    code: FeedErrorCode,
    message: string,
    options: {
      cause?: unknown;
      retryable?: boolean;
      retryAfterMs?: number | null;
      telemetry?: FeedFetchTelemetry;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "FeedError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.telemetry = options.telemetry ?? { attempts: 0, retries: 0, bytesReceived: 0 };
  }
}

export interface FeedParser {
  parse(document: string, maxItems: number): ParsedFeedItem[];
}
