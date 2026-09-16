import { describe, expect, it } from "vitest";
import { mapConcurrent, retryTransient } from "../../src/shared/async";

describe("bounded async helpers", () => {
  it("maps in input order without exceeding concurrency", async () => {
    let active = 0;
    let peak = 0;
    const results = await mapConcurrent([4, 3, 2, 1], 2, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return value * 2;
    });

    expect(results).toEqual([8, 6, 4, 2]);
    expect(peak).toBe(2);
  });

  it("retries only errors accepted by policy", async () => {
    let attempts = 0;
    const value = await retryTransient(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("transient");
        return "ok";
      },
      {
        maxAttempts: 3,
        totalBudgetMs: 1_000,
        shouldRetry: () => true,
        retryDelayMs: () => 1,
        delay: async () => undefined,
      },
    );
    expect(value).toBe("ok");
    expect(attempts).toBe(3);

    let permanentAttempts = 0;
    await expect(
      retryTransient(
        async () => {
          permanentAttempts += 1;
          throw new Error("permanent");
        },
        {
          maxAttempts: 3,
          totalBudgetMs: 1_000,
          shouldRetry: () => false,
          retryDelayMs: () => 0,
        },
      ),
    ).rejects.toThrow("permanent");
    expect(permanentAttempts).toBe(1);
  });
});
