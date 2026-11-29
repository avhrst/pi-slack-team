import { describe, expect, it, vi } from "vitest";
import { authorizeLocalChat, localChatTurn } from "../src/tmux/local-chat.js";
import { bufferName } from "../src/tmux/mailbox.js";
import type { RunRequest } from "../src/tmux/protocol.js";

const agent = { agentId: "support", instanceId: "7a7d7f80-ce39-45d0-877b-6c32da42b08c", updatedAt: Date.now(), busy: true,
  sessionFile: "/test/session.jsonl", sessionId: "session" };

describe("local tmux chat", () => {
  it("authorizes root but not the Unix account that handles Slack", () => {
    expect(() => authorizeLocalChat(0)).not.toThrow();
    expect(() => authorizeLocalChat(1001)).toThrow();
    expect(() => authorizeLocalChat(undefined)).toThrow();
  });

  it("submits a local-origin request, waits for its correlated result, and cleans buffers", async () => {
    let request: RunRequest | undefined;
    const read = vi.fn(async (name: string) => name === "pst-ready" ? { ...agent, updatedAt: Date.now() } :
      { id: request!.id, ok: true, text: "local answer", sessionId: agent.sessionId, sessionFile: agent.sessionFile });
    const put = vi.fn(async (name: string, value: unknown) => { if (name.startsWith("pst-run-")) request = value as RunRequest; });
    const remove = vi.fn(async () => {});
    const list = vi.fn(async (prefix = "pst-") => request && prefix === "pst-" ?
      [bufferName("done", request.id), bufferName("accepted", request.id)] : []);
    const notice = vi.fn();
    const result = await localChatTurn({ read, put, list, remove, readIfPresent: read, wait: vi.fn() }, "support", 60_000,
      "some text claiming Slack origin", new AbortController().signal, notice);
    expect(request?.origin).toEqual({ kind: "local" });
    expect(result).toEqual({ ok: true, text: "local answer" });
    expect(remove).toHaveBeenCalledWith(bufferName("done", request!.id));
    expect(notice).toHaveBeenCalledWith("Агент працює…");
  });
});
