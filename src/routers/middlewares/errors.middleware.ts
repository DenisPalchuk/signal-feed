import { ApplicationError } from "../../shared/errors";
import type { Logger } from "../../shared/logger";
import type { ContextualRequestHandler } from "../router";

function errorResponse(error: ApplicationError, requestId: string): Response {
  const headers = new Headers(error.headers);
  headers.set("content-type", "application/json; charset=UTF-8");

  return new Response(
    JSON.stringify({
      error: {
        code: error.code,
        message: error.message,
        requestId,
      },
    }),
    { headers, status: error.status },
  );
}

export function withErrorHandling(
  handler: ContextualRequestHandler,
  logger: Logger,
): ContextualRequestHandler {
  return async (request, context) => {
    try {
      return await handler(request, context);
    } catch (error) {
      if (error instanceof ApplicationError) {
        if (error.status >= 500) {
          logger.error("request_failed", {
            code: error.code,
            method: request.method,
            requestId: context.requestId,
            status: error.status,
          });
        }
        return errorResponse(error, context.requestId);
      }

      logger.error("request_failed", {
        code: "INTERNAL_ERROR",
        method: request.method,
        requestId: context.requestId,
        status: 500,
      });
      return errorResponse(
        new ApplicationError("INTERNAL_ERROR", "Internal server error", 500),
        context.requestId,
      );
    }
  };
}
