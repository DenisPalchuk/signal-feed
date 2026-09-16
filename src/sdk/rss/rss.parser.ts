import { parseFeed } from "feedsmith";
import type { DeepPartial, Atom, Json, Rdf, Rss } from "feedsmith/types";
import { FeedError, type FeedParser, type ParsedFeedItem } from "./rss.types";

export const RSS_TEXT_LIMITS = Object.freeze({
  authorBytes: 512,
  descriptionBytes: 24_000,
  guidBytes: 2_048,
  titleBytes: 1_024,
  urlBytes: 8_192,
});

const encoder = new TextEncoder();

export function boundUtf8Text(value: unknown, maximumBytes: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (encoder.encode(trimmed).byteLength <= maximumBytes) {
    return trimmed;
  }

  let lower = 0;
  let upper = trimmed.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (encoder.encode(trimmed.slice(0, middle)).byteLength <= maximumBytes) {
      lower = middle;
    } else {
      upper = middle - 1;
    }
  }
  let bounded = trimmed.slice(0, lower);
  if (/^[\uDC00-\uDFFF]/u.test(trimmed.slice(lower))) {
    bounded = bounded.slice(0, -1);
  }
  return bounded.trimEnd() || null;
}

export function normalizeFeedDate(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function first(values: readonly string[] | undefined): string | undefined {
  return values?.[0];
}

function rssItems(feed: DeepPartial<Rss.Feed<string>>): ParsedFeedItem[] {
  return (feed.items ?? []).map((item) => ({
    guid: boundUtf8Text(item.guid?.value, RSS_TEXT_LIMITS.guidBytes),
    url: boundUtf8Text(item.link, RSS_TEXT_LIMITS.urlBytes),
    title: boundUtf8Text(item.title ?? first(item.dc?.titles), RSS_TEXT_LIMITS.titleBytes),
    description: boundUtf8Text(
      item.description ?? item.content?.encoded ?? first(item.dc?.descriptions),
      RSS_TEXT_LIMITS.descriptionBytes,
    ),
    author: boundUtf8Text(
      first(item.authors) ?? first(item.dc?.creators),
      RSS_TEXT_LIMITS.authorBytes,
    ),
    publishedAt: normalizeFeedDate(item.pubDate ?? first(item.dc?.dates)),
  }));
}

function atomItems(feed: DeepPartial<Atom.Feed<string>>): ParsedFeedItem[] {
  return (feed.entries ?? []).map((entry) => ({
    guid: boundUtf8Text(entry.id, RSS_TEXT_LIMITS.guidBytes),
    url: boundUtf8Text(
      entry.links?.find((link) => link.rel === undefined || link.rel === "alternate")?.href,
      RSS_TEXT_LIMITS.urlBytes,
    ),
    title: boundUtf8Text(entry.title, RSS_TEXT_LIMITS.titleBytes),
    description: boundUtf8Text(
      entry.summary ?? entry.content ?? first(entry.dc?.descriptions),
      RSS_TEXT_LIMITS.descriptionBytes,
    ),
    author: boundUtf8Text(
      entry.authors?.[0]?.name ?? first(entry.dc?.creators),
      RSS_TEXT_LIMITS.authorBytes,
    ),
    publishedAt: normalizeFeedDate(entry.published ?? entry.updated ?? first(entry.dc?.dates)),
  }));
}

function rdfItems(feed: DeepPartial<Rdf.Feed<string>>): ParsedFeedItem[] {
  return (feed.items ?? []).map((item) => ({
    guid: boundUtf8Text(item.rdf?.about ?? first(item.dc?.identifiers), RSS_TEXT_LIMITS.guidBytes),
    url: boundUtf8Text(item.link, RSS_TEXT_LIMITS.urlBytes),
    title: boundUtf8Text(item.title ?? first(item.dc?.titles), RSS_TEXT_LIMITS.titleBytes),
    description: boundUtf8Text(
      item.description ?? item.content?.encoded ?? first(item.dc?.descriptions),
      RSS_TEXT_LIMITS.descriptionBytes,
    ),
    author: boundUtf8Text(first(item.dc?.creators), RSS_TEXT_LIMITS.authorBytes),
    publishedAt: normalizeFeedDate(first(item.dc?.dates)),
  }));
}

function jsonItems(feed: DeepPartial<Json.Feed<string>>): ParsedFeedItem[] {
  return (feed.items ?? []).map((item) => ({
    guid: boundUtf8Text(item.id, RSS_TEXT_LIMITS.guidBytes),
    url: boundUtf8Text(item.url ?? item.external_url, RSS_TEXT_LIMITS.urlBytes),
    title: boundUtf8Text(item.title, RSS_TEXT_LIMITS.titleBytes),
    description: boundUtf8Text(
      item.summary ?? item.content_text ?? item.content_html,
      RSS_TEXT_LIMITS.descriptionBytes,
    ),
    author: boundUtf8Text(item.authors?.[0]?.name, RSS_TEXT_LIMITS.authorBytes),
    publishedAt: normalizeFeedDate(item.date_published ?? item.date_modified),
  }));
}

function newestItems(items: ParsedFeedItem[], maxItems: number): ParsedFeedItem[] {
  if (items.length <= maxItems) {
    return items;
  }
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      if (left.item.publishedAt === null && right.item.publishedAt === null) {
        return left.index - right.index;
      }
      if (left.item.publishedAt === null) return 1;
      if (right.item.publishedAt === null) return -1;
      return right.item.publishedAt.localeCompare(left.item.publishedAt) || left.index - right.index;
    })
    .slice(0, maxItems)
    .map(({ item }) => item);
}

export class FeedsmithParser implements FeedParser {
  parse(document: string, maxItems: number): ParsedFeedItem[] {
    if (!Number.isInteger(maxItems) || maxItems < 1) {
      throw new RangeError("maxItems must be a positive integer");
    }

    try {
      const parsed = parseFeed(document);
      switch (parsed.format) {
        case "rss":
          return newestItems(rssItems(parsed.feed), maxItems);
        case "atom":
          return newestItems(atomItems(parsed.feed), maxItems);
        case "rdf":
          return newestItems(rdfItems(parsed.feed), maxItems);
        case "json":
          return newestItems(jsonItems(parsed.feed), maxItems);
      }
    } catch (error) {
      if (error instanceof FeedError) {
        throw error;
      }
      throw new FeedError("FEED_PARSE_ERROR", "Feed document could not be parsed", {
        cause: error,
      });
    }
  }
}
