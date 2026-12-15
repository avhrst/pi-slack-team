import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { IncomingSlackMessage } from "../src/routing/chat-key.js";
import { TurnSteering } from "../src/routing/steering.js";
import type { RunRequest, SteeringRequest } from "../src/tmux/protocol.js";
import { SteeringReceiver } from "../src/tmux/steering.js";

const origin = { kind: "slack" as const, teamId: "T01", appId: "A01", channelId: "C01", threadTs: "1.0", userId: "U01" };
const message: IncomingSlackMessage = { ...origin, kind: "app-mention", channelType: "channel",
  eventId: "Ev1", ts: "1.01", text: "task", files: [] };

describe("steering only the running Slack request", () => {
  it("binds the requesting user, workspace, bot, channel, thread and time", () => {
    const stop = new AbortController();
    const turn = new TurnSteering(message, stop.signal, vi.fn());
    const reply = { ...message, ts: "1.02" };
    expect(turn.matches(reply)).toBe(true);
    for (const change of [{ userId: "U02" }, { teamId: "T02" }, { appId: "A02" }, { channelId: "C02" },
      { threadTs: "2.0" }, { threadTs: "" }, { ts: "1.01" }, { ts: "1.0" }]) expect(turn.matches({ ...reply, ...change })).toBe(false);
    stop.abort();
    expect(turn.matches(reply)).toBe(false);
  });

  it("preserves order during file preparation and requires the exact, single acknowledgement", async () => {
    const accepted = vi.fn();
    const turn = new TurnSteering(message, undefined, accepted);
    const file = Promise.withResolvers<string>();
    const slow = turn.submit(() => file.promise);
    const fast = turn.submit(async () => "second");
    await Promise.resolve();
    expect(turn.take()).toBeUndefined();
    file.resolve("first");
    await vi.waitFor(() => {
      const first = turn.take()!;
      expect(first?.text).toBe("first");
      expect(turn.confirm("unrelated", "accepted")).toBe(false);
      expect(turn.take()).toBeUndefined();
      expect(turn.confirm(first.id, "accepted")).toBe(true);
      expect(turn.confirm(first.id, "accepted")).toBe(false);
    });
    const second = turn.take()!;
    expect(second.text).toBe("second");
    turn.confirm(second.id, "failed");
    expect(await Promise.all([slow, fast])).toEqual(["accepted", "failed"]);
    expect(accepted).toHaveBeenCalledOnce();
  });

  it("never carries late or failed file downloads to a successor", async () => {
    const turn = new TurnSteering(message, undefined, vi.fn());
    await expect(turn.submit(async () => { throw new Error("file"); })).resolves.toBe("failed");
    await expect(turn.submit(async () => "x".repeat(200_001))).resolves.toBe("failed");
    const file = Promise.withResolvers<string>();
    const late = turn.submit(() => file.promise);
    turn.close();
    expect(await late).toBe("closed");
    file.resolve("too late");
    expect(turn.take()).toBeUndefined();
    expect(await turn.submit(async () => "after close")).toBe("closed");
  });
});

function setupReceiver() {
  const request: RunRequest = { id: crypto.randomUUID(), origin, text: "do the work", createdAt: Date.now(), expiresAt: 0 };
  const packet: SteeringRequest = { id: crypto.randomUUID(), runId: request.id, origin,
    text: "/test new instructions", createdAt: Date.now(), expiresAt: Date.now() + 10_000 };
  const session = { isStreaming: true, steer: vi.fn().mockResolvedValue("queued"),
    getSteeringMessages: vi.fn((): string[] => []), clearQueue: vi.fn() };
  const publish = vi.fn();
  const receiver = new SteeringReceiver(request, session as unknown as AgentSession, publish);
  return { request, packet, receiver, session, publish };
}

describe("Pi input boundary", () => {
  it("checks run, origin, sender, expiry and immutable packet identity before calling Pi", () => {
    const { request, packet, receiver, session } = setupReceiver();
    for (const bad of [{ runId: crypto.randomUUID() }, { expiresAt: Date.now() - 1 }, { extra: "field" },
      { origin: { kind: "local" } }, ...["teamId", "appId", "userId", "channelId", "threadTs"].map(key =>
        ({ origin: { ...origin, [key]: origin[key as keyof typeof origin] + "1" } }))]) {
      const id = crypto.randomUUID();
      receiver.receive(id, { ...packet, id, ...bad });
    }
    receiver.receive(crypto.randomUUID(), packet);
    request.origin = { kind: "local" };
    receiver.receive(packet.id, packet);
    expect(session.steer).not.toHaveBeenCalled();
  });

  it("confirms Pi acceptance once, without the body in its event, and removes undelivered edits on abort", async () => {
    const { receiver, session, publish, packet } = setupReceiver();
    const result = Promise.withResolvers<string>();
    session.steer.mockReturnValue(result.promise);
    receiver.receive(packet.id, packet);
    expect(publish).not.toHaveBeenCalled();
    result.resolve("queued");
    await receiver.flush();
    receiver.receive(packet.id, packet);
    expect(session.steer).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(packet.text), undefined, { source: "extension" });
    expect(publish).toHaveBeenCalledExactlyOnceWith({ type: "steer_result", id: packet.id, accepted: true });
    const submitted = session.steer.mock.calls[0]![0] as string;
    expect(submitted).not.toMatch(/^\//u);
    session.getSteeringMessages.mockReturnValue([submitted]);
    receiver.close();
    expect(session.clearQueue).toHaveBeenCalledOnce();
    expect(receiver.ready).toBe(false);
  });

  it("reports handled or rejected input without a retry and leaves unrelated messages alone", async () => {
    const { receiver, session, publish, packet } = setupReceiver();
    session.steer.mockResolvedValueOnce("handled").mockRejectedValueOnce(new Error("not available"));
    receiver.receive(packet.id, packet);
    await receiver.flush();
    const id = crypto.randomUUID();
    receiver.receive(id, { ...packet, id });
    await receiver.flush();
    expect(publish.mock.calls.map(([event]) => event.accepted)).toEqual([false, false]);
    session.getSteeringMessages.mockReturnValue(["unrelated"]);
    receiver.close();
    expect(session.clearQueue).not.toHaveBeenCalled();
  });
});
