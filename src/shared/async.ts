export type RetryContext = {
  attempt: number;
  remainingMs: number;
};

export type RetryOptions = {
  maxAttempts: number;
  totalBudgetMs: number;
  shouldRetry(error: unknown): boolean;
  retryDelayMs(error: unknown, attempt: number): number;
  delay?: (milliseconds: number) => Promise<void>;
  now?: () => number;
};

const defaultDelay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function retryTransient<T>(
  operation: (context: RetryContext) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive integer");
  }
  if (!Number.isFinite(options.totalBudgetMs) || options.totalBudgetMs <= 0) {
    throw new RangeError("totalBudgetMs must be positive");
  }

  const now = options.now ?? Date.now;
  const delay = options.delay ?? defaultDelay;
  const deadline = now() + options.totalBudgetMs;
  let lastError: unknown;

  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw lastError ?? new DOMException("Retry budget exhausted", "TimeoutError");
    }

    try {
      return await operation({ attempt, remainingMs });
    } catch (error) {
      lastError = error;
      if (attempt === options.maxAttempts || !options.shouldRetry(error)) {
        throw error;
      }

      const retryDelayMs = Math.max(0, options.retryDelayMs(error, attempt));
      if (!Number.isFinite(retryDelayMs) || retryDelayMs >= deadline - now()) {
        throw error;
      }
      await delay(retryDelayMs);
    }
  }

  throw new Error("Unreachable retry state");
}

export async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }

  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, values.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await mapper(values[index] as T, index);
      }
    }),
  );

  return results;
}
