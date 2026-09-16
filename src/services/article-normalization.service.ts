import type { Article } from "../entities/article";
import type { Feed } from "../entities/feed";
import { boundUtf8Text, normalizeFeedDate, RSS_TEXT_LIMITS } from "../sdk/rss/rss.parser";
import type { ParsedFeedItem } from "../sdk/rss/rss.types";

export const TRACKING_QUERY_PARAMETERS = new Set([
  "dclid",
  "fbclid",
  "gclid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "msclkid",
]);

export function normalizeArticleTitle(title: string): string {
  return title.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function normalizeArticleUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    url.username = "";
    url.password = "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      const normalizedKey = key.toLowerCase();
      if (normalizedKey.startsWith("utm_") || TRACKING_QUERY_PARAMETERS.has(normalizedKey)) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    if (url.pathname !== "/") {
      url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
    }
    return url.toString();
  } catch {
    return null;
  }
}

export async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type NormalizationDependencies = {
  now?: () => Date;
  randomUuid?: () => string;
};

export class ArticleNormalizationService {
  readonly #now: () => Date;
  readonly #randomUuid: () => string;

  constructor(dependencies: NormalizationDependencies = {}) {
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUuid = dependencies.randomUuid ?? (() => crypto.randomUUID());
  }

  async normalize(feed: Pick<Feed, "id" | "language">, item: ParsedFeedItem): Promise<Article | null> {
    const title = boundUtf8Text(item.title, RSS_TEXT_LIMITS.titleBytes);
    if (title === null) {
      return null;
    }
    const normalizedTitle = normalizeArticleTitle(title);
    if (normalizedTitle.length === 0) {
      return null;
    }

    const guid = boundUtf8Text(item.guid, RSS_TEXT_LIMITS.guidBytes);
    const url = boundUtf8Text(item.url, RSS_TEXT_LIMITS.urlBytes);
    const normalizedUrl = url === null ? null : normalizeArticleUrl(url);
    const publishedAt = normalizeFeedDate(item.publishedAt);
    const [identityKind, identityValue] =
      guid !== null
        ? ["guid", guid]
        : normalizedUrl !== null
          ? ["url", normalizedUrl]
          : publishedAt !== null
            ? ["title-date", `${normalizedTitle}\0${publishedAt}`]
            : ["title", normalizedTitle];
    const timestamp = this.#now().toISOString();

    return {
      id: this.#randomUuid(),
      articleKey: await sha256(`${feed.id}\0${identityKind}\0${identityValue}`),
      feedId: feed.id,
      guid,
      url,
      normalizedUrl,
      urlHash: normalizedUrl === null ? null : await sha256(normalizedUrl),
      title,
      normalizedTitle,
      rssDescription: boundUtf8Text(item.description, RSS_TEXT_LIMITS.descriptionBytes),
      author: boundUtf8Text(item.author, RSS_TEXT_LIMITS.authorBytes),
      language: feed.language,
      publishedAt,
      firstSeenAt: timestamp,
      status: "NEW",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }
}
