import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

const readSize = 256 * 1024;
const noFollow = constants.O_NOFOLLOW ?? 0;

export function fileSeal(info: BigIntStats, bytes: number) {
  if (!info.isFile() || info.nlink !== 1n || info.size !== BigInt(bytes)) throw new Error("recovery_file_identity_invalid");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export async function currentFileSeal(path: string, bytes: number) {
  return fileSeal(await lstat(path, { bigint: true }), bytes);
}

async function* fileChunks(file: FileHandle, bytes: number, signal?: AbortSignal) {
  const buffer = Buffer.allocUnsafe(Math.min(readSize, bytes));
  for (let position = 0; position < bytes;) {
    signal?.throwIfAborted();
    const length = Math.min(buffer.length, bytes - position);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled);
      if (!bytesRead) throw new Error("recovery_file_truncated");
      filled += bytesRead;
    }
    position += length;
    yield buffer.subarray(0, length);
  }
}

async function validate(file: FileHandle, bytes: number, sha256: string, signal?: AbortSignal, chunks?: string[]) {
  const seal = fileSeal(await file.stat({ bigint: true }), bytes);
  const total = createHash("sha256");
  for await (const chunk of fileChunks(file, bytes, signal)) {
    total.update(chunk);
    chunks?.push(createHash("sha256").update(chunk).digest("hex"));
  }
  if (total.digest("hex") !== sha256 || fileSeal(await file.stat({ bigint: true }), bytes) !== seal) {
    throw new Error("recovery_file_digest_mismatch");
  }
  return seal;
}

export async function verifyFile(path: string, bytes: number, sha256: string, signal?: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | noFollow);
  try { return await validate(file, bytes, sha256, signal); }
  finally { await file.close(); }
}

export async function* readVerifiedObject(path: string, bytes: number, sha256: string, signal?: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | noFollow);
  try {
    const seal = fileSeal(await file.stat({ bigint: true }), bytes);
    const total = createHash("sha256");
    for await (const chunk of fileChunks(file, bytes, signal)) {
      total.update(chunk);
      yield chunk;
    }
    if (total.digest("hex") !== sha256 || fileSeal(await file.stat({ bigint: true }), bytes) !== seal) {
      throw new Error("recovery_file_digest_mismatch");
    }
  } finally { await file.close(); }
}

export async function openVerifiedAttachment(path: string, bytes: number, sha256: string, signal?: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | noFollow);
  try {
    const chunks: string[] = [];
    const seal = await validate(file, bytes, sha256, signal, chunks);
    async function* deliver() {
      let index = 0;
      for await (const chunk of fileChunks(file, bytes, signal)) {
        if (createHash("sha256").update(chunk).digest("hex") !== chunks[index++]) throw new Error("recovery_attachment_changed");
        yield Buffer.from(chunk);
      }
    }
    const stream = Readable.from(deliver(), { objectMode: false, highWaterMark: readSize, signal });
    stream.once("close", () => { void file.close().catch(() => {}); });
    return { stream, seal };
  } catch (error) {
    await file.close();
    throw error;
  }
}


export class VerifiedStageError extends Error {
  readonly code = "recovery_v3_stage_damaged";
}

export async function verifyStageFiles(root: string, entries: Iterable<{ name: string; bytes: number; sha256: string }>, signal?: AbortSignal) {
  const verified: Array<{ name: string; bytes: number; seal: string }> = [];
  const requireDirectory = (path: string) => {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) {
      throw new VerifiedStageError("recovery_stage_changed: unsafe stage directory");
    }
  };
  requireDirectory(root);
  const parents = new Set<string>([root]);
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(root, entry.name), parent = dirname(path);
    if (!parents.has(parent)) { requireDirectory(parent); parents.add(parent); }
    try {
      verified.push({ name: entry.name, bytes: entry.bytes, seal: await verifyFile(path, entry.bytes, entry.sha256, signal) });
    } catch (cause) {
      signal?.throwIfAborted();
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOSPC" || code === "EDQUOT") throw cause;
      throw new VerifiedStageError("recovery_stage_changed: staged material differs from its digest", { cause });
    }
  }
  return (directory = root) => {
    signal?.throwIfAborted();
    requireDirectory(directory);
    const parents = new Set<string>([directory]);
    for (const { name, bytes, seal } of verified) {
      const path = join(directory, name), parent = dirname(path);
      if (!parents.has(parent)) { requireDirectory(parent); parents.add(parent); }
      try {
        if (fileSeal(lstatSync(path, { bigint: true }), bytes) === seal) continue;
      } catch { /* Report missing and altered files with the same operation failure. */ }
      throw new VerifiedStageError("recovery_stage_changed: verified material changed before publication");
    }
  };
}
