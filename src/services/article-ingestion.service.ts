import type { Article } from "../entities/article";
import type { Feed } from "../entities/feed";
import type { ArticlesDao, ArticleInsertResult } from "../dao/articles.dao";
import type { ParsedFeedItem } from "../sdk/rss/rss.types";
import type { ArticleNormalizationService } from "./article-normalization.service";

export type PreparedFeedArticles = {
  articles: Article[];
  itemsReceived: number;
  itemsSkipped: number;
  itemsValid: number;
};

type ArticleIngestionDependencies = {
  articlesDao: Pick<ArticlesDao, "insertNew">;
  normalizationService: Pick<ArticleNormalizationService, "normalize">;
};

export class ArticleIngestionService {
  readonly #articlesDao: Pick<ArticlesDao, "insertNew">;
  readonly #normalizationService: Pick<ArticleNormalizationService, "normalize">;

  constructor({ articlesDao, normalizationService }: ArticleIngestionDependencies) {
    this.#articlesDao = articlesDao;
    this.#normalizationService = normalizationService;
  }

  async prepare(
    feed: Pick<Feed, "id" | "language">,
    items: readonly ParsedFeedItem[],
  ): Promise<PreparedFeedArticles> {
    const normalized = await Promise.all(
      items.map((item) => this.#normalizationService.normalize(feed, item)),
    );
    const articles = normalized.filter((article): article is Article => article !== null);

    return {
      articles,
      itemsReceived: items.length,
      itemsSkipped: items.length - articles.length,
      itemsValid: articles.length,
    };
  }

  async insertNew(articles: readonly Article[]): Promise<ArticleInsertResult> {
    if (articles.length === 0) {
      return { attempted: 0, inserted: 0, duplicates: 0, chunks: 0 };
    }
    return this.#articlesDao.insertNew(articles);
  }
}
