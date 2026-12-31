import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeAssetPng, type ArtifactRepository, ArtworkStoragePilot } from "@story-to-cyoa/persistence";
import { createNativePlayerConfig } from "@story-to-cyoa/runtime";
import { deferredCanonical, encodeDeferredDocument, openDeferredPlayer, parseDeferredDocument, prepareDeferredGameplay } from "@story-to-cyoa/runtime/deferred-publication";
import { playerConfigInput, playerFixture } from "../../../packages/runtime/test/native-player-fixture.js";
import { buildApp } from "../src/app.js";
import { verifyDeferredPackage, writeDeferredPackage } from "../src/services/deferred-publication-package.js";
import type { NativeCompilationService } from "../src/services/native-compilation-service.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "cyoa-deferred-tests-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("only registers B1 routes when both the disposable capability and explicit pilot switch are set", async () => {
  const route = "/api/pilot/deferred-publications/example/export";
  expect(() => buildApp({ deferredPublicationPilot: true })).toThrow("deferred_publication_requires_disposable_pilot");
  const ordinary = buildApp();
  cleanups.push(() => ordinary.close());
  const storagePilot = buildApp({ artworkStoragePilot: ArtworkStoragePilot.create(await workspace()) });
  cleanups.push(() => storagePilot.close());
  for (const app of [ordinary, storagePilot]) {
    expect((await app.inject({ method: "POST", url: route })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/long-form/projects/example/publication/exports/deferred" })).json().code)
      .toBe("export_format_unknown");
  }
});

it("rejects alternate JSON encodings, repeated members, overdepth and bytes above the declared cap", () => {
  const schema = z.object({ value: z.number() }).strict();
  expect(parseDeferredDocument(encodeDeferredDocument({ value: 2 }), 64, schema)).toEqual({ value: 2 });
  for (const text of ['{"value":2, "value":2}', '{"value": 2}', '{"value":2} ', '{"value":2,"null":true}']) {
    expect(() => parseDeferredDocument(Buffer.from(text), 64, schema)).toThrow();
  }
  expect(() => parseDeferredDocument(Buffer.from('{"value":2}'), 8, schema)).toThrow("deferred_document_byte_limit");
  const value = "[".repeat(81) + "0" + "]".repeat(81);
  expect(() => parseDeferredDocument(Buffer.from(value), 1000, z.unknown())).toThrow("deferred_document_depth_limit");
  expect(() => parseDeferredDocument(Buffer.from([255]), 64, schema)).toThrow();
  expect(deferredCanonical({ b: "é", a: 1 })).toBe('{"a":1,"b":"é"}');
});

it("validates the exact media-free gameplay projection before preparing the browser player", () => {
  const source = playerFixture();
  const { debug, ...bundle } = source;
  const config = createNativePlayerConfig(playerConfigInput(bundle), bundle);
  const game = { schemaId: "cyoa.deferred-gameplay", schemaVersion: 1, bundle, config };
  const { gameplay, publication } = prepareDeferredGameplay(encodeDeferredDocument(game));
  expect(gameplay.bundle).toEqual(bundle);
  expect(Object.isFrozen(gameplay.bundle.passages[0])).toBe(true);
  expect(publication.choose(publication.start(), "choice-0").session.state.currentPassageId).toBe("passage-1");
  const text = deferredCanonical(game);
  expect(() => prepareDeferredGameplay(Buffer.from(text.slice(0, -1) + ',"schemaVersion":1}')))
    .toThrow("deferred_gameplay_not_exact");
  expect(() => prepareDeferredGameplay(Buffer.from(text + " "))).toThrow("deferred_gameplay_not_exact");
  expect(() => prepareDeferredGameplay(encodeDeferredDocument({ ...game, bundle: { ...bundle, debug } })))
    .toThrow("deferred_gameplay_projection_invalid");
  expect(() => prepareDeferredGameplay(encodeDeferredDocument({ ...game, bundle: { ...bundle, bundleFingerprint: "0".repeat(32) } })))
    .toThrow();
});

it("separates save profiles across config or gameplay changes and revalidates native history", async () => {
  const { debug: _debug, ...bundle } = playerFixture(4);
  const settings = playerConfigInput(bundle), config = createNativePlayerConfig(settings, bundle);
  const gameplay = { schemaId: "cyoa.deferred-gameplay", schemaVersion: 1, bundle, config } as const;
  const first = await openDeferredPlayer(gameplay);
  const next = first.choose(first.start(), "choice-0").session;
  const save = first.save(next);
  expect(first.restore(save).state).toEqual(next.state);
  expect(() => first.restore(save.native)).toThrow("deferred_save_profile_incompatible");
  const changed = await openDeferredPlayer({ ...gameplay, config: createNativePlayerConfig({ ...settings, autosaveEnabled: false }, bundle) });
  expect(changed.namespace).not.toBe(first.namespace);
  expect(() => changed.restore(save)).toThrow("deferred_save_profile_incompatible");
  const damaged = structuredClone(save);
  damaged.native.history[0]!.stateFingerprint = "0".repeat(32);
  expect(() => first.restore(damaged)).toThrow();
  const { debug: _otherDebug, ...otherBundle } = playerFixture(5);
  const other = await openDeferredPlayer({ ...gameplay, bundle: otherBundle, config: createNativePlayerConfig(playerConfigInput(otherBundle), otherBundle) });
  expect(other.namespace).not.toBe(first.namespace);
  expect(() => other.restore(save)).toThrow("deferred_save_profile_incompatible");
});

it("qualifies a sharded presentation above the legacy asset-table limit and checks every shared digest pin", async () => {
  const root = await workspace(), path = join(root, "release.zip");
  const { debug: _debug, ...bundle } = playerFixture(70);
  const playerConfig = createNativePlayerConfig(playerConfigInput(bundle), bundle);
  const image = encodeAssetPng(16, 12, Buffer.alloc(16 * 12 * 4, 123));
  const rows = new Map<string, { assetId: string; versionId: string }>();
  const scenes = bundle.passages.map((passage, index) => {
    const pins = Array.from({ length: 3 }, (_, position) => {
      const id = index * 3 + position;
      const assetId = `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
      const ref = { assetId, versionId: `approved-${id}` };
      rows.set(ref.versionId, ref);
      return ref;
    });
    return { versionId: `scene-${index}`, content: {
      schemaId: "cyoa.illustrated-scene", schemaVersion: 1, layout: "illustrated",
      passageId: passage.id, passageVersionId: passage.source.passageVersionId,
      background: pins[0], portraits: [
        { character: "First", expression: "Neutral", position: "left", image: pins[1] },
        { character: "Second", expression: "Neutral", position: "right", image: pins[2] },
      ], dialogue: [],
    } } as const;
  });
  const getVersion = vi.fn((id: string) => {
    const ref = rows.get(id)!;
    return { id, projectId: bundle.gameId, artifactId: `image-asset:${ref.assetId}`, artifactType: "image-asset", schemaVersion: 1,
      content: { schemaId: "cyoa.image-asset", schemaVersion: 1, status: "approved", assetId: ref.assetId,
        baseVersionId: null, reviewedCandidateVersionId: "candidate", fileSha256: image.sha256, thumbnailSha256: image.sha256,
        metadata: { title: "Fixture", description: "Fixture", altText: id, tags: [], credit: "Offline fixture", license: "CC0" },
        provenance: { kind: "user-upload", sourceName: "private.png", sourceSha256: "a".repeat(64), sourceMimeType: "image/png",
          normalization: "oriented-srgb-rgba-png-v1", providerCalls: 0 },
      },
    };
  });
  const readArtworkFile = vi.fn(() => image);
  const assertAdditionalArtworkDisplayBinding = vi.fn();
  const artifacts = { getVersion, readArtworkFile, assertAdditionalArtworkDisplayBinding } as unknown as ArtifactRepository;
  const compiled = { bundle, playerConfig, scenes, world: undefined, playerConfigVersionId: null, inputArtifactVersionId: null,
    sourceInputFingerprint: bundle.source.inputFingerprint } as ReturnType<NativeCompilationService["compileDeferred"]>;
  await writeDeferredPackage(path, artifacts, compiled);
  const verified = await verifyDeferredPackage(path);
  expect(verified.counts).toEqual({ scenes: 70, maps: 0, references: 210, artworkVersions: 210, artworkObjects: 1 });
  expect(readArtworkFile).toHaveBeenCalledTimes(1);
  expect(assertAdditionalArtworkDisplayBinding).toHaveBeenCalledTimes(209);

  assertAdditionalArtworkDisplayBinding.mockImplementationOnce(() => { throw new Error("display edge missing"); });
  await expect(writeDeferredPackage(join(root, "missing-edge.zip"), artifacts, compiled)).rejects.toThrow("display edge missing");
});
