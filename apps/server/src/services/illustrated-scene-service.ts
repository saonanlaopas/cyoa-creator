import { z } from "zod";
import { IllustratedSceneSchema, ImageAssetSchema, sceneAssetReferences, sourceDigest, type IllustratedScene } from "@story-to-cyoa/domain";
import { ArtifactRepository, PassagePlanRepository, ProjectRepository, validateIllustratedScene, type ArtifactVersion, type StoryDatabase } from "@story-to-cyoa/persistence";
import { serializedBytes, stableFingerprint, type IllustratedPresentation } from "@story-to-cyoa/runtime";
import type { ResolvedNativeCompilationInput } from "@story-to-cyoa/pipeline";

const project = { projectId: z.string().min(1).max(200) }, passage = { ...project, passageId: z.string().min(1).max(200) };
export const SceneInputs = {
  read_scene: z.object(passage).strict(),
  review_scene: z.object({ ...project, scene: IllustratedSceneSchema }).strict(),
  apply_scene: z.object({ ...project, scene: IllustratedSceneSchema, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), operationId: z.string().uuid(), approved: z.literal(true) }).strict(),
};

export class IllustratedSceneService {
  private readonly artifacts: ArtifactRepository;
  private readonly plans: PassagePlanRepository;
  constructor(private readonly database: StoryDatabase) { this.artifacts = new ArtifactRepository(database); this.plans = new PassagePlanRepository(database); }
  private access(projectId: string) {
    const project = new ProjectRepository(this.database).get(projectId);
    if (!project || project.archived || project.mode !== "long-form") throw new Error("scene_project_unavailable");
  }
  read(projectId: string, passageId: string) {
    this.access(projectId);
    const passage = this.plans.currentEntity(projectId, "passage", passageId);
    if (!passage) throw new Error("scene_passage_not_found");
    const current = this.artifacts.getCurrent<IllustratedScene>(projectId, `illustrated-scene:${passageId}`);
    return { passageVersionId: passage.id, currentVersionId: current?.id ?? null, scene: current?.content ?? {
      schemaId: "cyoa.illustrated-scene", schemaVersion: 1, passageId, passageVersionId: passage.id,
      layout: "text", background: null, portraits: [], dialogue: [],
    }, stale: Boolean(current && current.content.passageVersionId !== passage.id), providerCalls: 0 };
  }
  review(projectId: string, value: unknown) {
    this.access(projectId);
    const scene = validateIllustratedScene(this.database, projectId, value), state = this.read(projectId, scene.passageId);
    if (scene.passageVersionId !== state.passageVersionId) throw new Error("scene_passage_stale_reload_and_review");
    const result = { scene, previous: state.currentVersionId ? state.scene : null, currentVersionId: state.currentVersionId,
      passageVersionId: state.passageVersionId, providerCalls: 0 };
    return { ...result, fingerprint: sourceDigest({ projectId, ...result }) };
  }
  apply(projectId: string, value: unknown, fingerprint: string) {
    const review = this.review(projectId, value);
    if (review.fingerprint !== fingerprint) throw new Error("scene_review_stale_reload_and_review");
    const version = this.artifacts.saveArtifactInTransaction({ projectId, artifactId: `illustrated-scene:${review.scene.passageId}`, artifactType: "illustrated-scene", content: review.scene, markDependentsStale: false });
    return { versionId: version.id, passageId: review.scene.passageId, status: "applied", providerCalls: 0 };
  }
}

export type IllustrationSource = { versionId: string; content: IllustratedScene };

// Historical inputs resolve their own exact scene/approved-image versions, never today's library heads.
export function resolveIllustrationSources(artifacts: Pick<ArtifactRepository, "getVersion" | "getCurrent">, projectId: string,
  passages: Array<{ entityId: string; versionId: string }>, refs?: Array<{ versionId: string; contentFingerprint: string }>,
  byteBudget?: number): IllustrationSource[] {
  const exactPassages = new Map(passages.map(passage => [passage.entityId, passage.versionId]));
  const versions: IllustrationSource[] = [];
  let bytes = 0;
  function collect(version: ArtifactVersion<IllustratedScene>) {
    const scene = IllustratedSceneSchema.parse(version.content);
    if (version.artifactId !== `illustrated-scene:${scene.passageId}` || version.artifactType !== "illustrated-scene" || version.schemaVersion !== 1
      || exactPassages.get(scene.passageId) !== scene.passageVersionId) throw new Error("scene_passage_stale_reload_and_review");
    if (byteBudget !== undefined && (bytes += serializedBytes(version.content)) > byteBudget) throw new Error("deferred_scene_input_byte_budget");
    versions.push({ versionId: version.id, content: version.content });
  }
  if (refs) {
    for (const ref of refs) {
      const version = artifacts.getVersion<IllustratedScene>(ref.versionId);
      if (!version || version.projectId !== projectId || stableFingerprint(version.content) !== ref.contentFingerprint) throw new Error("scene_input_lineage_invalid");
      collect(version);
    }
  } else {
    for (const passage of passages) {
      const version = artifacts.getCurrent<IllustratedScene>(projectId, `illustrated-scene:${passage.entityId}`);
      if (version) collect(version);
    }
  }
  return versions;
}

export function projectIllustratedScene(scene: IllustratedScene): IllustratedPresentation["scenes"][number] {
  return { passageId: scene.passageId, background: scene.background?.versionId ?? null,
    portraits: scene.portraits.map(portrait => ({ ...portrait, image: portrait.image.versionId })), dialogue: scene.dialogue };
}

export function resolveIllustrations(artifacts: Pick<ArtifactRepository, "getVersion" | "getCurrent" | "readArtworkFile">, projectId: string, passages: Array<{ entityId: string; versionId: string }>, refs?: Array<{ versionId: string; contentFingerprint: string }>): ResolvedNativeCompilationInput["illustrations"] {
  const versions = resolveIllustrationSources(artifacts, projectId, passages, refs);
  if (!versions.length) return undefined;
  const presentation: IllustratedPresentation = { schemaId: "cyoa.illustrated-presentation", schemaVersion: 1, scenes: [], assets: [] };
  const seen = new Set<string>();
  for (const { content } of versions) {
    const scene = IllustratedSceneSchema.parse(content);
    for (const ref of sceneAssetReferences(scene)) if (!seen.has(ref.versionId)) {
      presentation.assets.push(resolveApprovedImage(artifacts, projectId, ref));
      seen.add(ref.versionId);
    }
    if (scene.layout === "illustrated") presentation.scenes.push(projectIllustratedScene(scene));
  }
  return { versions, presentation };
}

export function exactApprovedImage(artifacts: Pick<ArtifactRepository, "getVersion">, projectId: string, ref: { assetId: string; versionId: string }) {
  const asset = artifacts.getVersion(ref.versionId);
  if (!asset || asset.projectId !== projectId || asset.artifactId !== `image-asset:${ref.assetId}` || asset.artifactType !== "image-asset" || asset.schemaVersion !== 1) throw new Error("scene_asset_lineage_invalid");
  const content = ImageAssetSchema.parse(asset.content);
  if (content.assetId !== ref.assetId || content.status !== "approved") throw new Error("scene_approved_asset_required");
  return content;
}

export function resolveApprovedImage(artifacts: Pick<ArtifactRepository, "getVersion" | "getCurrent" | "readArtworkFile">, projectId: string, ref: { assetId: string; versionId: string }): IllustratedPresentation["assets"][number] {
  const content = exactApprovedImage(artifacts, projectId, ref);
  const file = artifacts.readArtworkFile(projectId, content.fileSha256, ref.versionId);
  if (file.sha256 !== content.fileSha256) throw new Error("scene_file_hash_invalid");
  return { id: ref.versionId, dataUrl: `data:image/png;base64,${file.base64}`, altText: content.metadata.altText, credit: content.metadata.credit, license: content.metadata.license };
}
