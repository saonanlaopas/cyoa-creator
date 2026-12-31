import type { NativePublicationInstallation } from "@story-to-cyoa/runtime";
import {
  DEFERRED_PUBLICATION_LIMITS as limits, DeferredIndexSchema, DeferredManifestSchema, DeferredShardSchema, deferredCanonical,
  deferredGameplayIdentities, deferredRecordKey, deferredReleaseIdentity, deferredReleasePayload, parseDeferredDocument,
  prepareDeferredGameplay, type DeferredFileDescriptor, type DeferredIndex, type DeferredManifest, type DeferredPresentationRecord,
} from "@story-to-cyoa/runtime/deferred-publication";

export type PublicationSource = (path: string, maximum: number, exact: number | undefined,
  signal: AbortSignal, onProgress?: () => void) => Promise<Uint8Array<ArrayBuffer>>;

const dataPath = /^(?:manifest\.json|gameplay\.json|presentation\/(?:index|shard-[0-9]{5})\.json|media\/[a-f0-9]{64}\.png)$/;
const fileCountLimit = limits.artworkObjects + limits.shardCount + 32;
const presentationIdleMs = 10_000;
const presentationReadMs = 60_000;

type SceneRecord = Extract<DeferredPresentationRecord, { kind: "scene" }>;
type VerifiedRelease = {
  manifest: DeferredManifest;
  publication: NativePublicationInstallation;
  dialogue: ReadonlyMap<string, SceneRecord["dialogue"]>;
};

function checkPath(path: string) {
  if (!dataPath.test(path)) throw new Error("Unexpected publication file path.");
}

async function boundedRead(stream: ReadableStream<Uint8Array>, capacity: number, exact: number | undefined,
  signal: AbortSignal, onProgress?: () => void) {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const bytes = new Uint8Array(exact ?? capacity);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.byteLength > bytes.length - offset) throw new Error("Publication file exceeds its declared size.");
      bytes.set(value, offset);
      offset += value.byteLength;
      if (value.byteLength) onProgress?.();
    }
    if (!offset || (exact !== undefined && exact !== offset)) throw new Error("Publication file has the wrong size.");
    return bytes.subarray(0, offset);
  } finally {
    cancel();
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export function hostedPublicationSource(root: URL): PublicationSource {
  if (!["http:", "https:"].includes(root.protocol) || root.origin !== location.origin || !root.pathname.endsWith("/"))
    throw new Error("Hosted playback requires its own publication directory.");
  return async (path, maximum, exact, signal, onProgress) => {
    checkPath(path);
    const response = await fetch(new URL(path, root), { signal, redirect: "error", mode: "same-origin", credentials: "omit", cache: "no-store" });
    const body = response.body;
    const length = response.headers.has("content-encoding") ? null : response.headers.get("content-length");
    if (!response.ok || !body || (length !== null && (!/^\d+$/.test(length) || Number(length) > (exact ?? maximum)))) {
      await body?.cancel();
      throw new Error("Publication file is missing or exceeds its declared size.");
    }
    onProgress?.();
    return boundedRead(body, maximum, exact, signal, onProgress);
  };
}

export function selectedPublicationSource(selection: FileList): PublicationSource {
  if (!selection.length || selection.length > fileCountLimit) throw new Error("Select one extracted publication folder within the file limit.");
  const files = new Map<string, File>();
  const root = selection[0]!.webkitRelativePath.split("/")[0];
  for (const file of selection) {
    const relative = file.webkitRelativePath;
    if (!root || !relative.startsWith(root + "/")) throw new Error("Select one extracted publication folder.");
    const path = relative.slice(root.length + 1);
    if (!dataPath.test(path)) continue;
    if (files.has(path)) throw new Error("A publication file was selected more than once.");
    files.set(path, file);
  }
  return async (path, maximum, exact, signal, onProgress) => {
    checkPath(path);
    signal.throwIfAborted();
    const file = files.get(path);
    if (!file) throw new Error("A required file is missing from the selected folder.");
    if (file.size < 1 || file.size > maximum || (exact !== undefined && file.size !== exact))
      throw new Error("A selected file has the wrong size.");
    return boundedRead(file.stream(), maximum, file.size, signal, onProgress);
  };
}

export async function verifiedFile(source: PublicationSource, entry: DeferredFileDescriptor, maximum: number,
  signal: AbortSignal, onProgress?: () => void) {
  if (entry.bytes > maximum) throw new Error("Publication file exceeds its byte budget.");
  const bytes = await source(entry.path, maximum, entry.bytes, signal, onProgress);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  signal.throwIfAborted();
  if (Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== entry.sha256)
    throw new Error("Publication file failed its integrity check.");
  return bytes;
}

export async function verifiedPresentationFile(source: PublicationSource, entry: DeferredFileDescriptor, maximum: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const attempt = new AbortController();
  const cancel = () => attempt.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const expire = () => attempt.abort(new DOMException("Artwork took too long to load.", "TimeoutError"));
  let idle: ReturnType<typeof setTimeout> | undefined;
  const onProgress = () => {
    clearTimeout(idle);
    idle = setTimeout(expire, presentationIdleMs);
  };
  const timer = setTimeout(expire, presentationReadMs);
  onProgress();
  try {
    return await verifiedFile(source, entry, maximum, attempt.signal, onProgress);
  } catch (error) {
    attempt.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(idle);
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function readPresentationShard(source: PublicationSource, entry: DeferredIndex["shards"][number], signal: AbortSignal) {
  const bytes = await verifiedPresentationFile(source, entry, limits.shardBytes, signal);
  const { records } = parseDeferredDocument(bytes, limits.shardBytes, DeferredShardSchema);
  let previous = "";
  for (const record of records) {
    const key = deferredRecordKey(record);
    if (previous >= key) throw new Error("Presentation shard contains repeated or unsorted records.");
    previous = key;
  }
  if (deferredRecordKey(records[0]!) !== entry.first || previous !== entry.last) throw new Error("Presentation shard has the wrong range.");
  return records;
}

async function readSceneDialogue(source: PublicationSource, index: DeferredIndex, signal: AbortSignal) {
  const dialogue = new Map<string, SceneRecord["dialogue"]>();
  let sceneCount = 0;
  try {
    // The format stores dialogue with the scene records. Verify each range that can contain
    // that narrative, retaining only the text. The validated index bounds aggregate shard bytes.
    for (const shard of index.shards) {
      if (shard.last < "scene:" || shard.first >= "scene;") continue;
      for (const record of await readPresentationShard(source, shard, signal)) {
        if (record.kind !== "scene") continue;
        if (++sceneCount > limits.scenes) throw new Error("Presentation exceeds its scene budget.");
        if (record.dialogue.length) dialogue.set(record.passageId, record.dialogue);
      }
    }
    signal.throwIfAborted();
    return dialogue;
  } catch (error) {
    signal.throwIfAborted();
    throw new Error("Authored scene dialogue could not be verified. Open an intact publication to continue.", { cause: error });
  }
}

export async function openDeferredRelease(source: PublicationSource, signal: AbortSignal,
  previous?: VerifiedRelease) {
  if (!globalThis.crypto?.subtle) throw new Error("Playback requires a browser with secure digest support.");
  const manifest = parseDeferredDocument(await source("manifest.json", limits.manifestBytes, undefined, signal), limits.manifestBytes, DeferredManifestSchema);
  if (await deferredReleaseIdentity(deferredReleasePayload(manifest)) !== manifest.identities.release
    || manifest.presentation.sha256 !== manifest.identities.presentation) throw new Error("Publication release failed its identity check.");
  if (previous && previous.manifest.identities.release !== manifest.identities.release)
    throw new Error("This is a different release. Select the current release to reconnect, or open the other release separately.");
  const index = parseDeferredDocument(await verifiedFile(source, manifest.presentation, limits.indexBytes, signal), limits.indexBytes, DeferredIndexSchema);
  let prior = "", bytes = 0;
  for (const [position, shard] of index.shards.entries()) {
    bytes += shard.bytes;
    if (shard.path !== `presentation/shard-${String(position).padStart(5, "0")}.json`
      || shard.bytes > limits.shardBytes || bytes > limits.presentationBytes || prior >= shard.first || shard.first > shard.last)
      throw new Error("Presentation index has an invalid range or exceeds its budget.");
    prior = shard.last;
  }
  const gameplayBytes = await verifiedFile(source, manifest.gameplay, limits.gameplayBytes, signal);
  // Reconnection proves the same release and gameplay bytes again. Its frozen player is already validated.
  if (previous) return { manifest, source, index, publication: previous.publication, dialogue: previous.dialogue };
  const started = performance.now();
  const { gameplay, publication } = prepareDeferredGameplay(gameplayBytes);
  const validationMs = performance.now() - started;
  const identities = await deferredGameplayIdentities(gameplay);
  if (manifest.build.gameId !== gameplay.bundle.gameId
    || identities.gameplay !== manifest.identities.gameplay || identities.config !== manifest.identities.config
    || deferredCanonical(identities.save) !== deferredCanonical(manifest.save)) throw new Error("Gameplay or save identity failed validation.");
  signal.throwIfAborted();
  dispatchEvent(new CustomEvent("cyoa-deferred-launch", { detail: { gameplayValidationMs: validationMs } }));
  const dialogue = await readSceneDialogue(source, index, signal);
  return { manifest, source, index, publication, dialogue };
}
