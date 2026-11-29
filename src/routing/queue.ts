/** A bridge has exactly one Pi process, so it needs only one FIFO lane. */
export class SerialQueue {
  #tail: Promise<unknown> | undefined;

  get pending(): boolean { return this.#tail !== undefined; }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.#tail;
    const task = Promise.resolve(predecessor).catch(() => undefined).then(operation);
    this.#tail = task;
    try { return await task; }
    finally { if (this.#tail === task) this.#tail = undefined; }
  }
}
