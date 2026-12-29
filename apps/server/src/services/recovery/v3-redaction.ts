import {
  ArtifactRepository, PortableProjectRepository, PORTABLE_PROJECT_TABLES, STUDIO_PORTABLE_TABLES,
  type PortableProjectRows, type PortableRow, type StoryDatabase,
} from "@story-to-cyoa/persistence";
import { ImageAssetSchema } from "@story-to-cyoa/domain";
import { redactStudioProjectRows } from "../publication-export-service.js";
import { ArchiveFormatError } from "./zip64.js";

export const redactedName = "redacted-image.png";
export const redactedDigest = "0".repeat(64);
const metadataCap = 16 * 1024 * 1024;

// Reuse the v2 privacy transformations on a bounded metadata projection. PNG bodies remain in the cursor.
export function privacyProjection(database: StoryDatabase, projectId: string) {
  const source = new PortableProjectRepository(database).rowSource(projectId);
  const artwork = new ArtifactRepository(database);
  let budget = metadataCap;
  const names = new Set<string>(), hashes = new Set<string>();
  const collect = (rows: Iterable<PortableRow>, artworkMetadata = false) => {
    const result: PortableRow[] = [];
    for (const entry of rows) {
      if (artworkMetadata && entry.artifact_type === "image-file") continue;
      budget -= Buffer.byteLength(JSON.stringify(entry));
      if (budget < 0) throw new ArchiveFormatError("redaction metadata exceeds its bounded inspection budget");
      result.push(entry);
    }
    return result;
  };
  const full: PortableProjectRows = {
    projectId,
    tables: Object.fromEntries(PORTABLE_PROJECT_TABLES.map((table) => [table, collect(source.tables[table], table === "artifact_versions")])) as PortableProjectRows["tables"],
    studio: Object.fromEntries(STUDIO_PORTABLE_TABLES.map((table) => [table, collect(source.studio![table])])) as NonNullable<PortableProjectRows["studio"]>,
  };
  const redacted = redactStudioProjectRows(full, artwork.readArtworkFile.bind(artwork));
  for (const row of redacted.tables.artifact_versions) {
    if (row.artifact_type !== "image-asset") continue;
    const image = ImageAssetSchema.parse(JSON.parse(String(row.content_json)));
    if (image.provenance.sourceName !== redactedName) names.add(image.provenance.sourceName);
    if (image.provenance.sourceSha256 !== redactedDigest) hashes.add(image.provenance.sourceSha256);
    image.provenance.sourceName = redactedName;
    image.provenance.sourceSha256 = redactedDigest;
    image.provenance.sourceMimeType = "image/png";
    row.content_json = JSON.stringify(image);
  }

  const containsPrivate = (value: PortableRow) => {
    const text = JSON.stringify(value);
    for (const name of names) if (text.includes(JSON.stringify(name).slice(1, -1))) return true;
    return (text.match(/[a-f0-9]{64}/g) ?? []).some((hex) => hashes.has(hex));
  };
  for (const table of PORTABLE_PROJECT_TABLES) for (const row of redacted.tables[table]) {
    if (row.artifact_type === "image-asset" && table === "artifact_versions") {
      const image = ImageAssetSchema.parse(JSON.parse(String(row.content_json)));
      // The only retained equal original/display digests are the explicitly public display and thumbnail references.
      if (containsPrivate({ ...row, content_json: JSON.stringify(image.metadata) })) throw new ArchiveFormatError("private artwork data in retained metadata");
    } else if (containsPrivate(row)) throw new ArchiveFormatError("private artwork data in retained history");
  }
  const displayEnvelopes = function* () {
    for (const row of source.tables.artifact_versions) if (row.artifact_type === "image-file") yield row;
  };
  return { rows: redacted, displayEnvelopes };
}
