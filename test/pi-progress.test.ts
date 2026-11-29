import { describe, expect, it } from "vitest";
import { deploymentSnapshot } from "../src/slack/pi-progress.js";

describe("deploymentSnapshot", () => {
  const marker = { version: 1, stage: "apex", state: "running", planned: 5, completed: 2,
    pending: 3, ok: 2, warn: 0, fail: 0, skip: 0, current: "TT3" };

  function payload(value: object) {
    return { content: [{ type: "text", text: `PRIVATE_OUTPUT\nPI_DEPLOY_PROGRESS ${JSON.stringify(value)}` }] };
  }

  it("extracts the latest validated snapshot without including surrounding output", () => {
    const newest = { ...marker, completed: 3, pending: 2, warn: 1 };
    const result = { content: [...payload(marker).content, ...payload(newest).content] };
    expect(deploymentSnapshot(result)).toEqual({
      stage: "apex", state: "running", planned: 5, completed: 3, pending: 2,
      ok: 2, warn: 1, fail: 0, skip: 0, current: "TT3",
    });
  });

  it.each([{ pending: 5 }, { fail: 1 }, { version: 2 }, { current: "invalid <TT>" }, { completed: 6 }])(
    "rejects inconsistent or malformed markers (%j)", overrides => {
      expect(deploymentSnapshot(payload({ ...marker, ...overrides }))).toBeUndefined();
    },
  );
});
