export class KeyedSerialQueue {
  readonly #tails = new Map<string, Promise<void>>();

  isPending(key: string): boolean {
    return this.#tails.has(key);
  }

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const predecessor = this.#tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tails.set(key, current);

    await predecessor.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release?.();
      if (this.#tails.get(key) === current) this.#tails.delete(key);
    }
  }
}
