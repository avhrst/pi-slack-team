import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadConfig,
  loadSlackCredentials,
  resolveCredentialFiles,
} from "../src/config/load-config.js";
import { agentConfigSchema } from "../src/config/schema.js";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-slack-team-config-"));
  temporaryDirectories.push(directory);
  return directory;
}

function validConfig() {
  return agentConfigSchema.parse({
    version: 1,
    agentId: "support",
    expectedUnixUser: "support-agent",
    stateDir: "/home/support-agent/.local/state/pi-slack-team",
    slack: {
      teamId: "T0000000000",
      appId: "A0000000000",
      allowedUserIds: ["U0000000000"],
    },
    pi: {
      cwd: "/home/support-agent",
      agentDir: "/home/support-agent/.pi/agent",
      sessionDir: "/home/support-agent/.pi/agent/sessions",
    },
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("agent config", () => {
  it("applies safe runtime defaults", () => {
    const config = validConfig();
    expect(config.role).toBe("worker");
    expect(config.slack).not.toHaveProperty("progressMode");
    expect(config.slack.fileUploads).toBe(false);
    expect(config.slack.maxFileBytes).toBe(20 * 1_024 * 1_024);
    expect(config.slack.maxFilesPerMessage).toBe(5);
    expect(config.slack.uploadRetentionDays).toBe(7);
    expect(config.pi.command).toBe("/usr/bin/pi");
    expect(config.pi.transport).toBe("tmux");
    expect(config.pi).not.toHaveProperty("maxConcurrentTurns");
    expect(config.pi.autoSelect).toEqual([]);
  });

  it("accepts explicit unlimited turn deadlines without disabling I/O timeouts", () => {
    const input = validConfig();
    const cfg = agentConfigSchema.parse({ ...input, pi: { ...input.pi, turnTimeoutMs: 0 } });
    expect(cfg.pi.turnTimeoutMs).toBe(0);
    expect(cfg.pi.requestTimeoutMs).toBe(30_000);
    for (const timeout of [-1, 1, 9_999, 86_400_001]) {
      expect(() => agentConfigSchema.parse({ ...input, pi: { ...input.pi, turnTimeoutMs: timeout } })).toThrow();
    }
    expect(() => agentConfigSchema.parse({ ...input, pi: { ...input.pi, requestTimeoutMs: 0 } })).toThrow();
  });

  it("ignores retired concurrency controls and rejects explicitly configured RPC", () => {
    const input = validConfig();
    expect(agentConfigSchema.parse({ ...input, pi: { ...input.pi, maxActiveSessions: 2 } }).pi).not.toHaveProperty("maxActiveSessions");
    expect(() => agentConfigSchema.parse({ ...input, pi: { ...input.pi, transport: "rpc" } })).toThrow();
  });

  it("ignores the retired Slack output mode in old configs", () => {
    const input = structuredClone(validConfig());
    input.role = "manager";
    const config = agentConfigSchema.parse({ ...input, slack: { ...input.slack, progressMode: "raw" } });
    expect(config.role).toBe("manager");
    expect(config.slack).not.toHaveProperty("progressMode");
  });

  it("accepts exact automatic selections and rejects ambiguous titles", () => {
    const input = structuredClone(validConfig());
    const config = agentConfigSchema.parse({
      ...input,
      pi: {
        ...input.pi,
        autoSelect: [
          { title: "Choose deployment mode:", option: "Update existing" },
        ],
      },
    });
    expect(config.pi.autoSelect).toEqual([
      { title: "Choose deployment mode:", option: "Update existing" },
    ]);

    expect(() =>
      agentConfigSchema.parse({
        ...input,
        pi: {
          ...input.pi,
          autoSelect: [
            { title: "Duplicate", option: "First" },
            { title: "Duplicate", option: "Second" },
          ],
        },
      }),
    ).toThrow("automatic select titles must be unique");
  });

  it("does not retain legacy interAgent settings or enable delegation", () => {
    const config = agentConfigSchema.parse({ ...validConfig(), role: "manager", interAgent: { peers: [{ agentId: "worker" }] } });
    expect(config).not.toHaveProperty("interAgent");
  });

  it("provides valid public examples for both roles", () => {
    const worker = loadConfig(path.resolve("config/worker.example.yaml"));
    const manager = loadConfig(path.resolve("config/manager.example.yaml"));

    expect(worker).toMatchObject({
      agentId: "example-worker",
      role: "worker",
      expectedUnixUser: "pi-worker",
    });
    expect(manager).toMatchObject({
      agentId: "example-manager",
      role: "manager",
      expectedUnixUser: "pi-manager",
    });
    expect(worker.slack).toMatchObject({
      teamId: "T0000000000",
      appId: "A0000000000",
      allowedUserIds: ["U0000000000"],
    });
    expect(manager.slack).toMatchObject(worker.slack);
  });

  it("parses every public runtime example", () => {
    const examples = fs
      .readdirSync("config")
      .filter((file) => file.endsWith(".example.yaml"));
    for (const example of examples) {
      expect(() => loadConfig(path.resolve("config", example)), example).not.toThrow();
    }
  });

  it("keeps specialized team examples on the explicit model and output baseline", () => {
    for (const agent of ["dev", "deploy", "msboard", "support"]) {
      const config = loadConfig(path.resolve(`config/${agent}-agent.example.yaml`));
      expect(config.agentId).toBe(agent);
      expect(config.pi).toMatchObject({
        provider: "openai-codex",
        model: "gpt-6.1-sol",
        thinkingLevel: "xhigh",
      });
      expect(config.slack).not.toHaveProperty("progressMode");
    }
  });

  it("requires at least one allowed Slack user", () => {
    const input = structuredClone(validConfig());
    input.slack.allowedUserIds = [];
    expect(() => agentConfigSchema.parse(input)).toThrow();
  });

  it("loads owner-only token files without exposing values", () => {
    const directory = temporaryDirectory();
    const botTokenFile = path.join(directory, "bot");
    const appTokenFile = path.join(directory, "app");
    const botToken = ["xoxb", "unit-test-only-abcdefghijklmnop"].join("-");
    const appToken = ["xapp", "unit-test-only-abcdefghijklmnop"].join("-");
    fs.writeFileSync(botTokenFile, `${botToken}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(appTokenFile, `${appToken}\n`, {
      mode: 0o600,
    });
    const config = {
      ...validConfig(),
      credentials: { botTokenFile, appTokenFile },
    };

    expect(resolveCredentialFiles(config)).toEqual({
      botTokenFile,
      appTokenFile,
    });
    expect(loadSlackCredentials(config)).toEqual({
      botToken,
      appToken,
    });
  });

  it("accepts systemd credential copies with mode 0440", () => {
    const directory = temporaryDirectory();
    const botTokenFile = path.join(directory, "slack_bot_token");
    const appTokenFile = path.join(directory, "slack_app_token");
    const botToken = ["xoxb", "unit-test-only-abcdefghijklmnop"].join("-");
    const appToken = ["xapp", "unit-test-only-abcdefghijklmnop"].join("-");
    fs.writeFileSync(botTokenFile, `${botToken}\n`, { mode: 0o440 });
    fs.writeFileSync(appTokenFile, `${appToken}\n`, { mode: 0o440 });

    expect(
      loadSlackCredentials(validConfig(), {
        CREDENTIALS_DIRECTORY: directory,
      }),
    ).toEqual({ botToken, appToken });

    expect(() =>
      loadSlackCredentials({
        ...validConfig(),
        credentials: { botTokenFile, appTokenFile },
      }),
    ).toThrow();
  });

  it("rejects placeholder and broadly readable credentials", () => {
    const directory = temporaryDirectory();
    const botTokenFile = path.join(directory, "bot");
    const appTokenFile = path.join(directory, "app");
    fs.writeFileSync(
      botTokenFile,
      ["xoxb", "REPLACE_THIS_TOKEN_VALUE"].join("-"),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      appTokenFile,
      ["xapp", "unit-test-only-abcdefghijklmnop"].join("-"),
      {
      mode: 0o644,
      },
    );
    const config = {
      ...validConfig(),
      credentials: { botTokenFile, appTokenFile },
    };
    expect(() => loadSlackCredentials(config)).toThrow();
  });
});


it("accepts an explicit resumed-session model and rejects unknown thinking levels", () => {
  const input = validConfig();
  const configured = agentConfigSchema.parse({ ...input, pi: {
    ...input.pi, provider: "openai-codex", model: "gpt-6.1-sol", thinkingLevel: "high",
  } });
  expect(configured.pi.model).toBe("gpt-6.1-sol");
  expect(configured.pi.thinkingLevel).toBe("high");
  expect(() => agentConfigSchema.parse({ ...configured, pi: {
    ...configured.pi, thinkingLevel: "unsupported",
  } })).toThrow();
});
