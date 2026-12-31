import { artworkBinaryStore } from "./artwork-binary-store.js";
import { artworkReadSnapshot } from "./artwork-catalogue.js";
import { validateAuthoringInstructionArtifact } from "./authoring-instructions-validation.js";
import { AuthoringInstructionsRepository } from "./authoring-instructions-repository.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthoringSettingsSchema, AUTHORING_SETTINGS_ID, CreativeDirectionSchema, isUnavailableSource, normalizeAdaptationIntent, type AdaptationIntent } from "@story-to-cyoa/domain";
import { assertImageArtifact, assertImageDesignationWrite, assertImageProjectBudget, imageFileKey, validateImageFile } from "./image-asset-validation.js";
import { validateIllustratedScene } from "./illustrated-scene-validation.js";
import { sceneDefaultsId, validateSceneDefaultsWrite } from "./scene-defaults-validation.js";
import { validateWorld } from "./world-validation.js";
import { readSourceMaterial } from "./source-material.js";
import type { StoryDatabase } from "./database.js";
import { transaction } from "./database.js";
import { artifactChain } from "./schema.js";
import { assertDossierHistoryBudget, validateDossierPersistence } from "./source-analysis-validation.js";
import { assertAdaptationWrite, assertAdaptationProposalBudget, validateAdaptationIntent, validateAdaptationProposal } from "./adaptation-intent-validation.js";
import { foundationBootstrapAuthority } from "./foundation-bootstrap-repository.js";

export interface ArtifactVersion<T = unknown> {
  id: string;
  projectId: string;
  artifactId: string;
  artifactType: string;
  version: number;
  schemaVersion: number;
  content: T;
  stale: boolean;
  restoredFromVersionId?: string;
  createdAt: string;
}

export interface SaveArtifactInput<T = unknown> {
  projectId: string;
  artifactId: string;
  artifactType?: string;
  schemaVersion?: number;
  content: T;
  schema?: z.ZodType<T>;
  dependencies?: string[];
  simulateFailure?: boolean;
  markDependentsStale?: boolean;
}

type ArtifactRow = {
  id: string; project_id: string; artifact_id: string; artifact_type: string;
  version: number; schema_version: number; content_json: string; stale: number;
  restored_from_version_id: string | null; created_at: string;
};

function mapArtifact<T>(row: ArtifactRow): ArtifactVersion<T> {
  validateAuthoringInstructionArtifact(row);
  const parsed = JSON.parse(row.content_json) as unknown;
  if ((row.artifact_id === "adaptation-intent" || row.artifact_type === "adaptation-intent") && (row.artifact_id !== "adaptation-intent" || row.artifact_type !== "adaptation-intent" || row.schema_version !== 1)) throw new Error("adaptation_identity_invalid");
  if ((row.artifact_id.startsWith("adaptation-intent-proposal-") || row.artifact_type === "adaptation-intent-proposal")
    && (!row.artifact_id.startsWith("adaptation-intent-proposal-") || row.artifact_type !== "adaptation-intent-proposal" || row.schema_version !== 1)) throw new Error("adaptation_proposal_identity_invalid");
  const creativeIdentity = row.artifact_id === "creative-direction" || row.artifact_type === "creative-direction";
  if (creativeIdentity && (row.artifact_id !== "creative-direction" || row.artifact_type !== "creative-direction")) {
    throw new Error("Creative Direction artifact identity is invalid");
  }
  const creativeDirection = creativeIdentity ? CreativeDirectionSchema.parse(parsed) : undefined;
  if ((row.artifact_id === "source-dossier" || row.artifact_type === "source-dossier")
    && (row.artifact_id !== "source-dossier" || row.artifact_type !== "source-dossier" || row.schema_version !== 1)) throw new Error("source_dossier_identity_invalid");
  if (creativeDirection && row.schema_version !== creativeDirection.schemaVersion) {
    throw new Error("Creative Direction schema version is invalid");
  }
  if (row.artifact_type === AUTHORING_SETTINGS_ID || row.artifact_id === AUTHORING_SETTINGS_ID) {
    if (row.artifact_type !== AUTHORING_SETTINGS_ID || row.artifact_id !== AUTHORING_SETTINGS_ID || row.schema_version !== 1) throw new Error("authoring_settings_identity_invalid");
    AuthoringSettingsSchema.parse(parsed);
  }
  const content = creativeDirection ?? parsed;
  return {
    id: row.id, projectId: row.project_id, artifactId: row.artifact_id,
    artifactType: row.artifact_type, version: row.version, schemaVersion: row.schema_version,
    content: content as T, stale: Boolean(row.stale),
    restoredFromVersionId: row.restored_from_version_id ?? undefined, createdAt: row.created_at,
  };
}

export class ArtifactRepository {
  authoringInstructions(projectId: string) { return new AuthoringInstructionsRepository(this.database).context(projectId); }
  assertAuthoringInstructionsFresh(projectId: string, context: unknown) { new AuthoringInstructionsRepository(this.database).assertFresh(projectId, context); }
  constructor(private readonly database: StoryDatabase) {}

  readArtworkFile(projectId: string, hash: string, approvedVersionId?: string) {
    const store = artworkBinaryStore(this.database);
    const read = () => {
      if (store?.active(projectId)) return store.rendition(projectId, hash, approvedVersionId);
      const version = this.getCurrent(projectId, imageFileKey(hash));
      if (!version || version.artifactType !== "image-file" || version.version !== 1) {
        throw new Error(approvedVersionId ? "scene_file_missing" : "image_file_not_found");
      }
      return validateImageFile(version.content);
    };
    return store ? artworkReadSnapshot(this.database, read) : read();
  }
  // Inline approvals bind to the project-scoped image-file hash. In the
  // binary library each approval must also hold its own display edge.
  assertAdditionalArtworkDisplayBinding(projectId: string, hash: string, approvedVersionId: string) {
    const store = artworkBinaryStore(this.database);
    if (store) artworkReadSnapshot(this.database, () => {
      if (store.active(projectId)) store.assertDisplayBinding(projectId, hash, approvedVersionId);
    });
  }

  foundationAuthority(projectId: string, requireApprovals = true) { return foundationBootstrapAuthority(this.database, projectId, requireApprovals); }

  saveArtifact<T>(input: SaveArtifactInput<T>): ArtifactVersion<T> {
    return transaction(this.database, () => this.saveArtifactInTransaction(input));
  }

  saveArtifactInTransaction<T>(input: SaveArtifactInput<T>): ArtifactVersion<T> {
    const artifactType = input.artifactType ?? input.artifactId;
    if ((artifactType === "draft-authoring-context" || input.artifactId.startsWith("draft-authoring-context:")) && this.database.prepare("SELECT 1 FROM artifact_versions WHERE project_id=? AND artifact_id=?").get(input.projectId, input.artifactId)) throw new Error("draft_authoring_context_is_immutable");
    validateAuthoringInstructionArtifact({ project_id: input.projectId, artifact_id: input.artifactId, artifact_type: artifactType, schema_version: input.schemaVersion ?? 1, content_json: JSON.stringify(input.content) });
    if (artifactType === AUTHORING_SETTINGS_ID || input.artifactId === AUTHORING_SETTINGS_ID) {
      if (artifactType !== AUTHORING_SETTINGS_ID || input.artifactId !== AUTHORING_SETTINGS_ID || (input.schemaVersion ?? 1) !== 1) throw new Error("authoring_settings_identity_invalid");
      AuthoringSettingsSchema.parse(input.content);
    }
    const worldIdentity = artifactType === "world-definition" || input.artifactId === "world-definition";
    if (worldIdentity && (artifactType !== "world-definition" || input.artifactId !== "world-definition" || (input.schemaVersion ?? 1) !== 1)) throw new Error("world_identity_invalid");
    const world = worldIdentity ? validateWorld(this.database, input.projectId, input.content) : undefined;
    const defaultsIdentity = artifactType === sceneDefaultsId || input.artifactId === sceneDefaultsId;
    if (defaultsIdentity && (artifactType !== sceneDefaultsId || input.artifactId !== sceneDefaultsId || (input.schemaVersion ?? 1) !== 1)) throw new Error("scene_defaults_identity_invalid");
    const defaults = defaultsIdentity ? validateSceneDefaultsWrite(this.database, input.projectId, input.content) : undefined;
    const illustratedScene = artifactType === "illustrated-scene" || input.artifactId.startsWith("illustrated-scene:")
      ? validateIllustratedScene(this.database, input.projectId, input.content) : undefined;
    if (illustratedScene) {
      if (input.artifactId !== `illustrated-scene:${illustratedScene.passageId}` || artifactType !== "illustrated-scene" || (input.schemaVersion ?? 1) !== 1) throw new Error("scene_identity_invalid");
    }
    const adaptationIdentity = input.artifactId === "adaptation-intent" || artifactType === "adaptation-intent";
    if (adaptationIdentity && (input.artifactId !== "adaptation-intent" || artifactType !== "adaptation-intent" || (input.schemaVersion ?? 1) !== 1)) throw new Error("adaptation_identity_invalid");
    const adaptation = adaptationIdentity ? assertAdaptationWrite(this.database, input.projectId, input.content) : undefined;
    if ((input.artifactId.startsWith("adaptation-intent-proposal-") || artifactType === "adaptation-intent-proposal")
      && (!input.artifactId.startsWith("adaptation-intent-proposal-") || artifactType !== "adaptation-intent-proposal" || (input.schemaVersion ?? 1) !== 1)) throw new Error("adaptation_proposal_identity_invalid");
    const proposal = artifactType === "adaptation-intent-proposal" ? validateAdaptationProposal(this.database, input.projectId, input.content) : undefined;
    if (proposal && (!input.artifactId.startsWith("adaptation-intent-proposal-") || (input.schemaVersion ?? 1) !== 1)) throw new Error("adaptation_proposal_identity_invalid");
    if (proposal) assertAdaptationProposalBudget(this.database, input.projectId, proposal);
    const creativeIdentity = input.artifactId === "creative-direction" || artifactType === "creative-direction";
    if (creativeIdentity && (input.artifactId !== "creative-direction" || artifactType !== "creative-direction")) {
      throw new Error("Creative Direction artifact identity is invalid");
    }
    const creativeDirection = creativeIdentity ? CreativeDirectionSchema.parse(input.content) : undefined;
    const dossierIdentity = input.artifactId === "source-dossier" || artifactType === "source-dossier";
    if (dossierIdentity && (input.artifactId !== "source-dossier" || artifactType !== "source-dossier" || (input.schemaVersion ?? 1) !== 1)) throw new Error("source_dossier_identity_invalid");
    const dossier = dossierIdentity ? validateDossierPersistence(this.database, input.projectId, input.content) : undefined;
    if (dossier) assertDossierHistoryBudget(this.database, input.projectId, dossier);
    const content = world ?? defaults ?? illustratedScene ?? proposal ?? adaptation ?? dossier ?? creativeDirection ?? (input.schema ? input.schema.parse(input.content) : input.content);
    JSON.stringify(content);
    const latest = this.database.prepare(`
      SELECT COALESCE(MAX(version), 0) AS version
      FROM artifact_versions WHERE project_id = ? AND artifact_id = ?
    `).get(input.projectId, input.artifactId) as { version: number };
    if (creativeIdentity) {
      if ((input.schemaVersion ?? 1) !== creativeDirection!.schemaVersion) {
        throw new Error("Creative Direction schema version is invalid");
      }
      this.validateCreativeDirectionProvenance(input.projectId, input.artifactId, creativeDirection);
    }
    const id = randomUUID();
    if (artifactType.startsWith("image-") || input.artifactId.startsWith("image-")) {
      assertImageArtifact(this.database, { id, project_id: input.projectId, artifact_id: input.artifactId, artifact_type: artifactType,
        version: latest.version + 1, schema_version: input.schemaVersion ?? 1, content_json: JSON.stringify(content) }, content);
      if (artifactType === "image-asset") assertImageDesignationWrite(this.database, input.projectId, content);
      assertImageProjectBudget(this.database, input.projectId, { artifactId: input.artifactId, artifactType, version: latest.version + 1, content });
    }
    this.database.prepare(`
      INSERT INTO artifact_versions
        (id, project_id, artifact_id, artifact_type, version, schema_version, content_json, stale, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(
      id, input.projectId, input.artifactId, artifactType, latest.version + 1,
      input.schemaVersion ?? 1, JSON.stringify(content), new Date().toISOString(),
    );
    for (const upstream of input.dependencies ?? []) {
      this.addDependency(input.projectId, upstream, input.artifactId);
    }
    if (adaptation) {
      this.addDependency(input.projectId, "source-dossier", "adaptation-intent");
      this.database.prepare(`INSERT INTO artifact_workflow_state (project_id,artifact_id,status,approved_version_id,updated_at)
        VALUES (?,'adaptation-intent','draft',NULL,?) ON CONFLICT(project_id,artifact_id) DO UPDATE SET status='draft',updated_at=excluded.updated_at`)
        .run(input.projectId, new Date().toISOString());
    }
    const chainIndex = artifactChain.indexOf(artifactType as typeof artifactChain[number]);
    if (chainIndex > 0) this.addDependency(input.projectId, artifactChain[chainIndex - 1], input.artifactId);
    if (input.markDependentsStale !== false) this.markDependentsStale(input.projectId, input.artifactId);
    if (input.simulateFailure) throw new Error("Simulated artifact transaction failure");
    return this.getVersion<T>(id)!;
  }

  private addDependency(projectId: string, upstream: string, dependent: string): void {
    this.database.prepare(`
      INSERT OR IGNORE INTO artifact_dependencies
        (project_id, upstream_artifact_id, dependent_artifact_id) VALUES (?, ?, ?)
    `).run(projectId, upstream, dependent);
  }

  listVersions<T = unknown>(projectId: string, artifactId: string): ArtifactVersion<T>[] {
    const versions = (this.database.prepare(`
      SELECT * FROM artifact_versions WHERE project_id = ? AND artifact_id = ? ORDER BY version DESC
    `).all(projectId, artifactId) as ArtifactRow[]).map(mapArtifact<T>);
    versions.forEach((version) => {
      if (version.artifactId === "source" && isUnavailableSource(version.content)) version.content = readSourceMaterial(this.database, projectId, version.id) as T;
      if (version.artifactId === "creative-direction") this.validateCreativeDirectionProvenance(projectId, artifactId, version.content);
      if (version.artifactId === "source-dossier") validateDossierPersistence(this.database, projectId, version.content);
      if (version.artifactId === "adaptation-intent") validateAdaptationIntent(this.database, projectId, version.content);
      if (version.artifactType === "adaptation-intent-proposal") validateAdaptationProposal(this.database, projectId, version.content);
    });
    return versions;
  }

  getCurrent<T = unknown>(projectId: string, artifactId: string): ArtifactVersion<T> | undefined {
    return this.listVersions<T>(projectId, artifactId)[0];
  }

  getVersion<T = unknown>(versionId: string): ArtifactVersion<T> | undefined {
    const row = this.database.prepare("SELECT * FROM artifact_versions WHERE id = ?").get(versionId) as ArtifactRow | undefined;
    const version = row ? mapArtifact<T>(row) : undefined;
    if (version?.artifactId === "source" && isUnavailableSource(version.content)) version.content = readSourceMaterial(this.database, version.projectId, version.id) as T;
    if (version?.artifactId === "creative-direction") {
      this.validateCreativeDirectionProvenance(version.projectId, version.artifactId, version.content);
    }
    if (version?.artifactId === "source-dossier") validateDossierPersistence(this.database, version.projectId, version.content);
    if (version?.artifactId === "adaptation-intent") validateAdaptationIntent(this.database, version.projectId, version.content);
    if (version?.artifactType === "adaptation-intent-proposal") validateAdaptationProposal(this.database, version.projectId, version.content);
    return version;
  }

  restore<T = unknown>(projectId: string, artifactId: string, versionId: string, options: { markDependentsStale?: boolean } = {}): ArtifactVersion<T> {
    if (artifactId === AUTHORING_SETTINGS_ID) throw new Error("authoring_settings_restore_requires_review");
    if (artifactId.startsWith("draft-authoring-context:")) throw new Error("draft_authoring_context_is_immutable");
    if (artifactId.startsWith("image-")) throw new Error("image_restore_requires_new_candidate");
    if (artifactId.startsWith("illustrated-scene:")) throw new Error("scene_restore_requires_review");
    if (artifactId === sceneDefaultsId) throw new Error("scene_defaults_restore_requires_review");
    if (artifactId === "world-definition") throw new Error("world_restore_requires_review");
    const source = this.getVersion<T>(versionId);
    if (!source || source.projectId !== projectId || source.artifactId !== artifactId) {
      throw new Error("Artifact version not found");
    }
    return transaction(this.database, () => {
      if (artifactId === "source-dossier") assertDossierHistoryBudget(this.database, projectId, source.content);
      const latest = this.getCurrent(projectId, artifactId);
      if (artifactId === "adaptation-intent") {
        const content = normalizeAdaptationIntent({ ...(source.content as AdaptationIntent), revision: { kind: "restore", previousVersionId: latest?.id ?? null, restoredFromVersionId: source.id } });
        const saved = this.saveArtifactInTransaction({ projectId, artifactId, content });
        this.database.prepare("UPDATE artifact_versions SET restored_from_version_id = ? WHERE id = ?").run(source.id, saved.id);
        return this.getVersion<T>(saved.id)!;
      }
      const id = randomUUID();
      this.database.prepare(`
        INSERT INTO artifact_versions
          (id, project_id, artifact_id, artifact_type, version, schema_version, content_json, stale, restored_from_version_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(
        id, projectId, artifactId, source.artifactType, (latest?.version ?? 0) + 1,
        source.schemaVersion, JSON.stringify(source.content), source.id, new Date().toISOString(),
      );
      if (options.markDependentsStale !== false) this.markDependentsStale(projectId, artifactId);
      return this.getVersion<T>(id)!;
    });
  }

  private validateCreativeDirectionProvenance(projectId: string, artifactId: string, content: unknown): void {
    if (artifactId !== "creative-direction" || !content || typeof content !== "object" || Array.isArray(content)) {
      throw new Error("Creative Direction artifact identity is invalid");
    }
    const records = (content as { fieldProvenance?: unknown }).fieldProvenance;
    if (!Array.isArray(records)) throw new Error("Creative Direction provenance is invalid");
    for (const item of records) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Creative Direction provenance is invalid");
      const reference = (item as { reference?: unknown }).reference;
      if (!reference || typeof reference !== "object" || Array.isArray(reference)) throw new Error("Creative Direction provenance is invalid");
      const value = reference as { kind?: unknown; targetId?: unknown; versionId?: unknown; unavailable?: unknown };
      const targetId = typeof value.targetId === "string" ? value.targetId : undefined;
      const versionId = typeof value.versionId === "string" ? value.versionId : undefined;
      switch (value.kind) {
        case "manual-edit":
          if (!versionId || !this.database.prepare(`SELECT 1 FROM artifact_versions
            WHERE id = ? AND project_id = ? AND artifact_id = 'creative-direction'`).get(versionId, projectId)) {
            throw new Error("Creative Direction provenance references another project or missing version");
          }
          break;
        case "migration-derived":
          if (!targetId || !versionId || !this.database.prepare(`SELECT 1 FROM artifact_versions
            WHERE id = ? AND project_id = ? AND artifact_id = ?`).get(versionId, projectId, targetId)) {
            throw new Error("Creative Direction provenance references another project or missing artifact version");
          }
          break;
        case "approved-artifact":
          if (!targetId || !versionId || !this.database.prepare(`SELECT 1 FROM artifact_version_approvals approval
            JOIN artifact_versions version ON version.id = approval.version_id
              AND version.project_id = approval.project_id AND version.artifact_id = approval.artifact_id
            WHERE approval.version_id = ? AND approval.project_id = ? AND approval.artifact_id = ?`)
            .get(versionId, projectId, targetId)) {
            throw new Error("Creative Direction approved-artifact provenance must reference the exact approved version in this project's durable history");
          }
          break;
        case "user-message":
          // Conversations are local, non-canonical evidence that portable archives and backups omit; the exported
          // reference keeps its excerpt but is explicitly marked unavailable rather than presented as resolved.
          if (value.unavailable === true) break;
          if (!targetId || !this.database.prepare(`SELECT 1 FROM messages message
            JOIN conversations conversation ON conversation.id = message.conversation_id
            WHERE message.id = ? AND conversation.project_id = ?`).get(targetId, projectId)) {
            throw new Error("Creative Direction provenance references another project or missing message");
          }
          break;
        case "proposal":
          if (value.unavailable === true) break;
          if (!targetId || (!this.database.prepare("SELECT 1 FROM change_sets WHERE id = ? AND project_id = ?")
            .get(targetId, projectId) && !this.database.prepare("SELECT 1 FROM setup_proposals WHERE id = ? AND project_id = ?")
            .get(targetId, projectId))) {
            throw new Error("Creative Direction provenance references another project or missing proposal");
          }
          break;
        case "source-evidence":
        case "source-observation":
        case "author-override":
          throw new Error(`Creative Direction provenance kind ${String(value.kind)} is not available in A1`);
        default:
          throw new Error("Creative Direction provenance kind is invalid");
      }
    }
  }

  compare(projectId: string, artifactId: string, fromId: string, toId: string): {
    from: ArtifactVersion; to: ArtifactVersion; equal: boolean;
  } {
    const from = this.getVersion(fromId);
    const to = this.getVersion(toId);
    if (!from || !to || from.projectId !== projectId || to.projectId !== projectId ||
      from.artifactId !== artifactId || to.artifactId !== artifactId) {
      throw new Error("Artifact version not found");
    }
    return { from, to, equal: JSON.stringify(from.content) === JSON.stringify(to.content) };
  }

  markDependentsStale(projectId: string, artifactId: string): string[] {
    const stale = new Set<string>();
    const queue = [artifactId];
    while (queue.length) {
      const upstream = queue.shift()!;
      const rows = this.database.prepare(`
        SELECT dependent_artifact_id FROM artifact_dependencies
        WHERE project_id = ? AND upstream_artifact_id = ? ORDER BY dependent_artifact_id
      `).all(projectId, upstream) as Array<{ dependent_artifact_id: string }>;
      for (const row of rows) {
        if (stale.has(row.dependent_artifact_id)) continue;
        stale.add(row.dependent_artifact_id);
        queue.push(row.dependent_artifact_id);
      }
    }
    for (const dependent of stale) {
      this.database.prepare(`
        UPDATE artifact_versions SET stale = 1 WHERE id = (
          SELECT id FROM artifact_versions WHERE project_id = ? AND artifact_id = ?
          ORDER BY version DESC LIMIT 1
        )
      `).run(projectId, dependent);
      if (dependent === "adaptation-intent") this.database.prepare("UPDATE artifact_workflow_state SET status = 'stale' WHERE project_id = ? AND artifact_id = ?").run(projectId, dependent);
    }
    return [...stale].sort();
  }

  markCurrentStale(projectId: string, artifactId: string): boolean {
    const result = this.database.prepare(`UPDATE artifact_versions SET stale = 1 WHERE id = (
      SELECT id FROM artifact_versions WHERE project_id = ? AND artifact_id = ? ORDER BY version DESC LIMIT 1
    )`).run(projectId, artifactId);
    return result.changes > 0;
  }
}
