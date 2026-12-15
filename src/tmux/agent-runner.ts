import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentConfig } from "../config/schema.js";
import type { Logger } from "../observability/logger.js";
import type { PiEvent } from "../pi/events.js";
import type { PiTurnResult, PiUiHandler } from "../pi/turn-types.js";
import type { TurnSteering } from "../routing/steering.js";
import type { ConversationKey, ConversationRecord, Registry } from "../storage/registry.js";
import { bufferName, TmuxMailbox, tmuxSocketPath } from "./mailbox.js";
import { readySchema, type RunRequest, type RunResult, type SteeringRequest } from "./protocol.js";
import { resolveRunResult } from "./result-receipt.js";
import { deadlineAfter, deadlineExpired, earliestDeadline } from "./deadline.js";

export class TmuxAgentRunner {
  readonly mailbox: TmuxMailbox;
  readonly #stop = new AbortController();
  readonly #active = new Set<string>();
  #instanceId: string | undefined;
  #ownsSession = false;

  constructor(readonly config: AgentConfig, readonly configPath: string, readonly registry: Registry,
    readonly logger: Logger, readonly uiHandler: PiUiHandler = async () => ({ cancelled: true })) {
    this.mailbox = new TmuxMailbox(config.pi.tmuxCommand, tmuxSocketPath(config));
  }

  async start(): Promise<void> {
    fs.mkdirSync(this.config.stateDir, { recursive: true, mode: 0o700 });
    const session = this.config.expectedUnixUser;
    const sessions = await this.mailbox.exec(["list-sessions", "-F", "#{session_name}"])
      .then(text => text.trim().split("\n").filter(Boolean), () => []);
    if (sessions.length && (sessions.length !== 1 || sessions[0] !== session)) throw new Error("Refusing to change an unrelated tmux server");
    if (!sessions.length) {
      const sessionFile = path.join(this.config.pi.sessionDir, "tmux-agent.jsonl");
      fs.mkdirSync(this.config.pi.sessionDir, { recursive: true, mode: 0o700 });
      await this.mailbox.exec([
        "-f", fileURLToPath(new URL("../../deploy/tmux.conf", import.meta.url)),
        "new-session", "-d", "-s", session, "-n", "pi", "-c", this.config.pi.cwd, "-x", "160", "-y", "48",
        "/usr/bin/env", `PI_CODING_AGENT_DIR=${this.config.pi.agentDir}`,
        `PI_CODING_AGENT_SESSION_DIR=${this.config.pi.sessionDir}`, `PI_TMUX_CONFIG=${this.configPath}`,
        this.config.pi.command, "--session", sessionFile,
        ...(this.config.pi.provider ? ["--provider", this.config.pi.provider] : []),
        ...(this.config.pi.model ? ["--model", this.config.pi.model] : []),
        ...(this.config.pi.thinkingLevel ? ["--thinking", this.config.pi.thinkingLevel] : []),
        "--exclude-tools", "subagents_enable,delegate_to_worker,team_status",
        "--extension", fileURLToPath(new URL("./agent-entry.ts", import.meta.url)),
      ], undefined, 10_000);
      this.#ownsSession = true;
      await this.mailbox.exec(["set-option", "-t", session, "@pi-team-agent", this.config.agentId]);
    } else {
      const owner = (await this.mailbox.exec(["show-option", "-v", "-t", session, "@pi-team-agent"])).trim();
      if (owner !== this.config.agentId) throw new Error("Refusing to adopt an unrelated tmux session");
      const existing = readySchema.safeParse(await this.mailbox.readIfPresent("pst-ready"));
      if (existing.success && (existing.data.bridgeProtocol !== "direct-v1" || existing.data.steering !== "v1")) {
        throw new Error("Restart the managed Pi pane to enable Slack steering");
      }
      this.#ownsSession = true;
    }
    const deadline = Date.now() + Math.max(this.config.pi.requestTimeoutMs, 90_000);
    while (Date.now() < deadline && !this.#stop.signal.aborted) {
      try {
        const ready = await this.health();
        this.#instanceId = ready.instanceId;
        this.logger.info("tmux_agent_ready", { agentId: this.config.agentId, session, sessionId: ready.sessionId });
        return;
      } catch { await this.mailbox.wait(this.#stop.signal, 500); }
    }
    throw new Error(`Interactive Pi did not become ready. Inspect tmux session ${session}.`);
  }

  async health() {
    const ready = readySchema.parse(await this.mailbox.read("pst-ready"));
    if (ready.agentId !== this.config.agentId || ready.bridgeProtocol !== "direct-v1" || ready.steering !== "v1" || Date.now() - ready.updatedAt > 15_000 ||
        (this.#instanceId && ready.instanceId !== this.#instanceId)) throw new Error("tmux agent heartbeat is stale or process identity changed");
    return ready;
  }

  async prompt(key: ConversationKey, ownerUserId: string, text: string, onEvent?: (event: PiEvent) => void,
    allowExistingOwner = false, sourceUserId = ownerUserId, turn?: AbortSignal, steering?: TurnSteering): Promise<PiTurnResult> {
    if (key.teamId !== this.config.slack.teamId || key.appId !== this.config.slack.appId ||
        !this.config.slack.allowedUserIds.includes(sourceUserId)) throw new Error("Slack request is not authorized for this runner");
    const conversation = this.registry.getConversation(key) ?? this.registry.createConversation(key, ownerUserId);
    if (conversation.ownerUserId !== ownerUserId && !allowExistingOwner) throw new Error("Conversation belongs to another Slack user");
    const ready = await this.health();
    this.registry.bindAgentSession(key, ready.sessionFile, ready.sessionId);
    const request: RunRequest = { id: crypto.randomUUID(), text, origin: { kind: "slack", ...key, userId: sourceUserId },
      createdAt: Date.now(), expiresAt: deadlineAfter(this.config.pi.turnTimeoutMs) };
    try {
      const result = await this.#run(request, { ...conversation, ownerUserId: sourceUserId }, onEvent, turn, steering);
      this.registry.setStatus(key, "idle");
      return { text: result.text, sessionFile: result.sessionFile, sessionId: result.sessionId };
    } catch (error) {
      this.registry.setStatus(key, turn?.aborted && error === turn.reason ? "idle" : "error");
      throw error;
    }
  }

  async #run(request: RunRequest, conversation: ConversationRecord, onEvent?: (event: PiEvent) => void, turn?: AbortSignal,
    steering?: TurnSteering): Promise<RunResult> {
    turn?.throwIfAborted();
    if (this.#stop.signal.aborted || this.#active.size) throw new Error("tmux runner is stopping or busy");
    this.#active.add(request.id);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.#stop.signal]);
    const interruptible = turn ? AbortSignal.any([signal, turn]) : signal;
    const dialogs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
    const prefix = bufferName("events", request.id);
    let lastSequence = 0;
    let accepted = false;
    let completed = false;
    let cancelDeadline: number | undefined;
    let edit: { id: string; name: string; expiresAt: number } | undefined;
    let lastHealth = Date.now();
    try {
      await this.mailbox.put(bufferName("run", request.id), request);
      while (!signal.aborted && !deadlineExpired(request.expiresAt)) {
        if (Date.now() - lastHealth > 3_000) { await this.health(); lastHealth = Date.now(); }
        const names = await this.mailbox.list();
        if (turn?.aborted && !cancelDeadline && !names.includes(bufferName("done", request.id))) {
          // Keep the lane until this specific pane confirms cancellation. A
          // completed result that wins the race must still reach Slack.
          await this.mailbox.put(bufferName("cancel", request.id), { id: request.id });
          cancelDeadline = Date.now() + 10_000;
        }
        if (cancelDeadline && Date.now() > cancelDeadline) throw new Error("Pi did not confirm cancellation");
        if (!accepted && names.includes(bufferName("accepted", request.id))) {
          accepted = true;
          this.registry.setStatus(conversation, "running");
          onEvent?.({ type: "agent_start" });
        }
        for (const packet of names.filter(name => name.startsWith(`${prefix}-`)).sort((a, b) => Number(a.slice(prefix.length + 1)) - Number(b.slice(prefix.length + 1)))) {
          const progress = await this.mailbox.readIfPresent(packet) as { events?: Array<{ sequence: number; event: PiEvent }> } | undefined;
          for (const item of progress?.events ?? []) {
            if (item.sequence <= lastSequence) continue;
            if (item.event.type === "steer_result") {
              if (edit && item.event.id === edit.id) {
                steering?.confirm(edit.id, item.event.accepted === true ? "accepted" : "failed");
                edit = undefined;
              }
            } else onEvent?.(item.event);
            lastSequence = item.sequence;
          }
          await this.mailbox.remove(packet);
        }
        for (const name of names.filter(name => /^pst-ui-[0-9a-f-]{36}$/u.test(name))) {
          if (dialogs.has(name)) continue;
          const ui = await this.mailbox.readIfPresent(name) as (PiEvent & { runId?: string; id?: string }) | undefined;
          if (!ui || ui.runId !== request.id || typeof ui.id !== "string" || bufferName("ui", ui.id) !== name) continue;
          const dialog = new AbortController();
          const dialogSignal = AbortSignal.any([interruptible, dialog.signal]);
          const promise = this.uiHandler({ conversation, request: ui, signal: dialogSignal }).catch(() => ({ cancelled: true }))
            .then(async response => { if (!dialogSignal.aborted) await this.mailbox.put(bufferName("ui-reply", ui.id!), response); })
            .catch(() => undefined);
          dialogs.set(name, { controller: dialog, promise });
        }
        for (const [name, dialog] of dialogs) if (!names.includes(name)) dialog.controller.abort();
        if (names.includes(bufferName("done", request.id))) {
          const raw = await this.mailbox.readIfPresent(bufferName("done", request.id));
          if (raw !== undefined) {
            const result = resolveRunResult(raw, request.id, this.config.stateDir);
            if ((result.finalEventSequence ?? 0) <= lastSequence) {
              completed = true;
              if (!result.ok && result.cancelled && turn?.aborted) throw turn.reason;
              if (!result.ok) throw new Error("Pi did not complete the turn");
              return result;
            }
          }
        }
        if (edit && deadlineExpired(edit.expiresAt)) {
          await this.mailbox.remove(edit.name);
          steering?.confirm(edit.id, "unconfirmed");
          edit = undefined;
        }
        if (accepted && !turn?.aborted && !edit && !names.includes(bufferName("done", request.id))) {
          const input = steering?.take();
          if (input) {
            const expiresAt = earliestDeadline(request.expiresAt, deadlineAfter(10_000));
            const packet: SteeringRequest = { ...input, runId: request.id, origin: request.origin, createdAt: Date.now(), expiresAt };
            const name = bufferName("steer", request.id + "-" + input.id);
            edit = { id: input.id, name, expiresAt };
            // Ambiguous writes are never retried as a second, independent task.
            try { await this.mailbox.put(name, packet); }
            catch { this.logger.warn("tmux_steering_write_failed", { agentId: this.config.agentId, id: input.id }); }
          }
        }
        await this.mailbox.wait(turn?.aborted ? signal : interruptible, 250);
      }
      throw new Error("Agent request cancelled or timed out; executed actions are not undone.");
    } finally {
      controller.abort();
      steering?.close();
      if (edit) await this.mailbox.remove(edit.name);
      if (!completed) {
        await this.mailbox.put(bufferName("cancel", request.id), { id: request.id }).catch(() => undefined);
        await this.mailbox.remove(bufferName("run", request.id));
      } else if (cancelDeadline) await this.mailbox.remove(bufferName("cancel", request.id));
      await Promise.allSettled([...dialogs.values()].map(dialog => dialog.promise));
      try {
        for (const kind of ["accepted", "events", "done"]) await this.mailbox.remove(bufferName(kind, request.id));
        for (const name of await this.mailbox.list(`${prefix}-`).catch(() => [])) await this.mailbox.remove(name);
      } finally { this.#active.delete(request.id); }
    }
  }

  async shutdown(): Promise<void> {
    this.#stop.abort();
    const deadline = Date.now() + 10_000;
    while (this.#active.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    if (this.#ownsSession) await this.mailbox.exec(["kill-session", "-t", this.config.expectedUnixUser]).catch(() => undefined);
    this.#ownsSession = false;
  }
}
