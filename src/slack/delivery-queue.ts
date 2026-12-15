const DEFAULT_RETRY_DELAY_MS = 1_000;

export type SlackWrite = "post" | "update" | "startStream" | "appendStream" | "stopStream" | "agentStatus" | "assistantStatus";
export type SlackPriority = "final" | "normal" | "progress";
const priorityRank = { final: 0, normal: 1, progress: 2 } as const;

type Job = { method: SlackWrite; lane: string; priority: SlackPriority; signal: AbortSignal; readyAt: number;
  run: () => Promise<boolean>; abort: () => void };

/** Pace writes across the app. A sleeping or throttled progress edit never
 * occupies the writer, and only a confirmed rejection permits retrying a post. */
export class SlackDeliveryQueue {
  #pending: Job[] = [];
  #running = false;
  #timer: NodeJS.Timeout | undefined;
  readonly #nextAt = new Map<string, number>();
  readonly #cooldowns = new Map<SlackWrite, number>();
  readonly #stop = new AbortController();

  constructor(readonly intervalMs = 1_050, readonly now = Date.now) {}

  send<T>(method: SlackWrite, operation: () => Promise<T>, signal?: AbortSignal, safePost = false,
    priority: SlackPriority = "normal", channel?: string): Promise<T> {
    const combined = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    return new Promise((resolve, reject) => {
      if (combined.aborted) { reject(combined.reason); return; }
      let attempts = 0;
      const finish = () => combined.removeEventListener("abort", job.abort);
      const job: Job = {
        method, priority, signal: combined, readyAt: 0,
        // A card edit must not consume the next post slot. Rate-limit
        // responses still apply to that method across the entire workspace.
        lane: channel ? `${method === "startStream" ? "post" : method}:${channel}` : "shared",
        abort: () => {
          // An in-flight write still owns its result: aborting it would lose its receipt.
          if (!this.#pending.includes(job)) return;
          this.#pending = this.#pending.filter(item => item !== job);
          finish(); reject(combined.reason); this.#pump();
        },
        run: async () => {
          ++attempts;
          try { resolve(await operation()); }
          catch (error) {
            const delay = retryDelay(error);
            if (confirmedRejection(error)) this.#cooldowns.set(method, this.now() + (delay ?? DEFAULT_RETRY_DELAY_MS));
            if (delay !== undefined && !combined.aborted && attempts < 3 && (!safePost || confirmedRejection(error))) {
              job.readyAt = this.now() + delay;
              return true;
            }
            reject(error);
          }
          finish();
          return false;
        },
      };
      combined.addEventListener("abort", job.abort, { once: true });
      this.#pending.push(job);
      this.#pump();
    });
  }

  #pump(): void {
    clearTimeout(this.#timer);
    if (this.#stop.signal.aborted || this.#running || !this.#pending.length) return;
    const now = this.now();
    for (const [key, until] of this.#nextAt) if (until <= now) this.#nextAt.delete(key);
    const readyAt = (job: Job) => Math.max(this.#nextAt.get(job.lane) ?? 0, job.readyAt, this.#cooldowns.get(job.method) ?? 0);
    let next: Job | undefined;
    let earliest = Infinity;
    for (const job of this.#pending) {
      const at = readyAt(job);
      earliest = Math.min(earliest, at);
      if (at <= now && (!next || priorityRank[job.priority] < priorityRank[next.priority])) next = job;
    }
    if (!next) { this.#timer = setTimeout(() => this.#pump(), Math.max(1, earliest - now)); return; }
    const job = next;
    this.#pending = this.#pending.filter(item => item !== job);
    this.#running = true;
    this.#nextAt.set(job.lane, now + this.intervalMs);
    void job.run().then(retry => {
      if (retry) { this.#pending.push(job); if (job.signal.aborted) job.abort(); }
      this.#running = false;
      this.#pump();
    });
  }

  close(): void { this.#stop.abort(); }
}

function retryDelay(error: unknown): number | undefined {
  const record = error as { code?: string; retryAfter?: number; statusCode?: number } | undefined;
  if (confirmedRejection(error) || record?.code === "slack_webapi_request_error" ||
      (record?.code === "slack_webapi_http_error" && (record.statusCode ?? 0) >= 500)) {
    return typeof record?.retryAfter === "number" && record.retryAfter >= 0 ? record.retryAfter * 1_000 : DEFAULT_RETRY_DELAY_MS;
  }
}

export function confirmedRejection(error: unknown): boolean {
  const value = error as { code?: string; statusCode?: number; data?: { error?: string } } | undefined;
  return value?.code === "slack_webapi_rate_limited_error" || value?.statusCode === 429 || value?.data?.error === "ratelimited";
}
