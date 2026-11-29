import { describe, expect, it } from "vitest";
import { slackToolDenial } from "../src/pi/slack-action-policy.js";
import type { Origin } from "../src/tmux/protocol.js";

const channel: Origin = { kind: "slack", teamId: "T1", appId: "A1", channelId: "C1", threadTs: "1.0", userId: "U1" };
const dm: Origin = { ...channel, channelId: "D1" };

describe("Slack-origin tool policy", () => {
  it.each([
    ["bash", { command: "psql --command 'DROP TABLE IF EXISTS invoices;'" }],
    ["bash", { command: "sqlplus -s / as sysdba <<'SQL'\nDROP/* note */INDEX IX_FIXTURE;\nSQL" }],
    ["sql_exec", { query: "ALTER TABLE t DROP COLUMN x" }],
    ["exec", { argv: ["mysqladmin", "--user=fixture", "drop", "inventory"] }],
    ["sql", { script: "begin DBMS_SCHEDULER.DROP_JOB('JOB'); end;" }],
    ["oracle_drop_index", { object: "IX" }],
    ["mcp_sql_execute", { request: { statements: ["DROP MATERIALIZED VIEW v"] } }],
    ["db_admin", { operation: "drop", object: "schema" }],
  ] as const)("blocks database objects via %s in both channel and DM", (name, input) => {
    for (const origin of [channel, dm]) expect(slackToolDenial(origin, name, input)).toContain("database objects");
  });

  it.each([
    ["slack_delete_message", { channel: "C1", ts: "1.0" }],
    ["slack.messages.bulk.delete", { ids: ["1.0"] }],
    ["chat.delete", { channel: "C1" }],
    ["bash", { command: "curl -X POST https://slack.com/api/chat.delete" }],
    ["slack_api", { body: { method: "chat.delete" } }],
  ] as const)("blocks Slack message deletion via %s in both channel and DM", (name, input) => {
    for (const origin of [channel, dm]) expect(slackToolDenial(origin, name, input)).toContain("Slack messages");
  });

  it.each([
    ["jira_create_issue", { summary: "Database maintenance", description: "Review why the runbook mentioned DROP INDEX." }],
    ["jira_delete_issue", { issueIdOrKey: "TEST-1" }],
    ["sql_execute", { query: "CREATE INDEX ix ON t(c)" }],
    ["sql_execute", { query: "DELETE FROM t WHERE fixture_id = 1" }],
    ["slack_send_message", { text: "Do not use chat.delete." }],
    ["bash", { command: "gh issue create --title 'Investigate maintenance job'" }],
  ] as const)("keeps other allowed tools such as %s", (name, input) => {
    expect(slackToolDenial(channel, name, input)).toBeUndefined();
  });

  it("does not apply Slack-specific blocks to local/TUI requests", () => {
    expect(slackToolDenial({ kind: "local" }, "sql", { query: "DROP INDEX fixture" })).toBeUndefined();
    expect(slackToolDenial(undefined, "slack_delete_message", {})).toBeUndefined();
  });
});
