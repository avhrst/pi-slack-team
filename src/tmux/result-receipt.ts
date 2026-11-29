import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MAX_BUFFER_BYTES } from "./mailbox.js";
import { idSchema, runResultSchema, type RunResult } from "./protocol.js";

const receiptRef = z.object({ id: idSchema, receiptSha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
const hash = (content: string) => createHash("sha256").update(content).digest("hex");
const receiptPath = (stateDir: string, id: string) => path.join(stateDir, "tmux-receipts", `${idSchema.parse(id)}.json`);

/** Existing same-account receipt storage already fences a completed request from
 * replay. Large results travel by reference rather than through tmux's 1 MiB buffer. */
export function saveRunResult(stateDir: string, result: RunResult): RunResult | z.infer<typeof receiptRef> {
  const target = receiptPath(stateDir, result.id);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const encoded = JSON.stringify(result);
  try {
    fs.writeFileSync(temporary, encoded, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally { fs.rmSync(temporary, { force: true }); }
  return Buffer.byteLength(encoded) <= MAX_BUFFER_BYTES ? result : { id: result.id, receiptSha256: hash(encoded) };
}

export function resolveRunResult(raw: unknown, id: string, stateDir?: string, ownerUid = process.getuid?.()): RunResult {
  const ref = receiptRef.safeParse(raw);
  let value: unknown = raw;
  if (ref.success) {
    if (!stateDir || ref.data.id !== id) throw new Error("Invalid tmux result receipt");
    const fd = fs.openSync(receiptPath(stateDir, id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let encoded: string;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== ownerUid || (stat.mode & 0o077) !== 0) throw new Error("Unsafe tmux result receipt");
      encoded = fs.readFileSync(fd, "utf8");
    } finally { fs.closeSync(fd); }
    if (hash(encoded) !== ref.data.receiptSha256) throw new Error("tmux result receipt checksum mismatch");
    value = JSON.parse(encoded);
  }
  const result = runResultSchema.parse(value);
  if (result.id !== id) throw new Error("Mismatched tmux result");
  return result;
}
