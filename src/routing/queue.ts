/** A bridge has exactly one Pi process, so it needs only one FIFO lane. */
export class SerialQueue {
  readonly #waiting: Array<() => void> = [];
  #running = false;

  get pending(): boolean { return this.#running; }

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#running) {
      // Removing one waiter must never release the turn behind it early.
      await new Promise<void>((resolve, reject) => {
        const start = () => { signal?.removeEventListener("abort", cancel); resolve(); };
        const cancel = () => {
          this.#waiting.splice(this.#waiting.indexOf(start), 1);
          reject(signal!.reason);
        };
        this.#waiting.push(start);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    this.#running = true;
    try { return await operation(); }
    finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running = false;
    }
  }
}
