import { SlackDeliveryQueue } from "./delivery-queue.js";

export interface ThreadStatus {
  show(waiting?: boolean): Promise<boolean>;
  clear(): Promise<void>;
}

interface StatusLane { tail: Promise<unknown>; owner?: symbol; legacy?: boolean }
type StatusWriter = (channel: string, thread: string, status: string) => Promise<unknown>;

/** Keep status API retries separate from message delivery. Serialize lifecycle
 * changes per thread so an old turn cannot clear the new turn's indicator. */
export class SlackThreadStatuses {
  readonly #lanes = new Map<string, StatusLane>();
  readonly #requests = new SlackDeliveryQueue(0);

  constructor(private readonly write: StatusWriter, private readonly fallback?: StatusWriter,
    private readonly onClearFailure?: () => void) {}

  close(): void { this.#requests.close(); }

  async #write(lane: StatusLane, channel: string, thread: string, status: string, signal?: AbortSignal): Promise<void> {
    if (!lane.legacy) {
      try { await this.#requests.send("agentStatus", () => this.write(channel, thread, status), signal); return; }
      catch (error) {
        const code = (error as { data?: { error?: string } } | undefined)?.data?.error;
        if (!this.fallback || !code || !["unknown_method", "feature_not_enabled", "not_allowed_token_type",
          "missing_scope", "unsupported_channel_type", "invalid_arguments", "not_available"].includes(code)) throw error;
        lane.legacy = true;
      }
    }
    const text = status === "active" ? "" : status === "suspended" ? "очікує відповіді…" : "працює…";
    await this.#requests.send("assistantStatus", () => this.fallback!(channel, thread, text), signal);
  }

  forThread(channel: string, thread: string): ThreadStatus {
    const key = `${channel}:${thread}`;
    const owner = Symbol(key);
    const stop = new AbortController();
    const enqueue = <T>(operation: (lane: StatusLane) => Promise<T>): Promise<T> => {
      const lane = this.#lanes.get(key) ?? { tail: Promise.resolve() };
      this.#lanes.set(key, lane);
      const result = lane.tail.then(() => operation(lane));
      lane.tail = result;
      const clean = () => {
        if (this.#lanes.get(key) === lane && lane.tail === result && !lane.owner) this.#lanes.delete(key);
      };
      void result.then(clean, clean);
      return result;
    };
    return {
      show: (waiting = false) => stop.signal.aborted ? Promise.resolve(false) : enqueue(async lane => {
        if (stop.signal.aborted) return false;
        lane.owner = owner;
        try { await this.#write(lane, channel, thread, waiting ? "suspended" : "processing", stop.signal); return true; }
        catch { return false; } // Some surfaces don't support assistant status.
      }),
      clear: () => {
        if (stop.signal.aborted) return Promise.resolve();
        stop.abort();
        if (!this.#lanes.has(key)) return Promise.resolve();
        return enqueue(async lane => {
          if (lane.owner !== owner) return;
          delete lane.owner;
          try { await this.#write(lane, channel, thread, "active"); }
          catch { this.onClearFailure?.(); }
        });
      },
    };
  }
}
