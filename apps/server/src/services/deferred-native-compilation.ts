import { canonical, fingerprintPublicationParts, stableFingerprint, type NativeGameBundle } from "@story-to-cyoa/runtime";
import { IllustratedSceneSchema, sceneAssetReferences } from "@story-to-cyoa/domain";
import { compileNativeGame, sourceInputFingerprint, type ResolvedNativeCompilationInput } from "@story-to-cyoa/pipeline";
import type { ArtifactRepository } from "@story-to-cyoa/persistence";
import { projectIllustratedScene, resolveApprovedImage, type IllustrationSource } from "./illustrated-scene-service.js";
import { worldReference } from "./world-service.js";

export interface DeferredSceneCapture { scenes: IllustrationSource[]; bundle?: NativeGameBundle }

// Re-use the native compiler's exact checks with a transient media-free input.
// Neither this projection nor its input is persisted as legacy native history.
export function compileDeferredGameplay(resolved: ResolvedNativeCompilationInput) {
  const { world: sourceWorld, illustrations: _illustrations, ...sources } = resolved;
  const world = sourceWorld && { ...sourceWorld, content: { ...sourceWorld.content,
    locations: sourceWorld.content.locations.map(location => ({ ...location, mapImage: null })),
  } };
  const { world: _world, illustrations: _imageRefs, sourceInputFingerprint: _source, ...identity } = resolved.input;
  const exact = { ...identity, compilerPolicy: { ...identity.compilerPolicy, includeDebugProvenance: false },
    ...(world && { world: worldReference(world) }) };
  const gameplay: ResolvedNativeCompilationInput = { ...sources, ...(world && { world }),
    input: { ...exact, sourceInputFingerprint: sourceInputFingerprint(exact) } };
  return compileNativeGame(gameplay);
}

/** Verify an existing native input's original media fingerprints one rendition at a time. */
export function assertHistoricalPresentation(artifacts: ArtifactRepository, resolved: ResolvedNativeCompilationInput, scenes: IllustrationSource[]) {
  const { input, world } = resolved;
  const readAssets = function* (refs: Iterable<{ assetId: string; versionId: string }>) {
    const seen = new Map<string, string>();
    for (const ref of refs) {
      const previous = seen.get(ref.versionId);
      if (previous !== undefined) {
        if (previous !== ref.assetId) throw new Error("deferred_artwork_pin_conflict");
        continue;
      }
      seen.set(ref.versionId, ref.assetId);
      yield resolveApprovedImage(artifacts, input.projectId, ref);
    }
  };
  if (input.illustrations) {
    const content = scenes.map(scene => IllustratedSceneSchema.parse(scene.content));
    if (!scenes.length || new Set(content.map(scene => scene.passageId)).size !== scenes.length) throw new Error("native_illustration_lineage_invalid");
    const fingerprint = withOrderedAssets({
      schemaId: "cyoa.illustrated-presentation", schemaVersion: 1,
      scenes: content.filter(scene => scene.layout === "illustrated").map(projectIllustratedScene),
    }, readAssets(content.flatMap(sceneAssetReferences)));
    if (fingerprint !== input.illustrations.presentationFingerprint) throw new Error("native_illustration_lineage_invalid");
  }
  if (input.world && world) {
    const refs = world.content.locations.flatMap(location => location.mapImage ? [location.mapImage] : []);
    const fingerprint = world.presentation ? withOrderedAssets({ ...world.presentation,
      locations: world.presentation.locations.map((location, i) => ({ ...location, mapImage: world.content.locations[i]!.mapImage?.versionId ?? null })),
    }, readAssets(refs)) : stableFingerprint(null);
    if (fingerprint !== input.world.presentationFingerprint) throw new Error("native_world_lineage_invalid");
  }
}

function withOrderedAssets(presentation: object, assets: Iterable<object>) {
  const records: Record<string, unknown> = { ...presentation, assets: [] };
  const keys = Object.keys(records).sort((left, right) => left.localeCompare(right));
  return fingerprintPublicationParts((function* () {
    yield "{";
    for (const [index, key] of keys.entries()) {
      if (index) yield ",";
      yield JSON.stringify(key) + ":";
      if (key !== "assets") {
        yield canonical(records[key]);
        continue;
      }
      yield "[";
      let count = 0;
      for (const asset of assets) {
        if (count >= 200) throw new Error("native_historical_artwork_limit");
        if (count++) yield ",";
        yield canonical(asset);
      }
      yield "]";
    }
    yield "}";
  })());
}
