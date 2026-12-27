import { useEffect, useRef, useState } from "react";
import type { IllustratedScene as Scene } from "@story-to-cyoa/domain";
import type { IllustratedPresentation } from "@story-to-cyoa/runtime";
import { loadPassagePlan, type PassagePlanState } from "../../api/passage-plan.js";
import { assetPath, assetRequest, type AssetDetail } from "../../api/asset-library.js";
import { IllustratedScene } from "../player/IllustratedScene.js";
import { ArtworkPicker, artworkResolution } from "./ArtworkPicker.js";
import { SceneBatchWorkspace } from "./SceneBatchWorkspace.js";

type Review = { fingerprint: string; previous: Scene | null; scene: Scene };
export function IllustratedScenesWorkspace({ projectId }: { projectId: string }) {
  const [batch, setBatch] = useState(false);
  const [passages, setPassages] = useState<PassagePlanState["passages"]>([]), [selected, setSelected] = useState("");
  const [scene, setScene] = useState<Scene | null>(null), [review, setReview] = useState<Review | null>(null), [consent, setConsent] = useState(false);
  const [images, setImages] = useState<Record<string, AssetDetail["selected"] | null>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState("");
  const dirty = useRef(false);
  const sequence = useRef(0), operation = useRef<{ key: string; id: string } | null>(null);
  const call = <T,>(tool: string, input: unknown) => assetRequest<T>(`/api/long-form/projects/${encodeURIComponent(projectId)}/scenes/${tool}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  useEffect(() => { let active = true;
    void loadPassagePlan(projectId).then((state) => { if (active) { setPassages(state.passages); setSelected(state.passages[0]?.entityId ?? ""); } }).catch((e) => active && setError(String(e)));
    return () => { active = false; sequence.current++; };
  }, [projectId]);
  const load = async () => {
    const n = ++sequence.current;
    setImages(old => Object.fromEntries(Object.entries(old).filter(([, value]) => value !== null)));
    setReview(null); setConsent(false); setScene(null); setError(null); setBusy(true);
    try { const result = await call<{ scene: Scene; passageVersionId: string; stale: boolean }>("read_scene", { passageId: selected });
      if (n !== sequence.current) return;
      dirty.current = false;
      setScene({ ...result.scene, passageVersionId: result.passageVersionId });
      setNotice(result.stale ? "Passage changed. Review this scene against the current passage before applying." : "");
    } catch (e) { if (n === sequence.current) setError(String(e)); }
    finally { if (n === sequence.current) setBusy(false); }
  };
  useEffect(() => { if (selected) void load(); }, [projectId, selected]);
  useEffect(() => {
    const scenes = [scene, review?.previous].filter((value): value is Scene => Boolean(value));
    const refs = new Map(scenes.flatMap(value => [value.background, ...value.portraits.map(p => p.image)]
      .flatMap(ref => ref ? [[ref.versionId, ref] as const] : [])));
    const controller = new AbortController();
    void Promise.all([...refs.values()].filter(ref => images[ref.versionId] === undefined).map(async ref => {
      try {
        const detail = await assetRequest<AssetDetail>(`${assetPath(projectId)}/${ref.assetId}?versionId=${encodeURIComponent(ref.versionId)}`, { signal: controller.signal });
        return [ref.versionId, detail.selected] as const;
      } catch {
        return [ref.versionId, null] as const;
      }
    })).then(entries => { if (entries.length && !controller.signal.aborted) setImages(old => ({ ...old, ...Object.fromEntries(entries) })); });
    return () => controller.abort();
  }, [projectId, scene, review, images]);
  const edit = (value: Scene) => { dirty.current = true; setScene(value); setReview(null); setConsent(false); operation.current = null; setNotice(""); };
  const presentation: IllustratedPresentation = { schemaId: "cyoa.illustrated-presentation", schemaVersion: 1,
    assets: Object.values(images).filter((a): a is AssetDetail["selected"] => a !== null).map((a) => ({ id: a.id, dataUrl: a.image.url, ...a.content.metadata })),
    scenes: scene?.layout === "illustrated" ? [{ passageId: scene.passageId, background: scene.background?.versionId ?? null,
      portraits: scene.portraits.map((p) => ({ ...p, image: p.image.versionId })), dialogue: scene.dialogue }] : [],
  };
  const inspect = async () => { if (!scene) return; setBusy(true); setError(null); setReview(null); setConsent(false);
    try { setReview(await call<Review>("review_scene", { scene })); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const apply = async () => { if (!review || !consent || !scene) return; setBusy(true); setError(null);
    const key = JSON.stringify({ scene, fingerprint: review.fingerprint });
    if (operation.current?.key !== key) operation.current = { key, id: crypto.randomUUID() };
    try { await call("apply_scene", { scene, fingerprint: review.fingerprint, operationId: operation.current.id, approved: true }); await load(); setNotice("Scene applied. Existing builds are unchanged."); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <section className="artifact-pane scene-editor" aria-label="Illustrated scenes">
    <h2>Illustrated scenes</h2>
    <button type="button" aria-expanded={batch} onClick={() => setBatch(!batch)}>Scene defaults and batches</button>
    {batch && <SceneBatchWorkspace key={projectId} projectId={projectId} passages={passages} onApply={() => {
      if (!selected) return;
      if (dirty.current) { setReview(null); setConsent(false); setNotice("Unapplied individual edits retained. Review again against the latest scene."); }
      else void load();
    }} />}
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="scene-editor-top"><label>Passage<select disabled={busy} value={selected} onChange={(e) => setSelected(e.target.value)}>{passages.map((p) => <option key={p.entityId} value={p.entityId}>{p.content.title}</option>)}</select></label>
      <button title="Reload scene" disabled={busy || !selected} onClick={() => void load()}>Reload</button>

    </div>
    {!passages.length && <p>No passages.</p>}
    {scene && <div className="scene-editor-fields"><fieldset className="scene-editor-form" disabled={busy}>
      <legend>{passages.find((p) => p.entityId === selected)?.content.title}</legend>
      <label>Layout<select value={scene.layout} onChange={(e) => edit({ ...scene, layout: e.target.value as Scene["layout"], ...(e.target.value === "text" ? { background: null, portraits: [], dialogue: [] } : {}) })}><option value="text">Text</option><option value="illustrated">Illustrated</option></select></label>
      {scene.layout === "illustrated" && <>
        <ArtworkPicker projectId={projectId} label="Background / full-scene illustration" image={scene.background} resolved={scene.background ? artworkResolution(images, scene.background) : "loading"}
          onSelect={({ assetId, versionId }) => edit({ ...scene, background: { assetId, versionId } })}
          onClear={() => edit({ ...scene, background: null })} />
        <h3>Portraits</h3>
        {scene.portraits.map((p, i) => <div className="scene-editor-row" key={i}>
          <label>Character {i + 1}<input maxLength={100} value={p.character} onChange={(e) => edit({ ...scene, portraits: scene.portraits.map((v, j) => i === j ? { ...v, character: e.target.value } : v) })} /></label>
          <label>Expression {i + 1}<input maxLength={100} value={p.expression} onChange={(e) => edit({ ...scene, portraits: scene.portraits.map((v, j) => i === j ? { ...v, expression: e.target.value } : v) })} /></label>
          <button title={`Remove portrait ${i + 1}`} onClick={() => edit({ ...scene, portraits: scene.portraits.filter((_, j) => i !== j) })}>&times;</button>
          <label>Position {i + 1}<select value={p.position} onChange={(e) => edit({ ...scene, portraits: scene.portraits.map((v, j) => i === j ? { ...v, position: e.target.value as typeof p.position } : v) })}>{["left", "center", "right"].map((position) => <option key={position}>{position}</option>)}</select></label>
          <ArtworkPicker projectId={projectId} label={`Portrait image ${i + 1}`} image={p.image} resolved={artworkResolution(images, p.image)}
            onSelect={({ assetId, versionId }) => edit({ ...scene, portraits: scene.portraits.map((v, j) => i === j ? { ...v, image: { assetId, versionId } } : v) })} />
        </div>)}
        {scene.portraits.length < 3 && <ArtworkPicker projectId={projectId} label="Add portrait" onSelect={({ assetId, versionId }) => {
          const position = (["left", "center", "right"] as const).find(value => !scene.portraits.some(p => p.position === value))!;
          edit({ ...scene, portraits: [...scene.portraits, { character: "", expression: "", position, image: { assetId, versionId } }] });
        }} />}
        <h3>Dialogue</h3>
        {scene.dialogue.map((line, i) => <div className="scene-editor-row" key={i}>
          <label>Speaker {i + 1}<input maxLength={100} value={line.speaker} onChange={(e) => edit({ ...scene, dialogue: scene.dialogue.map((v, j) => i === j ? { ...v, speaker: e.target.value } : v) })} /></label>
          <button title={`Remove dialogue ${i + 1}`} onClick={() => edit({ ...scene, dialogue: scene.dialogue.filter((_, j) => i !== j) })}>&times;</button>
          <label className="scene-editor-wide">Dialogue {i + 1}<textarea maxLength={2000} value={line.text} onChange={(e) => edit({ ...scene, dialogue: scene.dialogue.map((v, j) => i === j ? { ...v, text: e.target.value } : v) })} /></label>
        </div>)}
        <button disabled={scene.dialogue.length >= 12} onClick={() => edit({ ...scene, dialogue: [...scene.dialogue, { speaker: "", text: "" }] })}>Add dialogue</button>
      </>}
      <button disabled={busy} onClick={() => void inspect()}>Review scene</button>
    </fieldset><div><IllustratedScene presentation={presentation} passageId={scene.passageId} />
      {scene.layout === "text" && <p>Text layout</p>}
      {review && <section className="scene-editor-review" aria-label="Scene review"><h3>Scene review</h3>
        <h4>Previous scene</h4>
        {review.previous ? <SceneSummary scene={review.previous} images={images} /> : <p>No scene assigned.</p>}
        <h4>Reviewed scene</h4><SceneSummary scene={review.scene} images={images} />
        <details><summary>Exact version bindings</summary><pre>{JSON.stringify({ previous: review.previous, reviewed: review.scene }, null, 2)}</pre></details>
        <label className="scene-check"><input type="checkbox" disabled={busy} checked={consent} onChange={(e) => setConsent(e.target.checked)} />I approve this exact scene and image selection.</label>
        <button disabled={busy || !consent} onClick={() => void apply()}>Apply scene</button>
      </section>}
    </div></div>}
  </section>;
}

function SceneSummary({ scene, images }: { scene: Scene; images: Record<string, AssetDetail["selected"] | null> }) {
  return <div><dl>
    <dt>Layout</dt><dd>{scene.layout}</dd>
    <dt>Background / full-scene illustration</dt><dd>{scene.background ? images[scene.background.versionId]?.content.metadata.title ?? scene.background.versionId : "None"}</dd>
    <dt>Portraits</dt><dd>{scene.portraits.length ? scene.portraits.map((p) => `${p.character}: ${p.expression} (${p.position})`).join("; ") : "None"}</dd>
  </dl>{scene.dialogue.map((line, i) => <p key={i}><strong>{line.speaker}: </strong>{line.text}</p>)}</div>;
}
