import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { agentConfigSchema } from "../src/config/schema.js";
import { createLogger } from "../src/observability/logger.js";
import { ChatService } from "../src/routing/chat-service.js";
import { Registry } from "../src/storage/registry.js";
import { TmuxAgentRunner } from "../src/tmux/agent-runner.js";

const tmux = ["/usr/local/bin/tmux", "/usr/bin/tmux", "/opt/homebrew/bin/tmux"]
  .find(command => fs.existsSync(command) && spawnSync(command, ["-V"]).status === 0);
afterEach(() => { vi.unstubAllEnvs(); });

// In-process SDK mocks cannot catch a second AgentSession constructor loaded
// from node_modules instead of the bundled CLI. Use Pi's offline faux provider.
it.skipIf(!tmux)("steers the live CLI, runs explicitly queued work next and clears cancelled edits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pst-cli-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "extensions", "faux.ts"), `
    import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
    export default function(pi) {
      const provider = fauxProvider({tokensPerSecond: 15, tokenSize: {min: 4, max: 4}});
      const check = (expected, answer) => context => {
        const last = context.messages.at(-1);
        return fauxAssistantMessage(last.role === "user" && JSON.stringify(last.content).includes(expected) ? answer : "wrong input");
      };
      provider.setResponses([
        fauxAssistantMessage("DRAFT ".repeat(32)), check("NEW_BLUE", "BLUE"), check("AFTER_GREEN", "GREEN"),
        fauxAssistantMessage("long task ".repeat(90)), check("NEW_REQUEST", "FRESH")
      ]);
      pi.registerProvider(provider.provider);
    }
  `);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "faux", defaultModel: "faux-1", quietStartup: true,
  }));
  const config = agentConfigSchema.parse({
    version: 1, agentId: "probe", expectedUnixUser: "probe-agent", stateDir: root,
    slack: { teamId: "T01", appId: "A01", allowedUserIds: ["U01"] },
    pi: { command: path.resolve("node_modules/.bin/pi"), tmuxCommand: tmux, provider: "faux", model: "faux-1",
      agentDir, sessionDir: path.join(root, "sessions"), cwd: root, turnTimeoutMs: 20_000 },
  });
  const cfg = path.join(root, "config.json");
  fs.writeFileSync(cfg, JSON.stringify(config));
  const db = new Registry(path.join(root, "test.sqlite"));
  const logger = createLogger(() => undefined);
  const runner = new TmuxAgentRunner(config, cfg, db, logger);
  const chat = new ChatService(config, db, runner, logger);
  const msg = (n: number, text: string) => ({
    eventId: "Ev" + n, teamId: "T01", appId: "A01", channelId: "D01", kind: "direct-message" as const,
    channelType: "im", threadTs: "1.0", ts: "1." + n, userId: "U01", text, files: [],
  });
  try {
    await runner.start();
    expect((await runner.health()).steering).toBe("v1");
    const started = Promise.withResolvers<void>();
    const events: string[] = [];
    const revisedDrafts: string[] = [];
    const first = chat.handleMessage(msg(1, "initial"), { onPiEvent(event) {
      events.push(event.type);
      if (event.type === "answer_preview") started.resolve();
      if (event.type === "answer_preview" && events.includes("agent_steered")) revisedDrafts.push(String(event.text));
    } });
    await Promise.race([first, started.promise]);
    const next = chat.handleMessage(msg(2, "AFTER_GREEN"), { queueOnly: true });
    const edit = chat.handleMessage(msg(3, "NEW_BLUE"));
    const results = await Promise.all([first, next, edit]);
    expect(results).toMatchObject([
      { type: "completed", result: { text: "BLUE" } },
      { type: "completed", result: { text: "GREEN" } },
      { type: "steering", result: "accepted" },
    ]);
    expect(events.filter(type => type === "agent_steered")).toHaveLength(1);
    expect(revisedDrafts.join("")).not.toContain("DRAFT");
    const stop = new AbortController();
    const writing = Promise.withResolvers<void>();
    const cancelled = chat.handleMessage(msg(4, "cancel"), {
      signal: stop.signal, onPiEvent(event) { if (event.type === "answer_preview") writing.resolve(); },
    }).catch(error => error);
    await Promise.race([cancelled, writing.promise]);
    expect(await chat.handleMessage(msg(5, "NEVER_REPLAY"))).toEqual({ type: "steering", result: "accepted" });
    stop.abort();
    expect(await cancelled).toBe(stop.signal.reason);
    expect(await chat.handleMessage(msg(6, "NEW_REQUEST"))).toMatchObject({ type: "completed", result: { text: "FRESH" } });
    expect(await runner.mailbox.list("pst-steer-")).toEqual([]);
    const transcript = fs.readFileSync(path.join(root, "sessions", "tmux-agent.jsonl"), "utf8");
    expect(transcript).not.toContain("NEVER_REPLAY");
    expect(transcript.match(/NEW_BLUE/g)).toHaveLength(1);
  } finally {
    await runner.shutdown();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
