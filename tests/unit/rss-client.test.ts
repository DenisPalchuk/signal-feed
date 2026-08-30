import { describe, expect, it, vi } from "vitest";
import rss from "../fixtures/feeds/rss-2.xml?raw";
import { RssClient, type RssClientOptions } from "../../src/sdk/rss/rss.client";
import { FeedError } from "../../src/sdk/rss/rss.types";

const target = {
  rssUrl: "https://example.com/feed.xml",
  etag: '"old-etag"',
  lastModified: "Sun, 30 Aug 2026 08:00:00 GMT",
};

function response(body: BodyInit | null, status = 200, headers: HeadersInit = {}): Response {
  return new Response(body, { status, headers });
}

function client(fetchFn: typeof fetch, overrides: Partial<RssClientOptions> = {}): RssClient {
  return new RssClient({
    fetchFn,
    maxAttempts: 3,
    maxItemsPerFeed: 2,
    maxResponseBytes: 16_000,
    requestTimeoutMs: 1_000,
    totalRetryBudgetMs: 5_000,
    userAgent: "signal-feed/test",
    delay: async () => undefined,
    ...overrides,
  });
}

describe("RssClient", () => {
  it("sends conditional feed headers, forbids automatic redirects and bounds items", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(init?.redirect).toBe("manual");
      expect(headers.get("if-none-match")).toBe('"old-etag"');
      expect(headers.get("if-modified-since")).toBe(target.lastModified);
      expect(headers.get("accept")).toContain("application/rss+xml");
      expect(headers.get("user-agent")).toBe("signal-feed/test");
      expect(headers.has("authorization")).toBe(false);
      return response(rss, 200, {
        "content-type": "application/rss+xml; charset=utf-8",
        etag: '"new-etag"',
        "last-modified": "Sun, 30 Aug 2026 09:00:00 GMT",
      });
    });

    await expect(client(fetchFn).fetchAndParse(target)).resolves.toMatchObject({
      kind: "parsed",
      finalUrl: target.rssUrl,
      etag: '"new-etag"',
      items: [{ guid: "rss-1" }, { guid: "rss-2" }],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("treats 304 as success without invoking the parser", async () => {
    const parser = { parse: vi.fn(() => []) };
    const result = await client(
      async () => response(null, 304, { etag: '"same"' }),
      { parser },
    ).fetchAndParse(target);

    expect(result).toEqual({
      kind: "not-modified",
      etag: '"same"',
      lastModified: target.lastModified,
    });
    expect(parser.parse).not.toHaveBeenCalled();
  });

  it("retries network, selected transient HTTP, rate-limit and server failures", async () => {
    const delays: number[] = [];
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("socket secret"))
      .mockResolvedValueOnce(response(null, 429, { "retry-after": "1" }))
      .mockResolvedValueOnce(response(rss, 200, { "content-type": "text/xml" }));

    const result = await client(fetchFn, { delay: async (milliseconds) => void delays.push(milliseconds) })
      .fetchAndParse(target);

    expect(result.kind).toBe("parsed");
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([100, 1_000]);
  });

  it.each([408, 425, 500, 503])("retries transient HTTP status %s", async (status) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(null, status))
      .mockResolvedValueOnce(response(rss, 200, { "content-type": "application/xml" }));

    await expect(client(fetchFn).fetchAndParse(target)).resolves.toMatchObject({ kind: "parsed" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    [301, "FEED_REDIRECTED"],
    [400, "FEED_HTTP_4XX"],
    [404, "FEED_HTTP_4XX"],
  ] as const)("does not retry status %s", async (status, code) => {
    const fetchFn = vi.fn<typeof fetch>(async () => response(null, status));
    await expect(client(fetchFn).fetchAndParse(target)).rejects.toMatchObject({ code });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported content before parsing", async () => {
    const parser = { parse: vi.fn(() => []) };
    await expect(
      client(async () => response("<html>secret</html>", 200, { "content-type": "text/html" }), {
        parser,
      }).fetchAndParse(target),
    ).rejects.toMatchObject({ code: "FEED_UNSUPPORTED_CONTENT" });
    expect(parser.parse).not.toHaveBeenCalled();
  });

  it("rejects declared and streamed oversized bodies before parsing", async () => {
    const parser = { parse: vi.fn(() => []) };
    const declared = client(
      async () => response("small", 200, { "content-length": "999", "content-type": "text/xml" }),
      { maxResponseBytes: 10, parser },
    );
    await expect(declared.fetchAndParse(target)).rejects.toMatchObject({ code: "FEED_TOO_LARGE" });

    const streamed = client(
      async () => response("01234567890", 200, { "content-type": "text/xml" }),
      { maxResponseBytes: 10, parser },
    );
    await expect(streamed.fetchAndParse(target)).rejects.toMatchObject({ code: "FEED_TOO_LARGE" });
    expect(parser.parse).not.toHaveBeenCalled();
  });

  it("does not retry parse errors or expose response content", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      response("password=very-secret", 200, { "content-type": "text/xml" }),
    );
    let caught: unknown;
    try {
      await client(fetchFn).fetchAndParse(target);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FeedError);
    expect(caught).toMatchObject({ code: "FEED_PARSE_ERROR", retryable: false });
    expect(String(caught)).not.toContain("very-secret");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("maps an aborted fetch to a retryable bounded timeout", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    );
    await expect(
      client(fetchFn, { maxAttempts: 1, requestTimeoutMs: 5 }).fetchAndParse(target),
    ).rejects.toMatchObject({ code: "FEED_TIMEOUT", retryable: true });
  });

  it("keeps the timeout active while streaming the response body", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError")),
          );
        },
      });
      return response(stream, 200, { "content-type": "application/xml" });
    });

    await expect(
      client(fetchFn, { maxAttempts: 1, requestTimeoutMs: 5 }).fetchAndParse(target),
    ).rejects.toMatchObject({ code: "FEED_TIMEOUT", retryable: true });
  });
});
