import { artworkStoragePolicy } from "./artwork-storage-policy.js";
import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import { IMAGE_ASSET_LIMITS, ImageAssetSchema, ImageFileSchema, sourceCanonicalJson, type ImageDesignation, type ImageFile, type RetainedArtworkCapacity } from "@story-to-cyoa/domain";
import { artworkReadSnapshot, foldArtworkSearch, registerArtworkSearch } from "./artwork-catalogue.js";
import type { StoryDatabase } from "./database.js";

export const imageSha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const imageFileKey = (hash: string) => `image-file:${hash}`;
export const imageAssetKey = (id: string) => `image-asset:${id}`;
const currentBindings = `FROM artwork_bindings
  WHERE project_id=? AND kind=? AND owner_id=(SELECT id FROM artifact_versions
    WHERE project_id=? AND artifact_id=? ORDER BY version DESC LIMIT 1)`;
type Binding = { id: string; name: string };

export function imageBindingOptions(database: StoryDatabase, projectId: string, kind: "character" | "location") {
  return database.prepare(`SELECT binding_id id,name ${currentBindings} ORDER BY name COLLATE NOCASE,binding_id`)
    .all(projectId, kind, projectId, kind === "character" ? "bible" : "world-definition") as Binding[];
}
export function imageBindingPage(database: StoryDatabase, projectId: string, kind: "character" | "location", search: string, offset: number) {
  registerArtworkSearch(database);
  const query = foldArtworkSearch(search);
  const where = currentBindings + (query ? " AND (instr(artwork_fold(binding_id),?)>0 OR instr(artwork_fold(name),?)>0)" : "");
  const args = [projectId, kind, projectId, kind === "character" ? "bible" : "world-definition", ...(query ? [query, query] : [])];
  return artworkReadSnapshot(database, () => {
    const { total } = database.prepare(`SELECT COUNT(*) total ${where}`).get(...args) as { total: number };
    const items = database.prepare(`SELECT binding_id id,name ${where} ORDER BY name COLLATE NOCASE,binding_id LIMIT 50 OFFSET ?`).all(...args, offset) as Binding[];
    return { kind, total, offset, items };
  });
}
export function imageBindingStatus(designation: ImageDesignation, options: Record<"character" | "location", ReadonlyMap<string, string>>) {
  const characterId = "characterId" in designation ? designation.characterId : undefined;
  const locationId = "locationId" in designation ? designation.locationId : undefined;
  return {
    ...(characterId ? { character: { id: characterId, name: options.character.get(characterId) ?? null } } : {}),
    ...(locationId ? { location: { id: locationId, name: options.location.get(locationId) ?? null } } : {}),
  };
}
export function imageBindingMaps(database: StoryDatabase, projectId: string) {
  const entries = (kind: "character" | "location") => new Map(imageBindingOptions(database, projectId, kind).map(({ id, name }) => [id, name]));
  return { character: entries("character"), location: entries("location") };
}
export function assertImageDesignationWrite(database: StoryDatabase, projectId: string, value: unknown) {
  const { metadata: { designation }, status } = ImageAssetSchema.parse(value);
  if (!designation || status === "rejected") return;
  const bindings = imageBindingStatus(designation, imageBindingMaps(database, projectId));
  if (bindings.character?.name === null || bindings.location?.name === null) {
    throw new Error("image_designation_binding_stale: clear or replace the missing character/location on a new metadata candidate");
  }
}
export function imageFileMetadata(database: StoryDatabase, projectId: string, hash: string) {
  const file = database.prepare("SELECT sha256,width,height,bytes FROM artwork_files WHERE project_id=? AND artifact_id=?")
    .get(projectId, imageFileKey(hash)) as Pick<ImageFile, "sha256" | "width" | "height" | "bytes"> | undefined;
  if (!file || file.sha256 !== hash) throw new Error("image_asset_file_missing");
  return file;
}
export function encodeAssetPng(width: number, height: number, data: Buffer): ImageFile {
  if (width < 1 || height < 1 || width > IMAGE_ASSET_LIMITS.side || height > IMAGE_ASSET_LIMITS.side || width * height > IMAGE_ASSET_LIMITS.pixels
    || data.length !== width * height * 4) throw new Error("image_dimensions_exceeded");
  const png = new PNG(); png.width = width; png.height = height; png.data = data;
  const bytes = PNG.sync.write(png, { colorType: 6, inputColorType: 6, inputHasAlpha: true });
  return ImageFileSchema.parse({ schemaId: "cyoa.image-file", schemaVersion: 1, sha256: imageSha256(bytes), mimeType: "image/png", width, height, bytes: bytes.length, base64: bytes.toString("base64") });
}
export function validateImageFile(value: unknown): ImageFile {
  const file = ImageFileSchema.parse(value), bytes = Buffer.from(file.base64, "base64");
  if (sourceCanonicalJson(file) !== sourceCanonicalJson(value) || bytes.toString("base64") !== file.base64 || bytes.length !== file.bytes || imageSha256(bytes) !== file.sha256) throw new Error("image_file_integrity_invalid");
  // Bound dimensions before the PNG parser allocates its decompressed pixel buffer.
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || bytes.toString("ascii", 12, 16) !== "IHDR" || bytes.readUInt32BE(16) !== file.width || bytes.readUInt32BE(20) !== file.height
    || file.width * file.height > IMAGE_ASSET_LIMITS.pixels) throw new Error("image_file_dimensions_invalid");
  const decoded = PNG.sync.read(bytes, { checkCRC: true });
  const canonical = encodeAssetPng(decoded.width, decoded.height, decoded.data);
  if (canonical.sha256 !== file.sha256) throw new Error("image_file_not_canonical: metadata and unknown chunks are not retained");
  return file;
}
type AssetRow = { id: string; project_id: string; artifact_id: string; artifact_type: string; version: number; schema_version: number; content_json: string };
export function retainedArtworkCapacity(database: StoryDatabase, projectId: string): RetainedArtworkCapacity {
  const { retainedBytes } = database.prepare(`SELECT COALESCE(SUM(bytes),0) retainedBytes
    FROM artwork_files WHERE project_id=?`).get(projectId) as { retainedBytes: number };
  const limitBytes = artworkStoragePolicy(database).projectFileBytes;
  return { retainedBytes, limitBytes, remainingBytes: Math.max(0, limitBytes - retainedBytes) };
}
export function assertRetainedArtworkFits({ retainedBytes, limitBytes, remainingBytes }: RetainedArtworkCapacity, additionalBytes: number) {
  const shortfall = retainedBytes + additionalBytes - limitBytes;
  if (shortfall > 0) throw new Error(`image_project_budget_exceeded: retained artwork limit ${limitBytes} bytes; ${retainedBytes} retained, ${remainingBytes} remaining, ${additionalBytes} additional bytes needed (short by ${shortfall} bytes). Review does not free retained artwork.`);
}
export function assertImageProjectBudget(database: StoryDatabase, projectId: string, append?: { artifactId: string; artifactType: string; version: number; content: unknown }): void {
  if (!append || append.artifactType === "image-file") {
    assertRetainedArtworkFits(retainedArtworkCapacity(database, projectId), append ? ImageFileSchema.parse(append.content).bytes : 0);
  }
  const budget = database.prepare(`SELECT COUNT(*) versions, COUNT(CASE WHEN version=1 THEN 1 END) assets,
    COUNT(CASE WHEN status IN ('approved','rejected') AND NOT EXISTS
      (SELECT 1 FROM artwork_versions v WHERE v.project_id=a.project_id AND v.asset_id=a.asset_id AND v.version>a.version) THEN 1 END) reviewedHeads
    FROM artwork_versions a WHERE project_id=?`).get(projectId) as { versions: number; assets: number; reviewedHeads: number };
  if (append?.artifactType === "image-asset") {
    const asset = ImageAssetSchema.parse(append.content);
    const prior = database.prepare("SELECT status FROM artwork_versions WHERE project_id=? AND asset_id=? AND version=?")
      .get(projectId, asset.assetId, append.version - 1) as { status: string } | undefined;
    budget.versions++; if (append.version === 1) budget.assets++;
    budget.reviewedHeads += Number(asset.status !== "candidate") - Number(prior !== undefined && prior.status !== "candidate");
  }
  // One current review outcome per asset is completion capacity, including for legacy capped projects.
  const limits = artworkStoragePolicy(database);
  if (budget.assets > limits.assets) throw new Error(`image_project_budget_exceeded: retained asset count limit ${limits.assets}.`);
  if (budget.versions - budget.reviewedHeads > limits.versions) throw new Error(`image_project_budget_exceeded: asset version limit ${limits.versions}, excluding current review outcomes.`);
}
function previous(database: StoryDatabase, projectId: string, key: string, version: number) {
  return database.prepare("SELECT * FROM artifact_versions WHERE project_id=? AND artifact_id=? AND version=?").get(projectId, key, version - 1) as AssetRow | undefined;
}
export function assertImageFileArtifact(row: Pick<AssetRow, "artifact_id" | "artifact_type" | "schema_version" | "version">, value: unknown) {
  if (row.schema_version !== 1) throw new Error("image_schema_unsupported");
  const file = validateImageFile(value);
  if (row.artifact_type !== "image-file" || row.artifact_id !== imageFileKey(file.sha256) || row.version !== 1) throw new Error("image_file_identity_invalid");
}

export function assertImageArtifact(database: StoryDatabase, row: AssetRow, value: unknown): void {
  if (row.artifact_type === "image-file") return assertImageFileArtifact(row, value);
  if (row.schema_version !== 1) throw new Error("image_schema_unsupported");
  const asset = ImageAssetSchema.parse(value), prior = previous(database, row.project_id, row.artifact_id, row.version);
  if (row.artifact_type !== "image-asset" || row.artifact_id !== imageAssetKey(asset.assetId) || sourceCanonicalJson(asset) !== sourceCanonicalJson(value)
    || asset.baseVersionId !== (prior?.id ?? null) || (row.version > 1) !== Boolean(prior)) throw new Error("image_asset_lineage_invalid");
  if (asset.status === "candidate") {
    if (asset.reviewedCandidateVersionId !== null) throw new Error("image_candidate_review_invalid");
  } else {
    if (!prior || asset.reviewedCandidateVersionId !== prior.id) throw new Error("image_review_lineage_invalid");
    const before = ImageAssetSchema.parse(JSON.parse(prior.content_json));
    if (before.status !== "candidate" || sourceCanonicalJson({ ...asset, status: "candidate", baseVersionId: before.baseVersionId, reviewedCandidateVersionId: null }) !== sourceCanonicalJson(before)) throw new Error("image_review_content_changed");
  }
  for (const [hash, thumbnail] of [[asset.fileSha256, false], [asset.thumbnailSha256, true]] as const) {
    const file = imageFileMetadata(database, row.project_id, hash);
    if (file.sha256 !== hash || thumbnail && (file.width > IMAGE_ASSET_LIMITS.thumbnailSide || file.height > IMAGE_ASSET_LIMITS.thumbnailSide || file.bytes > IMAGE_ASSET_LIMITS.thumbnailBytes)) throw new Error("image_thumbnail_invalid");
  }
}
export function validateImageAssets(database: StoryDatabase, projectId: string, options: { inlineFilesVerified?: true } = {}): void {
  const rows = database.prepare(`SELECT * FROM artifact_versions NOT INDEXED WHERE project_id=?
    AND (artifact_type IN ('image-file','image-asset') OR artifact_id LIKE 'image-file:%' OR artifact_id LIKE 'image-asset:%')
    ${options.inlineFilesVerified ? "AND artifact_type<>'image-file'" : ""} ORDER BY rowid`).iterate(projectId) as Iterable<AssetRow>;
  const bindings = { character: new Set<string>(), location: new Set<string>() };
  for (const row of rows) {
    const value = JSON.parse(row.content_json);
    assertImageArtifact(database, row, value);
    if (row.artifact_type !== "image-asset") continue;
    const designation = ImageAssetSchema.parse(value).metadata.designation;
    if (designation && "characterId" in designation && designation.characterId) bindings.character.add(designation.characterId);
    if (designation && "locationId" in designation && designation.locationId) bindings.location.add(designation.locationId);
  }
  // A deleted target may be stale today, but must have existed in this project's retained history.
  for (const kind of ["character", "location"] as const) if (bindings[kind].size) {
    const character = kind === "character";
    const artifactId = character ? "bible" : "world-definition";
    const missing = database.prepare(`SELECT value FROM json_each(?) WHERE value NOT IN (
      SELECT json_extract(item.value,'$.id') FROM artifact_versions a,json_each(a.content_json,?) item
      WHERE a.project_id=? AND a.artifact_id=? AND a.artifact_type=?
      AND json_type(item.value,'$.id')='text') LIMIT 1`)
      .get(JSON.stringify([...bindings[kind]]), character ? "$.characters" : "$.locations", projectId, artifactId, artifactId);
    if (missing) throw new Error("image_designation_binding_history_invalid");
  }
  assertImageProjectBudget(database, projectId);
}
