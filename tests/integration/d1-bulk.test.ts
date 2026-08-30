import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertSpikeArticles, makeSpikeArticles } from "../../src/spike";

describe("native D1 JSON bulk insert", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM spike_articles").run();
  });

  it("inserts 2,000 keys atomically and ignores a full replay", async () => {
    const articles = makeSpikeArticles(2_000);

    expect(await insertSpikeArticles(env.DB, articles)).toBe(2_000);
    expect(await insertSpikeArticles(env.DB, articles)).toBe(0);

    const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM spike_articles").first<{ count: number }>();
    expect(row?.count).toBe(2_000);
  });
});
