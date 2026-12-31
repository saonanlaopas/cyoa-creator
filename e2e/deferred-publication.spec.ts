import { expect, test, type APIRequestContext, type Browser } from "playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { crc32 } from "node:zlib";
import { unzipSync } from "fflate";
import { ArtworkStoragePilot, artworkBinaryStore } from "@story-to-cyoa/persistence";
import { encodeDeferredDocument, openDeferredPlayer, parseDeferredGameplay, type DeferredManifest } from "@story-to-cyoa/runtime/deferred-publication";
import { StoredZipSpoolWriter } from "../apps/server/dist/services/recovery/zip64.js";
import { completeConnectedTextGame } from "./helpers/connected-text-game.js";
import { authoredWorld } from "./helpers/world.js";
import { fixtureImage, imageMetadata } from "./helpers/image-assets.js";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const opening = "passage-shared-opening";
type Pin = { assetId: string; versionId: string };

function privatePng(base: Buffer) {
  const marker = Buffer.from("Comment\0private-authoring-marker-B11");
  const chunk = Buffer.alloc(12 + marker.length);
  chunk.writeUInt32BE(marker.length);
  chunk.write("tEXt", 4);
  marker.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + marker.length)), 8 + marker.length);
  return Buffer.concat([base.subarray(0, -12), chunk, base.subarray(-12)]);
}

async function buildStoredVariant(directory: string, files: Record<string, Uint8Array>) {
  const path = join(directory, `damaged-${randomUUID()}.zip`);
  const file = await open(path, "wx", 0o600);
  try {
    const writer = new StoredZipSpoolWriter(file, 16_000_000, "zip32");
    for (const [name, bytes] of Object.entries(files)) await writer.append(name, bytes.length, [bytes]);
    await writer.finish();
  } finally { await file.close(); }
  return path;
}

async function verify(request: APIRequestContext, path: string) {
  const { createReadStream } = await import("node:fs");
  return request.post("/api/pilot/deferred-publications/verify", {
    multipart: { file: createReadStream(path) },
  });
}

test("B1.1 compiles and verifies exact deferred releases through disposable Creator", async ({ playwright, browser }, testInfo) => {
  test.setTimeout(240_000);
  const root = await mkdtemp(join(tmpdir(), "cyoa-b11-review-"));
  const pilot = ArtworkStoragePilot.create(root), projectId = randomUUID(), token = randomBytes(32).toString("hex");
  const targetPilot = ArtworkStoragePilot.create(root);
  const contexts: APIRequestContext[] = [], children: ReturnType<typeof spawn>[] = [];
  const launch = async (workspace: ArtworkStoragePilot, source: boolean) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { buildApp } from "./apps/server/dist/app.js";
      import { ArtworkStoragePilot } from "./packages/persistence/dist/index.js";
      const pilot = ArtworkStoragePilot.reopen(process.env.B11_WORKSPACE);
      const connectedEditing = process.env.B11_TOKEN ? {
        token: process.env.B11_TOKEN, projectIds: [process.env.B11_PROJECT], allowProjectCreation: true,
      } : undefined;
      const app = buildApp({ artworkStoragePilot: pilot, deferredPublicationPilot: true,
        assetStagingDirectory: process.env.B11_STAGING, connectedEditing });
      console.log(await app.listen({ host: "127.0.0.1", port: 0 }));
      process.on("SIGTERM", () => app.close().then(() => process.exit(0)));
    `], { env: { PATH: process.env.PATH, NODE_ENV: "test", B11_WORKSPACE: workspace.directory, B11_STAGING: root,
      ...(source ? { B11_TOKEN: token, B11_PROJECT: projectId } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    const lines = createInterface({ input: child.stdout });
    try {
      const [address] = await Promise.race([once(lines, "line"), once(child, "exit").then(() => { throw new Error(stderr); })]);
      return String(address);
    } finally { lines.close(); }
  };
  try {
    const baseURL = await launch(pilot, true), destinationUrl = await launch(targetPilot, false);
    const request = await playwright.request.newContext({ baseURL });
    const destination = await playwright.request.newContext({ baseURL: destinationUrl });
    contexts.push(request, destination);
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const reply = await request.post("/mcp", { headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } } });
      await expect(reply).toBeOK();
      return (await reply.json()).result;
    };
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await invoke(name, args);
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return result.structuredContent;
    };
    const url = `/api/pilot/deferred-publications/${projectId}/export`;
    await call("create_project", { projectId, operationId: randomUUID(), name: "Disposable deferred harbor", approved: true });
    expect((await request.post(url)).status()).toBe(400);
    expect((await request.post(url, { headers: { host: "example.invalid" } })).status()).toBe(403);
    await completeConnectedTextGame(call, projectId);

    const importCandidate = async (filename: string, data: Buffer, extra: Partial<typeof imageMetadata> = {}): Promise<Pin> => {
      await writeFile(join(root, filename), data);
      const candidate = await call("import_staged_asset", { projectId, operationId: randomUUID(), approved: true, filename,
        sourceSha256: sha256(data), metadata: { ...imageMetadata, ...extra } });
      return { assetId: candidate.assetId, versionId: candidate.versionId };
    };
    const approve = async ({ assetId, versionId }: Pin): Promise<Pin> => {
      const review = await call("review_asset", { projectId, assetId, versionId });
      const approved = await call("approve_asset", { projectId, assetId, versionId, operationId: randomUUID(), approved: true, fingerprint: review.fingerprint });
      return { assetId: approved.assetId, versionId: approved.versionId };
    };
    const image = fixtureImage(64, 48);
    const inline = await approve(await importCandidate("private-legacy-name.png", image));
    const world = await authoredWorld(call, projectId, inline);
    world.waitUntil = true;
    const setWorld = async (value: typeof world) => {
      const review = await call("review_world", { projectId, world: value });
      return call("apply_world", { projectId, world: value, approved: true, operationId: randomUUID(), fingerprint: review.fingerprint });
    };
    await setWorld(world);
    const applyScene = async (ref: Pin) => {
      const state = await call("read_scene", { projectId, passageId: opening });
      const scene = { ...state.scene, layout: "illustrated", background: ref };
      const review = await call("review_scene", { projectId, scene });
      return call("apply_scene", { projectId, scene, approved: true, operationId: randomUUID(), fingerprint: review.fingerprint });
    };
    await applyScene(inline);
    const exportBundle = async (app: APIRequestContext, input?: string) => {
      // Use real HTTP streaming for the download. The small test fixture is then
      // read by an independently installed ZIP parser for package assertions.
      const base = app === request ? baseURL : destinationUrl;
      const response = await fetch(`${base}${url}${input ? `?inputArtifactVersionId=${encodeURIComponent(input)}` : ""}`, { method: "POST" });
      expect(response.status, response.ok ? undefined : await response.text()).toEqual(200);
      const path = join(root, `published-${randomUUID()}.zip`);
      await pipeline(Readable.fromWeb(response.body!), createWriteStream(path, { flags: "wx" }));
      const { readFile } = await import("node:fs/promises");
      const buffer = await readFile(path);
      expect(Number(response.headers.get("content-length"))).toBe(buffer.length);
      const workspace = app === request ? pilot : targetPilot;
      // Client EOF can precede the server stream's close event and spool cleanup.
      await expect.poll(async () => (await readdir(workspace.directory)).filter(name => name.startsWith("deferred-publication-"))).toEqual([]);
      const inspected = await verify(app, path);
      await expect(inspected).toBeOK();
      const checked = await inspected.json();
      const files = unzipSync(buffer);
      const manifest = JSON.parse(Buffer.from(files["manifest.json"]!).toString()) as DeferredManifest;
      expect(checked.manifest).toEqual(manifest);
      expect(response.headers.get("x-cyoa-archive-sha256")).toBe(sha256(buffer));
      expect(checked.archiveSha256).toBe(sha256(buffer));
      expect(response.headers.get("x-cyoa-artifact-fingerprint")).toBe(manifest.identities.release);
      const records = Object.entries(files).filter(([name]) => name.startsWith("presentation/shard-"))
        .flatMap(([, data]) => JSON.parse(Buffer.from(data).toString()).records as any[]);
      return { files, records, manifest, buffer, counts: checked.counts, game: parseDeferredGameplay(files["gameplay.json"]!) };
    };

    const legacy = await exportBundle(request);
    expect(legacy.counts).toMatchObject({ scenes: 1, maps: 1, artworkVersions: 1, artworkObjects: 1, references: 2 });
    expect(legacy.files["index.html"]).toBeUndefined();

    // Only this disposable library enters the previously accepted binary read path.
    const db = pilot.open();
    try {
      const store = artworkBinaryStore(db)!;
      store.beginMigration(projectId);
      while (store.copyMigrationBatch(projectId, 4)) { /* Bounded pilot batches only. */ }
      store.finishMigration(projectId);
      expect(store.originalAvailability(projectId, inline.versionId)).toBe("legacy-unavailable");
    } finally { db.close(); }
    const original = privatePng(image);
    const portrait = await approve(await importCandidate("private-b11-source.png", original, {
      title: "Approved rehearsal", credit: "Exact portrait credit",
      designation: { role: "portrait", characterId: "character-protagonist", expressionKey: "calm" },
    }));
    const orphan = await approve(await importCandidate("private-unused-name.png", fixtureImage(81, 57, true)));
    const defaultSlot = { kind: "portrait", characterId: "character-protagonist", expressionKey: "calm" };
    const setDefault = async (ref: Pin) => {
      const change = { slot: defaultSlot, image: ref };
      const review = await call("review_scene_default", { projectId, change });
      await call("apply_scene_default", { projectId, change, fingerprint: review.fingerprint, approved: true, operationId: randomUUID() });
    };
    await setDefault(portrait);
    const selection = [{ passageId: opening, portraits: [{ characterId: "character-protagonist", expressionKey: "calm", position: "left" }] }];
    const batch = await call("review_scene_batch", { projectId, selection });
    await call("apply_scene_batch", { projectId, selection, fingerprint: batch.fingerprint, approved: true, operationId: randomUUID() });
    const ready = await call("publication_readiness", { projectId });
    expect(ready.ready, JSON.stringify(ready)).toBe(true);
    const historical = await call("compile_game", { projectId, headFingerprint: ready.headFingerprint, fingerprint: ready.fingerprint,
      approved: true, operationId: randomUUID() });
    const nativeHistory = () => {
      const db = pilot.open();
      try {
        return db.prepare("SELECT id FROM artifact_versions WHERE project_id=? AND artifact_type IN ('native-compilation-input','native-build') ORDER BY id")
          .all(projectId).map(record => record.id);
      } finally { db.close(); }
    };
    const historyBefore = nativeHistory();
    expect(historyBefore.length).toBeGreaterThan(0);
    const pinned = await exportBundle(request, historical.inputVersionId);
    expect(pinned.counts).toMatchObject({ scenes: 1, maps: 1, artworkVersions: 2, artworkObjects: 1, references: 3 });
    expect(pinned.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "artwork", versionId: portrait.versionId, digest: sha256(image), credit: "Exact portrait credit" }),
      expect.objectContaining({ kind: "scene", background: inline.versionId, portraits: [expect.objectContaining({ image: portrait.versionId })] }),
      expect.objectContaining({ kind: "map", locationId: "town", image: inline.versionId }),
    ]));
    expect(Buffer.from(pinned.files[`media/${sha256(image)}.png`]!)).toEqual(image);
    expect(pinned.records.some(record => record.versionId === orphan.versionId)).toBe(false);
    for (const forbidden of ["private-b11-source.png", "private-legacy-name.png", "private-authoring-marker-B11", "provenance", "thumbnailSha256", sha256(original)]) {
      expect(pinned.buffer.includes(forbidden)).toBe(false);
    }
    const binaryDb = pilot.open();
    try {
      const store = artworkBinaryStore(binaryDb)!;
      expect(store.readOriginal(projectId, portrait.assetId, portrait.versionId)).toEqual(original);
      expect(store.readOriginal(projectId, orphan.assetId, orphan.versionId)).toEqual(fixtureImage(81, 57, true));
      // Creator's binary store blocks deletion of a committed display edge.
      // The protocol test separately injects a missing edge into its disposable resolver.
      expect(() => binaryDb.prepare("DELETE FROM artwork_binary_edges WHERE project_id=? AND version_id=? AND role='display'")
        .run(projectId, portrait.versionId)).toThrow("image_binary_role_immutable");
    } finally { binaryDb.close(); }

    const sharedOriginalAndDisplay = fixtureImage(66, 46, true);
    const next = await importCandidate("current-candidate.png", sharedOriginalAndDisplay);
    const scene = (await call("read_scene", { projectId, passageId: opening })).scene;
    const refused = await invoke("review_scene", { projectId, scene: { ...scene, background: next } });
    expect(refused.isError).toBe(true);
    const newBackground = await approve(next);
    const newerPortrait = await approve(await call("revise_asset", { projectId, assetId: portrait.assetId,
      expectedVersionId: portrait.versionId, operationId: randomUUID(), approved: true,
      metadata: { ...imageMetadata, title: "New portrait approval", credit: "New credit",
        designation: { role: "portrait", characterId: "character-protagonist", expressionKey: "calm" } },
    }));
    await setDefault(newerPortrait);
    await applyScene(newBackground);
    await setWorld({ ...world, locations: world.locations.map(location => location.id === "town" ? { ...location, mapImage: newBackground } : location) });
    const changed = await exportBundle(request);
    const currentDb = pilot.open();
    try {
      expect(artworkBinaryStore(currentDb)!.readOriginal(projectId, newBackground.assetId, newBackground.versionId)).toEqual(sharedOriginalAndDisplay);
    } finally { currentDb.close(); }
    expect(Buffer.from(changed.files[`media/${sha256(sharedOriginalAndDisplay)}.png`]!)).toEqual(sharedOriginalAndDisplay);
    expect(changed.buffer.includes("current-candidate.png")).toBe(false);
    expect(changed.manifest.identities.gameplay).toBe(pinned.manifest.identities.gameplay);
    expect(changed.manifest.save.compatibilityId).toBe(pinned.manifest.save.compatibilityId);
    expect(changed.manifest.identities.presentation).not.toBe(pinned.manifest.identities.presentation);
    expect(changed.records.some(record => record.versionId === newerPortrait.versionId)).toBe(false);
    expect(changed.records.some(record => record.versionId === portrait.versionId)).toBe(true);
    expect((await exportBundle(request, historical.inputVersionId)).buffer).toEqual(pinned.buffer);

    const before = await openDeferredPlayer(pinned.game), after = await openDeferredPlayer(changed.game);
    const start = before.start();
    const wait = { kind: "wait-until", targetMinutes: 1440 } as const;
    const acceptance = before.preflightWorld(start, wait);
    expect(acceptance.ready).toBe(true);
    const state = before.actWorld(start, wait, acceptance.fingerprint).session;
    expect(state.state.world?.minutes).toBe(1440);
    const resumed = after.restore(before.save(state));
    expect(resumed.state).toEqual(state.state);
    expect(after.rewind(resumed).state).toEqual(start.state);
    expect(() => after.restore(before.save(start).native)).toThrow("deferred_save_profile_incompatible");

    const backup = await request.post(`/api/projects/${projectId}/recovery/backups?mode=privacy-redacted`);
    await expect(backup).toBeOK();
    const receipt = await backup.json();
    expect(receipt.record.exportMode).toBe("privacy-redacted");
    const archive = await request.get(`${receipt.downloadUrl}?mode=privacy-redacted`);
    await expect(archive).toBeOK();
    const restored = await destination.post("/api/recovery/streaming-backups/restore", {
      headers: { "x-cyoa-recovery-operation": randomUUID(), "x-cyoa-recovery-digest": receipt.record.archiveSha256, "x-cyoa-recovery-project": projectId },
      multipart: { file: { name: "redacted.zip", mimeType: "application/zip", buffer: await archive.body() } },
    });
    expect(restored.status(), await restored.text()).toBe(201);
    const redactedDb = targetPilot.open();
    try {
      const store = artworkBinaryStore(redactedDb)!;
      expect(store.originalAvailability(projectId, portrait.versionId)).toBe("redacted");
      expect(store.originalAvailability(projectId, inline.versionId)).toBe("legacy-unavailable");
    } finally { redactedDb.close(); }
    const redacted = await exportBundle(destination);
    expect(redacted.manifest.identities.gameplay).toBe(changed.manifest.identities.gameplay);
    expect(redacted.manifest.identities.presentation).toBe(changed.manifest.identities.presentation);
    expect(redacted.buffer.includes("private-authoring-marker-B11")).toBe(false);

    const media = `media/${sha256(image)}.png`;
    const corrupted = Buffer.from(pinned.files[media]!);
    corrupted[corrupted.length - 20] = corrupted[corrupted.length - 20]! ^ 1;
    await test.step("Play the historical Creator release in the separate B1.2 renderer", async () => {
      const playerKit = "/api/pilot/deferred-publications/player-v1";
      const ordinary = await playwright.request.newContext({ baseURL: "http://127.0.0.1:3100" });
      try { expect((await ordinary.get(playerKit)).status()).toBe(404); }
      finally { await ordinary.dispose(); }
      expect((await request.get(playerKit, { headers: { host: "example.invalid" } })).status()).toBe(403);
      const kit = await request.get(playerKit);
      await expect(kit).toBeOK();
      const files = unzipSync(await kit.body());
      expect(Object.keys(files).sort()).toEqual(["assets/deferred-player-v1.css", "assets/deferred-player-v1.js", "index.html"]);
      await playDeferredRelease(browser, root, files, pinned.files, changed.files, media, corrupted);
    });

    const unsupported = encodeDeferredDocument({ ...pinned.manifest, schemaVersion: 2 });
    const mutated: Record<string, Uint8Array>[] = [
      { ...pinned.files, [media]: corrupted }, // Valid ZIP CRC with a wrong media digest.
      { ...pinned.files, "media/extra.html": Buffer.from("<!doctype html>canary") },
      { ...pinned.files, "manifest.json": unsupported },
    ];
    const { [media]: _removed, ...missingMedia } = pinned.files;
    mutated.push(missingMedia);
    for (const files of mutated) {
      const path = await buildStoredVariant(root, files);
      expect((await verify(request, path)).status()).toBe(400);
    }
    const truncated = join(root, "truncated.zip");
    await writeFile(truncated, pinned.buffer.subarray(0, -1));
    expect((await verify(request, truncated)).status()).toBe(400);
    const spools = async () => (await readdir(pilot.directory)).filter(name => name.startsWith("deferred-publication-"));
    await expect.poll(spools).toEqual([]);
    const abort = new AbortController();
    const partial = new PassThrough();
    const pending = fetch(`${baseURL}/api/pilot/deferred-publications/verify`, {
      method: "POST", headers: { "content-type": "multipart/form-data; boundary=cancel-b11" },
      duplex: "half", body: Readable.toWeb(partial), signal: abort.signal,
    } as RequestInit & { duplex: "half" });
    const aborted = pending.catch(error => error as Error);
    try {
      partial.write('--cancel-b11\r\nContent-Disposition: form-data; name="file"; filename="partial.zip"\r\nContent-Type: application/zip\r\n\r\n');
      partial.write(pinned.buffer.subarray(0, 512));
      await expect.poll(spools).toHaveLength(1);
      expect((await request.post(url)).status()).toBe(503);
    } finally {
      abort.abort();
      partial.destroy();
    }
    expect(await aborted).toMatchObject({ name: "AbortError" });
    await expect.poll(spools).toEqual([]);
    expect(nativeHistory()).toEqual(historyBefore);
    const evidence = (item: typeof pinned) => ({ bytes: item.buffer.length, archiveSha256: sha256(item.buffer),
      identities: item.manifest.identities, counts: item.counts });
    const report = testInfo.outputPath("b11-disposable-evidence.json");
    await writeFile(report, JSON.stringify({
      inlineLibrary: evidence(legacy), historicalApprovedInput: evidence(pinned), currentArtRevision: evidence(changed),
      redactedRestore: evidence(redacted), historyCount: historyBefore.length, invalidPackagesRejected: mutated.length + 1,
      repeatHistoricalArchiveIdentical: true, candidateAssignmentRefused: true, mediaDigestsWithSharedPins: 1, sharedDisplayEdgeImmutable: true,
      redactedOriginalUnavailable: true, legacyOriginalUnavailable: true, exactOriginalRetainedDuringSourceTest: true,
      sharedOriginalAndDisplayIncludedOnlyThroughApprovedDisplay: true,
      worldMinutesAfterWait: state.state.world?.minutes, crossVisualSaveRestored: true,
      uploadCanceled: true, parallelPilotRequestRefused: true, remainingSpools: 0,
      browserRenderer: { pilotKitOnly: true, offlineHistoricalArtwork: true, mapArtwork: true, folderMoveAndReconnect: true,
        crossReleaseReconnectRefused: true, crossVisualAutosaveAndManualLoad: true, rawNativeAutosaveRefused: true,
        sameLengthCorruptionAndMissingArtwork: true, retryAndExactDigestDeduplication: true,
        damagedCoreRefused: true, sessionOnlyStorageFallback: true },
    }, null, 2) + "\n");
    await testInfo.attach("B1.1 sanitized disposable evidence", { path: report, contentType: "application/json" });
  } finally {
    await Promise.all(contexts.map(context => context.dispose()));
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }));
    await rm(root, { recursive: true, force: true });
  }
});

async function extractFiles(root: string, files: Record<string, Uint8Array>) {
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
}

async function playDeferredRelease(browser: Browser, root: string, kit: Record<string, Uint8Array>,
  historical: Record<string, Uint8Array>, repack: Record<string, Uint8Array>, media: string, corrupted: Uint8Array) {
  const launcher = join(root, "local player");
  const first = join(root, "historical artwork");
  const moved = join(root, "moved artwork");
  const second = join(root, "updated artwork");
  await Promise.all([extractFiles(launcher, kit), extractFiles(first, historical), extractFiles(second, repack)]);
  const local = await browser.newContext({ offline: true, viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await local.newPage();
    page.setDefaultTimeout(8_000);
    const remoteRequests: string[] = [];
    page.on("request", request => { if (request.url().startsWith("http")) remoteRequests.push(request.url()); });
    await page.goto(pathToFileURL(join(launcher, "index.html")).href);
    const chooser = page.locator("input[type=file]");
    await expect(chooser).toBeVisible();
    await chooser.setInputFiles(first);
    const scene = page.getByRole("region", { name: "Illustrated scene" });
    await expect(scene.locator("canvas")).toHaveCount(2);
    await scene.getByText("Artwork credits", { exact: true }).click();
    await expect(scene.getByText(/Exact portrait credit/)).toBeVisible();
    const world = page.getByRole("navigation", { name: "World views" });
    await world.getByRole("button", { name: "Map", exact: true }).click();
    await expect(page.getByRole("region", { name: "World map" }).locator("canvas")).toHaveCount(1);
    await expect(scene.locator("canvas")).toHaveCount(0);
    await page.getByRole("button", { name: /Back to (exploration|decisions)/ }).click();
    await expect(scene.locator("canvas")).toHaveCount(2);

    await world.getByRole("button", { name: "Explore", exact: true }).click();
    await page.getByText("Wait…", { exact: true }).click();
    await page.getByRole("button", { name: "Wait until…" }).click();
    await page.getByRole("button", { name: "Next midnight" }).click();
    await page.getByRole("button", { name: "Confirm wait" }).click();
    await expect(page.getByText("Progress autosaved.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Continue after result" }).click();
    await page.getByText("Game menu", { exact: true }).click();
    await page.getByRole("button", { name: "Save game", exact: true }).click();
    await page.getByLabel("Save name").fill("Historical night");
    await page.getByRole("button", { name: "Create save" }).click();
    await expect(page.getByText("Saved “Historical night”.", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Disconnect publication folder" }).click();
    await expect(scene.locator("canvas")).toHaveCount(0);
    await rename(first, moved);
    await chooser.setInputFiles(second);
    await expect(page.getByRole("alert")).toContainText("different release");
    await expect(scene.locator("canvas")).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "World views" })).toBeVisible();
    await rm(join(moved, media));
    await chooser.setInputFiles(moved);
    await expect(page.getByText("Publication folder connected.")).toBeVisible();
    await expect(scene.getByText("Some scene artwork is unavailable.")).toBeVisible();
    await writeFile(join(moved, media), historical[media]!);
    await chooser.setInputFiles(moved);
    await expect(scene.locator("canvas")).toHaveCount(2);

    // Reopen through the same launcher and choose a visual repack explicitly.
    await page.reload();
    await expect(chooser).toBeVisible();
    await chooser.setInputFiles(second);
    await expect(page.getByText("Autosave restored.", { exact: true })).toBeVisible();
    await page.getByText("Game menu", { exact: true }).click();
    await page.getByRole("button", { name: "Load game" }).click();
    await expect(page.getByRole("dialog").getByText("Historical night")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Load", exact: true }).click();
    await expect(page.getByText("Loaded “Historical night”.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Rewind", exact: true }).click();
    await expect(page.getByText("Rewound and autosaved.", { exact: true })).toBeVisible();
    const storedProfile = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("story-to-cyoa-deferred-player-v1", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise<string>((resolve, reject) => {
          const tx = db.transaction("autosaves", "readwrite");
          const saves = tx.objectStore("autosaves");
          const cursor = saves.openCursor();
          let profile = "missing";
          cursor.onsuccess = () => {
            const record = cursor.result;
            if (record) {
              profile = record.value.schemaId;
              record.update(record.value.native); // A valid raw native save must never pass the deferred envelope gate.
            }
          };
          tx.oncomplete = () => resolve(profile);
          tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    });
    expect(storedProfile).toBe("cyoa.deferred-save");
    await page.reload();
    await chooser.setInputFiles(second);
    await expect(page.getByText("Saved progress needs attention.")).toBeVisible();
    expect(remoteRequests).toEqual([]);
  } finally { await local.close(); }

  const hosted = await browser.newContext();
  try {
    const page = await hosted.newPage();
    page.setDefaultTimeout(8_000);
    const prefix = "http://127.0.0.1:41239/releases/historical/";
    let damage: "corrupt" | "missing" | "healthy" = "corrupt";
    let damagedCore = false;
    const brokenGameplay = Buffer.from(historical["gameplay.json"]!);
    brokenGameplay[50] = brokenGameplay[50]! ^ 1;
    const requests: string[] = [];
    await page.route(`${prefix}**`, async route => {
      const path = route.request().url().slice(prefix.length);
      requests.push(path);
      const body = damagedCore && path === "gameplay.json" ? brokenGameplay
        : path === media && damage !== "healthy" ? (damage === "corrupt" ? corrupted : undefined) : historical[path] ?? kit[path];
      const contentType = path === "index.html" ? "text/html" : path.endsWith(".css") ? "text/css" : path.endsWith(".js") ? "text/javascript"
        : path.endsWith(".png") ? "image/png" : "application/json";
      await route.fulfill({ status: body ? 200 : 404, contentType, body: body ? Buffer.from(body) : "" });
    });
    await page.goto(prefix + "index.html");
    const scene = page.getByRole("region", { name: "Illustrated scene" });
    await expect(scene.getByText("Some scene artwork is unavailable.")).toBeVisible();
    await expect(scene.getByText("Red signal tower beside blue water").first()).toBeVisible();
    await expect(scene.locator("canvas")).toHaveCount(0);
    expect(new Set(requests.filter(path => path.startsWith("media/")))).toEqual(new Set([media]));
    const retry = scene.getByRole("button", { name: "Retry scene artwork" });
    damage = "missing";
    await retry.click();
    await expect(retry).toBeVisible();
    await expect(scene.locator("canvas")).toHaveCount(0);
    damage = "healthy";
    const reads = requests.filter(path => path === media).length;
    await retry.click();
    await expect(scene.locator("canvas")).toHaveCount(2);
    expect(requests.filter(path => path === media)).toHaveLength(reads + 1);
    await expect(scene).toBeFocused();

    damagedCore = true;
    await page.reload();
    await expect(page.getByRole("alert")).toHaveText("Publication file failed its integrity check.");
    await expect(page.getByRole("navigation", { name: "World views" })).toHaveCount(0);

    damagedCore = false;
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, "indexedDB", { get: () => { throw new DOMException("Storage disabled", "SecurityError"); } });
    });
    await page.reload();
    await expect(page.getByText(/Browser save storage is unavailable/)).toBeVisible();
    await expect(scene.locator("canvas")).toHaveCount(2);
    await page.getByText("Game menu", { exact: true }).click();
    await page.getByRole("button", { name: "Save game", exact: true }).click();
    await page.getByLabel("Save name").fill("Session-only save");
    await page.getByRole("button", { name: "Create save" }).click();
    await expect(page.getByText("Saved “Session-only save”.")).toBeVisible();
  } finally { await hosted.close(); }
}
