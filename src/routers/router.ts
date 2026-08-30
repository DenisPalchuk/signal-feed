import { MethodNotAllowedError, NotFoundError } from "../shared/errors";

export type RequestContext = {
  params: Readonly<Record<string, string | undefined>>;
  requestId: string;
};

export type RouteHandler = (
  request: Request,
  context: RequestContext,
) => Promise<Response> | Response;

export type RouteDefinition = {
  handler: RouteHandler;
  method: string;
  path: string;
};

export type ContextualRequestHandler = (
  request: Request,
  context: Omit<RequestContext, "params">,
) => Promise<Response>;

type CompiledRoute = RouteDefinition & {
  pattern: URLPattern;
};

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export function createRouteDispatcher(routes: readonly RouteDefinition[]): ContextualRequestHandler {
  const compiled: CompiledRoute[] = routes.map((route) => ({
    ...route,
    method: route.method.toUpperCase(),
    pattern: new URLPattern({ pathname: route.path }),
  }));

  return async (request, context) => {
    const url = new URL(request.url);
    const pathMatches = compiled.flatMap((route) => {
      const result = route.pattern.exec(url);
      return result === null ? [] : [{ route, params: result.pathname.groups }];
    });

    if (pathMatches.length === 0) {
      throw new NotFoundError();
    }

    const match = pathMatches.find(({ route }) => route.method === request.method.toUpperCase());
    if (match === undefined) {
      throw new MethodNotAllowedError(uniqueSorted(pathMatches.map(({ route }) => route.method)));
    }

    return match.route.handler(request, { ...context, params: match.params });
  };
}
