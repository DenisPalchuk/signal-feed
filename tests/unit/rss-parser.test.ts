import { describe, expect, it } from "vitest";
import atom from "../fixtures/feeds/atom.xml?raw";
import jsonFeed from "../fixtures/feeds/json-feed.json?raw";
import malformed from "../fixtures/feeds/malformed.xml?raw";
import rdf from "../fixtures/feeds/rdf.xml?raw";
import rss from "../fixtures/feeds/rss-2.xml?raw";
import {
  boundUtf8Text,
  FeedsmithParser,
  RSS_TEXT_LIMITS,
} from "../../src/sdk/rss/rss.parser";
import { FeedError } from "../../src/sdk/rss/rss.types";

const parser = new FeedsmithParser();

describe("FeedsmithParser", () => {
  it.each([
    [rss, "rss-1", "https://example.com/rss/1", "2026-08-30T08:00:00.000Z"],
    [atom, "atom-1", "https://example.com/atom/1", "2026-08-30T08:00:00.000Z"],
    [rdf, "https://example.com/rdf/1", "https://example.com/rdf/1", "2026-08-30T08:00:00.000Z"],
    [jsonFeed, "json-1", "https://example.com/json/1", "2026-08-30T08:00:00.000Z"],
  ])("normalizes every supported feed format", (document, guid, url, publishedAt) => {
    const items = parser.parse(document, 10);

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ guid, url, publishedAt });
    expect(items[0]?.title).toMatch(/First/u);
    expect(items[0]?.description).toContain("realistic");
  });

  it("keeps the newest dated items when a feed is ordered oldest-first", () => {
    expect(parser.parse(rss, 2).map((item) => item.guid)).toEqual(["rss-3", "rss-2"]);
  });

  it("preserves document order as the fallback for undated items", () => {
    const document = JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      title: "Undated",
      items: [
        { id: "first", title: "First" },
        { id: "second", title: "Second" },
        { id: "third", title: "Third" },
      ],
    });

    expect(parser.parse(document, 2).map((item) => item.guid)).toEqual(["first", "second"]);
  });

  it("maps invalid dates to null and retains items without a title for service-level skipping", () => {
    const document = JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      title: "Edge cases",
      items: [
        { id: "missing-title", content_text: "Body", date_published: "not-a-date" },
      ],
    });

    expect(parser.parse(document, 10)).toEqual([
      {
        guid: "missing-title",
        url: null,
        title: null,
        description: "Body",
        author: null,
        publishedAt: null,
      },
    ]);
  });

  it("handles unexpected namespace prefixes through the adapter", () => {
    const document = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:custom="http://purl.org/dc/elements/1.1/">
        <channel><title>Namespaced</title><description>Feed</description>
          <item><custom:title>Namespaced title</custom:title><custom:creator>Ada</custom:creator><description>Body</description></item>
        </channel>
      </rss>`;

    expect(parser.parse(document, 1)[0]).toMatchObject({
      title: "Namespaced title",
      author: "Ada",
    });
  });

  it("maps malformed documents to a safe parse error", () => {
    expect(() => parser.parse(malformed, 10)).toThrowError(
      expect.objectContaining<Partial<FeedError>>({ code: "FEED_PARSE_ERROR", retryable: false }),
    );
    try {
      parser.parse(malformed, 10);
    } catch (error) {
      expect(String(error)).not.toContain(malformed);
    }
  });

  it("bounds UTF-8 text without cutting a surrogate pair", () => {
    expect(boundUtf8Text(`ab😀cd`, 6)).toBe("ab😀");
    expect(
      new TextEncoder().encode(boundUtf8Text("x".repeat(30_000), RSS_TEXT_LIMITS.descriptionBytes)!).byteLength,
    ).toBe(RSS_TEXT_LIMITS.descriptionBytes);
  });
});
