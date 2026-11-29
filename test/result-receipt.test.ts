import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunResult, saveRunResult } from "../src/tmux/result-receipt.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipt-"));
  const receipts = join(dir, "tmux-receipts");
  mkdirSync(receipts, { mode: 0o700 });
  const id = randomUUID();
  return { dir, id, path: join(receipts, `${id}.json`), close: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("tmux final receipts", () => {
  it("keeps inline results compatible and does not clip the old 200k limit", () => {
    const f = fixture();
    try {
      const result = { id: f.id, ok: true, text: "a".repeat(210_000), sessionFile: "/tmp/p", sessionId: "s" };
      expect(saveRunResult(f.dir, result)).toEqual(result);
      expect(resolveRunResult(result, f.id)).toEqual(result);
    } finally { f.close(); }
  });

  it("reads the full Unicode final from an oversized receipt by ID and digest", () => {
    const f = fixture();
    try {
      const result = { id: f.id, ok: true, text: "🙂".repeat(300_000) + "\n", sessionFile: "/tmp/p", sessionId: "s", finalEventSequence: 123 };
      const ref = saveRunResult(f.dir, result);
      expect(ref).toEqual({ id: f.id, receiptSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(resolveRunResult(ref, f.id, f.dir)).toEqual(result);
      expect(() => resolveRunResult(ref, randomUUID(), f.dir)).toThrow("Invalid tmux result receipt");
      writeFileSync(f.path, JSON.stringify({ ...result, text: "bad" }));
      expect(() => resolveRunResult(ref, f.id, f.dir)).toThrow("checksum mismatch");
    } finally { f.close(); }
  });

  it("refuses a symlink at the receipt location", () => {
    const f = fixture();
    try {
      const ref = saveRunResult(f.dir, { id: f.id, ok: true, text: "🙂".repeat(300_000), sessionFile: "/tmp/p", sessionId: "s" });
      const copy = join(f.dir, "copy.json");
      writeFileSync(copy, readFileSync(f.path), { mode: 0o600 });
      rmSync(f.path);
      symlinkSync(copy, f.path);
      expect(() => resolveRunResult(ref, f.id, f.dir)).toThrow();
    } finally { f.close(); }
  });
});
