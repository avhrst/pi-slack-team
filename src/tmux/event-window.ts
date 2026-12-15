import type { PiEvent } from "../pi/events.js";

interface SequencedEvent {
  sequence: number;
  event: PiEvent;
}

/**
 * Unpublished events for one run. Only mutable snapshots may be coalesced.
 * Structural events survive until persisted to immutable mailbox packets;
 * the consumer acknowledges those packets by removing them after reading.
 */
export class RunEventWindow {
  #events: SequencedEvent[] = [];
  #sequence = 0;

  constructor(private readonly limit = 16) {}

  get events(): readonly SequencedEvent[] {
    return this.#events;
  }

  get sequence(): number { return this.#sequence; }

  batch(): readonly SequencedEvent[] {
    let bytes = 0;
    return this.#events.slice(0, this.limit).filter((item) => {
      bytes += Buffer.byteLength(JSON.stringify(item));
      return bytes < 900_000;
    });
  }

  published(throughSequence: number): void {
    this.#events = this.#events.filter((item) => item.sequence > throughSequence);
  }

  push(event: PiEvent): void {
    // A snapshot supersedes every unpublished prefix. Never coalesce a public
    // commentary message or a structural tool event.
    if (event.type === "answer_preview" || event.type === "preview_reset") {
      this.#events = this.#events.filter(item => item.event.type !== "answer_preview");
    }
    if (event.type === "tool_execution_update" && typeof event.toolCallId === "string") {
      this.#events = this.#events.filter((item) =>
        item.event.type !== "tool_execution_update" || item.event.toolCallId !== event.toolCallId);
    }
    this.#events.push({ sequence: ++this.#sequence, event });
  }

  reset(): void {
    this.#events = [];
    this.#sequence = 0;
  }
}
