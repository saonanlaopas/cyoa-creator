import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { z } from "zod";
import { validateImageFile, type ArtifactRepository } from "@story-to-cyoa/persistence";
import { IllustratedSceneSchema } from "@story-to-cyoa/domain";
import {
  DEFERRED_PUBLICATION_LIMITS as limits, DeferredIndexSchema, DeferredManifestSchema, DeferredShardSchema,
  deferredCanonical, deferredGameplayIdentities, deferredRecordKey, deferredReleaseIdentity, deferredReleasePayload,
  encodeDeferredDocument, parseDeferredDocument, parseDeferredGameplay,
  type DeferredFileDescriptor, type DeferredGameplay, type DeferredIndex, type DeferredManifest,
  type DeferredMedia, type DeferredPresentationRecord,
} from "@story-to-cyoa/runtime/deferred-publication";
import { archiveChunkBytes, StoredZipSpoolReader, StoredZipSpoolWriter } from "./recovery/zip64.js";
import type { NativeCompilationService } from "./native-compilation-service.js";
import { exactApprovedImage, projectIllustratedScene } from "./illustrated-scene-service.js";

type Compiled = ReturnType<NativeCompilationService["compileDeferred"]>;
type ApprovedPin = { assetId: string; versionId: string };
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const mediaPath = (digest: string) => `media/${digest}.png`;
const shardPath = (index: number) => `presentation/shard-${String(index).padStart(5, "0")}.json`;

function requirePackage(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`deferred_package_invalid: ${detail}`);
}

function* chunks(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.byteLength; offset += archiveChunkBytes) yield bytes.subarray(offset, offset + archiveChunkBytes);
}

function collectPins(compiled: Compiled) {
  const pins = new Map<string, ApprovedPin>();
  const records: DeferredPresentationRecord[] = [];
  let referenceCount = 0;
  const pin = (reference: ApprovedPin) => {
    const previous = pins.get(reference.versionId);
    requirePackage(!previous || previous.assetId === reference.assetId, "artwork pin has conflicting owners");
    pins.set(reference.versionId, reference);
    requirePackage(++referenceCount <= limits.artworkReferences && pins.size <= limits.artworkVersions, "artwork reference budget");
  };
  requirePackage(compiled.scenes.length <= limits.scenes, "scene budget");
  for (const { versionId, content } of compiled.scenes) {
    const scene = IllustratedSceneSchema.parse(content);
    if (scene.layout !== "illustrated") continue;
    if (scene.background) pin(scene.background);
    for (const portrait of scene.portraits) pin(portrait.image);
    records.push({ kind: "scene", sceneVersionId: versionId, ...projectIllustratedScene(scene) });
  }
  if (compiled.world?.presentation) {
    for (const { id, mapImage } of compiled.world.content.locations) if (mapImage) {
      pin(mapImage);
      records.push({ kind: "map", locationId: id, worldVersionId: compiled.world.versionId, image: mapImage.versionId });
    }
  }
  return { pins, records };
}

export async function writeDeferredPackage(path: string, artifacts: ArtifactRepository, compiled: Compiled, signal?: AbortSignal) {
  const { pins, records } = collectPins(compiled);
  const gameplay: DeferredGameplay = { schemaId: "cyoa.deferred-gameplay", schemaVersion: 1, bundle: compiled.bundle, config: compiled.playerConfig };
  const identities = await deferredGameplayIdentities(gameplay);
  const file = await open(path, "wx", 0o600);
  try {
    const writer = new StoredZipSpoolWriter(file, limits.archiveBytes, "zip32");
    async function appendDocument(path: string, value: unknown, limit: number): Promise<DeferredFileDescriptor> {
      const bytes = encodeDeferredDocument(value);
      requirePackage(bytes.byteLength <= limit, "document byte budget");
      await writer.append(path, bytes.byteLength, chunks(bytes), signal);
      return { path, bytes: bytes.byteLength, sha256: sha256(bytes) };
    }
    const gameDescriptor = await appendDocument("gameplay.json", gameplay, limits.gameplayBytes);
    const resolvedPins = [...pins.values()].map(ref => {
      const { fileSha256, metadata: { altText, credit, license } } = exactApprovedImage(artifacts, compiled.bundle.gameId, ref);
      return { versionId: ref.versionId, fileSha256, altText, credit, license };
    });
    resolvedPins.sort((left, right) => {
      const a = left.fileSha256 + ":" + left.versionId, b = right.fileSha256 + ":" + right.versionId;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const objects = new Set<string>();
    for (const { versionId: id, fileSha256, altText, credit, license } of resolvedPins) {
      signal?.throwIfAborted();
      records.push({ kind: "artwork", versionId: id, digest: fileSha256, altText, credit, license });
      if (objects.has(fileSha256)) {
        // Check the additional display edge without decoding the same rendition again.
        artifacts.assertAdditionalArtworkDisplayBinding(compiled.bundle.gameId, fileSha256, id);
      } else {
        requirePackage(objects.size < limits.artworkObjects, "artwork object budget");
        const rendition = artifacts.readArtworkFile(compiled.bundle.gameId, fileSha256, id);
        requirePackage(rendition.sha256 === fileSha256, "approved display digest");
        const { sha256: digest, bytes, width, height, mimeType, base64 } = rendition;
        await writer.append(mediaPath(digest), bytes, chunks(Buffer.from(base64, "base64")), signal);
        records.push({ kind: "object", digest, bytes, width, height, mimeType });
        objects.add(digest);
      }
      await yieldLoop();
    }

    const indexed = records.map(record => ({ record, key: deferredRecordKey(record) }));
    indexed.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
    const index: DeferredIndex = { schemaId: "cyoa.deferred-presentation", schemaVersion: 1, shards: [] };
    let presentationBytes = 0;
    for (let first = 0; first < indexed.length;) {
      let last = first, estimate = 128;
      // Allow a maximum-size dialogue to fit without letting a shard exceed the byte budget.
      while (last < indexed.length && last - first < limits.shardRecords) {
        const bytes = Buffer.byteLength(deferredCanonical(indexed[last]!.record)) + 1;
        if (estimate + bytes > limits.shardBytes) break;
        estimate += bytes;
        last++;
      }
      requirePackage(last > first && index.shards.length < limits.shardCount, "presentation shard budget");
      const entry = await appendDocument(shardPath(index.shards.length), { schemaId: "cyoa.deferred-presentation-shard", schemaVersion: 1,
        records: indexed.slice(first, last).map(item => item.record),
      }, limits.shardBytes);
      presentationBytes += entry.bytes;
      requirePackage(presentationBytes <= limits.presentationBytes, "presentation total byte budget");
      index.shards.push({ ...entry, first: indexed[first]!.key, last: indexed[last - 1]!.key });
      first = last;
    }
    const indexDescriptor = await appendDocument("presentation/index.json", index, limits.indexBytes);
    const releasePayload = {
      schemaId: "cyoa.deferred-artwork-publication", schemaVersion: 1, container: "zip32-stored-v1",
      gameplay: { ...gameDescriptor, path: "gameplay.json" }, presentation: { ...indexDescriptor, path: "presentation/index.json" },
      identities: { gameplay: identities.gameplay, config: identities.config, presentation: indexDescriptor.sha256 },
      build: { gameId: gameplay.bundle.gameId, sourceInputFingerprint: compiled.sourceInputFingerprint,
        compilationInputArtifactVersionId: compiled.inputArtifactVersionId, playerConfigArtifactVersionId: compiled.playerConfigVersionId },
      save: identities.save,
    } as const;
    const manifest: DeferredManifest = { ...releasePayload, identities: {
      ...releasePayload.identities, release: await deferredReleaseIdentity(releasePayload),
    } };
    await appendDocument("manifest.json", manifest, limits.manifestBytes);
    signal?.throwIfAborted();
    const bytes = await writer.finish();
    return { manifest, bytes };
  } finally {
    await file.close();
  }
}

export async function verifyDeferredPackage(source: string | FileHandle, signal?: AbortSignal) {
  const reader = typeof source === "string" ? await StoredZipSpoolReader.open(source, limits.archiveBytes, "zip32")
    : await StoredZipSpoolReader.inspect(source, limits.archiveBytes, "zip32");
  const inventory = new Set(reader.names());
  async function readEntry(path: string, limit: number, declared?: { bytes: number; sha256: string }) {
    requirePackage(inventory.delete(path), "required file is missing or repeated");
    const size = reader.size(path);
    requirePackage(size !== undefined && size > 0 && size <= limit && (!declared || declared.bytes === size), "file byte budget or declared size");
    const bytes = Buffer.allocUnsafe(size);
    const hash = createHash("sha256");
    let offset = 0;
    for await (const chunk of reader.read(path, signal)) {
      hash.update(chunk);
      offset += chunk.copy(bytes, offset);
    }
    requirePackage(offset === size && (!declared || hash.digest("hex") === declared.sha256), "file digest differs");
    return bytes;
  }
  async function readDocument<T>(entry: DeferredFileDescriptor, limit: number, schema: z.ZodType<T>) {
    return parseDeferredDocument(await readEntry(entry.path, limit, entry), limit, schema);
  }
  try {
    const manifest = parseDeferredDocument(await readEntry("manifest.json", limits.manifestBytes), limits.manifestBytes, DeferredManifestSchema);
    requirePackage(await deferredReleaseIdentity(deferredReleasePayload(manifest)) === manifest.identities.release, "release identity differs");
    const gameplay = parseDeferredGameplay(await readEntry(manifest.gameplay.path, limits.gameplayBytes, manifest.gameplay));
    const identities = await deferredGameplayIdentities(gameplay);
    requirePackage(manifest.build.gameId === gameplay.bundle.gameId && manifest.identities.gameplay === identities.gameplay
      && manifest.identities.config === identities.config && deferredCanonical(manifest.save) === deferredCanonical(identities.save), "gameplay or save identity differs");
    requirePackage(manifest.identities.presentation === manifest.presentation.sha256, "presentation identity differs");
    const index = await readDocument(manifest.presentation, limits.indexBytes, DeferredIndexSchema);
    const closure = new PresentationClosure(gameplay);
    let prior = "", bytes = 0;
    for (const [position, shard] of index.shards.entries()) {
      bytes += shard.bytes;
      requirePackage(bytes <= limits.presentationBytes && shard.path === shardPath(position), "shard budget or order");
      const { records } = await readDocument(shard, limits.shardBytes, DeferredShardSchema);
      requirePackage(deferredRecordKey(records[0]!) === shard.first && deferredRecordKey(records.at(-1)!) === shard.last, "shard range");
      for (const record of records) {
        const key = deferredRecordKey(record);
        requirePackage(prior < key, "presentation records are repeated or out of order");
        prior = key;
        closure.add(record);
      }
    }
    const counts = closure.finish();
    for (const media of closure.objects.values()) {
      const { digest, bytes, width, height, mimeType } = media;
      const body = await readEntry(mediaPath(digest), limits.imageBytes, { bytes, sha256: digest });
      validateImageFile({ schemaId: "cyoa.image-file", schemaVersion: 1, sha256: digest, mimeType, width, height, bytes, base64: body.toString("base64") });
      await yieldLoop();
    }
    requirePackage(inventory.size === 0, "undeclared archive files");
    signal?.throwIfAborted();
    return { manifest, gameplay, counts };
  } finally {
    if (typeof source === "string") await reader.close();
  }
}

class PresentationClosure {
  readonly objects = new Map<string, DeferredMedia>();
  private readonly artwork = new Map<string, string>();
  private readonly used = new Set<string>();
  private readonly passages: Set<string>;
  private readonly locations: Set<string>;
  private readonly maps = new Set<string>();
  private readonly scenes = new Set<string>();
  private references = 0;

  constructor(gameplay: DeferredGameplay) {
    this.passages = new Set(gameplay.bundle.passages.map(passage => passage.id));
    this.locations = new Set(gameplay.bundle.world?.locations.map(location => location.id));
  }

  add(record: DeferredPresentationRecord) {
    switch (record.kind) {
      case "artwork":
        this.artwork.set(record.versionId, record.digest);
        requirePackage(this.artwork.size <= limits.artworkVersions, "artwork version budget");
        break;
      case "object":
        this.objects.set(record.digest, record);
        requirePackage(this.objects.size <= limits.artworkObjects && record.height * record.width <= limits.imagePixels, "artwork object or pixel budget");
        break;
      case "map":
        requirePackage(this.locations.has(record.locationId), "map refers to an unknown location");
        this.maps.add(record.locationId);
        this.pin(record.image);
        break;
      case "scene":
        requirePackage(this.passages.has(record.passageId), "scene refers to an unknown passage");
        requirePackage(new Set(record.portraits.map(portrait => portrait.position)).size === record.portraits.length
          && new Set(record.portraits.map(portrait => portrait.character)).size === record.portraits.length, "repeated portrait position or character");
        this.scenes.add(record.passageId);
        requirePackage(this.scenes.size <= limits.scenes, "scene budget");
        if (record.background) this.pin(record.background);
        for (const portrait of record.portraits) this.pin(portrait.image);
        break;
    }
  }

  private pin(version: string) {
    this.used.add(version);
    requirePackage(++this.references <= limits.artworkReferences, "artwork reference budget");
  }

  finish() {
    requirePackage(this.used.size === this.artwork.size && [...this.used].every(id => this.artwork.has(id)), "missing or unused approval descriptors");
    const referenced = new Set(this.artwork.values());
    requirePackage(referenced.size === this.objects.size && [...referenced].every(digest => this.objects.has(digest)), "missing or unused media descriptors");
    return { scenes: this.scenes.size, maps: this.maps.size, references: this.references, artworkVersions: this.artwork.size, artworkObjects: this.objects.size };
  }
}
