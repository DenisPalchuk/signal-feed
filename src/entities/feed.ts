export type Feed = {
  id: string;
  name: string;
  rssUrl: string;
  siteUrl: string | null;
  category: string | null;
  language: string | null;
  sourceWeight: number;
  enabled: boolean;
  etag: string | null;
  lastModified: string | null;
  lastPolledAt: string | null;
  lastSuccessAt: string | null;
  errorCount: number;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
};
