import type { Feed } from "../entities/feed";
import type {
  CreateFeedInput,
  FeedsService,
  UpdateFeedInput,
} from "../services/feeds.service";
import { InvalidRequestError } from "../shared/errors";
import type { RouteDefinition } from "./router";
import {
  assertAllowedKeys,
  assertQueryKeys,
  booleanValue,
  boundedLimit,
  httpUrl,
  nullableHttpUrl,
  nullableString,
  readJsonObject,
  requiredString,
  sourceWeight,
} from "./validation";

const CREATE_FIELDS = [
  "category",
  "language",
  "name",
  "rssUrl",
  "siteUrl",
  "sourceWeight",
] as const;
const UPDATE_FIELDS = [
  "category",
  "enabled",
  "language",
  "name",
  "siteUrl",
  "sourceWeight",
] as const;

function hasOwn(value: object, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, field);
}

function createInput(value: Record<string, unknown>): CreateFeedInput {
  assertAllowedKeys(value, CREATE_FIELDS);
  return {
    name: requiredString(value, "name", 200),
    rssUrl: httpUrl(value, "rssUrl"),
    siteUrl: hasOwn(value, "siteUrl") ? nullableHttpUrl(value, "siteUrl") : null,
    category: hasOwn(value, "category") ? nullableString(value, "category", 100) : null,
    language: hasOwn(value, "language") ? nullableString(value, "language", 32) : null,
    sourceWeight: hasOwn(value, "sourceWeight") ? sourceWeight(value.sourceWeight) : 1,
  };
}

function updateInput(value: Record<string, unknown>): UpdateFeedInput {
  assertAllowedKeys(value, UPDATE_FIELDS);
  if (Object.keys(value).length === 0) {
    throw new InvalidRequestError("At least one mutable field is required");
  }
  const input: UpdateFeedInput = {};
  if (hasOwn(value, "name")) input.name = requiredString(value, "name", 200);
  if (hasOwn(value, "siteUrl")) input.siteUrl = nullableHttpUrl(value, "siteUrl");
  if (hasOwn(value, "category")) input.category = nullableString(value, "category", 100);
  if (hasOwn(value, "language")) input.language = nullableString(value, "language", 32);
  if (hasOwn(value, "sourceWeight")) input.sourceWeight = sourceWeight(value.sourceWeight);
  if (hasOwn(value, "enabled")) input.enabled = booleanValue(value.enabled, "enabled");
  return input;
}

function encodeCursor(id: string): string {
  return btoa(id).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  try {
    const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
    const padding = "=".repeat((4 - (normalized.length % 4)) % 4);
    const decoded = atob(normalized + padding);
    if (decoded.length === 0 || decoded.length > 100 || encodeCursor(decoded) !== value) {
      throw new Error("invalid cursor");
    }
    return decoded;
  } catch {
    throw new InvalidRequestError("cursor is invalid");
  }
}

function feedId(params: Readonly<Record<string, string | undefined>>): string {
  const id = params.id;
  if (id === undefined || id.length === 0 || id.length > 100) {
    throw new InvalidRequestError("Feed id is invalid");
  }
  return id;
}

function parseEnabled(value: string | null): boolean | null {
  if (value === null) return null;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new InvalidRequestError("enabled must be true or false");
}

export function createFeedRoutes(
  feedsService: Pick<FeedsService, "create" | "disable" | "list" | "update">,
): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/api/feeds",
      async handler(request) {
        const url = new URL(request.url);
        assertQueryKeys(url, ["cursor", "enabled", "limit"]);
        const limit = boundedLimit(url.searchParams.get("limit"), 50);
        const feeds = await feedsService.list({
          afterId: decodeCursor(url.searchParams.get("cursor")),
          enabled: parseEnabled(url.searchParams.get("enabled")),
          limit: limit + 1,
        });
        let nextCursor: string | null = null;
        if (feeds.length > limit) {
          feeds.pop();
          nextCursor = encodeCursor((feeds.at(-1) as Feed).id);
        }
        return Response.json({ feeds, nextCursor });
      },
    },
    {
      method: "POST",
      path: "/api/feeds",
      async handler(request) {
        const feed = await feedsService.create(createInput(await readJsonObject(request)));
        return Response.json(feed, {
          headers: { Location: `/api/feeds/${feed.id}` },
          status: 201,
        });
      },
    },
    {
      method: "PATCH",
      path: "/api/feeds/:id",
      async handler(request, context) {
        const feed = await feedsService.update(
          feedId(context.params),
          updateInput(await readJsonObject(request)),
        );
        return Response.json(feed);
      },
    },
    {
      method: "DELETE",
      path: "/api/feeds/:id",
      async handler(_request, context) {
        await feedsService.disable(feedId(context.params));
        return new Response(null, { status: 204 });
      },
    },
  ];
}
