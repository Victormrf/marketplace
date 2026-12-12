export type CircuitState = "closed" | "open" | "half_open";

export type CircuitBreakerOptions = {
  /** Consecutive counted failures that open the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before allowing one trial call. */
  openMs: number;
  now?: () => number;
  onStateChange?(state: CircuitState, previous: CircuitState): void;
};

export class CircuitOpenError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Circuit is open");
    this.name = "CircuitOpenError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Closed: calls pass and counted failures accumulate. Open: calls are rejected
 * without running. After `openMs`, the next call moves to half-open and is the
 * only trial allowed: success closes the circuit, a counted failure reopens it.
 *
 * An error that does not count (a valid answer from the dependency) resets the
 * consecutive failures, because the dependency did respond.
 */
export class CircuitBreaker {
  private current: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private trialRunning = false;
  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    this.now = options.now ?? Date.now;
  }

  get state(): CircuitState {
    return this.current;
  }

  get failures(): number {
    return this.consecutiveFailures;
  }

  /** Remaining open time, or 0 when the circuit is not open. */
  retryAfterMs(): number {
    if (this.current !== "open") {
      return 0;
    }

    return Math.max(this.openedAt + this.options.openMs - this.now(), 0);
  }

  async execute<T>(
    operation: () => Promise<T>,
    countsAsFailure: (error: unknown) => boolean,
  ): Promise<T> {
    this.admit();

    const trial = this.current === "half_open";

    if (trial) {
      this.trialRunning = true;
    }

    try {
      const result = await operation();

      this.onSuccess();

      return result;
    } catch (error) {
      if (countsAsFailure(error)) {
        this.onFailure();
      } else {
        this.onSuccess();
      }

      throw error;
    } finally {
      if (trial) {
        this.trialRunning = false;
      }
    }
  }

  private admit(): void {
    if (this.current === "open") {
      const remaining = this.retryAfterMs();

      if (remaining > 0) {
        throw new CircuitOpenError(remaining);
      }

      this.transition("half_open");
      return;
    }

    if (this.current === "half_open" && this.trialRunning) {
      throw new CircuitOpenError(0);
    }
  }

  private onSuccess(): void {
    this.consecutiveFailures = 0;

    if (this.current !== "closed") {
      this.transition("closed");
    }
  }

  private onFailure(): void {
    this.consecutiveFailures += 1;

    if (
      this.current === "half_open" ||
      this.consecutiveFailures >= this.options.failureThreshold
    ) {
      this.openedAt = this.now();
      this.transition("open");
    }
  }

  private transition(next: CircuitState): void {
    const previous = this.current;

    if (previous === next) {
      return;
    }

    this.current = next;

    try {
      this.options.onStateChange?.(next, previous);
    } catch {
      // Observers must not change the breaker decision.
    }
  }
}
