/** Pi lifecycle events carried over the private tmux mailbox. */
export type PiEvent = Record<string, unknown> & { type: string };
