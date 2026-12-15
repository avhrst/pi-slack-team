import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentConfigSchema } from "../src/config/schema.js";
import { createLogger } from "../src/observability/logger.js";
import type { IncomingSlackMessage } from "../src/routing/chat-key.js";
import { ChatService } from "../src/routing/chat-service.js";
import { TurnSteering } from "../src/routing/steering.js";
import { Registry } from "../src/storage/registry.js";

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(close => close()); });
function setup(role: "worker" | "manager", appId: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "direct-slack-"));
  const config = agentConfigSchema.parse({ version: 1, agentId: role, role, expectedUnixUser: role, stateDir: dir,
    slack: { teamId: "TEAM", appId, allowedUserIds: ["UALICE", "UBOB"] }, pi: { cwd: dir, agentDir: dir, sessionDir: dir } });
  const registry = new Registry(path.join(dir, "state.sqlite"));
  cleanup.push(() => { registry.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const prompt = vi.fn(async () => ({ text: role, sessionFile: `/private/${role}.jsonl`, sessionId: role }));
  return { chat: new ChatService(config, registry, { prompt }, createLogger()), prompt };
}
function message(patch: Partial<IncomingSlackMessage> = {}): IncomingSlackMessage {
  return { kind: "channel-message", eventId: "Ev1", teamId: "TEAM", appId: "AWORKER", channelId: "C01", channelType: "channel",
    userId: "UALICE", ts: "2.1", threadTs: "1.0", text: "question", files: [], ...patch };
}

describe("direct Slack routing", () => {
  it("routes explicit requests and normal follow-ups only to the addressed worker", async () => {
    const worker = setup("worker", "AWORKER");
    const manager = setup("manager", "AMANAGER");
    expect(await worker.chat.handleMessage(message())).toMatchObject({ type: "ignored" });
    const mention = message({ kind: "app-mention", eventId: "Ev2", mentionedUserIds: ["UWORKER"] });
    expect(await worker.chat.handleMessage(mention)).toMatchObject({ type: "completed", result: { text: "worker" } });
    expect(await worker.chat.handleMessage(mention)).toMatchObject({ type: "duplicate" });
    await worker.chat.handleMessage(message({ eventId: "Ev3", userId: "UBOB" }));
    await manager.chat.handleMessage(message({ appId: "AMANAGER", eventId: "Ev3" }));
    expect(worker.prompt).toHaveBeenCalledTimes(2);
    expect(worker.prompt).toHaveBeenLastCalledWith(expect.objectContaining({ appId: "AWORKER", threadTs: "1.0" }), "UBOB", "question", undefined, true, "UBOB", undefined, expect.any(TurnSteering));
    expect(manager.prompt).not.toHaveBeenCalled();
  });

  it("runs the manager only on each explicit mention and does not wake the worker for it", async () => {
    const worker = setup("worker", "AWORKER");
    const manager = setup("manager", "AMANAGER");
    await worker.chat.handleMessage(message({ kind: "app-mention", eventId: "Ev0" }));
    const tag = message({ eventId: "Ev2", mentionedUserIds: ["UMANAGER"] });
    const prepare = vi.fn(async () => "bounded thread transcript");
    await worker.chat.handleMessage(tag);
    await manager.chat.handleMessage({ ...tag, appId: "AMANAGER", kind: "app-mention" }, { preparePrompt: prepare });
    expect(prepare).toHaveBeenCalledExactlyOnceWith({ managerMention: true });
    expect(manager.prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: "AMANAGER", threadTs: "1.0" }), "UALICE", "bounded thread transcript", undefined, true, "UALICE", undefined, expect.any(TurnSteering));
    await manager.chat.handleMessage(message({ eventId: "Ev3", appId: "AMANAGER" }), { preparePrompt: prepare });
    expect(manager.prompt).toHaveBeenCalledTimes(1);
    expect(worker.prompt).toHaveBeenCalledTimes(1);
  });

  it("ignores bot envelopes and unauthorized users, even when they tag the app", async () => {
    const { chat, prompt } = setup("worker", "AWORKER");
    for (const patch of [{ botId: "BOT1" }, { senderAppId: "AMANAGER" }, { subtype: "bot_message" }, { userId: "UOTHER" }, { teamId: "TOTHER" }, { appId: "AOTHER" }]) {
      expect(await chat.handleMessage(message({ kind: "app-mention", ...patch }))).toMatchObject({ type: "ignored" });
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it("queues another allowed sender's task without passing it into the active user's Pi turn", async () => {
    const { chat, prompt } = setup("worker", "AWORKER");
    const done = Promise.withResolvers<void>();
    prompt.mockImplementationOnce(async () => { await done.promise; return { text: "first", sessionFile: "/a", sessionId: "a" }; });
    const first = chat.handleMessage(message({ kind: "app-mention" }));
    const prepareSteering = vi.fn(async () => "not an edit");
    const onQueued = vi.fn();
    const other = chat.handleMessage(message({ eventId: "Ev2", userId: "UBOB", ts: "2.2" }), { onQueued, prepareSteering });
    await vi.waitFor(() => expect(onQueued).toHaveBeenCalledWith({ waiting: true, threadTs: "1.0" }));
    expect(prepareSteering).not.toHaveBeenCalled();
    done.resolve();
    await Promise.all([first, other]);
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it("uses one FIFO for the app's Slack conversations and acknowledges queued work early", async () => {
    const { chat, prompt } = setup("worker", "AWORKER");
    let release!: () => void;
    let entered!: () => void;
    const firstEntered = new Promise<void>(resolve => { entered = resolve; });
    prompt.mockImplementationOnce(async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return { text: "first", sessionFile: "/a", sessionId: "a" }; });
    const first = chat.handleMessage(message({ kind: "direct-message", channelId: "D01", channelType: "im" }));
    await firstEntered;
    const onQueued = vi.fn(async () => {});
    const second = chat.handleMessage(message({ kind: "app-mention", eventId: "Ev2", channelId: "COTHER" }), { onQueued });
    await vi.waitFor(() => expect(onQueued).toHaveBeenCalledWith({ waiting: true, threadTs: "1.0" }));
    expect(prompt).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(prompt).toHaveBeenCalledTimes(2);
  });
});
