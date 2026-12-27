import { randomUUID } from "node:crypto";
import { ImageAssetMetadataSchema, ImageAssetSchema, type ArtworkImportCapacity, type ImageAsset, type ImageAssetMetadata, type ImageCatalogueFilters, type ImageFile } from "@story-to-cyoa/domain";
import { listArtwork } from "./artwork-catalogue.js";
import { ArtifactRepository, type ArtifactVersion } from "./artifact-repository.js";
import { assertImageArtifact, assertRetainedArtworkFits, imageAssetKey, imageFileKey, imageFileMetadata, retainedArtworkCapacity, validateImageFile } from "./image-asset-validation.js";
import type { StoryDatabase } from "./database.js";

export class ImageAssetRepository {
  private readonly artifacts: ArtifactRepository;
  constructor(private readonly database: StoryDatabase) { this.artifacts = new ArtifactRepository(database); }
  list(projectId: string, search = "", offset = 0, filters: ImageCatalogueFilters = {}, cursor?: string) {
    return listArtwork(this.database, projectId, search, offset, filters, cursor);
  }
  version(projectId: string, versionId: string): ArtifactVersion<ImageAsset> {
    const version = this.artifacts.getVersion<ImageAsset>(versionId);
    if (!version || version.projectId !== projectId || version.artifactType !== "image-asset") throw new Error("image_asset_version_not_found");
    assertImageArtifact(this.database, { id: version.id, project_id: projectId, artifact_id: version.artifactId, artifact_type: version.artifactType,
      version: version.version, schema_version: version.schemaVersion, content_json: JSON.stringify(version.content) }, version.content);
    return version;
  }
  history(projectId: string, assetId: string) {
    return this.artifacts.listVersions<ImageAsset>(projectId, imageAssetKey(assetId)).map((v) => this.version(projectId, v.id));
  }
  versionForAsset(projectId: string, assetId: string, versionId: string) {
    return this.database.prepare("SELECT 1 FROM artwork_versions WHERE project_id=? AND asset_id=? AND id=?").get(projectId, assetId, versionId)
      ? this.version(projectId, versionId) : undefined;
  }
  historyPage(projectId: string, assetId: string, offset: number, limit: 20 | 25) {
    const total = this.database.prepare("SELECT COUNT(*) total FROM artwork_versions WHERE project_id=? AND asset_id=?")
      .get(projectId, assetId) as { total: number };
    const items = this.database.prepare(`SELECT id,version,created_at createdAt,status,title,file_hash fileSha256,thumbnail_hash thumbnailSha256
      FROM artwork_versions WHERE project_id=? AND asset_id=? ORDER BY version DESC LIMIT ? OFFSET ?`)
      .all(projectId, assetId, limit, offset) as Array<{ id: string; version: number; createdAt: string; status: ImageAsset["status"]; title: string; fileSha256: string; thumbnailSha256: string }>;
    return { total: total.total, items };
  }
  private latest(projectId: string, assetId: string, approved = false) {
    const row = this.database.prepare(`SELECT id FROM artwork_versions WHERE project_id=? AND asset_id=?
      ${approved ? "AND status='approved'" : ""} ORDER BY version DESC LIMIT 1`).get(projectId, assetId) as { id: string } | undefined;
    return row && this.version(projectId, row.id);
  }
  head(projectId: string, assetId: string) { return this.latest(projectId, assetId); }
  approved(projectId: string, assetId: string) { return this.latest(projectId, assetId, true) ?? null; }
  file(projectId: string, hash: string) {
    const version = this.artifacts.getCurrent<ImageFile>(projectId, imageFileKey(hash));
    if (!version || version.artifactType !== "image-file" || version.version !== 1) throw new Error("image_file_not_found");
    return validateImageFile(version.content);
  }
  fileInfo(projectId: string, hash: string) { return imageFileMetadata(this.database, projectId, hash); }
  capacity(projectId: string) { return retainedArtworkCapacity(this.database, projectId); }
  importCapacity(projectId: string, { image, thumbnail }: { image: ImageFile; thumbnail: ImageFile }): ArtworkImportCapacity {
    const capacity = this.capacity(projectId);
    const retained = this.database.prepare("SELECT 1 FROM artwork_files WHERE project_id=? AND artifact_id=?");
    const files = image.sha256 === thumbnail.sha256 ? [image] : [image, thumbnail];
    const additionalBytes = files.reduce((total, file) => total + (retained.get(projectId, imageFileKey(file.sha256)) ? 0 : file.bytes), 0);
    return { ...capacity, imageBytes: image.bytes, thumbnailBytes: thumbnail.bytes, additionalBytes,
      shortfallBytes: Math.max(0, capacity.retainedBytes + additionalBytes - capacity.limitBytes) };
  }
  saveFileInTransaction(projectId: string, file: ImageFile) {
    const existing = this.artifacts.getCurrent<ImageFile>(projectId, imageFileKey(file.sha256));
    if (existing) { if (this.file(projectId, file.sha256).base64 !== file.base64) throw new Error("image_file_hash_collision"); return; }
    this.artifacts.saveArtifactInTransaction({ projectId, artifactId: imageFileKey(file.sha256), artifactType: "image-file", content: file, markDependentsStale: false });
  }
  candidateInTransaction(projectId: string, input: { assetId?: string; expectedVersionId?: string; metadata: ImageAssetMetadata }, files: {
    image: ImageFile; thumbnail: ImageFile; provenance: ImageAsset["provenance"];
  }) {
    if (Boolean(input.assetId) !== Boolean(input.expectedVersionId)) throw new Error("image_replacement_requires_exact_asset_and_version");
    const assetId = input.assetId ?? randomUUID(), current = this.head(projectId, assetId);
    if (input.assetId && (!current || current.id !== input.expectedVersionId)) throw new Error("image_asset_head_stale_reload_and_retry");
    const capacity = this.importCapacity(projectId, files);
    assertRetainedArtworkFits(capacity, capacity.additionalBytes);
    this.saveFileInTransaction(projectId, files.image); this.saveFileInTransaction(projectId, files.thumbnail);
    return this.save(projectId, { schemaId: "cyoa.image-asset", schemaVersion: 1, assetId, status: "candidate", baseVersionId: current?.id ?? null,
      reviewedCandidateVersionId: null, fileSha256: files.image.sha256, thumbnailSha256: files.thumbnail.sha256,
      metadata: ImageAssetMetadataSchema.parse(input.metadata), provenance: files.provenance });
  }
  reviseInTransaction(projectId: string, assetId: string, expectedVersionId: string, metadata: ImageAssetMetadata) {
    const current = this.head(projectId, assetId);
    if (!current || current.id !== expectedVersionId) throw new Error("image_asset_head_stale_reload_and_retry");
    return this.save(projectId, { ...current.content, metadata: ImageAssetMetadataSchema.parse(metadata), status: "candidate", baseVersionId: current.id, reviewedCandidateVersionId: null });
  }
  reviewInTransaction(projectId: string, assetId: string, versionId: string, status: "approved" | "rejected") {
    const current = this.head(projectId, assetId);
    if (!current || current.id !== versionId || current.content.status !== "candidate") throw new Error("image_current_candidate_required_reload_and_review");
    return this.save(projectId, { ...current.content, status, baseVersionId: current.id, reviewedCandidateVersionId: current.id });
  }
  private save(projectId: string, content: ImageAsset) {
    return this.artifacts.saveArtifactInTransaction({ projectId, artifactId: imageAssetKey(content.assetId), artifactType: "image-asset", content: ImageAssetSchema.parse(content), markDependentsStale: false });
  }
}
