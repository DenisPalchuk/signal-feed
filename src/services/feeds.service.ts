import type { FeedsDao, FeedUpdate } from "../dao/feeds.dao";
import type { Feed } from "../entities/feed";
import { FeedNotFoundError, FeedUrlAlreadyExistsError } from "../shared/errors";

export type CreateFeedInput = {
  category: string | null;
  language: string | null;
  name: string;
  rssUrl: string;
  siteUrl: string | null;
  sourceWeight: number;
};

export type UpdateFeedInput = FeedUpdate;

export type ListFeedsInput = {
  afterId: string | null;
  enabled: boolean | null;
  limit: number;
};

type FeedsServiceDependencies = {
  feedsDao: Pick<FeedsDao, "createIfAbsent" | "list" | "updateFields">;
  now?: () => Date;
  randomUuid?: () => string;
};

export class FeedsService {
  readonly #feedsDao: FeedsServiceDependencies["feedsDao"];
  readonly #now: () => Date;
  readonly #randomUuid: () => string;

  constructor(dependencies: FeedsServiceDependencies) {
    this.#feedsDao = dependencies.feedsDao;
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUuid = dependencies.randomUuid ?? (() => crypto.randomUUID());
  }

  async create(input: CreateFeedInput): Promise<Feed> {
    const now = this.#now().toISOString();
    const feed: Feed = {
      id: this.#randomUuid(),
      name: input.name,
      rssUrl: input.rssUrl,
      siteUrl: input.siteUrl,
      category: input.category,
      language: input.language,
      sourceWeight: input.sourceWeight,
      enabled: true,
      etag: null,
      lastModified: null,
      lastPolledAt: null,
      lastSuccessAt: null,
      errorCount: 0,
      lastErrorCode: null,
      createdAt: now,
      updatedAt: now,
    };

    if (!(await this.#feedsDao.createIfAbsent(feed))) {
      throw new FeedUrlAlreadyExistsError();
    }
    return feed;
  }

  async list(input: ListFeedsInput): Promise<Feed[]> {
    return this.#feedsDao.list(input);
  }

  async update(id: string, input: UpdateFeedInput): Promise<Feed> {
    const updated = await this.#feedsDao.updateFields(id, input, this.#now().toISOString());
    if (updated === null) {
      throw new FeedNotFoundError();
    }
    return updated;
  }

  async disable(id: string): Promise<void> {
    await this.update(id, { enabled: false });
  }
}
