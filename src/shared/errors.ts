export type ApplicationErrorCode =
  | "CONFIG_INVALID"
  | "INTERNAL_ERROR"
  | "METHOD_NOT_ALLOWED"
  | "NOT_FOUND";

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
