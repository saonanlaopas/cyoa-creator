// Creator stored UTF-8 ZIP entries, with no descriptors, comments or encryption.
// Recovery uses ZIP64 and deferred publication uses classic ZIP at its lower archive ceiling.
// Both headers carry the exact size. The private seekable spool lets the writer fill the CRC after streaming.
import { crc32 } from "node:zlib";
import { open, type FileHandle } from "node:fs/promises";

const flag = 0x0800;
const limit32 = 0xffffffff;
const limit16 = 0xffff;
const version = 45;
const zip64EndSize = 98;
const zip32EndSize = 22;
type ZipDialect = "zip64" | "zip32";
const namePattern = /^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+(?:\.[a-z0-9_-]+)?$/;
export const archiveChunkBytes = 64 * 1024;
export const archiveEntryLimit = 16_384;
const maxNameBytes = 120;
const centralLimit = archiveEntryLimit * (46 + 28 + maxNameBytes);

interface Entry { name: string; bytes: number; crc: number; offset: number; dataOffset: number }

export class ArchiveFormatError extends Error {
  constructor(detail: string) { super(`recovery_v3_invalid_archive: ${detail}`); }
}
function requireFormat(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new ArchiveFormatError(detail);
}

export async function writeAt(file: FileHandle, bytes: Uint8Array, position: number) {
  let written = 0;
  while (written < bytes.length) {
    const result = await file.write(bytes, written, bytes.length - written, position + written);
    if (!result.bytesWritten) throw new Error("recovery_v3_incomplete_spool_write");
    written += result.bytesWritten;
  }
}

async function readAt(file: FileHandle, length: number, position: number) {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const result = await file.read(buffer, read, length - read, position + read);
    requireFormat(result.bytesRead, "truncated archive");
    read += result.bytesRead;
  }
  return buffer;
}

function number64(buffer: Buffer, offset: number) {
  const value = buffer.readBigUInt64LE(offset);
  requireFormat(value <= BigInt(Number.MAX_SAFE_INTEGER), "unsafe offset or size");
  return Number(value);
}
const put64 = (buffer: Buffer, value: number, offset: number) => buffer.writeBigUInt64LE(BigInt(value), offset);
const isName = (name: string) => name.length <= maxNameBytes && namePattern.test(name);

function entryHeader(entry: Entry, central: boolean, dialect: ZipDialect) {
  const name = Buffer.from(entry.name);
  const fixed = central ? 46 : 30;
  const zip64 = dialect === "zip64";
  const extra = zip64 ? (central ? 28 : 20) : 0;
  const requiredVersion = zip64 ? version : 20;
  const header = Buffer.alloc(fixed + name.length + extra);
  header.writeUInt32LE(central ? 0x02014b50 : 0x04034b50);
  const base = central ? 2 : 0;
  if (central) {
    header.writeUInt16LE(requiredVersion, 4);
    header.writeUInt32LE(zip64 ? limit32 : entry.offset, 42);
  }
  header.writeUInt16LE(requiredVersion, 4 + base);
  header.writeUInt16LE(flag, 6 + base);
  header.writeUInt16LE(33, 12 + base); // 1980-01-01
  header.writeUInt32LE(entry.crc, 14 + base);
  header.writeUInt32LE(zip64 ? limit32 : entry.bytes, 18 + base);
  header.writeUInt32LE(zip64 ? limit32 : entry.bytes, 22 + base);
  header.writeUInt16LE(name.length, 26 + base);
  header.writeUInt16LE(extra, 28 + base);
  name.copy(header, fixed);
  if (!zip64) return header;
  const start = fixed + name.length;
  header.writeUInt16LE(1, start);
  header.writeUInt16LE(extra - 4, start + 2);
  put64(header, entry.bytes, start + 4);
  put64(header, entry.bytes, start + 12);
  if (central) put64(header, entry.offset, start + 20);
  return header;
}

function footer(count: number, directory: number, bytes: number, dialect: ZipDialect) {
  if (dialect === "zip32") {
    const end = Buffer.alloc(zip32EndSize);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(count, 8);
    end.writeUInt16LE(count, 10);
    end.writeUInt32LE(bytes, 12);
    end.writeUInt32LE(directory, 16);
    return end;
  }
  const end = Buffer.alloc(zip64EndSize);
  end.writeUInt32LE(0x06064b50);
  put64(end, 44, 4);
  end.writeUInt16LE(version, 12);
  end.writeUInt16LE(version, 14);
  put64(end, count, 24);
  put64(end, count, 32);
  put64(end, bytes, 40);
  put64(end, directory, 48);
  end.writeUInt32LE(0x07064b50, 56);
  put64(end, directory + bytes, 64);
  end.writeUInt32LE(1, 72);
  end.writeUInt32LE(0x06054b50, 76);
  end.writeUInt16LE(limit16, 84);
  end.writeUInt16LE(limit16, 86);
  end.writeUInt32LE(limit32, 88);
  end.writeUInt32LE(limit32, 92);
  return end;
}

export class StoredZipSpoolWriter {
  private readonly entries = new Map<string, Entry>();
  private offset = 0;
  constructor(private readonly file: FileHandle, private readonly maxBytes: number, private readonly dialect: ZipDialect = "zip64") {
    requireFormat(this.dialect === "zip64" || maxBytes < limit32, "classic ZIP byte budget");
  }

  private async push(buffer: Uint8Array) {
    requireFormat(this.offset + buffer.length <= this.maxBytes, "archive exceeds byte budget");
    await writeAt(this.file, buffer, this.offset);
    this.offset += buffer.length;
  }

  async append(name: string, bytes: number, source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    requireFormat(isName(name) && !this.entries.has(name) && this.entries.size < archiveEntryLimit, "invalid entry name or count");
    requireFormat(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= this.maxBytes, "invalid entry length");
    const entry = { name, bytes, offset: this.offset, dataOffset: 0, crc: 0 };
    await this.push(entryHeader(entry, false, this.dialect));
    entry.dataOffset = this.offset;
    for await (const chunk of source) {
      signal?.throwIfAborted();
      requireFormat(this.offset + chunk.length - entry.dataOffset <= bytes, "entry exceeds declared length");
      entry.crc = crc32(chunk, entry.crc);
      await this.push(chunk);
    }
    requireFormat(this.offset - entry.dataOffset === bytes, "entry length differs");
    await writeAt(this.file, entryHeader(entry, false, this.dialect), entry.offset);
    this.entries.set(name, entry);
  }

  async finish() {
    const directory = this.offset;
    for (const entry of this.entries.values()) await this.push(entryHeader(entry, true, this.dialect));
    await this.push(footer(this.entries.size, directory, this.offset - directory, this.dialect));
    await this.file.sync();
    return this.offset;
  }
}

export class StoredZipSpoolReader {
  private constructor(private readonly file: FileHandle, private readonly entries: Map<string, Entry>) {}

  static async open(path: string, maxBytes: number, dialect: ZipDialect = "zip64") {
    const file = await open(path, "r");
    try {
      return await this.inspect(file, maxBytes, dialect);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  /** The caller owns this descriptor and may use it after read-back. */
  static async inspect(file: FileHandle, maxBytes: number, dialect: ZipDialect) {
    const zip64 = dialect === "zip64";
    const endSize = zip64 ? zip64EndSize : zip32EndSize;
    const { size } = await file.stat();
    requireFormat(size >= endSize && size <= maxBytes && (zip64 || size < limit32), "archive byte budget");
    const end = await readAt(file, endSize, size - endSize);
    const count = zip64 ? number64(end, 32) : end.readUInt16LE(10);
    const directory = zip64 ? number64(end, 48) : end.readUInt32LE(16);
    const bytes = zip64 ? number64(end, 40) : end.readUInt32LE(12);
    requireFormat(count <= archiveEntryLimit && bytes <= centralLimit && directory === size - endSize - bytes,
      "directory bounds");
    requireFormat(end.equals(footer(count, directory, bytes, dialect)), zip64 ? "unsupported ZIP64 footer" : "unsupported ZIP footer");
    const entries = new Map<string, Entry>();
    let cursor = directory, local = 0;
    for (let index = 0; index < count; index++) {
      requireFormat(cursor + 46 <= size - endSize, "central record bounds");
      const fixed = await readAt(file, 46, cursor);
      const nameLength = fixed.readUInt16LE(28);
      const recordBytes = 46 + nameLength + (zip64 ? 28 : 0);
      requireFormat(nameLength > 0 && nameLength <= maxNameBytes && cursor + recordBytes <= size - endSize, "central name bounds");
      const tail = await readAt(file, recordBytes - 46, cursor + 46);
      const name = tail.toString("utf8", 0, nameLength);
      const length = zip64 ? number64(tail, nameLength + 4) : fixed.readUInt32LE(24);
      const offset = zip64 ? number64(tail, nameLength + 20) : fixed.readUInt32LE(42);
      const entry = { name, bytes: length, crc: fixed.readUInt32LE(16), offset, dataOffset: offset + 30 + nameLength + (zip64 ? 20 : 0) };
      requireFormat(isName(name) && !entries.has(name), "unsafe or duplicate entry name");
      requireFormat(offset === local && entry.dataOffset <= directory && length <= directory - entry.dataOffset, "overlapping or out-of-bounds entry");
      requireFormat(Buffer.concat([fixed, tail]).equals(entryHeader(entry, true, dialect)), "unsupported central entry");
      const localHeader = await readAt(file, entry.dataOffset - entry.offset, local);
      requireFormat(localHeader.equals(entryHeader(entry, false, dialect)), "local and central headers differ");
      entries.set(name, entry);
      local = entry.dataOffset + length;
      cursor += recordBytes;
    }
    requireFormat(local === directory && cursor === size - endSize, "unaccounted archive bytes");
    return new StoredZipSpoolReader(file, entries);
  }

  names() { return this.entries.keys(); }
  size(name: string) { return this.entries.get(name)?.bytes; }
  close() { return this.file.close(); }

  async *read(name: string, signal?: AbortSignal) {
    const entry = this.entries.get(name);
    requireFormat(entry, "required entry is absent");
    let crc = 0;
    for (let consumed = 0; consumed < entry.bytes;) {
      signal?.throwIfAborted();
      const data = await readAt(this.file, Math.min(archiveChunkBytes, entry.bytes - consumed), entry.dataOffset + consumed);
      consumed += data.length;
      crc = crc32(data, crc);
      yield data;
    }
    requireFormat(crc === entry.crc, "entry checksum differs");
  }
}

// Existing recovery callers retain the default ZIP64 dialect.
export { StoredZipSpoolReader as Zip64SpoolReader, StoredZipSpoolWriter as Zip64SpoolWriter };
