import type { ContextualRequestHandler } from "../router";

export type FetchHandler = (request: Request) => Promise<Response>;

export function withRequestId(handler: ContextualRequestHandler): FetchHandler {
  return async (request) => {
    const requestId = crypto.randomUUID();
    const response = await handler(request, { requestId });
    const headers = new Headers(response.headers);
    headers.set("x-request-id", requestId);

    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}
