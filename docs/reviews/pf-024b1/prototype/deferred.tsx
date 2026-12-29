import { useEffect, useLayoutEffect, useRef, useState } from "react";

type Artwork = { digest: string; bytes: number; width: number; height: number; altText: string; credit: string; license: string };
type Scene = { background: string; portraits: Array<{ id: string; character: string; side: string }>; dialogue: string; next?: string };
type Catalog = { artwork: Record<string, Artwork>; scenes: Record<string, Scene>; carrier: "http" | "folder" | "directory"; decoder?: "bitmap" };
type Entry = ({ url: string } | { bitmap: ImageBitmap }) & { decoded: number; touched: number };
const catalog = JSON.parse(document.getElementById("artwork-catalog")!.textContent!) as Catalog;
let chooseDirectory: (files: Map<string, File>) => void;
const chosenDirectory = new Promise<Map<string, File>>(resolve => { chooseDirectory = resolve; });
const directoryInput = document.querySelector<HTMLInputElement>("#artwork-directory");
if (directoryInput) directoryInput.addEventListener("change", () => {
  const status = document.getElementById("artwork-directory-status")!;
  if (!directoryInput.files || directoryInput.files.length > 12000) {
    status.textContent = "This selection has too many files. Choose this release's media folder.";
    return;
  }
  const known = new Set(Object.values(catalog.artwork).map(asset => asset.digest));
  const files = new Map<string, File>();
  for (const file of directoryInput.files ?? []) {
    const match = /^media\/([0-9a-f]{64})\.png$/.exec(file.webkitRelativePath);
    if (match && known.has(match[1])) files.set(match[1], file);
  }
  if (files.size) {
    chooseDirectory(files);
    directoryInput.disabled = true;
    status.textContent = "Artwork folder selected.";
  } else status.textContent = "Choose this release's media folder.";
});
const cache = new Map<string, Entry>(), demand = new Map<string, number>(), pending = new Map<string, Task>();
const listeners = new Map<string, Set<() => void>>();
const issues = new Set<string>();
const stats = { attempted: 0, verified: 0, failed: 0, canceled: 0, evicted: 0, hits: 0, prefetches: 0, payloadBytes: 0,
  maximumActive: 0, maximumCached: 0, maximumDecodedEstimate: 0 };
Object.assign(window, { artworkProbe: stats });
let clock = 0, active = 0;
type Task = { id: string; soft: boolean; running: boolean; controller: AbortController };

const emit = (id: string) => listeners.get(id)?.forEach(update => update());
const digestHex = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
  .map(value => value.toString(16).padStart(2, "0")).join("");

async function httpBytes(meta: Artwork, signal: AbortSignal) {
  const response = await fetch(`./media/${meta.digest}.png`, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw Error("missing");
  return readBounded(response.body, meta.bytes, signal);
}

async function directoryBytes(meta: Artwork, signal: AbortSignal) {
  // The Native Player remains interactive before the user grants access.
  const files = await new Promise<Map<string, File>>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void chosenDirectory.then(value => {
      signal.removeEventListener("abort", abort);
      if (!signal.aborted) resolve(value);
    });
  });
  const file = files.get(meta.digest);
  if (!file || file.size !== meta.bytes) throw Error("missing or wrong size");
  return readBounded(file.stream(), meta.bytes, signal);
}

async function readBounded(stream: ReadableStream<Uint8Array>, expected: number, signal: AbortSignal) {
  const reader = stream.getReader(), bytes = new Uint8Array(expected);
  let offset = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) throw Error("size");
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== bytes.length) throw Error("size");
    return bytes;
  } finally { await reader.cancel().catch(() => {}); }
}

function folderBytes(meta: Artwork, signal: AbortSignal) {
  return new Promise<Uint8Array>((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.sandbox.add("allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.src = `./media/${meta.digest}.html`;
    const finish = (error?: unknown, bytes?: Uint8Array) => {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      signal.removeEventListener("abort", abort);
      frame.remove();
      if (error) reject(error);
      else resolve(bytes!);
    };
    const abort = () => finish(signal.reason ?? Error("aborted"));
    const receive = (message: MessageEvent) => {
      if (message.source !== frame.contentWindow || message.origin !== "null") return;
      if (typeof message.data !== "string" || message.data.length !== 4 * Math.ceil(meta.bytes / 3)) return finish(Error("size"));
      try {
        const decoded = atob(message.data);
        if (decoded.length !== meta.bytes) throw Error("size");
        finish(undefined, Uint8Array.from(decoded, character => character.charCodeAt(0)));
      } catch (error) { finish(error); }
    };
    const timeout = setTimeout(() => finish(Error("missing or blocked")), 1000);
    signal.addEventListener("abort", abort, { once: true });
    window.addEventListener("message", receive);
    document.body.append(frame);
  });
}

function evict() {
  let decoded = [...cache.values()].reduce((sum, value) => sum + value.decoded, 0);
  while (cache.size > 8 || decoded > 20 * 1024 * 1024) {
    const oldest = [...cache].filter(([id]) => !demand.has(id)).sort((a, b) => a[1].touched - b[1].touched)[0];
    if (!oldest) break;
    cache.delete(oldest[0]);
    if ("bitmap" in oldest[1]) oldest[1].bitmap.close();
    else URL.revokeObjectURL(oldest[1].url);
    decoded -= oldest[1].decoded;
    stats.evicted++;
    emit(oldest[0]);
  }
  stats.maximumCached = Math.max(stats.maximumCached, cache.size);
  stats.maximumDecodedEstimate = Math.max(stats.maximumDecodedEstimate, decoded);
}

function schedule() {
  for (const task of [...pending.values()].sort((left, right) => Number(left.soft) - Number(right.soft))) {
    if (active >= 2) break;
    if (task.running) continue;
    task.running = true;
    active++;
    stats.maximumActive = Math.max(stats.maximumActive, active);
    const meta = catalog.artwork[task.id];
    stats.attempted++;
    void (async () => {
      try {
        const signal = task.controller.signal;
        const read = catalog.carrier === "http" ? httpBytes : catalog.carrier === "folder" ? folderBytes : directoryBytes;
        const bytes = await read(meta, signal);
        stats.payloadBytes += bytes.length;
        if (await digestHex(bytes) !== meta.digest) throw Error("digest");
        const png = new DataView(bytes.buffer);
        if (png.getUint32(0) !== 0x89504e47 || png.getUint32(16) !== meta.width || png.getUint32(20) !== meta.height) throw Error("dimensions");
        if (signal.aborted) throw signal.reason;
        const body = new Blob([bytes], { type: "image/png" });
        const accounting = { decoded: 4 * meta.width * meta.height, touched: ++clock };
        if (catalog.decoder === "bitmap") {
          const bitmap = await createImageBitmap(body);
          if (signal.aborted || bitmap.width !== meta.width || bitmap.height !== meta.height) {
            bitmap.close();
            throw Error("abandoned or changed dimensions");
          }
          cache.set(task.id, { bitmap, ...accounting });
        } else cache.set(task.id, { url: URL.createObjectURL(body), ...accounting });
        stats.verified++;
        evict();
      } catch {
        if (task.controller.signal.aborted) stats.canceled++;
        else { issues.add(task.id); stats.failed++; }
      } finally {
        active--;
        pending.delete(task.id);
        emit(task.id);
        if (task.controller.signal.aborted && demand.has(task.id)) request(task.id, false);
        schedule();
      }
    })();
  }
}

function request(id: string, soft: boolean) {
  if (!catalog.artwork[id] || issues.has(id)) return;
  const entry = cache.get(id);
  if (entry) { entry.touched = ++clock; if (!soft) stats.hits++; return; }
  const task = pending.get(id);
  if (task) { if (!soft) task.soft = false; return; }
  if (soft) stats.prefetches++;
  pending.set(id, { id, soft, running: false, controller: new AbortController() });
  schedule();
}

function PaintedBitmap({ bitmap, alt, assetId }: { bitmap: ImageBitmap; alt: string; assetId: string }) {
  const surface = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = surface.current!;
    const context = canvas.getContext("2d")!;
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    context.drawImage(bitmap, 0, 0);
    canvas.dataset.ready = "yes";
    return () => {
      delete canvas.dataset.ready;
      canvas.width = 1;
      canvas.height = 1;
    };
  }, [bitmap]);
  return <canvas ref={surface} data-asset={assetId} role="img" aria-label={alt}
    style={{ width: "100%", height: "100%", objectFit: "contain", objectPosition: "bottom" }} />;
}

export function DeferredImage({ assetId, alt, onError }: { assetId: string; alt: string; onError?: () => void }) {
  const [, redraw] = useState(0);
  useEffect(() => {
    const update = () => redraw(old => old + 1);
    demand.set(assetId, (demand.get(assetId) ?? 0) + 1);
    if (!listeners.has(assetId)) listeners.set(assetId, new Set());
    listeners.get(assetId)!.add(update);
    request(assetId, false);
    update();
    return () => {
      listeners.get(assetId)?.delete(update);
      if ((demand.get(assetId) ?? 0) > 1) demand.set(assetId, demand.get(assetId)! - 1);
      else {
        demand.delete(assetId);
        const task = pending.get(assetId);
        if (task && !task.soft) {
          if (task.running) task.controller.abort();
          else pending.delete(assetId);
        }
      }
      evict();
    };
  }, [assetId]);
  const entry = cache.get(assetId);
  if (issues.has(assetId)) return <p role="status" data-failed={assetId}>Artwork unavailable: {alt}</p>;
  if (entry && "bitmap" in entry) return <PaintedBitmap bitmap={entry.bitmap} alt={alt} assetId={assetId} />;
  return entry ? <img data-asset={assetId} src={entry.url} alt={alt} onError={() => {
    issues.add(assetId);
    emit(assetId);
    onError?.();
  }} /> : <p className="scene-art-fallback" aria-live="off">Loading {alt}</p>;
}

export function DeferredScene({ passageId }: { passageId: string }) {
  const scene = catalog.scenes[passageId];
  useEffect(() => {
    if (!scene?.next) return;
    const id = scene.next;
    const timer = setTimeout(() => request(id, true), 250);
    return () => {
      clearTimeout(timer);
      if (demand.has(id)) return;
      const task = pending.get(id);
      if (task?.soft) {
        if (task.running) task.controller.abort();
        else pending.delete(id);
      }
    };
  }, [scene]);
  if (!scene) return null;
  const credits = [scene.background, ...scene.portraits.map(portrait => portrait.id)].map(id => catalog.artwork[id]);
  return <section className="illustrated-scene" aria-label="Illustrated scene">
    <div className="scene-stage">
      <figure className="scene-background"><DeferredImage assetId={scene.background} alt={credits[0].altText} /></figure>
      <div className="scene-portraits">{scene.portraits.map(portrait =>
        <div className={`scene-portrait scene-portrait-${portrait.side}`} key={portrait.side}>
          <figure className="scene-character"><DeferredImage assetId={portrait.id} alt={catalog.artwork[portrait.id].altText} />
            <figcaption>{portrait.character} · attentive</figcaption></figure>
        </div>)}</div>
    </div>
    <div aria-label="Dialogue" className="scene-dialogue"><p><strong>Guide</strong><span>{scene.dialogue}</span></p></div>
    <details className="scene-credits"><summary>Artwork credits</summary>
      {credits.map((credit, index) => <p key={index}>{credit.credit} ({credit.license})</p>)}
    </details>
  </section>;
}
