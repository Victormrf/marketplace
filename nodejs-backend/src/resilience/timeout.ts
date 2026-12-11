export type TimerHandle = unknown;

export type Timers = {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
};

export const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class OperationTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Operation did not finish within ${timeoutMs} ms`);
    this.name = "OperationTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Rejects with OperationTimeoutError when the operation does not settle in time.
 *
 * The underlying operation keeps running after the timeout: the provider ports
 * accept no cancellation signal, so only the caller stops waiting. A late result
 * or error from the operation is ignored.
 */
export function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  timers: Timers = realTimers,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const handle = timers.setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new OperationTimeoutError(timeoutMs));
      }
    }, timeoutMs);

    let running: Promise<T>;

    try {
      running = operation();
    } catch (error) {
      settled = true;
      timers.clearTimeout(handle);
      reject(error);
      return;
    }

    running.then(
      (value) => {
        if (!settled) {
          settled = true;
          timers.clearTimeout(handle);
          resolve(value);
        }
      },
      (error: unknown) => {
        if (!settled) {
          settled = true;
          timers.clearTimeout(handle);
          reject(error);
        }
      },
    );
  });
}
