import { tracing } from "cloudflare:workers";

export type TraceAttributes = Readonly<Record<string, boolean | number | string | undefined>>;
export type Tracer = Pick<Tracing, "enterSpan">;

const noopSpan = {
  isTraced: false,
  setAttribute() {
    return this;
  },
  setAttributes() {
    return this;
  },
  end() {},
} as Span;

export const noopTracer: Tracer = {
  enterSpan(_name, callback, ...args) {
    return callback(noopSpan, ...args);
  },
};

export const workerTracer: Tracer = tracing;

function setAttributes(span: Span, attributes: TraceAttributes): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      span.setAttribute(key, value);
    }
  }
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function traceAsync<T>(
  tracer: Tracer,
  name: string,
  attributes: TraceAttributes,
  operation: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.enterSpan(name, async (span) => {
    setAttributes(span, attributes);
    try {
      const result = await operation(span);
      span.setAttribute("operation.status", "succeeded");
      return result;
    } catch (error) {
      span.setAttribute("operation.status", "failed");
      span.setAttribute("error.type", errorType(error));
      throw error;
    }
  });
}
