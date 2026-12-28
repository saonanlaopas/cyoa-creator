import { testDraftingContext } from "./helpers/authoring-context.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { emptyWorld, type IllustratedScene, type ImageAssetMetadata, type SceneDefaultSlot, type SceneBatchSelection } from "@story-to-cyoa/domain";
import { readFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtworkStoragePilot, artworkBinaryStore, imageSha256, rebuildArtworkIndex, ArtifactRepository, ChangeSetRepository, ImageAssetRepository, PassageDraftAcceptanceRepository, PassageDraftRepository, PassagePlanRepository, PortableProjectRepository, ProjectRepository, WorkflowRepository, openDatabase, type StoryDatabase } from "@story-to-cyoa/persistence";
import { createNativePlayerSave, createNativePlayerSession, loadNativePlayerSave, nativeBundleFingerprint, validateNativeGameBundle } from "@story-to-cyoa/runtime";
import { LongFormProjectService } from "../src/services/long-form-project-service.js";
import { ConversationalEditService } from "../src/services/conversational-edit-service.js";
import { ConnectedEditService } from "../src/services/connected-edit-service.js";
import { ConnectedGameService } from "../src/services/connected-game-service.js";
import { AssetLibraryService } from "../src/services/asset-library-service.js";
import { PassagePlanService } from "../src/services/passage-plan-service.js";
import { PassageDraftService } from "../src/services/passage-draft-service.js";
import { NativeCompilationService } from "../src/services/native-compilation-service.js";
import { SimulationService } from "../src/services/simulation-service.js";
import { PublicationExportService } from "../src/services/publication-export-service.js";
import { validatePortableAuthoringProject } from "../src/services/portable-project-validator.js";
import { prepareStudioHistoryDuplicate } from "../src/services/studio-history-duplication.js";
import { acceptGameDrafts, approveGamePlan, completeConnectedTextGame, submitGameDraft } from "../../../e2e/helpers/connected-text-game.js";
import { fixtureImage, imageMetadata } from "../../../e2e/helpers/image-assets.js";
import { authoredWorld } from "../../../e2e/helpers/world.js";
import { unzipSync } from "fflate";
import sharp from "sharp";
import { buildApp } from "../src/app.js";
import { RecoveryService } from "../src/services/recovery-service.js";
import { applyPreviewWorld } from "../../../e2e/helpers/partial-preview.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
function fixture(db: StoryDatabase = openDatabase(), projectId = randomUUID()) {
  const projects = new ProjectRepository(db), artifacts = new ArtifactRepository(db), workflow = new WorkflowRepository(db), drafts = new PassageDraftRepository(db);
  const passages = new PassagePlanRepository(db, (mutation) => drafts.handlePassagePlanMutationInTransaction(mutation)), acceptance = new PassageDraftAcceptanceRepository(db, drafts);
  const longForm = new LongFormProjectService(projects, artifacts, workflow, new ChangeSetRepository(db), passages, drafts);
  const plans = new PassagePlanService(projects, artifacts, workflow, passages), prose = new PassageDraftService(db, projects, workflow, passages, drafts, acceptance);
  const compilation = new NativeCompilationService(projects, artifacts, workflow, passages, drafts), assets = new AssetLibraryService(db);
  const generate = vi.fn(async () => { throw new Error("Provider calls forbidden"); });
  const edits = new ConversationalEditService(db, longForm, [{ id: "offline-edit", generate }]);
  const service = new ConnectedEditService(db, edits, [projectId], longForm, true, new ConnectedGameService(db, edits, plans, prose, new SimulationService(projects, artifacts, workflow, passages, drafts), compilation, testDraftingContext(db)), assets);
  const call = async (tool: string, input: Record<string, unknown>) => await service.call(tool as any, input) as any;
  cleanups.push(() => { edits.shutdown(); if (db.isOpen) db.close(); });
  const publication = new PublicationExportService(new PortableProjectRepository(db), compilation);
  return { db, projectId, projects, artifacts, passages, compilation, assets, call, service, publication, generate };
}
async function completed(f = fixture()) {
  await f.call("create_project", { projectId: f.projectId, operationId: randomUUID(), name: "V2 illustrated harbor", approved: true });
  const proof = await completeConnectedTextGame(f.call, f.projectId);
  const candidate = await f.assets.upload({ projectId: f.projectId, operationId: randomUUID(), approved: true, metadata: imageMetadata }, fixtureImage(), "harbor.png", "image/png");
  const review = f.assets.review(f.projectId, candidate.assetId, candidate.versionId);
  const approved = await f.call("approve_asset", { projectId: f.projectId, operationId: randomUUID(), approved: true, assetId: candidate.assetId, versionId: candidate.versionId, fingerprint: review.fingerprint });
  return { ...f, proof, candidate, approved };
}

it("PF-010B reviews and applies explicit scene batches atomically, retaining archived defaults and replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cyoa-scene-defaults-")), path = join(dir, "offline.sqlite");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const f = await completed(fixture(openDatabase(path))), { projectId, call } = f;
  const home = "home", characterId = "character-protagonist", expressionKey = "concerned";
  const bgSlot = { kind: "background", locationId: home } as const, portraitSlot = { kind: "portrait", characterId, expressionKey } as const;
  const defaults = () => call("read_scene_defaults", { projectId });
  const world = await authoredWorld(call, projectId);
  await applyPreviewWorld(call, projectId, world);
  expect(await defaults()).toMatchObject({ entries: [], versionId: null });
  const image = async (designation: ImageAssetMetadata["designation"], title: string) => {
    const candidate = await f.assets.upload({ projectId, operationId: randomUUID(), approved: true, metadata: { ...imageMetadata, designation, title } }, fixtureImage(), "harbor.png", "image/png");
    const review = await call("review_asset", { projectId, assetId: candidate.assetId, versionId: candidate.versionId });
    const version = await call("approve_asset", { projectId, assetId: candidate.assetId, versionId: candidate.versionId, fingerprint: review.fingerprint, operationId: randomUUID(), approved: true });
    return { assetId: version.assetId, versionId: version.versionId };
  };
  const background = await image({ role: "background", locationId: home }, "Harbor home");
  const portrait = await image({ role: "portrait", characterId, expressionKey }, "Keeper concerned");
  const revise = await call("revise_asset", { projectId, operationId: randomUUID(), approved: true, assetId: portrait.assetId, expectedVersionId: portrait.versionId,
    metadata: { ...imageMetadata, title: "Pending replacement", designation: { role: "portrait", characterId, expressionKey } } });
  const reviewDefault = (slot: SceneDefaultSlot, image: IllustratedScene["background"]) => call("review_scene_default", { projectId, change: { slot, image } });
  const setDefault = async (slot: SceneDefaultSlot, image: IllustratedScene["background"]) => {
    const r = await reviewDefault(slot, image);
    const input = { projectId, change: r.change, fingerprint: r.fingerprint, approved: true, operationId: randomUUID() };
    return { input, result: await call("apply_scene_default", input) };
  };
  await expect(reviewDefault(bgSlot, portrait)).rejects.toThrow("scene_default_asset_binding_mismatch");
  await expect(reviewDefault(portraitSlot, { assetId: portrait.assetId, versionId: revise.versionId })).rejects.toThrow("scene_default_approved_asset_required");
  const a = "passage-shared-opening", b = "passage-shared-route-pivot";
  const priorScene = scene(f);
  priorScene.portraits[0]!.character = "Harbor guide";
  const previous = await applied(f, priorScene);
  const before = () => f.db.prepare("SELECT (SELECT COUNT(*) FROM artifact_versions) artifacts,(SELECT COUNT(*) FROM messages) messages,(SELECT COUNT(*) FROM passage_draft_versions) drafts").get();
  const selection: SceneBatchSelection = [
    { passageId: a, background: { locationId: home }, portraits: [{ position: "right", characterId, expressionKey }] },
    { passageId: b, background: { locationId: home }, portraits: [] },
  ];
  const inspect = (selectionValue = selection) => call("review_scene_batch", { projectId, selection: selectionValue });
  const missing = await inspect();
  expect(missing.ready).toBe(false);
  expect(missing.passages[0].unresolved[0]).toContain("No default configured");
  const defaultReceipt = await setDefault(bgSlot, background);
  await setDefault(portraitSlot, portrait);
  const ambiguous = await inspect([{ ...selection[0]!, portraits: [...selection[0]!.portraits, { ...selection[0]!.portraits[0]!, position: "center" }] }]);
  expect(ambiguous.ready).toBe(false);
  expect(ambiguous.passages[0].unresolved.join()).toMatch(/Ambiguous portrait selection/);
  expect((await inspect()).passages[0]).toMatchObject({ before: { background: scene(f).background }, after: { background: scene(f).background } });
  const final: SceneBatchSelection = [{ ...selection[0]!, background: { locationId: home, replace: true } }, selection[1]!];
  const r = await inspect(final);
  expect(r).toMatchObject({ ready: true, passages: [
    { before: { background: scene(f).background, dialogueLineCount: 1 }, after: { background, dialogueLineCount: 1, portraits: expect.arrayContaining([expect.objectContaining({ image: portrait, position: "right" })]) } },
    { before: null, after: { background }, changed: true },
  ] });
  const send = (fingerprint: string) => ({ projectId, selection: final, fingerprint, operationId: randomUUID(), approved: true });
  const changedDefault = await image({ role: "background", locationId: home, stateKey: "night" }, "Different default");
  await setDefault(bgSlot, changedDefault);
  const preStale = before();
  await expect(call("apply_scene_batch", send(r.fingerprint))).rejects.toThrow("scene_batch_review_stale");
  expect(before()).toEqual(preStale);
  await setDefault(bgSlot, background);
  const beforeSceneEdit = (await inspect(final)).fingerprint;
  await applied(f, priorScene);
  const afterSceneEdit = before();
  await expect(call("apply_scene_batch", send(beforeSceneEdit))).rejects.toThrow("scene_batch_review_stale");
  expect(before()).toEqual(afterSceneEdit);
  const input = send((await inspect(final)).fingerprint), preRollback = before();
  await expect(call("apply_scene_batch", { ...input, approved: false })).rejects.toThrow();
  await expect(call("apply_scene_batch", { ...input, selection: [final[0]] })).rejects.toThrow("scene_batch_review_stale");
  f.db.exec(`CREATE TEMP TRIGGER fail_batch_scene BEFORE INSERT ON artifact_versions WHEN NEW.artifact_id='illustrated-scene:${b}' BEGIN SELECT RAISE(ABORT,'second scene failed'); END`);
  await expect(call("apply_scene_batch", input)).rejects.toThrow("second scene failed");
  expect(before()).toEqual(preRollback);
  f.db.exec("DROP TRIGGER fail_batch_scene");
  const receipt = await call("apply_scene_batch", input);
  expect(receipt.scenes.map((scene: { passageId: string }) => scene.passageId)).toEqual([a, b]);
  const saved = await call("read_scene", { projectId, passageId: a });
  expect(saved.scene.dialogue).toEqual(scene(f).dialogue);
  expect(saved.scene.background).toEqual(background);
  const current = f.compilation.compile(projectId);
  expect(current.bundle.illustratedPresentation?.scenes).toHaveLength(2);
  expect((await f.publication.exportStandalone(projectId, current.input.id)).html).toContain("connect-src 'none'");
  expect(f.artifacts.getVersion(previous.result.versionId)?.content).toEqual(priorScene);
  const pendingReview = await call("review_asset", { projectId, assetId: portrait.assetId, versionId: revise.versionId });
  await call("approve_asset", { projectId, assetId: portrait.assetId, versionId: revise.versionId, fingerprint: pendingReview.fingerprint, approved: true, operationId: randomUUID() });
  expect((await defaults()).entries).toContainEqual(expect.objectContaining({ slot: portraitSlot, image: portrait }));
  expect((await call("read_scene", { projectId, passageId: a })).scene).toEqual(saved.scene);
  await applyPreviewWorld(call, projectId, emptyWorld());
  expect((await defaults()).entries.find((entry: { slot: SceneDefaultSlot }) => entry.slot.kind === "background").stale).toBe(true);
  const staleDefault = await inspect([{ passageId: a, background: { locationId: home, replace: true }, portraits: [] }]);
  expect(staleDefault.passages[0].unresolved.join()).toContain("Missing canonical target");
  await setDefault(bgSlot, null);
  const archived = f.publication.exportStudioPortable(projectId, "full-fidelity");
  const redacted = f.publication.exportStudioPortable(projectId, "privacy-redacted");
  const reopened = fixture(openDatabase(path), projectId);
  const afterRestart = before();
  expect(await reopened.call("apply_scene_batch", input)).toEqual(receipt);
  expect(await reopened.call("apply_scene_default", defaultReceipt.input)).toEqual(defaultReceipt.result);
  expect(before()).toEqual(afterRestart);
  await expect(reopened.call("apply_scene_batch", { ...input, selection: [final[0]] })).rejects.toThrow("connected_operation_id_conflict");
  expect(await reopened.call("read_scene", { projectId, passageId: a })).toEqual(saved);
  for (const archive of [archived, redacted]) {
    const restored = fixture(openDatabase(), projectId);
    restored.publication.importPortable(archive.bytes);
    expect((await restored.call("read_scene_defaults", { projectId })).entries).toMatchObject([{ slot: portraitSlot, image: portrait }]);
    expect(restored.compilation.compile(projectId, current.input.id).bundle.illustratedPresentation).toEqual(current.bundle.illustratedPresentation);
    if (archive === archived) expect(await restored.call("apply_scene_batch", input)).toEqual(receipt);
    const copy = restored.projects.duplicate(projectId, "Copied scene defaults", validatePortableAuthoringProject, prepareStudioHistoryDuplicate);
    const copied = restored.artifacts.getCurrent<{ entries: Array<{ image: { versionId: string } }> }>(copy.id, "scene-defaults")!;
    expect(copied.content.entries[0]!.image.versionId).not.toBe(portrait.versionId);
  }
  expect(f.generate).not.toHaveBeenCalled();
});
function scene(f: { projectId: string; passages: PassagePlanRepository; approved: { assetId: string; versionId: string } }): IllustratedScene {
  return { schemaId: "cyoa.illustrated-scene", schemaVersion: 1, passageId: "passage-shared-opening", passageVersionId: f.passages.currentEntity(f.projectId, "passage", "passage-shared-opening")!.id,
    layout: "illustrated", background: { assetId: f.approved.assetId, versionId: f.approved.versionId },
    portraits: [{ character: "Mira", expression: "Concerned", position: "left", image: { assetId: f.approved.assetId, versionId: f.approved.versionId } }],
    dialogue: [{ speaker: "Mira", text: "Who lit that signal?" }] };
}
async function applied(f: Awaited<ReturnType<typeof completed>>, value = scene(f)) {
  const review = await f.call("review_scene", { projectId: f.projectId, scene: value });
  const input = { projectId: f.projectId, operationId: randomUUID(), scene: value, fingerprint: review.fingerprint, approved: true };
  return { input, result: await f.call("apply_scene", input) };
}

describe("V2 reviewed illustrated scenes", () => {
  it("reviews a full-scene illustration through the existing background field and packages a reused approved image once", async () => {
    const f = await completed();
    const value = { ...scene(f), portraits: [], dialogue: [] };
    const reviewed = await f.call("review_scene", { projectId: f.projectId, scene: value });
    expect(reviewed).toMatchObject({ scene: value, previous: null, providerCalls: 0 });
    expect(f.artifacts.getCurrent(f.projectId, `illustrated-scene:${value.passageId}`)).toBeUndefined();
    const apply = { projectId: f.projectId, scene: value, fingerprint: reviewed.fingerprint, operationId: randomUUID() };
    await expect(f.call("apply_scene", { ...apply, approved: false })).rejects.toThrow();
    await expect(f.call("apply_scene", { ...apply, approved: true, fingerprint: "0".repeat(64) })).rejects.toThrow("scene_review_stale");
    await f.call("apply_scene", { ...apply, approved: true });
    const another = f.proof.passages.find(p => p.entityId !== value.passageId)!;
    const state = await f.call("read_scene", { projectId: f.projectId, passageId: another.entityId });
    await applied(f, { ...value, passageId: another.entityId, passageVersionId: state.passageVersionId });
    const build = f.compilation.compile(f.projectId);
    expect(build.bundle.illustratedPresentation!.scenes).toEqual(expect.arrayContaining([value.passageId, another.entityId].map(passageId =>
      ({ passageId, background: f.approved.versionId, portraits: [], dialogue: [] }))));
    expect(build.bundle.illustratedPresentation!.assets.map(image => image.id)).toEqual([f.approved.versionId]);
    expect(f.assets.usage(f.projectId, f.approved.assetId).totalAssignments).toBe(2);
    expect(f.generate).not.toHaveBeenCalled();
  });

  it("keeps review separate, pins approved images, compiles and packages only public presentation, preserving old text builds/saves", async () => {
    const f = await completed(), old = f.compilation.compile(f.projectId, f.proof.compiled.inputVersionId);
    const save = createNativePlayerSave(old.bundle, old.playerConfig, createNativePlayerSession(old.bundle, old.playerConfig));
    const review = await f.call("review_scene", { projectId: f.projectId, scene: scene(f) });
    expect(f.artifacts.getCurrent(f.projectId, "illustrated-scene:passage-shared-opening")).toBeUndefined();
    expect(review.previous).toBeNull();
    await applied(f);
    const current = f.compilation.compile(f.projectId);
    expect(current.bundle.illustratedPresentation).toMatchObject({ schemaVersion: 1, scenes: [{ dialogue: [{ speaker: "Mira", text: "Who lit that signal?" }], background: f.approved.versionId }] });
    expect(current.bundle.illustratedPresentation!.assets).toHaveLength(1);
    expect(current.bundle.illustratedPresentation!.assets[0]!.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(current.bundle.runtimeFingerprint).toBe(old.bundle.runtimeFingerprint);
    expect(current.bundle.bundleFingerprint).not.toBe(old.bundle.bundleFingerprint);
    expect(f.compilation.compile(f.projectId, f.proof.compiled.inputVersionId).bundle).toEqual(old.bundle);
    expect(loadNativePlayerSave(old.bundle, old.playerConfig, save).state).toEqual(save.state);
    const html = await f.publication.exportStandalone(f.projectId, current.input.id);
    expect(html.html).toContain("connect-src 'none'");
    expect(JSON.stringify(current.bundle)).not.toMatch(/sourceName|sourceSha256|assistant-import|Author request|operationId|fingerprint.*64/);
    expect(() => f.publication.exportMarkdown(f.projectId, current.input.id)).toThrow("illustrated_scenes_unsupported");
    await expect(f.call("export_game", { projectId: f.projectId, buildVersionId: current.build.id, format: "markdown" })).rejects.toThrow("illustrated_scenes_unsupported");
    expect(f.publication.inspectTwee(f.projectId, current.input.id)).toMatchObject({ compatible: false });
    expect(f.generate).not.toHaveBeenCalled();
  });

  it.each(["candidate", "wrong-asset", "other-project", "duplicate-position", "text-with-art", "stale-passage"])("rejects %s before applying", async (attack) => {
    const f = await completed(), value = scene(f);
    if (attack === "candidate") value.background!.versionId = f.candidate.versionId;
    if (attack === "wrong-asset") value.background!.assetId = randomUUID();
    if (attack === "other-project") value.passageVersionId = randomUUID();
    if (attack === "duplicate-position") value.portraits.push({ ...value.portraits[0]!, character: "Other" });
    if (attack === "text-with-art") value.layout = "text";
    if (attack === "stale-passage") { const p = f.passages.currentEntity(f.projectId, "passage", value.passageId)!; f.passages.saveEntity(f.projectId, "passage", p.entityId, { ...p.content as any, title: "Changed passage" }); }
    await expect(applied(f, value)).rejects.toThrow();
    expect(f.artifacts.getCurrent(f.projectId, `illustrated-scene:${value.passageId}`)).toBeUndefined();
  });

  it("rejects stale review and operation collisions, handles overlapping applies, atomically rolls back receipt failure then replays lost responses", async () => {
    const f = await completed(), first = await applied(f), value = { ...scene(f), dialogue: [{ speaker: "Mira", text: "A new signal." }] };
    const reviewed = await f.call("review_scene", { projectId: f.projectId, scene: value });
    const input = { projectId: f.projectId, scene: value, fingerprint: reviewed.fingerprint, operationId: randomUUID(), approved: true };
    f.db.exec("CREATE TEMP TRIGGER fail_scene BEFORE INSERT ON messages WHEN json_type(NEW.metadata_json,'$.connectedOperation') IS NOT NULL BEGIN SELECT RAISE(ABORT,'scene receipt failed'); END");
    await expect(f.call("apply_scene", input)).rejects.toThrow("receipt failed");
    expect(f.artifacts.getCurrent(f.projectId, `illustrated-scene:${value.passageId}`)!.id).toBe(first.result.versionId);
    f.db.exec("DROP TRIGGER fail_scene");
    const result = await f.call("apply_scene", input);
    expect(await f.call("apply_scene", input)).toEqual(result);
    await expect(f.call("apply_scene", { ...input, operationId: randomUUID() })).rejects.toThrow("stale");
    await expect(f.call("apply_scene", { ...input, scene: scene(f) })).rejects.toThrow("conflict");
    expect(await f.call("apply_scene", first.input)).toEqual(first.result);
  });

  it("requires explicit scene re-review after a legitimate passage revision, while historical illustrated builds remain playable", async () => {
    const f = await completed(); await applied(f);
    const historical = f.compilation.compile(f.projectId), value = scene(f), reviewed = await f.call("review_scene", { projectId: f.projectId, scene: value });
    const p = f.passages.currentEntity(f.projectId, "passage", value.passageId)!;
    f.passages.saveEntity(f.projectId, "passage", p.entityId, { ...p.content as any, title: "The Signal Revisited" });
    await expect(f.call("apply_scene", { projectId: f.projectId, operationId: randomUUID(), approved: true, scene: value, fingerprint: reviewed.fingerprint })).rejects.toThrow("passage_stale");
    await approveGamePlan(f.call, f.projectId);
    const selections = [];
    for (const row of historical.bundle.passages) {
      const result = await submitGameDraft(f.call, f.projectId, row.id, row.proseMarkdown);
      selections.push({ passageId: row.id, candidateDraftVersionId: result.draftVersionId });
    }
    await acceptGameDrafts(f.call, f.projectId, selections);
    expect(f.compilation.readiness(f.projectId).blockers.some((b) => b.code === "publication.illustration-invalid")).toBe(true);
    expect(f.compilation.compile(f.projectId, historical.input.id).bundle).toEqual(historical.bundle);
    const state = await f.call("read_scene", { projectId: f.projectId, passageId: value.passageId }); expect(state.stale).toBe(true);
    await applied(f, { ...state.scene, passageVersionId: state.passageVersionId });
    expect(f.compilation.readiness(f.projectId).ready).toBe(true);
  });

  it("retains pinned approved bytes after replacement; usage tracks assignments, and text fallback/removal remains recoverable", async () => {
    const f = await completed(); await applied(f);
    const build = f.compilation.compile(f.projectId), oldData = build.bundle.illustratedPresentation!.assets[0]!.dataUrl;
    const replacement = await f.assets.upload({ projectId: f.projectId, operationId: randomUUID(), approved: true, assetId: f.approved.assetId, expectedVersionId: f.approved.versionId, metadata: { ...imageMetadata, title: "Sunset" } }, fixtureImage(512, 320, true), "sunset.png", "image/png");
    const review = f.assets.review(f.projectId, replacement.assetId, replacement.versionId);
    await f.call("approve_asset", { projectId: f.projectId, operationId: randomUUID(), approved: true, assetId: replacement.assetId, versionId: replacement.versionId, fingerprint: review.fingerprint });
    expect(f.compilation.compile(f.projectId).bundle.illustratedPresentation!.assets[0]!.dataUrl).toBe(oldData);
    expect(f.assets.usage(f.projectId, f.approved.assetId).totalAssignments).toBe(1);
    await applied(f, { ...scene(f), layout: "text", background: null, portraits: [], dialogue: [] });
    expect(f.assets.usage(f.projectId, f.approved.assetId).totalAssignments).toBe(0);
    const text = f.compilation.compile(f.projectId);
    expect(text.bundle.illustratedPresentation?.scenes).toEqual([]);
    expect(text.bundle.illustratedPresentation?.assets).toEqual([]);
    expect(f.compilation.compile(f.projectId, build.input.id).bundle.illustratedPresentation!.assets[0]!.dataUrl).toBe(oldData);
  });

  it.each(["missing-file", "invalid-file"])("blocks %s without publishing broken media and recovers after restoration", async (attack) => {
    const f = await completed(); await applied(f);
    const asset = new ImageAssetRepository(f.db).version(f.projectId, f.approved.versionId);
    const row = f.db.prepare("SELECT * FROM artifact_versions WHERE project_id=? AND artifact_id=?").get(f.projectId, `image-file:${asset.content.fileSha256}`) as any;
    if (attack === "missing-file") f.db.prepare("DELETE FROM artifact_versions WHERE id=?").run(row.id);
    else f.db.prepare("UPDATE artifact_versions SET content_json=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(row.content_json), base64: "bad" }), row.id);
    expect(f.compilation.readiness(f.projectId).ready).toBe(false);
    expect(() => f.compilation.compile(f.projectId)).toThrow();
    if (attack === "missing-file") { const cols = Object.keys(row); f.db.prepare(`INSERT INTO artifact_versions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => row[c])); }
    else f.db.prepare("UPDATE artifact_versions SET content_json=? WHERE id=?").run(row.content_json, row.id);
    expect(f.compilation.readiness(f.projectId).ready).toBe(true);
  });

  it.each(["full-fidelity", "privacy-redacted"] as const)("restores and duplicates %s exact scene/build history; full archive replays receipts", async (mode) => {
    const f = await completed(), receipt = await applied(f), build = f.compilation.compile(f.projectId);
    const bytes = f.publication.exportStudioPortable(f.projectId, mode).bytes;
    const target = fixture(openDatabase(), f.projectId); target.publication.importPortable(bytes);
    validatePortableAuthoringProject(target.db, f.projectId);
    const restored = target.compilation.compile(f.projectId, build.input.id).bundle;
    expect(restored).toMatchObject({ illustratedPresentation: build.bundle.illustratedPresentation, bundleFingerprint: build.bundle.bundleFingerprint, runtimeFingerprint: build.bundle.runtimeFingerprint });
    if (mode === "full-fidelity") expect(restored).toEqual(build.bundle);
    else expect(restored.source.inputFingerprint).not.toBe(build.bundle.source.inputFingerprint);
    if (mode === "full-fidelity") expect(await target.call("apply_scene", receipt.input)).toEqual(receipt.result);
    const copy = target.projects.duplicate(f.projectId, "Copied illustration", validatePortableAuthoringProject, prepareStudioHistoryDuplicate);
    validatePortableAuthoringProject(target.db, copy.id);
    const copied = target.compilation.compile(copy.id);
    expect(copied.bundle.illustratedPresentation!.assets[0]!.dataUrl).toBe(build.bundle.illustratedPresentation!.assets[0]!.dataUrl);
  });

  it("rejects direct persistence and archive scene/asset lineage tampering, as well as malformed native references", async () => {
    const f = await completed(), value = scene(f);
    expect(() => f.artifacts.saveArtifact({ projectId: f.projectId, artifactId: "illustrated-scene:wrong", artifactType: "illustrated-scene", content: value })).toThrow("identity");
    expect(() => f.artifacts.saveArtifact({ projectId: f.projectId, artifactId: `illustrated-scene:${value.passageId}`, content: { ...value, background: { ...value.background!, versionId: f.candidate.versionId } } })).toThrow();
    const receipt = await applied(f), build = f.compilation.compile(f.projectId), bad = structuredClone(build.bundle);
    expect(() => f.artifacts.restore(f.projectId, `illustrated-scene:${value.passageId}`, receipt.result.versionId)).toThrow("scene_restore_requires_review");
    bad.illustratedPresentation!.assets = []; bad.bundleFingerprint = nativeBundleFingerprint(bad);
    expect(() => validateNativeGameBundle(bad)).toThrow("Missing packaged illustration");
    f.db.prepare("UPDATE artifact_versions SET content_json=? WHERE id=?").run(JSON.stringify({ ...value, background: { ...value.background!, versionId: f.candidate.versionId } }), receipt.result.versionId);
    expect(() => validatePortableAuthoringProject(f.db, f.projectId)).toThrow();
    expect(() => f.publication.exportStudioPortable(f.projectId)).toThrow();
  });

  it("keeps maximum Unicode scene reviews below the MCP response ceiling and normalizes direct persistence content", async () => {
    const f = await completed(), value = { ...scene(f), dialogue: Array.from({ length: 12 }, () => ({ speaker: "\u754c".repeat(100), text: "\u754c".repeat(2000) })) };
    await applied(f, value);
    const result = await f.call("review_scene", { projectId: f.projectId, scene: { ...value, dialogue: value.dialogue.map((d) => ({ ...d, text: "\u8a9e".repeat(2000) })) } });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(256000);
    const saved = f.artifacts.saveArtifact({ projectId: f.projectId, artifactId: `illustrated-scene:${value.passageId}`, artifactType: "illustrated-scene", content: { ...value, dialogue: [{ speaker: " Mira ", text: " Signal. " }] } });
    expect(saved.content.dialogue).toEqual([{ speaker: "Mira", text: "Signal." }]);
    expect(f.compilation.readiness(f.projectId).ready).toBe(true);
  });
});

it("PF-024A2.1 preserves A1 pins and playable bytes through pilot cutover, limiting exports to approved display", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cyoa-a21-history-")), sourcePath = join(dir, "a1.sqlite");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const source = openDatabase(sourcePath), f = await completed(fixture(source));
  const { projectId, call } = f, pin = { assetId: f.approved.assetId, versionId: f.approved.versionId };
  await applyPreviewWorld(call, projectId, await authoredWorld(call, projectId, pin));
  const defaultsCandidate = await f.assets.upload({ projectId, approved: true, operationId: randomUUID(),
    metadata: { ...imageMetadata, designation: { role: "background", locationId: "home" } } }, fixtureImage(640, 360), "defaults.png", "image/png");
  const defaultsReview = await call("review_asset", { projectId, assetId: defaultsCandidate.assetId, versionId: defaultsCandidate.versionId });
  const defaultsApproval = { projectId, approved: true, operationId: randomUUID(), assetId: defaultsCandidate.assetId, versionId: defaultsCandidate.versionId, fingerprint: defaultsReview.fingerprint };
  const approvedDefault = await call("approve_asset", defaultsApproval);
  const change = { slot: { kind: "background", locationId: "home" }, image: { assetId: approvedDefault.assetId, versionId: approvedDefault.versionId } };
  const defaultReview = await call("review_scene_default", { projectId, change });
  const defaultsInput = { projectId, approved: true, operationId: randomUUID(), change: defaultReview.change, fingerprint: defaultReview.fingerprint };
  const appliedDefault = await call("apply_scene_default", defaultsInput);
  const publishedScene = await applied(f);

  const newer = await f.assets.upload({ projectId, approved: true, operationId: randomUUID(), assetId: pin.assetId, expectedVersionId: pin.versionId, metadata: imageMetadata },
    fixtureImage(333, 222, true), "newer.png", "image/png");
  const newerReview = await call("review_asset", { projectId, assetId: newer.assetId, versionId: newer.versionId });
  const newerApproval = { projectId, approved: true, operationId: randomUUID(), assetId: newer.assetId, versionId: newer.versionId, fingerprint: newerReview.fingerprint };
  const newest = await call("approve_asset", newerApproval);
  const pending = await call("revise_asset", { projectId, operationId: randomUUID(), approved: true, assetId: pin.assetId, expectedVersionId: newest.versionId, metadata: { ...imageMetadata, title: "Pending candidate" } });
  const pendingReview = await call("review_asset", { projectId, assetId: pin.assetId, versionId: pending.versionId });
  const built = f.compilation.compile(projectId);

  const exportUrl = (format: string, inputVersionId = built.input.id) =>
    `/api/long-form/projects/${projectId}/publication/exports/${format}?inputArtifactVersionId=${encodeURIComponent(inputVersionId)}`;
  const inlineApp = buildApp({ databasePath: sourcePath });
  const expected: Record<string, { bytes: Buffer; fingerprint: unknown }> = {};
  for (const format of ["static", "compact", "standalone"]) {
    const response = await inlineApp.inject(exportUrl(format));
    expect(response.statusCode, response.body.slice(0, 512)).toBe(200);
    expect(response.headers["x-cyoa-artifact-fingerprint"]).toMatch(/^[0-9a-f]{32}$/);
    expected[format] = { bytes: response.rawPayload, fingerprint: response.headers["x-cyoa-artifact-fingerprint"] };
  }
  await inlineApp.close();
  const portable = new PortableProjectRepository(source);
  const legacyV1 = f.publication.exportPortable(projectId);
  const legacyV2 = f.publication.exportStudioPortable(projectId);
  const backup = await new RecoveryService(source, portable, f.publication).createVerifiedBackup(projectId);
  expect(backup.record.verificationStatus).toBe("verified");
  const indexedRows = (database: StoryDatabase) => ["artwork_versions", "artwork_files", "artwork_assignments", "artwork_bindings"].map((table) =>
    database.prepare(`SELECT * FROM ${table} WHERE project_id=? ORDER BY 1,2,3,4,5`).all(projectId));
  const before = indexedRows(source);
  const artifacts = (database: StoryDatabase) => database.prepare(`SELECT id,artifact_id,version,content_json FROM artifact_versions
    WHERE project_id=? ORDER BY artifact_id,version`).all(projectId);
  const canonicalBefore = artifacts(source);
  const historical = f.assets.read(projectId, pin.assetId, pin.versionId).selected;
  const beforeUsage = f.assets.usage(projectId, pin.assetId, 0, { versionId: pin.versionId });
  f.db.close();
  // Copy a closed A1 database and leave its verified legacy snapshot independently available.
  const sourceDigest = imageSha256(readFileSync(sourcePath));
  const pilot = ArtworkStoragePilot.create(dir, sourcePath), migrated = pilot.open(), store = artworkBinaryStore(migrated)!;
  const id = store.beginMigration(projectId, legacyV2.manifest.projectFingerprint);
  expect(store.copyMigrationBatch(projectId, 1)).toBe(1);
  expect(artifacts(migrated)).toEqual(canonicalBefore);
  expect(store.active(projectId)).toBe(false);
  while (store.copyMigrationBatch(projectId, 2)) { /* Resume a bounded migration. */ }
  store.finishMigration(projectId);
  expect(store.recoveryState(projectId).cutovers).toEqual([expect.objectContaining({ id, legacy_fingerprint: legacyV2.manifest.projectFingerprint })]);
  expect(indexedRows(migrated)).toEqual(before);
  rebuildArtworkIndex(migrated);
  expect(indexedRows(migrated)).toEqual(before);
  expect(artifacts(migrated)).toEqual(canonicalBefore);
  migrated.close();
  expect(imageSha256(readFileSync(sourcePath))).toBe(sourceDigest);
  const restart = pilot.open();
  cleanups.push(() => restart.isOpen && restart.close());
  const active = artworkBinaryStore(restart)!;
  const assets = new AssetLibraryService(restart);
  expect(assets.review(projectId, pin.assetId, pending.versionId).fingerprint).toBe(pendingReview.fingerprint);
  expect(assets.read(projectId, pin.assetId, pin.versionId).selected).toEqual({ ...historical, originalAvailability: "legacy-unavailable" });
  expect(assets.usage(projectId, pin.assetId, 0, { versionId: pin.versionId })).toEqual(beforeUsage);
  expect(await assets.call("approve_asset", newerApproval)).toEqual(newest);
  expect(await assets.call("approve_asset", defaultsApproval)).toEqual(approvedDefault);
  const legacy = new PublicationExportService(new PortableProjectRepository(restart), undefined);
  const compareArchive = (actual: typeof legacyV2, expected: typeof legacyV2) => {
    expect(actual.manifest).toEqual(expected.manifest);
    expect(Buffer.from(actual.bytes).equals(Buffer.from(expected.bytes))).toBe(true);
  };
  compareArchive(legacy.exportPortable(projectId), legacyV1);
  compareArchive(legacy.exportStudioPortable(projectId), legacyV2);
  const restored = openDatabase(join(dir, "restored-a1.sqlite"));
  cleanups.push(() => restored.close());
  const restoredPortable = new PortableProjectRepository(restored);
  const restoredPublication = new PublicationExportService(restoredPortable, undefined);
  await new RecoveryService(restored, restoredPortable, restoredPublication).restoreBackup(backup.bytes);
  compareArchive(restoredPublication.exportStudioPortable(projectId), legacyV2);
  expect(await new AssetLibraryService(restored).call("approve_asset", newerApproval)).toEqual(newest);

  const app = buildApp({ artworkStoragePilot: pilot });
  try {
    for (const format of ["static", "compact", "standalone"]) {
      const response = await app.inject(exportUrl(format));
      expect(response.statusCode, response.body.slice(0, 512)).toBe(200);
      expect(response.rawPayload.equals(expected[format]!.bytes)).toBe(true);
      expect(response.headers["x-cyoa-artifact-fingerprint"]).toBe(expected[format]!.fingerprint);
    }

    const retainedHistory = artifacts(restart);
    active.rollback(projectId);
    expect(artifacts(restart)).toEqual(retainedHistory);
    expect(assets.usage(projectId, pin.assetId, 0, { versionId: pin.versionId })).toEqual(beforeUsage);
    const rolledBack = await app.inject(exportUrl("standalone"));
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.rawPayload.equals(expected.standalone!.bytes)).toBe(true);
    active.reconcile(projectId, Date.now() + 1);
    const secondMigration = active.beginMigration(projectId);
    while (active.copyMigrationBatch(projectId, 2)) { /* Reuse the intact canonical bodies. */ }
    active.finishMigration(projectId, secondMigration);

    const privateMarker = "private-pilot-device-marker";
    const privateName = "private-pilot-original.jpeg";
    const bytes = await sharp({ create: { width: 37, height: 19, channels: 3, background: "#d19403" } })
      .withMetadata({ orientation: 6 }).withExifMerge({ IFD0: { ImageDescription: privateMarker } }).jpeg().toBuffer();
    const privateDigest = imageSha256(bytes);
    const outcome = await assets.upload({ projectId, operationId: randomUUID(), approved: true, metadata: imageMetadata }, bytes, privateName, "image/jpeg");
    const review = assets.review(projectId, outcome.assetId, outcome.versionId);
    const approved = await assets.call("approve_asset", { projectId, operationId: randomUUID(), approved: true, assetId: outcome.assetId,
      versionId: outcome.versionId, fingerprint: review.fingerprint }) as { assetId: string; versionId: string };
    const { db: second, call: secondCall, compilation } = fixture(pilot.open(), projectId);
    expect(await secondCall("apply_scene", publishedScene.input)).toEqual(publishedScene.result);
    expect(await secondCall("apply_scene_default", defaultsInput)).toEqual(appliedDefault);
    const newScene = { ...publishedScene.input.scene, background: { assetId: approved.assetId, versionId: approved.versionId } };
    const reviewScene = await secondCall("review_scene", { projectId, scene: newScene });
    await secondCall("apply_scene", { projectId, operationId: randomUUID(), approved: true, scene: newScene, fingerprint: reviewScene.fingerprint });
    const newBuild = compilation.compile(projectId);
    const display = assets.read(projectId, approved.assetId, approved.versionId).selected.image.sha256;
    expect(newBuild.bundle.illustratedPresentation?.scenes[0]?.background).toBe(approved.versionId);
    expect(newBuild.bundle.world?.assets[0]?.id).toBe(pin.versionId);
    const compiled = await app.inject({ method: "POST", url: `/api/long-form/projects/${projectId}/publication/compile`, payload: { inputArtifactVersionId: newBuild.input.id } });
    expect(compiled.statusCode).toBe(201);
    expect(compiled.json().bundle.bundleFingerprint).toBe(newBuild.bundle.bundleFingerprint);
    const originalPreview = await app.inject({ url: `/api/long-form/projects/${projectId}/assets/files/${privateDigest}`, headers: { host: "localhost" } });
    expect(originalPreview.statusCode).toBe(404);
    expect(active.readOriginal(projectId, approved.assetId, approved.versionId)).toEqual(bytes);
    const inspect = (content: string) => {
      for (const marker of [privateMarker, privateName, privateDigest, bytes.toString("base64"), "originalAvailability", "sourceSha256", "sourceMimeType"]) {
        expect(content.includes(marker), marker).toBe(false);
      }
    };
    inspect(JSON.stringify(compiled.json().bundle));
    for (const format of ["static", "compact", "standalone"]) {
      const response = await app.inject(exportUrl(format, newBuild.input.id));
      expect(response.statusCode, response.body.slice(0, 512)).toBe(200);
      if (format === "standalone") {
        const payload = /type="application\/octet-stream">([^<]+)<\/script>/.exec(response.body)![1]!;
        const decoded = Buffer.from(payload, "base64").toString("utf8");
        inspect(decoded);
        expect(JSON.parse(decoded).bundle.bundleFingerprint).toBe(newBuild.bundle.bundleFingerprint);
      } else {
        const files = unzipSync(response.rawPayload);
        for (const data of Object.values(files)) {
          expect(Buffer.from(data).includes(bytes)).toBe(false);
          inspect(Buffer.from(data).toString("utf8"));
        }
        if (format === "static") {
          expect(JSON.parse(Buffer.from(files["game.json"]!).toString()).bundleFingerprint).toBe(newBuild.bundle.bundleFingerprint);
        } else {
          const manifest = JSON.parse(Buffer.from(files["manifest.json"]!).toString());
          expect(manifest.bundleFingerprint).toBe(newBuild.bundle.bundleFingerprint);
          expect(Object.keys(manifest.artwork)).toContain(display);
          expect(Object.keys(manifest.artwork)).not.toContain(privateDigest);
        }
      }
    }

    const namespace = second.prepare("SELECT namespace FROM artwork_binary_projects WHERE project_id=?").get(projectId)?.namespace as string;
    const target = join(pilot.directory, "objects", namespace, display.slice(0, 2), display);
    const exact = readFileSync(target);
    writeFileSync(target, Buffer.alloc(exact.length, 74));
    const corrupted = await app.inject(exportUrl("standalone", newBuild.input.id));
    expect(corrupted.statusCode).toBe(400);
    expect(corrupted.json().error).toContain("image_binary_corrupt");
    unlinkSync(target);
    const missing = await app.inject(exportUrl("static", newBuild.input.id));
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toContain("image_binary_missing");
    writeFileSync(target, exact);
    expect((await app.inject(exportUrl("compact", newBuild.input.id))).statusCode).toBe(200);
    expect(() => active.rollback(projectId)).toThrow("full_recovery_required");
  } finally { await app.close(); }
}, 60_000);
