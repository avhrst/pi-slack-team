import { z } from "zod";

const absolutePath = z.string().min(1).refine(value => value.startsWith("/"), "must be an absolute path");
const slackId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[A-Z0-9]+$`), `must start with ${prefix}`);
const autoSelectSchema = z.array(z.object({ title: z.string().min(1).max(500), option: z.string().min(1).max(1_000) }).strict())
  .max(16).superRefine((rules, context) => {
    const titles = new Set<string>();
    for (const [index, rule] of rules.entries()) {
      if (titles.has(rule.title)) context.addIssue({ code: "custom", path: [index, "title"], message: "automatic select titles must be unique" });
      titles.add(rule.title);
    }
  }).default([]);

function omitRetired(value: unknown, ...keys: string[]): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy = { ...value } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy;
}

export const agentConfigSchema = z.preprocess(value => omitRetired(value, "interAgent"), z.object({
  version: z.literal(1),
  agentId: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  role: z.enum(["worker", "manager"]).default("worker"),
  expectedUnixUser: z.string().regex(/^[a-z_][a-z0-9_-]*[$]?$/),
  stateDir: absolutePath,
  slack: z.preprocess(value => omitRetired(value, "progressMode"), z.object({
    teamId: slackId("T"), appId: slackId("A"), allowedUserIds: z.array(slackId("[UW]")).min(1),
    nativeDmStreaming: z.boolean().default(false),
    fileUploads: z.boolean().default(false),
    maxFileBytes: z.number().int().min(1_024).max(100 * 1_024 * 1_024).default(20 * 1_024 * 1_024),
    maxFilesPerMessage: z.number().int().min(1).max(10).default(5),
    uploadRetentionDays: z.number().int().min(1).max(365).default(7),
  }).strict()),
  pi: z.preprocess(value => omitRetired(value, "maxActiveSessions", "maxConcurrentTurns", "maxResidentProcesses", "idleTimeoutMs"), z.object({
    transport: z.literal("tmux").default("tmux"),
    tmuxCommand: absolutePath.default("/usr/local/bin/tmux"),
    turnTimeoutMs: z.union([z.literal(0), z.number().int().min(10_000).max(86_400_000)]).default(3_600_000),
    command: absolutePath.default("/usr/bin/pi"),
    provider: z.string().min(1).optional(), model: z.string().min(1).optional(),
    thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    cwd: absolutePath, agentDir: absolutePath, sessionDir: absolutePath,
    requestTimeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
    autoSelect: autoSelectSchema,
  }).strict()),
  credentials: z.object({ botTokenFile: absolutePath, appTokenFile: absolutePath }).strict().optional(),
}).strict());

export type AgentConfig = z.infer<typeof agentConfigSchema>;
