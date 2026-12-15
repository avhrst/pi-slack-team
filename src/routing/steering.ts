import { randomUUID } from "node:crypto";
import type { IncomingSlackMessage } from "./chat-key.js";

export type SteeringResult = "accepted" | "closed" | "failed" | "unconfirmed";
interface Input {
  id: string;
  text?: string;
  sent: boolean;
  resolve: (result: SteeringResult) => void;
}

/** Owned by one running prompt. Never move an undelivered edit to another run. */
export class TurnSteering {
  readonly #inputs: Input[] = [];
  #closed = false;
  constructor(private readonly request: IncomingSlackMessage, private readonly signal: AbortSignal | undefined,
    private readonly accepted: () => void) {}

  matches(message: IncomingSlackMessage): boolean {
    const source = this.request;
    return !this.#closed && !this.signal?.aborted && !!message.threadTs &&
      message.teamId === source.teamId && message.appId === source.appId && message.userId === source.userId &&
      message.channelId === source.channelId && message.threadTs === (source.threadTs ?? source.ts) &&
      Number(message.ts) > Number(source.ts);
  }

  submit(prepare: () => Promise<string>): Promise<SteeringResult> {
    if (this.#closed || this.signal?.aborted) return Promise.resolve("closed");
    if (this.#inputs.length >= 32) return Promise.resolve("failed");
    return new Promise(resolve => {
      // Reserve order before asynchronous Slack attachment downloads.
      const input: Input = { id: randomUUID(), sent: false, resolve };
      this.#inputs.push(input);
      void Promise.resolve().then(prepare).then(text => {
        if (!text.trim() || text.length > 200_000) throw new Error("Invalid clarification");
        input.text = text;
      }).catch(() => {
        const index = this.#inputs.indexOf(input);
        if (index >= 0) this.#inputs.splice(index, 1);
        resolve("failed");
      });
    });
  }

  take(): { id: string; text: string } | undefined {
    const head = this.#inputs[0];
    if (this.signal?.aborted || !head?.text || head.sent) return;
    head.sent = true;
    return { id: head.id, text: head.text };
  }

  confirm(id: string, result: SteeringResult): boolean {
    const head = this.#inputs[0];
    if (!head?.sent || head.id !== id) return false;
    this.#inputs.shift();
    head.resolve(result);
    if (result === "accepted") this.accepted();
    return true;
  }

  close(): void {
    this.#closed = true;
    for (const input of this.#inputs.splice(0)) input.resolve(input.sent ? "unconfirmed" : "closed");
  }
}
