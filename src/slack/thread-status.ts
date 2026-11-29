export interface ThreadStatus {
  show(): Promise<boolean>;
  clear(): Promise<void>;
}

interface StatusLane { tail: Promise<unknown>; owner?: symbol }

/** Status calls do not share the message delivery queue. Serialize status writes
 * only within a thread so a previous turn cannot clear the next turn's status. */
export class SlackThreadStatuses {
  readonly #lanes = new Map<string, StatusLane>();

  constructor(private readonly write: (channel: string, thread: string, status: string) => Promise<unknown>) {}

  forThread(channel: string, thread: string): ThreadStatus {
    const key = `${channel}:${thread}`;
    const owner = Symbol(key);
    let closed = false;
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
      show: () => closed ? Promise.resolve(false) : enqueue(async lane => {
        if (closed) return false;
        lane.owner = owner;
        try { await this.write(channel, thread, "працює…"); return true; }
        catch { return false; } // Some surfaces don't support assistant status.
      }),
      clear: () => {
        if (closed) return Promise.resolve();
        closed = true;
        if (!this.#lanes.has(key)) return Promise.resolve();
        return enqueue(async lane => {
          if (lane.owner !== owner) return;
          delete lane.owner;
          try { await this.write(channel, thread, ""); } catch { /* Slack expires status automatically. */ }
        });
      },
    };
  }
}
