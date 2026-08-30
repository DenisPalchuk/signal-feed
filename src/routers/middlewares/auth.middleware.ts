import { UnauthorizedError } from "../../shared/errors";
import type { ContextualRequestHandler } from "../router";

const encoder = new TextEncoder();

async function tokenDigest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function tokensEqual(supplied: string, expected: string): Promise<boolean> {
  const [suppliedDigest, expectedDigest] = await Promise.all([
    tokenDigest(supplied),
    tokenDigest(expected),
  ]);
  let difference = 0;
  for (let index = 0; index < expectedDigest.length; index += 1) {
    difference |= (suppliedDigest[index] as number) ^ (expectedDigest[index] as number);
  }
  return difference === 0;
}

function bearerToken(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  if (authorization === null) {
    return null;
  }
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  return match?.[1] ?? null;
}

export function withApiAuth(
  handler: ContextualRequestHandler,
  adminApiToken: string | null,
): ContextualRequestHandler {
  return async (request, context) => {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/api" && !pathname.startsWith("/api/")) {
      return handler(request, context);
    }

    const supplied = bearerToken(request);
    if (
      adminApiToken === null
      || supplied === null
      || !(await tokensEqual(supplied, adminApiToken))
    ) {
      throw new UnauthorizedError();
    }

    return handler(request, context);
  };
}
