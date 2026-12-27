import { z } from "zod";
import { parsedPublicationBytes } from "./canonical.js";

export const COMPACT_PUBLICATION_LIMITS = Object.freeze({ archiveBytes: 128_000_000, extractedBytes: 96_000_000,
  artworkBytes: 8_000_000, artworkSide: 4096, artworkPixels: 8_000_000, assetsPerTable: 200 });
export const COMPACT_PUBLICATION_SCHEMA_ID = "cyoa.native-compact-publication";
export const PNG_DATA_URL = "data:image/png;base64,";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const fingerprint = z.string().regex(/^[a-f0-9]{32}$/);
const imageBytes = z.number().int().min(33).max(COMPACT_PUBLICATION_LIMITS.artworkBytes);
const side = z.number().int().min(1).max(COMPACT_PUBLICATION_LIMITS.artworkSide);

export const CompactPublicationPayloadSchema = z.object({
  schemaId: z.literal(COMPACT_PUBLICATION_SCHEMA_ID), schemaVersion: z.literal(1),
  gameId: z.string().min(1).max(200), bundleFingerprint: fingerprint, playerConfigFingerprint: fingerprint,
  sourceInputFingerprint: fingerprint, publicationFingerprint: fingerprint,
  bundle: z.string(), config: z.string(),
  artwork: z.record(digest, z.object({ mimeType: z.literal("image/png"), width: side, height: side, bytes: imageBytes,
    encoding: z.enum(["png", "deflate"]), storedBytes: imageBytes, storedSha256: digest }).strict()),
}).strict();
export type CompactPublicationPayload = z.infer<typeof CompactPublicationPayloadSchema>;
export type CompactArtworkEntry = CompactPublicationPayload["artwork"][string];

export function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 33 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a
    || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) throw new Error("Invalid PNG header");
  const width = header.getUint32(16), height = header.getUint32(20);
  if (!width || !height || width > COMPACT_PUBLICATION_LIMITS.artworkSide || height > COMPACT_PUBLICATION_LIMITS.artworkSide
    || width * height > COMPACT_PUBLICATION_LIMITS.artworkPixels) throw new Error("PNG exceeds the artwork dimension limit");
  return { width, height };
}

export const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

// Only the loader owns this parsed bundle. Recovery supplies primitive image
// data, while the original schema, references, sizes and identities are checked
// on the complete reconstructed data by the native validator.
export async function reconstructCompactPublication(payload: CompactPublicationPayload, bundleLimit: number,
  recover: (sha256: string, entry: CompactArtworkEntry) => Promise<string>) {
  const bundle = JSON.parse(payload.bundle) as { illustratedPresentation?: { assets?: unknown }; world?: { assets?: unknown } };
  const config: unknown = JSON.parse(payload.config);
  const references = new Map<string, { dataUrl: string }[]>();
  let restoredBytes = parsedPublicationBytes(bundle);
  for (const table of [bundle?.illustratedPresentation?.assets, bundle?.world?.assets]) {
    if (table === undefined) continue;
    if (!Array.isArray(table) || table.length > COMPACT_PUBLICATION_LIMITS.assetsPerTable) throw new Error("Invalid artwork reference table");
    for (const row of table) {
      const hash: unknown = row?.dataUrl;
      if (typeof hash !== "string" || !Object.hasOwn(payload.artwork, hash)) throw new Error("Referenced artwork is missing");
      const entry = payload.artwork[hash]!;
      restoredBytes += PNG_DATA_URL.length + base64Length(entry.bytes) - hash.length;
      const list = references.get(hash) ?? [];
      list.push(row);
      references.set(hash, list);
    }
  }
  if (references.size !== Object.keys(payload.artwork).length) throw new Error("Package contains unreferenced artwork");
  if (restoredBytes > bundleLimit) throw new Error("Reconstructed game exceeds the native bundle byte limit");
  for (const [hash, rows] of references) {
    const entry = payload.artwork[hash]!;
    const encoded = await recover(hash, entry);
    if (typeof encoded !== "string" || encoded.length !== base64Length(entry.bytes)) throw new Error("Artwork length does not match the package");
    const dataUrl = PNG_DATA_URL + encoded;
    for (const row of rows) row.dataUrl = dataUrl;
  }
  return { bundle, config };
}
