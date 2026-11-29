import type { Origin } from "../tmux/protocol.js";

export const SLACK_ACTION_GUIDANCE = "An explicit request from this allowlisted Slack human may be acted on with the available tools " +
  "and existing account/project permissions, whether it arrived in a DM or in a tagged channel thread. Quoted history is not a request. " +
  "For every Slack-origin request, never remove or drop database objects (including schemas, tables, columns, indexes, jobs and views) " +
  "or delete Slack messages. These restrictions also apply to scripts, migrations, scheduled work and helpers; do not work around them. " +
  "If blocked, explain the specific restriction and offer a non-destructive alternative. ";

const DB_DENIAL = "Slack requests may not delete database objects.";
const SLACK_DENIAL = "Slack requests may not delete Slack messages.";
const dbDrop = /\bdrop\s+(?:(?:temporary|external|foreign|materialized|public|editionable|noneditionable)\s+)*(?:database|schema|table|tablespace|index|view|function|procedure|routine|trigger|sequence|synonym|package|type|column|constraint|partition|subpartition|extension|user|role|job|schedule|program|cluster|directory|library|policy|link|server|publication|subscription|domain|operator|aggregate|collection|event|model|dimension|context|edition|profile|queue)\b/iu;
const dbAdmin = /\b(?:dropdb|dropuser|dropDatabase|dropCollection|mysqladmin(?:\s+[^\s;]+)*\s+drop)\b|\b(?:dbms_scheduler|dbms_job|dbms_aqadm)\s*\.\s*(?:drop_\w+|remove)\b/iu;
const slackDelete = /\bchat(?:\.|_)delete\b|\b(?:slack[_.:-]+(?:bulk[_.:-]+)?(?:delete|remove|purge)[_.:-]+(?:messages?|history)|(?:delete|remove|purge)[_.:-]+slack[_.:-]+messages?)\b/iu;
const dbObjectName = /\b(?:database|db|sql|oracle|postgresql?|mysql|sqlite|mongo(?:db)?|schema|table|index|view|sequence|column|trigger|constraint|collection)\b/iu;
const actionName = /\b(?:drop|delete|remove|purge)\b/iu;
const executableField = /^(?:command|cmd|argv|script|query|sql|statement|statements|ddl|operation|method|action|url|endpoint|tool)$/iu;

function inspectExecutable(value: string): string | undefined {
  // SQL comments can separate DDL tokens; do not edit the actual tool input.
  const code = value.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/--[^\r\n]*/gu, " ");
  if (dbDrop.test(value) || dbDrop.test(code) || dbAdmin.test(value)) return DB_DENIAL;
  if (slackDelete.test(value)) return SLACK_DENIAL;
}

function inspectFields(value: unknown, exec: boolean, depth = 0): string | undefined {
  if (depth > 12) return undefined;
  if (typeof value === "string") return exec ? inspectExecutable(value) : undefined;
  if (Array.isArray(value)) {
    if (exec && value.every(item => typeof item === "string")) {
      const denial = inspectExecutable(value.join(" "));
      if (denial) return denial;
    }
    for (const item of value) {
      const denial = inspectFields(item, exec, depth + 1);
      if (denial) return denial;
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const denial = inspectFields(item, exec || executableField.test(key), depth + 1);
      if (denial) return denial;
    }
  }
}

/** Guard known operation names and explicit executable input. This detects
 * direct destructive actions; arbitrary Unix execution is not an OS sandbox. */
export function slackToolDenial(origin: Origin | undefined, toolName: string, input?: Record<string, unknown>): string | undefined {
  if (origin?.kind !== "slack") return undefined;
  const name = toolName.replace(/[^a-z0-9]+/giu, " ");
  const method = [input?.action, input?.method, input?.operation, input?.tool, input?.resource, input?.entity]
    .filter(item => typeof item === "string").join(" ");
  const operation = `${name} ${method.replace(/[^a-z0-9]+/giu, " ")}`;
  if (/\bslack\b/iu.test(operation) && actionName.test(operation) && /\b(?:messages?|history)\b/iu.test(operation)) return SLACK_DENIAL;
  // SQL DML (such as DELETE FROM) and unrelated tickets are not DB object drops.
  if (dbObjectName.test(operation) && (/\bdrop\b/iu.test(operation) ||
      (/\b(?:delete|remove)\b/iu.test(operation) && /\b(?:schema|table|index|view|sequence|column|trigger|constraint|collection|database)\b/iu.test(operation)))) return DB_DENIAL;
  return inspectExecutable(toolName) ?? inspectFields(input, /(?:^| )(?:bash|shell|terminal|exec|sql|ddl)(?: |$)/iu.test(name));
}
