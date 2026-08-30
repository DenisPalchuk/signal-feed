import { InvalidRequestError } from "../shared/errors";

const MAX_JSON_BODY_BYTES = 16_384;

export type JsonObject = Record<string, unknown>;

function invalid(message: string): never {
  throw new InvalidRequestError(message);
}

export async function readJsonObject(request: Request): Promise<JsonObject> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    invalid("Content-Type must be application/json");
  }
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
    invalid("JSON body is too large");
  }
  if (request.body === null) {
    invalid("JSON body is required");
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let byteCount = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        break;
      }
      byteCount += value.byteLength;
      if (byteCount > MAX_JSON_BODY_BYTES) {
        await reader.cancel();
        invalid("JSON body is too large");
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof InvalidRequestError) {
      throw error;
    }
    invalid("Request body could not be read");
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid("Request body must contain valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid("Request body must be a JSON object");
  }
  return value as JsonObject;
}

export function assertAllowedKeys(value: JsonObject, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  const unexpected = Object.keys(value).filter((key) => !allowedSet.has(key)).sort();
  if (unexpected.length > 0) {
    invalid(`Unexpected field: ${unexpected[0] as string}`);
  }
}

export function requiredString(
  value: JsonObject,
  field: string,
  maximumLength: number,
): string {
  const candidate = value[field];
  if (typeof candidate !== "string") {
    invalid(`${field} must be a string`);
  }
  const normalized = candidate.trim();
  if (normalized.length === 0 || normalized.length > maximumLength) {
    invalid(`${field} must contain 1 to ${maximumLength} characters`);
  }
  return normalized;
}

export function nullableString(
  value: JsonObject,
  field: string,
  maximumLength: number,
): string | null {
  const candidate = value[field];
  if (candidate === null) {
    return null;
  }
  return requiredString(value, field, maximumLength);
}

export function httpUrl(value: JsonObject, field: string): string {
  const candidate = requiredString(value, field, 2_048);
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    invalid(`${field} must be a valid URL`);
  }
  if (!(["http:", "https:"] as const).some((protocol) => url.protocol === protocol)) {
    invalid(`${field} must use http or https`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    invalid(`${field} must not contain credentials`);
  }
  url.hash = "";
  url.searchParams.sort();
  const normalized = url.toString();
  if (normalized.length > 2_048) {
    invalid(`${field} must contain at most 2048 characters`);
  }
  return normalized;
}

export function nullableHttpUrl(value: JsonObject, field: string): string | null {
  return value[field] === null ? null : httpUrl(value, field);
}

export function sourceWeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    invalid("sourceWeight must be a finite number from 0 through 1");
  }
  return value;
}

export function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    invalid(`${field} must be a boolean`);
  }
  return value;
}

export function boundedLimit(raw: string | null, defaultValue: number): number {
  if (raw === null) {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    invalid("limit must be an integer from 1 through 100");
  }
  return value;
}

export function assertQueryKeys(url: URL, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of new Set(url.searchParams.keys())) {
    if (!allowedSet.has(key) || url.searchParams.getAll(key).length !== 1) {
      invalid(`Invalid query parameter: ${key}`);
    }
  }
}
