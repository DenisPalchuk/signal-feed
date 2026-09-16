export type ApplicationErrorCode =
  | "CONFIG_INVALID"
  | "FEED_NOT_FOUND"
  | "FEED_URL_ALREADY_EXISTS"
  | "INTERNAL_ERROR"
  | "INVALID_REQUEST"
  | "METHOD_NOT_ALLOWED"
  | "NOT_FOUND"
  | "UNAUTHORIZED";

export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode;
  readonly headers: Headers;
  readonly status: number;

  constructor(
    code: ApplicationErrorCode,
    message: string,
    status: number,
    options: { cause?: unknown; headers?: HeadersInit } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ApplicationError";
    this.code = code;
    this.status = status;
    this.headers = new Headers(options.headers);
  }
}

export class ConfigError extends ApplicationError {
  constructor(field: string, reason: string) {
    super("CONFIG_INVALID", `Invalid configuration for ${field}: ${reason}`, 500);
    this.name = "ConfigError";
  }
}

export class NotFoundError extends ApplicationError {
  constructor() {
    super("NOT_FOUND", "Route not found", 404);
    this.name = "NotFoundError";
  }
}

export class MethodNotAllowedError extends ApplicationError {
  constructor(allowedMethods: readonly string[]) {
    super("METHOD_NOT_ALLOWED", "Method not allowed", 405, {
      headers: { Allow: allowedMethods.join(", ") },
    });
    this.name = "MethodNotAllowedError";
  }
}

export class InvalidRequestError extends ApplicationError {
  constructor(message: string) {
    super("INVALID_REQUEST", message, 400);
    this.name = "InvalidRequestError";
  }
}

export class UnauthorizedError extends ApplicationError {
  constructor() {
    super("UNAUTHORIZED", "Valid bearer token required", 401, {
      headers: { "WWW-Authenticate": "Bearer" },
    });
    this.name = "UnauthorizedError";
  }
}

export class FeedNotFoundError extends ApplicationError {
  constructor() {
    super("FEED_NOT_FOUND", "Feed not found", 404);
    this.name = "FeedNotFoundError";
  }
}

export class FeedUrlAlreadyExistsError extends ApplicationError {
  constructor() {
    super("FEED_URL_ALREADY_EXISTS", "Feed URL is already registered", 409);
    this.name = "FeedUrlAlreadyExistsError";
  }
}
