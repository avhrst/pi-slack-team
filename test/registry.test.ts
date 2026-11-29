import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Registry, type ConversationKey } from "../src/storage/registry.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const key: ConversationKey = { teamId: "TTEAM", appId: "AAPP", channelId: "CCHANNEL", threadTs: "1.0" };
function statePath() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-v1-registry-")); dirs.push(dir); return path.join(dir, "state.sqlite"); }

function use<T>(file: string, callback: (db: Registry) => T): T {
  const db = new Registry(file);
  try { return callback(db); } finally { db.close(); }
}

describe("direct registry", () => {
  it("deduplicates and prunes Slack event receipts", () => use(statePath(), db => {
    const before = new Date("2026-02-01T00:00:00Z");
    expect(db.claimEvent("old", new Date("2026-01-01T00:00:00Z"))).toBe(true);
    expect(db.claimEvent("old")).toBe(false);
    expect(db.claimEvent("recent", before)).toBe(true);
    expect(db.pruneEvents(before)).toBe(1);
    expect(db.claimEvent("recent")).toBe(false);
    expect(db.claimEvent("old")).toBe(true);
  }));

  it("tracks thread context and each conversation's persistent Pi file", () => {
    const file = statePath();
    use(file, db => {
      expect(db.getConversation(key)).toBeUndefined();
      db.engageThread(key);
      db.advanceThreadContext(key, "1.5");
      db.advanceThreadContext(key, "1.2");
      expect(db.createConversation(key, "UOWNER").status).toBe("starting");
      expect(() => db.createConversation(key, "UOTHER")).toThrow();
      db.bindAgentSession(key, "/agent/tmux-agent.jsonl", "session");
      db.setStatus(key, "running");
    });
    use(file, db => {
      expect(db.threadState(key)).toEqual({ engaged: true, contextTs: "1.5" });
      expect(db.getConversation(key)).toMatchObject({ ownerUserId: "UOWNER", piSessionFile: "/agent/tmux-agent.jsonl", piSessionId: "session", status: "running" });
      expect(db.threadState({ ...key, appId: "AOTHER" })).toEqual({ engaged: false });
    });
  });

  it("does not create legacy tables on fresh installs or modify them on upgrades", () => {
    const file = statePath();
    use(file, db => { db.createConversation(key, "UOWNER"); db.engageThread(key); db.stageSlackFinal("id", "scope", "CCHANNEL", "1.0", ["result"], 0); });
    const original = new DatabaseSync(file);
    try {
      expect(original.prepare("SELECT name FROM sqlite_master WHERE name IN ('pi_sessions','slack_work_threads','slack_publications')").all()).toEqual([]);
      original.exec(`ALTER TABLE conversations ADD COLUMN session_key TEXT;
        CREATE TABLE slack_publications (publication_id TEXT PRIMARY KEY, state_json TEXT);
        INSERT INTO slack_publications VALUES ('old', '{}');
        CREATE TABLE pi_sessions (session_key TEXT PRIMARY KEY, pi_session_file TEXT);
        INSERT INTO pi_sessions VALUES ('old', '/legacy/session.jsonl')`);
      original.prepare("UPDATE conversations SET session_key = 'old'").run();
    } finally { original.close(); }
    use(file, db => {
      expect(db.pendingSlackFinal("id")).toMatchObject({ parts: '["result"]' });
      expect(db.threadState(key).engaged).toBe(true);
      db.bindAgentSession(key, "/new/tmux-agent.jsonl", "new-session");
    });
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare("SELECT session_key FROM conversations").get()).toMatchObject({ session_key: "old" });
      expect(raw.prepare("SELECT * FROM pi_sessions").get()).toMatchObject({ pi_session_file: "/legacy/session.jsonl" });
      expect(raw.prepare("SELECT * FROM slack_publications").get()).toMatchObject({ state_json: "{}" });
    } finally { raw.close(); }
  });
});
