import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { PiEvent } from "../pi/events.js";
import { deadlineExpired } from "./deadline.js";
import { steeringRequestSchema, type RunRequest, type SteeringRequest } from "./protocol.js";

/** Only edits belonging to this exact Slack request may enter its Pi queue. */
function matches(run: RunRequest, edit: SteeringRequest): boolean {
  const a = run.origin;
  const b = edit.origin;
  return run.id === edit.runId && a.kind === "slack" && b.kind === "slack" &&
    a.teamId === b.teamId && a.appId === b.appId && a.channelId === b.channelId &&
    a.threadTs === b.threadTs && a.userId === b.userId &&
    !deadlineExpired(run.expiresAt) && edit.expiresAt > Date.now();
}

/** Bound to a single managed sender, never a later local or remote prompt. */
export class SteeringReceiver {
  readonly #seen = new Set<string>();
  readonly #prefix: string;
  #closed = false;
  #pending: Promise<void> | undefined;
  constructor(private readonly run: RunRequest, private readonly session: AgentSession,
    private readonly publish: (event: PiEvent) => void) {
    this.#prefix = `[Pi team clarification for ${run.id}]`;
  }

  get ready(): boolean { return !this.#closed && !this.#pending && this.session.isStreaming; }

  receive(id: string, value: unknown): void {
    if (!this.ready || this.#seen.has(id)) return;
    this.#seen.add(id);
    const packet = steeringRequestSchema.safeParse(value);
    const acknowledge = (accepted: boolean) => this.publish({ type: "steer_result", id, accepted });
    if (!packet.success || packet.data.id !== id || !matches(this.run, packet.data)) {
      acknowledge(false);
      return;
    }
    const prompt = [this.#prefix,
      "The same authenticated Slack user is updating the current task. Apply this correction to the remaining work.",
      "Keep the original Slack authorization and do not repeat completed actions. User input follows:", "",
      packet.data.text].join("\n");
    // source=extension bypasses the managed pane's separate local-operator queue.
    // steer() never starts a fresh prompt if the original run finishes mid-input.
    this.#pending = this.session.steer(prompt, undefined, { source: "extension" })
      .then(result => acknowledge(result === "queued"), () => acknowledge(false))
      .finally(() => { this.#pending = undefined; });
  }

  async flush(): Promise<void> { await this.#pending; }

  close(): void {
    this.#closed = true;
    // Pi can retain undelivered steering after an abort. Local operator input
    // and !queue jobs are held separately, outside this managed session queue.
    if (this.session.getSteeringMessages().some(text => text.startsWith(this.#prefix))) this.session.clearQueue();
  }
}
