import type { Article } from "../entities/article";
import type { DaoDependencies } from "./dao.types";

export const ARTICLE_INSERT_MAX_JSON_BYTES = 240_000;

export type ArticleInsertResult = {
  attempted: number;
  inserted: number;
  duplicates: number;
  chunks: number;
};

export class PartialArticleInsertError extends Error {
  readonly result: ArticleInsertResult;

  constructor(result: ArticleInsertResult, cause: unknown) {
    super("Article insertion failed after one or more chunks committed", { cause });
    this.name = "PartialArticleInsertError";
    this.result = result;
  }
}

type SerializedChunk = {
  articleCount: number;
  payload: string;
};

function serializeChunks(articles: readonly Article[]): SerializedChunk[] {
  const encoder = new TextEncoder();
  const chunks: SerializedChunk[] = [];
  let entries: string[] = [];
  let byteLength = 2;

  for (const article of articles) {
    const serialized = JSON.stringify(article);
    const entryBytes = encoder.encode(serialized).byteLength;
    const separatorBytes = entries.length === 0 ? 0 : 1;
    if (entryBytes + 2 > ARTICLE_INSERT_MAX_JSON_BYTES) {
      throw new RangeError(`Article ${article.id} exceeds the bulk insert payload limit`);
    }
    if (byteLength + separatorBytes + entryBytes > ARTICLE_INSERT_MAX_JSON_BYTES) {
      chunks.push({ articleCount: entries.length, payload: `[${entries.join(",")}]` });
      entries = [];
      byteLength = 2;
    }
    entries.push(serialized);
    byteLength += (entries.length === 1 ? 0 : 1) + entryBytes;
  }

  if (entries.length > 0) {
    chunks.push({ articleCount: entries.length, payload: `[${entries.join(",")}]` });
  }
  return chunks;
}

export class ArticlesDao {
  readonly #db: D1Database;

  constructor({ db }: DaoDependencies) {
    this.#db = db;
  }

  async insertNew(articles: readonly Article[]): Promise<ArticleInsertResult> {
    const payloads = serializeChunks(articles);
    let attempted = 0;
    let inserted = 0;
    let completedChunks = 0;

    for (const chunk of payloads) {
      try {
        const result = await this.#db
          .prepare(
            `INSERT INTO articles (
              id, article_key, feed_id, guid, url, normalized_url, url_hash, title,
              normalized_title, rss_description, author, language, published_at,
              first_seen_at, status, created_at, updated_at
            )
            SELECT
              json_extract(value, '$.id'),
              json_extract(value, '$.articleKey'),
              json_extract(value, '$.feedId'),
              json_extract(value, '$.guid'),
              json_extract(value, '$.url'),
              json_extract(value, '$.normalizedUrl'),
              json_extract(value, '$.urlHash'),
              json_extract(value, '$.title'),
              json_extract(value, '$.normalizedTitle'),
              json_extract(value, '$.rssDescription'),
              json_extract(value, '$.author'),
              json_extract(value, '$.language'),
              json_extract(value, '$.publishedAt'),
              json_extract(value, '$.firstSeenAt'),
              json_extract(value, '$.status'),
              json_extract(value, '$.createdAt'),
              json_extract(value, '$.updatedAt')
            FROM json_each(?)
            WHERE true
            ON CONFLICT(article_key) DO NOTHING`,
          )
          .bind(chunk.payload)
          .run();
        attempted += chunk.articleCount;
        inserted += result.meta.changes;
        completedChunks += 1;
      } catch (error) {
        if (completedChunks === 0) {
          throw error;
        }
        throw new PartialArticleInsertError({
          attempted,
          inserted,
          duplicates: attempted - inserted,
          chunks: completedChunks,
        }, error);
      }
    }

    return {
      attempted,
      inserted,
      duplicates: attempted - inserted,
      chunks: completedChunks,
    };
  }
}
