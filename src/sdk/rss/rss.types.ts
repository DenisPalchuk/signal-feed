export type ParsedFeedItem = {
  guid: string | null;
  url: string | null;
  title: string | null;
  description: string | null;
  author: string | null;
  publishedAt: string | null;
};

export type FeedFetchResult =
  | {
      kind: "not-modified";
      etag: string | null;
      lastModified: string | null;
    }
  | {
      kind: "parsed";
      finalUrl: string;
      etag: string | null;
      lastModified: string | null;
      items: ParsedFeedItem[];
    };
