import { describe, expect, it } from "vitest";
import rss from "../fixtures/feeds/rss-2.xml?raw";
import { fetchFeedDocuments } from "../../src/spike";

describe("feed fetch accounting", () => {
  it.each([10, 25, 40])("uses one external subrequest for each of %i feeds", async (count) => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls += 1;
      return new Response(rss, { headers: { "content-type": "application/rss+xml" } });
    };
    const urls = Array.from({ length: count }, (_, index) => `https://feed-${index}.example/rss`);

    const result = await fetchFeedDocuments(urls, fetchFn);

    expect(result.documents).toHaveLength(count);
    expect(result.subrequests).toBe(count);
    expect(calls).toBe(count);
  });
});
