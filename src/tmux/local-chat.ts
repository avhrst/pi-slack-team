import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { AgentConfig } from "../config/schema.js";
import { deadlineAfter, deadlineExpired } from "./deadline.js";
import { bufferName, TmuxMailbox, tmuxSocketPath } from "./mailbox.js";
import { readySchema, runRequestSchema } from "./protocol.js";
import { resolveRunResult } from "./result-receipt.js";

export function authorizeLocalChat(uid: number | undefined): void {
  // The Slack and operator entry points must not share the agent's Unix identity.
  if (uid !== 0) throw new Error("Local chat requires a root operator; use sudo pi-team chat");
}

export async function localChatTurn(
  mailbox: Pick<TmuxMailbox, "read" | "list" | "readIfPresent" | "put" | "remove" | "wait">,
  agentId: string, timeout: number, text: string, signal: AbortSignal, notice: (text: string) => void,
  receipt?: { stateDir: string; ownerUid: number },
): Promise<{ text: string; ok: boolean }> {
  const health = async () => {
    const ready = readySchema.parse(await mailbox.read("pst-ready"));
    if (ready.agentId !== agentId || Date.now() - ready.updatedAt > 15_000) throw new Error("Agent is not ready");
    return ready;
  };
  const initial = await health();
  const now = Date.now();
  const request = runRequestSchema.parse({ id: randomUUID(), text, origin: { kind: "local" }, createdAt: now, expiresAt: deadlineAfter(timeout, now) });
  if ((await mailbox.list("pst-run-")).length >= 128) throw new Error("Agent request queue is full");
  const { id } = request;
  const eventPrefix = bufferName("events", id);
  let completed = false;
  let accepted = false;
  let lastHealth = now;
  const dialogs = new Set<string>();
  notice(initial.busy ? "Запит у черзі." : "Запит надіслано агенту.");
  signal.throwIfAborted();
  try {
    await mailbox.put(bufferName("run", id), request);
    while (!signal.aborted && !deadlineExpired(request.expiresAt)) {
      if (Date.now() - lastHealth > 3_000) {
        if ((await health()).instanceId !== initial.instanceId) throw new Error("Agent restarted; request not replayed");
        lastHealth = Date.now();
      }
      const names = await mailbox.list();
      if (!accepted && names.includes(bufferName("accepted", id))) {
        accepted = true;
        notice("Агент працює…");
      }
      for (const name of names) {
        if (name.startsWith(`${eventPrefix}-`)) await mailbox.remove(name);
        if (!/^pst-ui-[0-9a-f-]{36}$/u.test(name) || dialogs.has(name)) continue;
        const ui = await mailbox.readIfPresent(name) as { runId?: string; id?: string } | undefined;
        if (ui?.runId !== id || name !== bufferName("ui", ui.id ?? "")) continue;
        // Never grant confirmation implicitly. Users can use the native TUI for interactive tools.
        notice("Інтерактивний діалог скасовано; такі запити слід виконувати через pi-team attach.");
        await mailbox.put(bufferName("ui-reply", ui.id!), { cancelled: true });
        dialogs.add(name);
      }
      if (names.includes(bufferName("done", id))) {
        const result = resolveRunResult(await mailbox.read(bufferName("done", id)), id, receipt?.stateDir, receipt?.ownerUid);
        completed = true;
        return { text: result.text, ok: result.ok };
      }
      await mailbox.wait(signal, 500);
    }
    throw new Error("Запит скасовано або строк минув. Уже виконані дії не скасовано.");
  } finally {
    if (!completed) {
      await mailbox.put(bufferName("cancel", id), { id }).catch(() => undefined);
      await mailbox.remove(bufferName("run", id));
    }
    for (const kind of ["accepted", "events", "done"]) await mailbox.remove(bufferName(kind, id));
    for (const name of await mailbox.list(`${eventPrefix}-`).catch(() => [])) await mailbox.remove(name);
  }
}

function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ""); // eslint-disable-line no-control-regex
}

export async function chat(config: AgentConfig): Promise<void> {
  const socket = tmuxSocketPath(config);
  authorizeLocalChat(process.getuid?.());
  const stat = fs.lstatSync(socket);
  if (!stat.isSocket() || (stat.mode & 0o077) !== 0) throw new Error("Local chat requires a private tmux socket");
  const mailbox = new TmuxMailbox(config.pi.tmuxCommand, socket);
  const terminal = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal, prompt: `${config.agentId}> ` });
  const stop = new AbortController();
  const interrupt = () => { stop.abort(); input.close(); };
  const notice = (text: string) => { process.stderr.write(`${text}\n`); };
  input.on("SIGINT", interrupt);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    if (terminal) input.prompt();
    for await (const line of input) {
      if (stop.signal.aborted || line.trim() === "/exit") break;
      if (line.trim()) {
        const { text, ok } = await localChatTurn(mailbox, config.agentId, config.pi.turnTimeoutMs, line, stop.signal, notice,
          { stateDir: config.stateDir, ownerUid: stat.uid });
        if (ok) process.stdout.write(`${terminalText(text)}\n`);
        else { notice(terminalText(text)); process.exitCode = 1; }
      }
      if (terminal && !stop.signal.aborted) input.prompt();
    }
  } finally {
    input.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
