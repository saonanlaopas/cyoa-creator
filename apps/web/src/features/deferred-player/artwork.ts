import {
  DEFERRED_PUBLICATION_LIMITS as limits, DeferredShardSchema, deferredRecordKey, parseDeferredDocument,
  type DeferredIndex, type DeferredMedia, type DeferredPresentationRecord,
} from "@story-to-cyoa/runtime/deferred-publication";
import { verifiedFile, type PublicationSource } from "./source.js";

export const rendererBudgets = Object.freeze({
  encodedBytes: 16 * 1024 * 1024, encodedObjects: 8, metadataBytes: 8 * 1024 * 1024, metadataShards: 8,
  surfacePixels: 1_000_000, visibleSurfaces: 4, activeReaders: 1,
});
type Kind = DeferredPresentationRecord["kind"];
type RecordOf<K extends Kind> = Extract<DeferredPresentationRecord, { kind: K }>;
export type Approval = RecordOf<"artwork">;
type Shard = Map<string, DeferredPresentationRecord>;

class BoundedCache<T> {
  private entries = new Map<string, { value: T; bytes: number }>();
  private bytes = 0;
  constructor(private readonly maximumBytes: number, private readonly maximumCount: number, private readonly name: string) {}

  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }
  set(key: string, value: T, bytes: number) {
    this.delete(key);
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    let evicted = 0;
    while (this.bytes > this.maximumBytes || this.entries.size > this.maximumCount) {
      this.delete(this.entries.keys().next().value!);
      evicted++;
    }
    dispatchEvent(new CustomEvent("cyoa-deferred-cache", { detail: { cache: this.name, retainedBytes: this.bytes, entries: this.entries.size, evicted } }));

  }
  delete(key: string) {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }
}

type Job = { start: () => Promise<void>; cancel: () => void };

// Held across reconnects. An unabortable digest/decode must settle before another read starts.
export class LatestArtworkTask {
  private active = false;
  private waiting?: Job;
  run(signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => {
        if (this.waiting !== job) return;
        this.waiting = undefined;
        job.cancel();
      };
      const job = {
        start: async () => {
          signal.removeEventListener("abort", abort);
          try { signal.throwIfAborted(); await work(); resolve(); }
          catch (error) { reject(error); }
        },
        cancel: () => {
          signal.removeEventListener("abort", abort);
          reject(new DOMException("Artwork request superseded", "AbortError"));
        },
      };
      this.waiting?.cancel();
      signal.addEventListener("abort", abort, { once: true });
      this.waiting = job;
      void this.advance();
    });
  }
  private async advance() {
    if (this.active) return;
    this.active = true;
    try {
      while (this.waiting) {
        const job = this.waiting;
        this.waiting = undefined;
        await job.start();
      }
    } finally { this.active = false; }
  }
}

export class ArtworkLibrary {
  private readonly metadata = new BoundedCache<Shard>(rendererBudgets.metadataBytes, rendererBudgets.metadataShards, "metadata");
  private readonly encoded = new BoundedCache<Uint8Array<ArrayBuffer>>(rendererBudgets.encodedBytes, rendererBudgets.encodedObjects, "encoded");
  constructor(private readonly source: PublicationSource, private readonly index: DeferredIndex) {}

  async record<K extends Kind>(kind: K, id: string, signal: AbortSignal): Promise<RecordOf<K> | undefined> {
    signal.throwIfAborted();
    const key = `${kind}:${id}`;
    const shards = this.index.shards;
    let first = 0, last = shards.length - 1;
    while (first <= last) {
      const middle = (first + last) >> 1, entry = shards[middle]!;
      if (entry.first > key) { last = middle - 1; continue; }
      if (entry.last < key) { first = middle + 1; continue; }
      let shard = this.metadata.get(entry.path);
      if (!shard) {
        const { records } = parseDeferredDocument(await verifiedFile(this.source, entry, limits.shardBytes, signal), limits.shardBytes, DeferredShardSchema);
        shard = new Map();
        let previous = "";
        for (const record of records) {
          const actual = deferredRecordKey(record);
          if (previous >= actual) throw new Error("Presentation shard contains repeated or unsorted records.");
          previous = actual;
          shard.set(actual, record);
        }
        if (deferredRecordKey(records[0]!) !== entry.first || previous !== entry.last) throw new Error("Presentation shard has the wrong range.");
        this.metadata.set(entry.path, shard, entry.bytes);
      }
      return shard.get(key) as RecordOf<K> | undefined;
    }
  }

  async approval(versionId: string, signal: AbortSignal) {
    const approval = await this.record("artwork", versionId, signal);
    if (!approval) throw new Error("The exact artwork approval is missing.");
    return approval;
  }

  private async bytes(approval: Approval, signal: AbortSignal, refresh: boolean) {
    const object = await this.record("object", approval.digest, signal);
    if (!object || object.width * object.height > limits.imagePixels) throw new Error("Artwork metadata is missing or exceeds the pixel budget.");
    const path = `media/${object.digest}.png`;
    if (refresh) this.encoded.delete(path);
    let bytes = this.encoded.get(path);
    if (!bytes) {
      bytes = await verifiedFile(this.source, { path, sha256: object.digest, bytes: object.bytes }, limits.imageBytes, signal);
      checkPng(bytes, object);
      this.encoded.set(path, bytes, bytes.byteLength);
    }
    return { bytes, object };
  }

  async draw(approval: Approval, signal: AbortSignal, refresh: boolean) {
    const { bytes, object } = await this.bytes(approval, signal, refresh);
    signal.throwIfAborted();
    if (!globalThis.createImageBitmap) throw new Error("This browser cannot display deferred artwork.");
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    try {
      signal.throwIfAborted();
      if (bitmap.width !== object.width || bitmap.height !== object.height) throw new Error("Decoded artwork has the wrong dimensions.");
      const scale = Math.min(1, Math.sqrt(rendererBudgets.surfacePixels / (object.width * object.height)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
      canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
      try {
        const context = canvas.getContext("2d");
        if (!context) throw new Error("This browser cannot draw deferred artwork.");
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        return canvas;
      } catch (error) {
        releaseSurface(canvas);
        throw error;
      }
    } finally { bitmap.close(); }
  }

  async prefetchBackground(passageId: string, signal: AbortSignal) {
    const scene = await this.record("scene", passageId, signal);
    if (scene?.background) await this.bytes(await this.approval(scene.background, signal), signal, false);
  }
}

export function releaseSurface(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

function checkPng(bytes: Uint8Array, object: DeferredMedia) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
    || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452
    || view.getUint32(16) !== object.width || view.getUint32(20) !== object.height
    || view.getUint32(24) !== 0x08060000 || bytes[28] !== 0) throw new Error("Artwork PNG has invalid dimensions or encoding.");
  // Creator canonical display images use RGBA8 and only these chunks. Exclude metadata and animation before decoding.
  let offset = 33;
  let hasPixels = false;
  while (offset <= bytes.length - 12) {
    const size = view.getUint32(offset), kind = view.getUint32(offset + 4);
    offset += 12 + size;
    if (offset > bytes.length) break;
    if (kind === 0x49454e44 && size === 0 && hasPixels && offset === bytes.length) return;
    if (kind !== 0x49444154) break;
    hasPixels ||= size > 0;
  }
  throw new Error("Artwork PNG is incomplete or contains unexpected chunks.");
}
