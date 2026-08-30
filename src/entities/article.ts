export const ARTICLE_STATUSES = ["NEW"] as const;

export type ArticleStatus = (typeof ARTICLE_STATUSES)[number];

export type Article = {
  id: string;
  articleKey: string;
  feedId: string;
  guid: string | null;
  url: string | null;
  normalizedUrl: string | null;
  urlHash: string | null;
  title: string;
  normalizedTitle: string;
  rssDescription: string | null;
  author: string | null;
  language: string | null;
  publishedAt: string | null;
  firstSeenAt: string;
  status: ArticleStatus;
  createdAt: string;
  updatedAt: string;
};
