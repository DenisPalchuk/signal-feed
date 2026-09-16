import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import atom from "../fixtures/feeds/atom.xml?raw";
import jsonFeed from "../fixtures/feeds/json-feed.json?raw";
import rdf from "../fixtures/feeds/rdf.xml?raw";
import rss from "../fixtures/feeds/rss-2.xml?raw";
import { insertSpikeArticles, makeSpikeArticles, parseFeedDocument } from "../../src/spike";

const fixtures = [rss, atom, rdf, jsonFeed] as const;

describe("quota spike", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  it.each([10, 25, 40])("benchmarks parsing %i feeds", (feedCount) => {
    const documents = Array.from({ length: feedCount }, (_, index) => fixtures[index % fixtures.length]!);
    const samples: number[] = [];
    let parsedItems = 0;

    for (let run = 0; run < 25; run += 1) {
      const start = performance.now();
      for (const document of documents) {
        parsedItems += parseFeedDocument(document).itemCount;
      }
      samples.push(performance.now() - start);
    }

    samples.sort((left, right) => left - right);
    const p50 = samples[Math.floor(samples.length * 0.5)]!;
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    const bytes = documents.reduce((total, document) => total + new TextEncoder().encode(document).byteLength, 0);

    console.log(JSON.stringify({ benchmark: "parse", feedCount, itemsPerRun: parsedItems / 25, bytesPerRun: bytes, p50Ms: p50, p95Ms: p95 }));
    expect(parsedItems).toBe(feedCount * 3 * 25);
  });

  it("benchmarks a 2,000-item D1 insert and replay", async () => {
    await env.DB.prepare("DELETE FROM spike_articles").run();
    const articles = makeSpikeArticles(2_000);
    const payloadBytes = new TextEncoder().encode(JSON.stringify(articles)).byteLength;

    const insertStart = performance.now();
    const inserted = await insertSpikeArticles(env.DB, articles);
    const insertMs = performance.now() - insertStart;
    const replayStart = performance.now();
    const replayed = await insertSpikeArticles(env.DB, articles);
    const replayMs = performance.now() - replayStart;

    console.log(JSON.stringify({ benchmark: "d1-bulk", items: 2_000, payloadBytes, insertMs, replayMs, d1Queries: 2, inserted, replayed }));
    expect({ inserted, replayed }).toEqual({ inserted: 2_000, replayed: 0 });
  });
});
