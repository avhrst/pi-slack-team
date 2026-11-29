import { describe, expect, it } from "vitest";
import { deadlineAfter, deadlineExpired, earliestDeadline } from "../src/tmux/deadline.js";
import { runRequestSchema } from "../src/tmux/protocol.js";

const now = 1_800_000_000_000;
const envelope = { id: "12345678-1234-4234-a234-123456789012", origin: { kind: "local" }, createdAt: now };

describe("explicit unlimited deadlines", () => {
  it("uses JSON-safe zero, not Infinity or a larger finite timeout", () => {
    expect(deadlineAfter(0, now)).toBe(0);
    expect(deadlineExpired(0, now + 365 * 86_400_000)).toBe(false);
    expect(JSON.parse(JSON.stringify({ expiresAt: deadlineAfter(0, now) }))).toEqual({ expiresAt: 0 });
    expect(runRequestSchema.parse({ ...envelope, text: "task", expiresAt: 0 }).expiresAt).toBe(0);
    expect(() => runRequestSchema.parse({ ...envelope, text: "task", expiresAt: 0, fromAgent: "worker" })).toThrow();
    expect(() => runRequestSchema.parse({ ...envelope, text: "task", expiresAt: -1 })).toThrow();
  });

  it("preserves existing finite timeouts and caller/worker bounds", () => {
    expect(deadlineAfter(60_000, now)).toBe(now + 60_000);
    expect(deadlineExpired(now + 60_000, now)).toBe(false);
    expect(deadlineExpired(now + 60_000, now + 60_000)).toBe(true);
    expect(earliestDeadline(0, 0)).toBe(0);
    expect(earliestDeadline(0, now + 1, now + 2)).toBe(now + 1);
    expect(earliestDeadline(now + 2, 0, now + 1)).toBe(now + 1);
  });
});
