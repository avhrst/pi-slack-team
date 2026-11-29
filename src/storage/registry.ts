import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export interface ConversationKey { teamId: string; appId: string; channelId: string; threadTs: string }
export interface ConversationRecord extends ConversationKey {
  ownerUserId: string;
  piSessionFile: string | null;
  piSessionId: string | null;
  status: "starting" | "idle" | "running" | "error";
  createdAt: string;
  lastActivityAt: string;
}
export interface SlackFinalRow {
  id: string; scope: string; channel: string; thread: string; parts: string;
  part: number; attempted_at: number | null; due: number; attempts: number;
}

export type SlackStreamIntent = "start" | "append" | "stop";
export interface SlackStreamFinalRow {
  id: string; scope: string; channel: string; thread: string; parts: string; part: number; offset: number;
  stream_ts: string | null; intent: SlackStreamIntent | null; due: number | null;
}

const keyArgs = (key: ConversationKey) => [key.teamId, key.appId, key.channelId, key.threadTs] as const;

export class Registry {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(databasePath: string) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.#database = new DatabaseSync(databasePath);
    // Existing relay/RPC tables and records are retained for history and rollback;
    // the direct runtime never reads them or creates them for a fresh install.
    this.#database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS conversations (
        team_id TEXT NOT NULL, app_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
        owner_user_id TEXT NOT NULL, pi_session_file TEXT, pi_session_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('starting', 'idle', 'running', 'error')),
        created_at TEXT NOT NULL, last_activity_at TEXT NOT NULL,
        PRIMARY KEY (team_id, app_id, channel_id, thread_ts)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS processed_events (event_id TEXT PRIMARY KEY, processed_at TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS processed_events_processed_at ON processed_events(processed_at);
      CREATE TABLE IF NOT EXISTS slack_threads (
        team_id TEXT NOT NULL, app_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
        engaged INTEGER NOT NULL DEFAULT 0 CHECK (engaged IN (0, 1)), context_ts TEXT,
        PRIMARY KEY (team_id, app_id, channel_id, thread_ts)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS slack_finals (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, channel TEXT NOT NULL, thread TEXT NOT NULL, parts TEXT NOT NULL,
        part INTEGER NOT NULL DEFAULT 0, attempted_at INTEGER, due INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS slack_finals_due ON slack_finals(scope, due) WHERE sent = 0;
      -- Isolated from the ordinary outbox: an older release must never replay a partially streamed answer.
      CREATE TABLE IF NOT EXISTS slack_stream_finals (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, channel TEXT NOT NULL, thread TEXT NOT NULL, parts TEXT NOT NULL,
        part INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0, stream_ts TEXT,
        intent TEXT CHECK (intent IN ('start', 'append', 'stop')), due INTEGER, sent INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS slack_stream_finals_due ON slack_stream_finals(scope, due) WHERE sent = 0;
    `);
  }

  claimEvent(eventId: string, now = new Date()): boolean {
    return this.#sql("INSERT OR IGNORE INTO processed_events VALUES (?, ?)").run(eventId, now.toISOString()).changes === 1;
  }

  pruneEvents(before: Date): number {
    return Number(this.#sql("DELETE FROM processed_events WHERE processed_at < ?").run(before.toISOString()).changes);
  }

  getConversation(key: ConversationKey): ConversationRecord | undefined {
    return this.#sql(`SELECT team_id AS teamId, app_id AS appId, channel_id AS channelId, thread_ts AS threadTs,
      owner_user_id AS ownerUserId, pi_session_file AS piSessionFile, pi_session_id AS piSessionId,
      status, created_at AS createdAt, last_activity_at AS lastActivityAt FROM conversations
      WHERE team_id = ? AND app_id = ? AND channel_id = ? AND thread_ts = ?`).get(...keyArgs(key)) as unknown as ConversationRecord | undefined;
  }

  createConversation(key: ConversationKey, ownerUserId: string, now = new Date()): ConversationRecord {
    const timestamp = now.toISOString();
    this.#sql(`INSERT OR IGNORE INTO conversations
      (team_id, app_id, channel_id, thread_ts, owner_user_id, status, created_at, last_activity_at)
      VALUES (?, ?, ?, ?, ?, 'starting', ?, ?)`).run(...keyArgs(key), ownerUserId, timestamp, timestamp);
    const existing = this.getConversation(key);
    if (!existing || existing.ownerUserId !== ownerUserId) throw new Error("Conversation does not belong to this Slack user");
    return existing;
  }

  bindAgentSession(key: ConversationKey, sessionFile: string, sessionId: string): void {
    this.#sql(`UPDATE conversations SET pi_session_file = ?, pi_session_id = ?, status = 'idle', last_activity_at = ?
      WHERE team_id = ? AND app_id = ? AND channel_id = ? AND thread_ts = ?`)
      .run(sessionFile, sessionId, new Date().toISOString(), ...keyArgs(key));
  }

  setStatus(key: ConversationKey, status: ConversationRecord["status"]): void {
    this.#sql(`UPDATE conversations SET status = ?, last_activity_at = ?
      WHERE team_id = ? AND app_id = ? AND channel_id = ? AND thread_ts = ?`).run(status, new Date().toISOString(), ...keyArgs(key));
  }

  threadState(key: ConversationKey): { engaged: boolean; contextTs?: string } {
    const row = this.#sql(`SELECT engaged, context_ts FROM slack_threads
      WHERE team_id = ? AND app_id = ? AND channel_id = ? AND thread_ts = ?`).get(...keyArgs(key)) as
      { engaged: number; context_ts: string | null } | undefined;
    return { engaged: row?.engaged === 1, ...(row?.context_ts ? { contextTs: row.context_ts } : {}) };
  }

  engageThread(key: ConversationKey): void {
    this.#sql(`INSERT INTO slack_threads (team_id, app_id, channel_id, thread_ts, engaged) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(team_id, app_id, channel_id, thread_ts) DO UPDATE SET engaged = 1`).run(...keyArgs(key));
  }

  advanceThreadContext(key: ConversationKey, throughTs: string): void {
    this.#sql(`INSERT INTO slack_threads (team_id, app_id, channel_id, thread_ts, context_ts) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(team_id, app_id, channel_id, thread_ts) DO UPDATE SET context_ts = excluded.context_ts
      WHERE context_ts IS NULL OR CAST(context_ts AS REAL) < CAST(excluded.context_ts AS REAL)`).run(...keyArgs(key), throughTs);
  }

  stageSlackFinal(id: string, scope: string, channel: string, thread: string, parts: string[] | { format: "markdown"; parts: string[] },
    due: number, streamFallback = false): void {
    this.#sql(`INSERT OR IGNORE INTO slack_finals (id, scope, channel, thread, parts, due)
      SELECT ?, ?, ?, ?, ?, ? WHERE ? OR NOT EXISTS (SELECT 1 FROM slack_stream_finals WHERE id = ?)`)
      .run(id, scope, channel, thread, JSON.stringify(parts), due, Number(streamFallback), id);
  }

  pendingSlackFinal(id: string): SlackFinalRow | undefined {
    return this.#sql("SELECT * FROM slack_finals WHERE id = ? AND sent = 0").get(id) as unknown as SlackFinalRow | undefined;
  }

  dueSlackFinals(now: number, scope: string): string[] {
    return (this.#sql("SELECT id FROM slack_finals WHERE sent = 0 AND scope = ? AND due <= ? ORDER BY due LIMIT 20").all(scope, now) as { id: string }[])
      .map(row => row.id);
  }

  markSlackFinalAttempt(id: string, now: number): void {
    this.#sql("UPDATE slack_finals SET attempted_at = ?, attempts = attempts + 1 WHERE id = ?").run(now, id);
  }

  deferSlackFinal(id: string, due: number, clearAttempt: boolean): void {
    this.#sql("UPDATE slack_finals SET due = ?, attempted_at = CASE WHEN ? THEN NULL ELSE attempted_at END WHERE id = ?")
      .run(due, Number(clearAttempt), id);
  }

  advanceSlackFinal(id: string, sent: boolean, now: number): void {
    this.#sql(`UPDATE slack_finals SET part = part + 1, attempted_at = NULL, attempts = 0,
      sent = ?, parts = CASE WHEN ? THEN '[]' ELSE parts END, due = ? WHERE id = ?`).run(Number(sent), Number(sent), now, id);
  }

  stageSlackStreamFinal(id: string, scope: string, channel: string, thread: string, parts: string[], due: number): void {
    this.#sql(`INSERT OR IGNORE INTO slack_stream_finals (id, scope, channel, thread, parts, due)
      SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM slack_finals WHERE id = ?)`)
      .run(id, scope, channel, thread, JSON.stringify(parts), due, id);
  }

  pendingSlackStreamFinal(id: string): SlackStreamFinalRow | undefined {
    return this.#sql("SELECT * FROM slack_stream_finals WHERE id = ? AND sent = 0").get(id) as unknown as SlackStreamFinalRow | undefined;
  }

  dueSlackStreamFinals(now: number, scope: string): string[] {
    return (this.#sql("SELECT id FROM slack_stream_finals WHERE sent = 0 AND scope = ? AND due <= ? ORDER BY due LIMIT 20")
      .all(scope, now) as { id: string }[]).map(row => row.id);
  }

  setSlackStreamIntent(id: string, intent: SlackStreamIntent | null): void {
    this.#sql("UPDATE slack_stream_finals SET intent = ? WHERE id = ?").run(intent, id);
  }

  deferSlackStreamFinal(id: string, due: number | null): void {
    this.#sql("UPDATE slack_stream_finals SET due = ? WHERE id = ?").run(due, id);
  }

  confirmSlackStreamBytes(id: string, streamTs: string | null, offset: number): void {
    this.#sql("UPDATE slack_stream_finals SET stream_ts = ?, offset = ?, intent = NULL WHERE id = ?").run(streamTs, offset, id);
  }

  advanceSlackStreamFinal(id: string, sent: boolean): void {
    this.#sql(`UPDATE slack_stream_finals SET part = part + 1, offset = 0, stream_ts = NULL, intent = NULL,
      sent = ?, parts = CASE WHEN ? THEN '[]' ELSE parts END WHERE id = ?`).run(Number(sent), Number(sent), id);
  }

  fallbackSlackStreamFinal(row: SlackStreamFinalRow, remaining: string[], now: number): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.stageSlackFinal(row.id, row.scope, row.channel, row.thread, { format: "markdown", parts: remaining }, now, true);
      this.advanceSlackStreamFinal(row.id, true);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  #sql(query: string): StatementSync {
    let statement = this.#statements.get(query);
    if (!statement) {
      statement = this.#database.prepare(query);
      this.#statements.set(query, statement);
    }
    return statement;
  }

  close(): void {
    this.#statements.clear();
    this.#database.close();
  }
}
