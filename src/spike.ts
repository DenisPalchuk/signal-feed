import { parseFeed } from "feedsmith";

export type FeedFormat = "rss" | "atom" | "rdf" | "json";

export type ParsedDocument = {
  format: FeedFormat;
  itemCount: number;
  title: string | null;
};

export type SpikeArticle = {
  articleKey: string;
  payload: string;
};

type FeedWithItems = {
  entries?: readonly unknown[];
  items?: readonly unknown[];
  title?: unknown;
};

export function parseFeedDocument(content: string): ParsedDocument {
  const parsed = parseFeed(content);
  const feed = parsed.feed as FeedWithItems;

  return {
    format: parsed.format,
    itemCount: feed.items?.length ?? feed.entries?.length ?? 0,
    title: typeof feed.title === "string" ? feed.title : null,
  };
}

export async function fetchFeedDocuments(
  urls: readonly string[],
  fetchFn: typeof fetch = fetch,
): Promise<{ documents: string[]; subrequests: number }> {
  let subrequests = 0;
  const documents: string[] = [];

  for (const url of urls) {
    subrequests += 1;
    const response = await fetchFn(url, { redirect: "manual" });
    if (!response.ok) {
      throw new Error(`Feed request failed with status ${response.status}`);
    }
    documents.push(await response.text());
  }

  return { documents, subrequests };
}

export async function insertSpikeArticles(
  db: D1Database,
  articles: readonly SpikeArticle[],
): Promise<number> {
  if (articles.length === 0) {
    return 0;
  }

  const result = await db
    .prepare(
      `INSERT INTO spike_articles (article_key, payload)
       SELECT
         json_extract(value, '$.articleKey'),
         json_extract(value, '$.payload')
       FROM json_each(?1)
       WHERE 1
       ON CONFLICT(article_key) DO NOTHING`,
    )
    .bind(JSON.stringify(articles))
    .run();

  return result.meta.changes;
}

export function makeSpikeArticles(count: number): SpikeArticle[] {
  return Array.from({ length: count }, (_, index) => ({
    articleKey: `spike-${index.toString().padStart(4, "0")}`,
    payload: `Article ${index}: deterministic quota-spike payload`,
  }));
}
