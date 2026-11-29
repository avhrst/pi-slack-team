const DEFAULT_RETRY_DELAY_MS = 1_000;

function retryDelay(error: unknown): number | undefined {
  const record = error as { code?: unknown; retryAfter?: unknown; statusCode?: number; data?: { error?: unknown } } | undefined;
  if (!record) return undefined;
  const transient = record.code === "slack_webapi_rate_limited_error" || record.data?.error === "ratelimited" ||
    record.code === "slack_webapi_request_error" || (record.code === "slack_webapi_http_error" &&
      (record.statusCode === 429 || (record.statusCode ?? 0) >= 500));
  return transient ? (typeof record.retryAfter === "number" && record.retryAfter >= 0 ? record.retryAfter * 1_000 : DEFAULT_RETRY_DELAY_MS) : undefined;
}

function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Share pacing across Slack posts/edits; never blindly retry ambiguous posts. */
export class SlackDeliveryQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #nextAt = 0;
  readonly #cooldowns = new Map<string, number>();
  readonly #stop = new AbortController();

  constructor(readonly intervalMs = 1_250) {}

  send<T>(method: "post" | "update", operation: () => Promise<T>, signal?: AbortSignal, safePost = false): Promise<T> {
    const combined = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    const result = this.#tail.then(async () => {
      for (let attempt = 1; ; attempt++) {
        combined.throwIfAborted();
        const delay = Math.max(this.#nextAt, this.#cooldowns.get(method) ?? 0) - Date.now();
        if (delay > 0) await sleep(delay, combined);
        combined.throwIfAborted();
        this.#nextAt = Date.now() + this.intervalMs;
        try { return await operation(); }
        catch (error) {
          const delay = retryDelay(error);
          if (delay !== undefined) this.#cooldowns.set(method, Date.now() + delay);
          if (delay === undefined || attempt >= 3 || (safePost && method === "post" && !confirmedRejection(error))) throw error;
        }
      }
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  close(): void { this.#stop.abort(); }
}

function confirmedRejection(error: unknown): boolean {
  const value = error as { code?: string; statusCode?: number; data?: { error?: string } } | undefined;
  return value?.code === "slack_webapi_rate_limited_error" || value?.statusCode === 429 || value?.data?.error === "ratelimited";
}
