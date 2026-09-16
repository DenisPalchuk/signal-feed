import { describe, expect, it } from "vitest";
import atom from "../fixtures/feeds/atom.xml?raw";
import jsonFeed from "../fixtures/feeds/json-feed.json?raw";
import rdf from "../fixtures/feeds/rdf.xml?raw";
import rss from "../fixtures/feeds/rss-2.xml?raw";
import { parseFeedDocument } from "../../src/spike";

describe("Feedsmith in the Workers runtime", () => {
  it.each([
    ["rss", rss, "Signal Feed RSS"],
    ["atom", atom, "Signal Feed Atom"],
    ["rdf", rdf, "Signal Feed RDF"],
    ["json", jsonFeed, "Signal Feed JSON"],
  ] as const)("parses %s", (format, document, title) => {
    expect(parseFeedDocument(document)).toEqual({ format, itemCount: 3, title });
  });
});
