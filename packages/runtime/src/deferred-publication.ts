import { z } from "zod";
import { nativeGameplayPayload, NATIVE_BUNDLE_LIMITS, validateNativeGameBundle, type NativeGameBundle } from "./native-bundle.js";
import { assertNativePlayerConfig, NativePlayerSaveSchema, openNativePublication, type NativePlayerConfig, type NativePlayerSave, type NativePlayerSession } from "./player.js";

export const DEFERRED_PUBLICATION_LIMITS = Object.freeze({
  archiveBytes: 1_100_000_000, manifestBytes: 512 * 1024, gameplayBytes: NATIVE_BUNDLE_LIMITS.maximumSerializedBytes + 128 * 1024,
  indexBytes: 512 * 1024, shardBytes: 2 * 1024 * 1024, presentationBytes: 32 * 1024 * 1024, shardCount: 512,
  shardRecords: 256, artworkVersions: 12_000, artworkObjects: 12_000, imageBytes: 8_000_000, imageSide: 4096,
  imagePixels: 8_000_000, scenes: 10_000, artworkReferences: 40_000, jsonDepth: 80,
});

const SchemaVersion = z.literal(1);
const id = z.string().min(1).max(200);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const existingFingerprint = z.string().regex(/^[a-f0-9]{32}$/);
const comparison = z.string().min(1).max(220);

export const DeferredFileDescriptorSchema = z.object({
  path: z.string().min(1).max(100), bytes: z.number().int().positive().max(DEFERRED_PUBLICATION_LIMITS.gameplayBytes), sha256: digest,
}).strict();
export type DeferredFileDescriptor = z.infer<typeof DeferredFileDescriptorSchema>;

const SavePolicySchema = z.object({
  profile: z.literal("cyoa.deferred-save-v1"), compatibilityId: digest, legacy: z.literal("explicit-migration-required"),
}).strict();
export const DeferredManifestSchema = z.object({
  schemaId: z.literal("cyoa.deferred-artwork-publication"),
  schemaVersion: SchemaVersion,
  container: z.literal("zip32-stored-v1"),
  gameplay: DeferredFileDescriptorSchema.extend({ path: z.literal("gameplay.json") }),
  presentation: DeferredFileDescriptorSchema.extend({ path: z.literal("presentation/index.json") }),
  identities: z.object({ gameplay: digest, config: digest, presentation: digest, release: digest }).strict(),
  build: z.object({
    gameId: id, sourceInputFingerprint: existingFingerprint, compilationInputArtifactVersionId: id.nullable(), playerConfigArtifactVersionId: id.nullable(),
  }).strict(),
  save: SavePolicySchema,
}).strict();
export type DeferredManifest = z.infer<typeof DeferredManifestSchema>;

const gameplayEnvelope = z.object({
  schemaId: z.literal("cyoa.deferred-gameplay"), schemaVersion: SchemaVersion, bundle: z.unknown(), config: z.unknown(),
}).strict();
export type DeferredGameplay = { schemaId: "cyoa.deferred-gameplay"; schemaVersion: 1; bundle: NativeGameBundle; config: NativePlayerConfig };

export const DeferredIndexSchema = z.object({
  schemaId: z.literal("cyoa.deferred-presentation"), schemaVersion: SchemaVersion,
  shards: z.array(DeferredFileDescriptorSchema.extend({
    path: z.string().regex(/^presentation\/shard-[0-9]{5}\.json$/),
    first: comparison, last: comparison,
  })).max(DEFERRED_PUBLICATION_LIMITS.shardCount),
}).strict();
export type DeferredIndex = z.infer<typeof DeferredIndexSchema>;

const Asset = z.object({
  kind: z.literal("artwork"), versionId: id, digest, altText: z.string().min(1).max(1000), credit: z.string().max(300), license: z.string().max(300),
}).strict();
const Media = z.object({
  kind: z.literal("object"), digest, bytes: z.number().int().min(33).max(DEFERRED_PUBLICATION_LIMITS.imageBytes),
  width: z.number().int().positive().max(DEFERRED_PUBLICATION_LIMITS.imageSide),
  height: z.number().int().positive().max(DEFERRED_PUBLICATION_LIMITS.imageSide), mimeType: z.literal("image/png"),
}).strict();
const Scene = z.object({
  kind: z.literal("scene"), passageId: id, sceneVersionId: id, background: id.nullable(),
  portraits: z.array(z.object({ character: z.string().min(1).max(100), expression: z.string().min(1).max(100),
    position: z.enum(["left", "center", "right"]), image: id,
  }).strict()).max(3),
  dialogue: z.array(z.object({ speaker: z.string().min(1).max(100), text: z.string().min(1).max(2000) }).strict()).max(12),
}).strict();
const MapImage = z.object({ kind: z.literal("map"), locationId: id, worldVersionId: id, image: id }).strict();
const RecordSchema = z.discriminatedUnion("kind", [Asset, Media, Scene, MapImage]);
export type DeferredPresentationRecord = z.infer<typeof RecordSchema>;
export type DeferredMedia = z.infer<typeof Media>;
export const DeferredShardSchema = z.object({
  schemaId: z.literal("cyoa.deferred-presentation-shard"), schemaVersion: SchemaVersion,
  records: z.array(RecordSchema).min(1).max(DEFERRED_PUBLICATION_LIMITS.shardRecords),
}).strict();

export function deferredRecordKey(record: DeferredPresentationRecord): string {
  switch (record.kind) {
    case "artwork": return `artwork:${record.versionId}`;
    case "object": return `object:${record.digest}`;
    case "scene": return `scene:${record.passageId}`;
    case "map": return `map:${record.locationId}`;
  }
}

export function deferredCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(deferredCanonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${deferredCanonical(record[key])}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value) || value === undefined) throw new Error("deferred_json_value_invalid");
  return JSON.stringify(value);
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
export function encodeDeferredDocument(value: unknown) { return encoder.encode(deferredCanonical(value)); }

function decodeDeferredDocument(bytes: Uint8Array, limit: number) {
  if (bytes.byteLength > limit) throw new Error("deferred_document_byte_limit");
  const text = decoder.decode(bytes);
  let depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === "\\") { i++; continue; }
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === "{" || char === "[") {
      if (++depth > DEFERRED_PUBLICATION_LIMITS.jsonDepth) throw new Error("deferred_document_depth_limit");
    } else if (char === "}" || char === "]") depth--;
  }
  return { text, value: JSON.parse(text) as unknown };
}

export function parseDeferredDocument<T>(bytes: Uint8Array, limit: number, schema: z.ZodType<T>): T {
  const { text, value } = decodeDeferredDocument(bytes, limit);
  // Enforces deterministic lexical order and rejects duplicate members, including repeated keys with equal values.
  if (deferredCanonical(value) !== text) throw new Error("deferred_document_not_canonical");
  return schema.parse(value);
}

function assertMediaFreeGameplay(bundle: NativeGameBundle) {
  if (bundle.preview || bundle.debug || bundle.illustratedPresentation || bundle.world?.assets.length
    || bundle.world?.locations.some(location => location.mapImage !== null)) throw new Error("deferred_gameplay_projection_invalid");
}

function exactGameplay(bundle: NativeGameBundle, config: NativePlayerConfig, text: string): DeferredGameplay {
  const checked = { schemaId: "cyoa.deferred-gameplay", schemaVersion: 1, bundle, config } as const;
  // This comparison rejects defaults, duplicate keys and alternate JSON spellings against the validated native projection.
  if (deferredCanonical(checked) !== text) throw new Error("deferred_gameplay_not_exact");
  return checked;
}

export function parseDeferredGameplay(bytes: Uint8Array): DeferredGameplay {
  const envelope = parseDeferredDocument(bytes, DEFERRED_PUBLICATION_LIMITS.gameplayBytes, gameplayEnvelope);
  const bundle = validateNativeGameBundle(envelope.bundle);
  assertMediaFreeGameplay(bundle);
  return exactGameplay(bundle, assertNativePlayerConfig(envelope.config, bundle), decoder.decode(bytes));
}

export function prepareDeferredGameplay(bytes: Uint8Array) {
  const { text, value } = decodeDeferredDocument(bytes, DEFERRED_PUBLICATION_LIMITS.gameplayBytes);
  const envelope = gameplayEnvelope.parse(value);
  let gameplay: DeferredGameplay | undefined;
  const publication = openNativePublication(envelope.bundle, envelope.config, (bundle, config) => {
    assertMediaFreeGameplay(bundle);
    gameplay = exactGameplay(bundle, config, text);
  });
  if (!gameplay) throw new Error("deferred_gameplay_projection_invalid");
  return { gameplay, publication };
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function deferredGameplayIdentities(game: DeferredGameplay) {
  const gameplay = await sha256(encodeDeferredDocument({ profile: "cyoa.deferred-gameplay-v1", gameId: game.bundle.gameId,
    payload: nativeGameplayPayload(game.bundle) }));
  const config = await sha256(encodeDeferredDocument(game.config));
  const save: DeferredManifest["save"] = {
    profile: "cyoa.deferred-save-v1", compatibilityId: await sha256(encodeDeferredDocument({ profile: "cyoa.deferred-save-v1", gameplay, config })),
    legacy: "explicit-migration-required",
  };
  return { gameplay, config, save };
}

export async function deferredReleaseIdentity(value: Omit<DeferredManifest, "identities"> & { identities: Omit<DeferredManifest["identities"], "release"> }) {
  return sha256(encodeDeferredDocument(value));
}

export function deferredReleasePayload(manifest: DeferredManifest) {
  const { identities: { release: _release, ...identities }, ...rest } = manifest;
  return { ...rest, identities };
}

const saveEnvelope = z.object({
  schemaId: z.literal("cyoa.deferred-save"), schemaVersion: SchemaVersion, compatibilityId: digest, native: NativePlayerSaveSchema,
}).strict();

export function deferredSaveCodec(compatibilityId: string, configFingerprint: string) {
  return {
    wrap: (native: NativePlayerSave) => saveEnvelope.parse({
      schemaId: "cyoa.deferred-save", schemaVersion: 1, compatibilityId, native,
    }),
    unwrap: (value: unknown) => {
      const parsed = saveEnvelope.safeParse(value);
      if (!parsed.success || parsed.data.compatibilityId !== compatibilityId
        || parsed.data.native.playerConfigFingerprint !== configFingerprint) throw new Error("deferred_save_profile_incompatible");
      return parsed.data.native;
    },
  };
}

export async function openDeferredPlayer(gameplay: DeferredGameplay) {
  const checked = parseDeferredGameplay(encodeDeferredDocument(gameplay));
  const { save } = await deferredGameplayIdentities(checked);
  const native = openNativePublication(checked.bundle, checked.config);
  const codec = deferredSaveCodec(save.compatibilityId, checked.config.configFingerprint);
  return {
    namespace: `${save.profile}:${save.compatibilityId}`,
    start: native.start, view: native.view, choose: native.choose, rewind: native.rewind,
    preflightWorld: native.preflightWorld, actWorld: native.actWorld,
    save: (session: NativePlayerSession) => codec.wrap(native.save(session)),
    restore: (value: unknown) => native.restore(codec.unwrap(value)),
  };
}
