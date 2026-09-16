import { describe, expect, it } from "vitest";
import type { Feed } from "../../src/entities/feed";
import {
  ArticleNormalizationService,
  normalizeArticleTitle,
  normalizeArticleUrl,
  sha256,
} from "../../src/services/article-normalization.service";
import { RSS_TEXT_LIMITS } from "../../src/sdk/rss/rss.parser";
import type { ParsedFeedItem } from "../../src/sdk/rss/rss.types";

const feed = { id: "feed-a", language: "en" } satisfies Pick<Feed, "id" | "language">;
const baseItem: ParsedFeedItem = {
  guid: "item-1",
  url: "https://Example.COM:443/news/story/?b=2&utm_source=test&a=1#section",
  title: "  A   Useful Story  ",
  description: "Description",
  author: "Ada",
  publishedAt: "2026-08-30T08:00:00Z",
};

function service(): ArticleNormalizationService {
  return new ArticleNormalizationService({
    now: () => new Date("2026-08-30T12:00:00.000Z"),
    randomUuid: () => "article-id",
  });
}

describe("article normalization", () => {
  it("normalizes native HTTP URLs and preserves meaningful sorted parameters", () => {
    expect(normalizeArticleUrl(baseItem.url!)).toBe("https://example.com/news/story?a=1&b=2");
    expect(normalizeArticleUrl("http://user:pass@EXAMPLE.com:80/#x")).toBe("http://example.com/");
    expect(normalizeArticleUrl("https://example.com/a?Topic=ai&fbclid=x&UTM_Campaign=y")).toBe(
      "https://example.com/a?Topic=ai",
    );
    expect(normalizeArticleUrl("ftp://example.com/feed")).toBeNull();
    expect(normalizeArticleUrl("not a url")).toBeNull();
  });

  it("normalizes Unicode, whitespace and case in titles", () => {
    expect(normalizeArticleTitle("  Ｈello\n\tWÖRLD  ")).toBe("hello wörld");
  });

  it("uses GUID before mutable URL, title and date", async () => {
    const first = await service().normalize(feed, baseItem);
    const changed = await service().normalize(feed, {
      ...baseItem,
      url: "https://example.com/changed",
      title: "Changed",
      publishedAt: "2027-01-01T00:00:00Z",
    });

    expect(first?.articleKey).toBe(changed?.articleKey);
    expect(first).toMatchObject({
      id: "article-id",
      normalizedTitle: "a useful story",
      normalizedUrl: "https://example.com/news/story?a=1&b=2",
      publishedAt: "2026-08-30T08:00:00.000Z",
      status: "NEW",
    });
  });

  it("falls back through normalized URL, title plus date, and title", async () => {
    const withoutGuid = { ...baseItem, guid: null };
    const urlIdentity = await service().normalize(feed, withoutGuid);
    const expectedUrlKey = await sha256(
      "feed-a\0url\0https://example.com/news/story?a=1&b=2",
    );
    expect(urlIdentity?.articleKey).toBe(expectedUrlKey);

    const titleDate = await service().normalize(feed, { ...withoutGuid, url: null });
    expect(titleDate?.articleKey).toBe(
      await sha256(`feed-a\0title-date\0a useful story\0${"2026-08-30T08:00:00.000Z"}`),
    );

    const titleOnly = await service().normalize(feed, {
      ...withoutGuid,
      url: "invalid",
      publishedAt: "invalid",
    });
    expect(titleOnly?.articleKey).toBe(await sha256("feed-a\0title\0a useful story"));
    expect(titleOnly?.publishedAt).toBeNull();
  });

  it("keeps URL hashes cross-feed while namespacing article keys", async () => {
    const first = await service().normalize(feed, baseItem);
    const second = await service().normalize({ id: "feed-b", language: "pl" }, baseItem);

    expect(first?.urlHash).toBe(second?.urlHash);
    expect(first?.articleKey).not.toBe(second?.articleKey);
    expect(second?.language).toBe("pl");
  });

  it("skips missing titles and bounds every persisted text field", async () => {
    expect(await service().normalize(feed, { ...baseItem, title: "  " })).toBeNull();

    const article = await service().normalize(feed, {
      ...baseItem,
      guid: "g".repeat(3_000),
      title: "😀".repeat(1_000),
      description: "d".repeat(30_000),
      author: "a".repeat(1_000),
    });
    const bytes = (value: string | null): number =>
      value === null ? 0 : new TextEncoder().encode(value).byteLength;
    expect(bytes(article!.guid)).toBeLessThanOrEqual(RSS_TEXT_LIMITS.guidBytes);
    expect(bytes(article!.title)).toBeLessThanOrEqual(RSS_TEXT_LIMITS.titleBytes);
    expect(bytes(article!.rssDescription)).toBeLessThanOrEqual(RSS_TEXT_LIMITS.descriptionBytes);
    expect(bytes(article!.author)).toBeLessThanOrEqual(RSS_TEXT_LIMITS.authorBytes);
  });
});
