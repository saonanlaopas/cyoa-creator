import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type Approval, type ArtworkLibrary, type LatestArtworkTask, rendererBudgets, releaseSurface } from "./artwork.js";
import "./deferred-player.css";

type Layer = {
  pin: string;
  position: "background" | "left" | "center" | "right" | "map";
  caption?: string;
  approval?: Approval;
  canvas?: HTMLCanvasElement;
  failed?: boolean;
};
type Result = { layers: Layer[]; dialogue?: { speaker: string; text: string }[]; failed?: boolean; settled: boolean };
type Props = {
  library: ArtworkLibrary;
  queue: LatestArtworkTask;
  kind: "scene" | "map";
  id: string;
  nextPassage?: string;
  mapSurface?: HTMLElement | null;
};

function mayPrefetch() {
  const device = navigator as Navigator & {
    deviceMemory?: number;
    connection?: EventTarget & { saveData?: boolean; effectiveType?: string };
  };
  return !document.hidden && !device.connection?.saveData && !["slow-2g", "2g", "3g"].includes(device.connection?.effectiveType ?? "")
    && (device.deviceMemory ?? 4) > 2;
}

export function DeferredArtwork(props: Props) {
  const { library, queue, kind, id, nextPassage } = props;
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);
  const region = useRef<HTMLElement>(null);
  const retry = () => {
    const focusTarget = kind === "scene" ? region.current : props.mapSurface?.closest(".player-map")?.querySelector("select");
    focusTarget?.focus();
    setAttempt(old => old + 1);
  };
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const surfaces = new Set<HTMLCanvasElement>();
    let timer: number | undefined;
    let prefetch: AbortController | undefined;
    const reconsider = () => {
      if (!mayPrefetch()) {
        clearTimeout(timer);
        prefetch?.abort();
      }
    };
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
    document.addEventListener("visibilitychange", reconsider);
    connection?.addEventListener("change", reconsider);
    setResult(null);
    void queue.run(signal, async () => {
      const scene = kind === "scene" ? await library.record("scene", id, signal) : undefined;
      const map = kind === "map" ? await library.record("map", id, signal) : undefined;
      if (scene && (new Set(scene.portraits.map(portrait => portrait.position)).size !== scene.portraits.length
        || new Set(scene.portraits.map(portrait => portrait.character)).size !== scene.portraits.length))
        throw new Error("Presentation scene contains repeated portrait positions or characters.");
      let layers: Layer[] = [];
      if (map) layers.push({ pin: map.image, position: "map" });
      if (scene?.background) layers.push({ pin: scene.background, position: "background" });
      for (const portrait of scene?.portraits ?? []) layers.push({
        pin: portrait.image, position: portrait.position, caption: `${portrait.character} · ${portrait.expression}`,
      });
      if (layers.length > rendererBudgets.visibleSurfaces) throw new Error("Presentation exceeds the visible surface budget.");
      const publish = (settled = false) => {
        signal.throwIfAborted();
        setResult({ layers, dialogue: scene?.dialogue, settled });
      };
      const refreshed = new Set<string>();
      const failedDigests = new Set<string>();
      publish();
      for (const [index, layer] of layers.entries()) {
        let approval: Approval | undefined;
        const update = (next: Layer) => {
          layers = layers.map((other, at) => at === index ? next : other);
          publish();
        };
        try {
          approval = await library.approval(layer.pin, signal);
          update({ ...layer, approval });
          if (failedDigests.has(approval.digest)) throw new Error("A shared artwork object already failed this view.");
          const canvas = await library.draw(approval, signal, attempt > 0 && !refreshed.has(approval.digest));
          if (signal.aborted) { releaseSurface(canvas); signal.throwIfAborted(); }
          refreshed.add(approval.digest);
          surfaces.add(canvas);
          update({ ...layer, approval, canvas });
        } catch {
          signal.throwIfAborted();
          if (approval) failedDigests.add(approval.digest);
          update({ ...layer, approval, failed: true });
        }
      }
      publish(true);
      if (nextPassage && mayPrefetch() && !layers.some(layer => layer.failed)) {
        timer = window.setTimeout(() => {
          if (!mayPrefetch() || signal.aborted) return;
          prefetch = new AbortController();
          const { signal: background } = prefetch;
          void queue.run(background, () => library.prefetchBackground(nextPassage, background)).catch(() => undefined);
        }, 250);
      }
    }).catch(error => {
      if (!signal.aborted && (!(error instanceof DOMException) || error.name !== "AbortError")) setResult({ layers: [], failed: true, settled: true });
    });
    return () => {
      controller.abort();
      prefetch?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", reconsider);
      connection?.removeEventListener("change", reconsider);
      for (const canvas of surfaces) releaseSurface(canvas);
    };
  }, [library, queue, kind, id, nextPassage, attempt]);

  const hasFailure = result?.settled && (result.failed || result.layers.some(layer => layer.failed));
  const artworkStatus = hasFailure ? <div className="deferred-artwork-status">
    <span role="status">Some {kind === "map" ? "map" : "scene"} artwork is unavailable.</span>
    <button type="button" onClick={retry}>Retry {kind} artwork</button>
  </div> : null;
  if (kind === "map") {
    if (!result?.layers.length && !hasFailure) return null;
    return <section ref={region} tabIndex={-1} className="deferred-map-art" aria-label="Map artwork">
      {props.mapSurface && createPortal(result?.layers.filter(layer => layer.canvas).map(layer => <Surface key={layer.position} layer={layer} />), props.mapSurface)}
      {hasFailure && result?.layers.filter(layer => layer.failed).map(layer => <Surface key={layer.position} layer={layer} />)}
      {artworkStatus}
      {result && <Credits layers={result.layers} />}
    </section>;
  }
  if (result && !result.failed && !result.layers.length && !result.dialogue?.length) return null;
  const background = result?.layers.find(layer => layer.position === "background");
  return <section ref={region} tabIndex={-1} className="illustrated-scene deferred-scene" aria-label="Illustrated scene" aria-busy={!result?.settled}>
    {(!result || result.layers.length > 0 || result.failed) && <div className="scene-stage">
      {!result && <p className="deferred-loading" role="status">Checking scene artwork…</p>}
      {background && <figure className="scene-background"><Surface layer={background} /></figure>}
      <div className="scene-portraits">{result?.layers.filter(layer => layer.position !== "background").map(layer =>
        <div key={layer.position} className={`scene-portrait scene-portrait-${layer.position}`}>
          <figure className="scene-character"><Surface layer={layer} /><figcaption>{layer.caption}</figcaption></figure>
        </div>)}</div>
    </div>}
    {artworkStatus}
    {!!result?.dialogue?.length && <div className="scene-dialogue" aria-label="Dialogue">
      {result.dialogue.map((line, index) => <p key={index}><strong>{line.speaker}</strong><span>{line.text}</span></p>)}
    </div>}
    {result && <Credits layers={result.layers} />}
  </section>;
}

function Surface({ layer }: { layer: Layer }) {
  const alt = layer.approval?.altText ?? layer.caption ?? (layer.position === "map" ? "Map artwork" : "Scene artwork");
  const canvas = layer.canvas;
  const mount = useCallback((node: HTMLSpanElement | null) => {
    if (!node || !canvas) return;
    node.append(canvas);
    return () => { canvas.remove(); };
  }, [canvas]);
  if (!canvas) return layer.position !== "map" || layer.failed
    ? <span className="deferred-fallback">{alt}</span> : null;
  return <span className="deferred-surface" role="img" aria-label={alt} ref={mount} />;
}

function Credits({ layers }: { layers: Layer[] }) {
  const approvals = [...new Map(layers.flatMap(({ approval }) => approval && (approval.credit || approval.license) ? [[approval.versionId, approval] as const] : [])).values()];
  return approvals.length > 0 && <details className="scene-credits"><summary>Artwork credits</summary>
    {approvals.map(approval => <p key={approval.versionId}>{approval.credit}{approval.license ? ` (${approval.license})` : ""}</p>)}
  </details>;
}
