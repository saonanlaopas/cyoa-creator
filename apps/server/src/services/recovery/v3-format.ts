import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { z } from "zod";
import { setImmediate } from "node:timers/promises";
import { IMAGE_ASSET_LIMITS } from "@story-to-cyoa/domain";
import { PORTABLE_PROJECT_TABLES, STUDIO_PORTABLE_TABLES, type PortableRow } from "@story-to-cyoa/persistence";
import { archiveChunkBytes, ArchiveFormatError, archiveEntryLimit } from "./zip64.js";

export const recoveryTables = [...PORTABLE_PROJECT_TABLES, ...STUDIO_PORTABLE_TABLES, "binary-roles"] as const;
export type RecoveryTable = typeof recoveryTables[number];
export const maxArchiveBytes = 192 * 1024 * 1024;
export const qualificationArchiveBytes = 1_112_000_000;
export const maxMetadataBytes = 96 * 1024 * 1024;
export const maxRecordBytes = 16 * 1024 * 1024;
export const maxManifestBytes = 3 * 1024 * 1024;
export const manifestName = "manifest.json";
export const tableName = (table: RecoveryTable) => `rows/${table}.ndjson`;
export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const manifestSchema = z.object({
  schemaId: z.literal("cyoa.portable-project"),
  exportContractVersion: z.literal(3),
  verificationPolicy: z.literal("isolated-canonical-v3"),
  exportMode: z.enum(["full-fidelity", "privacy-redacted"]),
  redactedOriginals: z.array(z.string().min(1).max(240)).max(8_000),
  projectId: z.string().uuid(),
  backupId: z.string().uuid(),
  capturedRevision: z.number().int().nonnegative().safe(),
  capturedAt: z.string().datetime(),
  fingerprint: digestSchema,
  tables: z.array(z.object({
    table: z.enum(recoveryTables),
    records: z.number().int().nonnegative().max(200_000),
    bytes: z.number().int().nonnegative().max(maxMetadataBytes),
    sha256: digestSchema,
    semanticSha256: digestSchema,
  }).strict()).length(recoveryTables.length),
  objects: z.array(z.object({ digest: digestSchema, bytes: z.number().int().min(1).max(IMAGE_ASSET_LIMITS.fileBytes) }).strict())
    .max(archiveEntryLimit - recoveryTables.length - 1),
}).strict();
export type RecoveryManifest = z.infer<typeof manifestSchema>;
export type RecoveryObject = RecoveryManifest["objects"][number];
export type RecoveryShard = RecoveryManifest["tables"][number];

const utf8 = new TextDecoder("utf8", { fatal: true });
const envelopeToken = "$creator-v3-image-body$";

export const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const canonicalRow = (row: PortableRow) =>
  JSON.stringify(Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key]])));

export function logicalFingerprint(manifest: Pick<RecoveryManifest, "projectId" | "exportMode" | "verificationPolicy" | "tables" | "objects" | "redactedOriginals">) {
  return digest(JSON.stringify([manifest.verificationPolicy, manifest.exportMode, manifest.projectId, manifest.redactedOriginals,
    manifest.tables.map(({ table, semanticSha256, records }) => [table, semanticSha256, records]),
    manifest.objects.map(({ digest, bytes }) => [digest, bytes])]));
}

export function parseManifest(body: Buffer, retainedLimit: number) {
  const manifest = manifestSchema.parse(JSON.parse(utf8.decode(body)));
  const expectedTables = recoveryTables.join("\0");
  if (manifest.tables.map((entry) => entry.table).join("\0") !== expectedTables
    || manifest.tables.reduce((n, entry) => n + entry.bytes, 0) > maxMetadataBytes
    || manifest.objects.reduce((n, object) => n + object.bytes, 0) > retainedLimit
    || manifest.objects.some((object, index) => index > 0 && manifest.objects[index - 1]!.digest >= object.digest)
    || manifest.redactedOriginals.some((id, index) => index > 0 && manifest.redactedOriginals[index - 1]! >= id)
    || manifest.fingerprint !== logicalFingerprint(manifest)) throw new ArchiveFormatError("manifest inventory or fingerprint");
  return manifest;
}

export function imageEnvelope(row: PortableRow) {
  if (row.artifact_type !== "image-file") return row;
  const text = String(row.content_json);
  const replaced = text.replace(/("base64"\s*:\s*")[A-Za-z0-9+/=]+(")/, (_match, prefix: string, suffix: string) => prefix + envelopeToken + suffix);
  if (replaced === text || replaced.split(envelopeToken).length !== 2) throw new ArchiveFormatError("unsupported image envelope");
  return { ...row, content_json: replaced };
}

export function materializeImageEnvelope(row: PortableRow, object: (digest: string) => Buffer) {
  if (row.artifact_type !== "image-file") return row;
  const text = String(row.content_json), sha256 = String(row.artifact_id).slice("image-file:".length);
  if (!String(row.artifact_id).startsWith("image-file:") || !digestSchema.safeParse(sha256).success
    || text.split(envelopeToken).length !== 2 || JSON.parse(text).base64 !== envelopeToken) throw new ArchiveFormatError("invalid image envelope");
  const bytes = object(sha256);
  return { ...row, content_json: text.replace(envelopeToken, bytes.toString("base64")) };
}

export function semanticRow(table: RecoveryTable, row: PortableRow) {
  // Updating and then reverting a project's name need not change its recovery coverage.
  if (table === "projects") {
    const { updated_at: _update, ...meaning } = row;
    return canonicalRow(meaning);
  }
  return canonicalRow(row);
}

export async function spoolRows(path: string, table: RecoveryTable, rows: Iterable<PortableRow>, budget: number, signal?: AbortSignal): Promise<RecoveryShard> {
  const fd = openSync(path, "wx", 0o600);
  const hash = createHash("sha256"), semantic = createHash("sha256");
  let bytes = 0, records = 0, nextYield = performance.now() + 8;
  try {
    for (const row of rows) {
      signal?.throwIfAborted();
      const text = canonicalRow(row) + "\n";
      const line = Buffer.from(text);
      bytes += line.length;
      if (line.length > maxRecordBytes || bytes > budget || ++records > 200_000) throw new ArchiveFormatError("metadata row or spool limit");
      for (let written = 0; written < line.length;) {
        const count = writeSync(fd, line, written, line.length - written);
        if (!count) throw new Error("recovery_v3_incomplete_spool_write");
        written += count;
      }
      hash.update(line);
      semantic.update(semanticRow(table, row) + "\n");
      if (performance.now() >= nextYield) {
        await setImmediate();
        nextYield = performance.now() + 8;
      }
    }
  } finally { closeSync(fd); }
  return { table, bytes, records, sha256: hash.digest("hex"), semanticSha256: semantic.digest("hex") };
}

export function* readRows(path: string): Iterable<PortableRow> {
  const fd = openSync(path, "r");
  const chunk = Buffer.allocUnsafe(archiveChunkBytes);
  let parts: Buffer[] = [], length = 0;
  try {
    for (let bytes; (bytes = readSync(fd, chunk)) > 0;) {
      for (let cursor = 0; cursor < bytes;) {
        const next = chunk.indexOf(10, cursor);
        const found = next >= 0 && next < bytes;
        const end = found ? next : bytes;
        length += end - cursor;
        if (length > maxRecordBytes) throw new ArchiveFormatError("row exceeds byte budget");
        if (found) {
          parts.push(chunk.subarray(cursor, end));
          const text = utf8.decode(Buffer.concat(parts, length));
          const row: unknown = JSON.parse(text);
          if (!row || typeof row !== "object" || Array.isArray(row)
            || !Object.values(row).every((value) => value === null || typeof value === "string" || typeof value === "number" && Number.isFinite(value))
            || canonicalRow(row as PortableRow) !== text) throw new ArchiveFormatError("noncanonical row");
          yield row as PortableRow;
          parts = [];
          length = 0;
          cursor = end + 1;
        } else {
          parts.push(Buffer.from(chunk.subarray(cursor, end)));
          cursor = end;
        }
      }
    }
    if (length) throw new ArchiveFormatError("row is missing terminal newline");
  } finally { closeSync(fd); }
}
