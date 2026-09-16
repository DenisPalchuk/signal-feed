import { describe, expect, it, vi } from "vitest";
import { traceAsync, type Tracer } from "../../src/shared/tracing";

function recordingTracer(attributes: Map<string, boolean | number | string>): Tracer {
  const span = {
    isTraced: true,
    setAttribute(key: string, value: boolean | number | string) {
      attributes.set(key, value);
      return this;
    },
    setAttributes() {
      return this;
    },
    end() {},
  } as Span;

  return {
    enterSpan(_name, callback, ...args) {
      return callback(span, ...args);
    },
  };
}

describe("traceAsync", () => {
  it("records bounded attributes and a successful outcome", async () => {
    const attributes = new Map<string, boolean | number | string>();
    const operation = vi.fn(async () => "done");

    await expect(traceAsync(
      recordingTracer(attributes),
      "pipeline.phase",
      { "pipeline.run_id": "run-1", omitted: undefined },
      operation,
    )).resolves.toBe("done");

    expect(attributes).toEqual(new Map([
      ["pipeline.run_id", "run-1"],
      ["operation.status", "succeeded"],
    ]));
  });

  it("records only the error type and rethrows the original error", async () => {
    const attributes = new Map<string, boolean | number | string>();
    const error = new TypeError("sensitive upstream detail");

    await expect(traceAsync(
      recordingTracer(attributes),
      "pipeline.phase",
      { "pipeline.run_id": "run-2" },
      async () => {
        throw error;
      },
    )).rejects.toBe(error);

    expect(attributes.get("operation.status")).toBe("failed");
    expect(attributes.get("error.type")).toBe("TypeError");
    expect(JSON.stringify([...attributes])).not.toContain("sensitive upstream detail");
  });
});
