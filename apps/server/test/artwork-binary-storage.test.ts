import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { IMAGE_ASSET_LIMITS } from "@story-to-cyoa/domain";
import {
  ArtworkStoragePilot, ImageAssetRepository, PortableProjectRepository, ProjectRepository, artworkBinaryStore,
  databaseSchemaVersion, encodeAssetPng, imageSha256, migrate as migratePublicDatabase, openDatabase, rebuildArtworkIndex, transaction, type StoryDatabase,
} from "@story-to-cyoa/persistence";
import { AssetLibraryService } from "../src/services/asset-library-service.js";
import { PublicationExportService } from "../src/services/publication-export-service.js";
import { buildApp } from "../src/app.js";
import * as preparation from "../src/services/image-asset-preparation.js";
import { fixtureImage, imageMetadata } from "../../../e2e/helpers/image-assets.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function temp() {
  const directory = mkdtempSync(join(tmpdir(), "cyoa-a21-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function connect(pilot: ArtworkStoragePilot) {
  const db = pilot.open();
  cleanup.push(() => db.isOpen && db.close());
  return { db, store: artworkBinaryStore(db)!, repository: new ImageAssetRepository(db) };
}

function migrate(db: StoryDatabase, projectId: string) {
  const store = artworkBinaryStore(db)!;
  store.beginMigration(projectId);
  while (store.copyMigrationBatch(projectId, 2)) { /* Bounded copy. */ }
  store.finishMigration(projectId);
}

function project(db: StoryDatabase) { return new ProjectRepository(db).create("Disposable Harbor", randomUUID(), "long-form").id; }
function input(projectId: string) { return { projectId, operationId: randomUUID(), approved: true, metadata: imageMetadata }; }
function preview(projectId: string, digest: string) { return `/api/long-form/projects/${projectId}/assets/files/${digest}`; }
function bodyPath(db: StoryDatabase, pilot: ArtworkStoragePilot, projectId: string, digest: string) {
  const row = db.prepare("SELECT namespace FROM artwork_binary_projects WHERE project_id=?").get(projectId);
  return join(pilot.directory, "objects", String(row!.namespace), digest.slice(0, 2), digest);
}

function canon(db: StoryDatabase, projectId: string) {
  return {
    history: db.prepare("SELECT * FROM artifact_versions WHERE project_id=? ORDER BY id").all(projectId),
    approval: db.prepare("SELECT * FROM artifact_version_approvals WHERE project_id=? ORDER BY version_id").all(projectId),
    receipts: db.prepare(`SELECT m.id,m.metadata_json FROM messages m JOIN conversations c ON m.conversation_id=c.id
      WHERE c.project_id=? AND json_type(m.metadata_json,'$.assetOperation') IS NOT NULL ORDER BY m.id`).all(projectId),
  };
}

function projection(db: StoryDatabase, projectId: string) {
  return ["artwork_versions", "artwork_files", "artwork_assignments", "artwork_bindings"].map((table) =>
    db.prepare(`SELECT * FROM ${table} WHERE project_id=? ORDER BY 1,2,3,4,5`).all(projectId));
}

function assertIndex(db: StoryDatabase, projectId: string) {
  const before = projection(db, projectId);
  rebuildArtworkIndex(db);
  expect(projection(db, projectId)).toEqual(before);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

function crash(pilot: ArtworkStoragePilot, directory: string, phase: "import" | "migration", boundary: string, args: unknown) {
  const path = join(directory, "child-input.json");
  writeFileSync(path, JSON.stringify(args));
  const worker = fileURLToPath(new URL("./fixtures/artwork-binary-crash.mjs", import.meta.url));
  const killed = spawnSync(process.execPath, [worker, pilot.directory, phase, boundary, path], { encoding: "utf8", timeout: 30_000 });
  expect(killed.error, killed.stderr).toBeUndefined();
  expect(killed.status, killed.stderr).toBe(73);
}

it.each(["staged", "file-flushed", "linked", "promoted", "registry", "indexed", "committed"])(
  "reopens after abrupt process exit at import boundary %s", async (boundary) => {
    const directory = temp(), pilot = ArtworkStoragePilot.create(directory);
    const first = connect(pilot), projectId = project(first.db);
    const bytes = fixtureImage(120, 90);
    const oldInput = input(projectId);
    const old = await new AssetLibraryService(first.db).upload(oldInput, fixtureImage(6, 7, true), "prior.png", "image/png");
    migrate(first.db, projectId);
    const before = canon(first.db, projectId), indexedBefore = projection(first.db, projectId);
    first.db.close();

    const binding = input(projectId), child = { binding, bytes: bytes.toString("base64") };
    crash(pilot, directory, "import", boundary, child);
    const { db, store, repository } = connect(ArtworkStoragePilot.reopen(pilot.directory));
    const afterCrash = canon(db, projectId);
    const visible = boundary === "committed";
    expect(repository.list(projectId).total).toBe(visible ? 2 : 1);
    if (!visible) {
      expect(afterCrash).toEqual(before);
      expect(projection(db, projectId)).toEqual(indexedBefore);
    }
    expect(repository.head(projectId, old.assetId)?.id).toBe(old.versionId);
    expect(store.recoveryState(projectId).operations).toHaveLength(visible ? 0 : 1);
    assertIndex(db, projectId);
    const service = new AssetLibraryService(db);
    const result = await service.upload(binding, bytes, "crash.png", "image/png");
    expect(await service.upload(binding, bytes, "crash.png", "image/png")).toEqual(result);
    await expect(service.upload({ ...binding, metadata: { ...imageMetadata, title: "Conflicting request" } }, bytes, "crash.png", "image/png")).rejects.toThrow("image_operation_id_conflict");
    expect(store.readOriginal(projectId, result.assetId, result.versionId)).toEqual(bytes);
    expect(repository.list(projectId).total).toBe(2);
    expect(canon(db, projectId).receipts).toHaveLength(2);
    if (visible) expect(canon(db, projectId)).toEqual(afterCrash);
    expect(store.reconcile(projectId, Date.now() + 1)).toEqual({ removed: 0, ambiguous: [] });
    assertIndex(db, projectId);
  },
);

it.each(["file-flushed", "linked", "promoted", "copy-recorded", "registry", "before-cutover", "cutover-committed"])(
  "recovers an interrupted migration at %s and rolls back to intact inline bytes", async (boundary) => {
    const directory = temp(), pilot = ArtworkStoragePilot.create(directory), first = connect(pilot);
    const projectId = project(first.db), service = new AssetLibraryService(first.db);
    const bytes = fixtureImage(360, 270), candidate = await service.upload(input(projectId), bytes, "legacy.png", "image/png");
    const previewBefore = service.file(projectId, service.read(projectId, candidate.assetId).selected.image.sha256);
    const raw = canon(first.db, projectId);
    const indexed = projection(first.db, projectId);
    const jobId = first.store.beginMigration(projectId);
    first.db.close();
    crash(pilot, directory, "migration", boundary, { projectId });
    const { db, store } = connect(ArtworkStoragePilot.reopen(pilot.directory));
    const committed = boundary === "cutover-committed";
    expect(store.active(projectId)).toBe(committed);
    expect(store.recoveryState(projectId).operations).toHaveLength(committed ? 0 : 1);
    expect(canon(db, projectId)).toEqual(raw);
    expect(projection(db, projectId)).toEqual(indexed);
    assertIndex(db, projectId);
    expect(new AssetLibraryService(db).file(projectId, previewBefore.sha256)).toEqual(previewBefore);
    if (!committed) {
      while (store.copyMigrationBatch(projectId, 1)) { /* Resume the old journal. */ }
      store.finishMigration(projectId);
    }
    store.finishMigration(projectId, jobId);
    expect(store.recoveryState(projectId).cutovers).toEqual([expect.objectContaining({ id: jobId, rolled_back_at: null })]);
    const lease = store.lease(projectId);
    store.rollback(projectId);
    expect(store.reconcile(projectId, Date.now() + 1).removed).toBe(0);
    const snapshot = store.recoveryState(projectId);
    expect(snapshot.cutovers[0]?.rolled_back_at).toEqual(expect.any(String));
    lease();
    // The abruptly terminated child can leave a conservative durable lease.
    for (const id of store.recoveryState(projectId).leases) store.releaseLease(projectId, id);
    expect(store.reconcile(projectId, Date.now() + 1).removed).toBeGreaterThan(0);
    expect(store.usage(projectId).total).toBe(0);
    expect(canon(db, projectId)).toEqual(raw);
    expect(new AssetLibraryService(db).file(projectId, previewBefore.sha256)).toEqual(previewBefore);
    assertIndex(db, projectId);
  },
);

it("rejects changed migration sources, protects a leased snapshot, and leaves unknown material quarantined", async () => {
  const pilot = ArtworkStoragePilot.create(temp()), { db, store } = connect(pilot), projectId = project(db);
  const service = new AssetLibraryService(db);
  const candidate = await service.upload(input(projectId), fixtureImage(), "harbor.png", "image/png");
  store.beginMigration(projectId);
  expect(store.copyMigrationBatch(projectId, 1)).toBe(1);
  const copied = db.prepare("SELECT digest FROM artwork_binary_intents WHERE project_id=? AND ready=1").get(projectId)!;
  const owned = bodyPath(db, pilot, projectId, String(copied.digest));
  const unknown = join(dirname(owned), `${String(copied.digest).slice(0, 2)}${"1".repeat(62)}`);
  writeFileSync(unknown, "unrecognized by registry");
  await service.call("revise_asset", { ...input(projectId), assetId: candidate.assetId, expectedVersionId: candidate.versionId, metadata: { ...imageMetadata, title: "Concurrent edit" } });
  expect(() => store.finishMigration(projectId)).toThrow("image_binary_migration_source_changed");
  expect(store.active(projectId)).toBe(false);
  const lease = store.lease(projectId);
  expect(store.reconcile(projectId, Date.now() + 1)).toEqual({ removed: 0, ambiguous: [] });
  expect(existsSync(owned)).toBe(true);
  lease();
  expect(store.reconcile(projectId, Date.now() + 1)).toEqual({ removed: 1, ambiguous: [unknown.split("/").at(-1)] });
  expect(readFileSync(unknown, "utf8")).toBe("unrecognized by registry");
  expect(existsSync(owned)).toBe(false);
  migrate(db, projectId);
  assertIndex(db, projectId);
});

it("uses exact originals from browser and staged PNG, JPEG and WebP without widening preview capabilities", async () => {
  const directory = temp(), pilot = ArtworkStoragePilot.create(directory), { db, store, repository } = connect(pilot);
  const firstProject = project(db), secondProject = project(db);
  const stage = join(directory, "staged");
  mkdirSync(stage);
  const service = new AssetLibraryService(db, stage);
  // A legacy source can have exactly the same digest as its retained display. It is still unavailable.
  const canonical = encodeAssetPng(2, 1, Buffer.from([5, 40, 90, 255, 30, 70, 125, 255]));
  const legacy = await service.upload(input(firstProject), Buffer.from(canonical.base64, "base64"), "legacy.png", "image/png");
  expect(repository.version(firstProject, legacy.versionId).content).toMatchObject({ fileSha256: canonical.sha256, provenance: { sourceSha256: canonical.sha256 } });
  migrate(db, firstProject);
  migrate(db, secondProject);
  expect(service.read(firstProject, legacy.assetId).selected.originalAvailability).toBe("legacy-unavailable");
  expect(() => store.readOriginal(firstProject, legacy.assetId, legacy.versionId)).toThrow("image_binary_original_unavailable");
  const app = buildApp({ artworkStoragePilot: pilot });
  cleanup.push(() => app.close());
  const get = (url: string) => app.inject({ method: "GET", url, headers: { host: "localhost" } });
  let lastSource = Buffer.alloc(0);
  for (const format of ["png", "jpeg", "webp"] as const) {
    const marker = `private-artwork-${format}-metadata`;
    const source = await sharp({ create: { width: 43, height: 17, channels: 3, background: [34, 82, 151] } })
      .withMetadata({ orientation: 6 }).withExifMerge({ IFD0: { ImageDescription: marker } }).toFormat(format).toBuffer();
    const digest = imageSha256(source), filename = `private-source.${format}`, boundary = "test-artwork-a21";
    expect(source.includes(marker)).toBe(true);
    const uploadInput = input(firstProject);
    const uploadResponse = await app.inject({ method: "POST", url: `/api/long-form/projects/${firstProject}/assets/candidates`,
      headers: { host: "localhost", "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify(uploadInput)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/${format}\r\n\r\n`),
        source, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect(uploadResponse.statusCode, uploadResponse.body).toBe(201);
    const candidate = uploadResponse.json() as { assetId: string; versionId: string };
    const read = service.read(firstProject, candidate.assetId).selected;
    expect(read.originalAvailability).toBe("available");
    expect(read.image).toMatchObject({ width: 17, height: 43 });
    expect(read.thumbnail).toMatchObject({ width: 17, height: 43 });
    expect(read.image.sha256).not.toBe(digest);
    const display = await get(read.image.url);
    expect(display.statusCode).toBe(200);
    expect(display.headers["cache-control"]).toBe("private, no-store");
    expect(imageSha256(display.rawPayload)).toBe(read.image.sha256);
    expect(display.rawPayload.includes(marker)).toBe(false);
    expect((await get(preview(firstProject, digest))).statusCode).toBe(404);
    expect((await get(preview(secondProject, read.image.sha256))).statusCode).toBe(404);
    expect(store.readOriginal(firstProject, candidate.assetId, candidate.versionId)).toEqual(source);
    expect(() => store.readOriginal(secondProject, candidate.assetId, candidate.versionId)).toThrow("original_unavailable");

    writeFileSync(join(stage, filename), source);
    const stagedInput = { ...input(firstProject), filename, sourceSha256: digest };
    const beforeReuse = store.usage(firstProject);
    const staged = await service.call("import_staged_asset", stagedInput) as typeof candidate;
    unlinkSync(join(stage, filename));
    expect(await service.call("import_staged_asset", stagedInput)).toEqual(staged);
    expect(store.readOriginal(firstProject, staged.assetId, staged.versionId)).toEqual(source);
    expect(store.usage(firstProject)).toEqual(beforeReuse);

    const revision = await service.call("revise_asset", { ...input(firstProject), assetId: candidate.assetId, expectedVersionId: candidate.versionId }) as typeof candidate;
    const review = service.review(firstProject, revision.assetId, revision.versionId);
    const approve = { ...input(firstProject), assetId: revision.assetId, versionId: revision.versionId, fingerprint: review.fingerprint };
    const { metadata: _metadata, ...approvalInput } = approve;
    const approved = await service.call("approve_asset", approvalInput) as typeof candidate;
    expect(await service.call("approve_asset", approvalInput)).toEqual(approved);
    expect(store.readOriginal(firstProject, approved.assetId, approved.versionId)).toEqual(source);
    expect(store.usage(firstProject)).toEqual(beforeReuse);

    const second = await service.upload(input(secondProject), source, filename, `image/${format}`);
    expect(store.readOriginal(secondProject, second.assetId, second.versionId)).toEqual(source);
    expect(bodyPath(db, pilot, firstProject, digest)).not.toBe(bodyPath(db, pilot, secondProject, digest));
    expect(readFileSync(bodyPath(db, pilot, secondProject, digest))).toEqual(source);
    lastSource = source;
  }
  const sourceDigest = imageSha256(lastSource), sourcePath = bodyPath(db, pilot, firstProject, sourceDigest);
  const prior = await service.upload(input(firstProject), lastSource, "replacement.webp", "image/webp");
  const replacement = await service.upload({ ...input(firstProject), assetId: prior.assetId, expectedVersionId: prior.versionId },
    Buffer.from(canonical.base64, "base64"), "same-as-display.png", "image/png");
  expect(store.readOriginal(firstProject, prior.assetId, prior.versionId)).toEqual(lastSource);
  expect(store.readOriginal(firstProject, replacement.assetId, replacement.versionId)).toEqual(Buffer.from(canonical.base64, "base64"));
  expect((await get(preview(firstProject, canonical.sha256))).statusCode).toBe(200);
  const usage = store.usage(firstProject);
  expect(usage.roles).toHaveLength(3);
  expect(usage.roles.reduce((bytes, row) => bytes + Number(row.bytes), 0)).toBeGreaterThan(Number(usage.total));

  const portable = new PortableProjectRepository(db);
  const publication = new PublicationExportService(portable, undefined);
  expect(() => publication.exportPortable(firstProject)).toThrow("full_recovery_required");
  expect(() => publication.exportStudioPortable(firstProject)).toThrow("full_recovery_required");
  expect(() => publication.exportStudioPortable(firstProject, "privacy-redacted")).toThrow("full_recovery_required");
  expect(() => new ProjectRepository(db).duplicate(firstProject)).toThrow("full_recovery_required");
  expect(() => store.rollback(firstProject)).toThrow("full_recovery_required");
  const catalogue = (await get(`/api/long-form/projects/${firstProject}/assets`)).body;
  expect(catalogue).not.toMatch(/private-source|sourceSha256|ImageDescription|originalAvailability/);

  const rend = service.read(firstProject, prior.assetId).selected.image;
  const renditionPath = bodyPath(db, pilot, firstProject, rend.sha256);
  const rendition = readFileSync(renditionPath);
  writeFileSync(renditionPath, Buffer.alloc(rendition.length, 72));
  const corrupt = await get(rend.url);
  expect(corrupt.statusCode).toBe(500);
  expect(corrupt.json()).toMatchObject({ error: expect.stringContaining("image_binary_corrupt") });
  unlinkSync(renditionPath);
  const missing = await get(rend.url);
  expect(missing.statusCode).toBe(500);
  expect(missing.json()).toMatchObject({ error: expect.stringContaining("image_binary_missing") });
  symlinkSync(bodyPath(db, pilot, secondProject, rend.sha256), renditionPath);
  expect((await get(rend.url)).statusCode).toBe(500);
  unlinkSync(renditionPath);
  writeFileSync(renditionPath, rendition);
  db.prepare("DELETE FROM artwork_files WHERE project_id=? AND sha256=?").run(firstProject, rend.sha256);
  expect((await get(rend.url)).json()).toMatchObject({ error: expect.stringContaining("image_binary_index") });
  rebuildArtworkIndex(db);
  expect((await get(rend.url)).statusCode).toBe(200);
  unlinkSync(sourcePath);
  expect(() => store.readOriginal(firstProject, prior.assetId, prior.versionId)).toThrow("image_binary_missing");
  await expect(service.upload(input(firstProject), lastSource, "not-an-implicit-repair.webp", "image/webp")).rejects.toThrow("image_binary_missing");
  expect((await get(rend.url)).statusCode).toBe(200);
  expect(readFileSync(bodyPath(db, pilot, secondProject, sourceDigest))).toEqual(lastSource);
  assertIndex(db, firstProject);
}, 30_000);

it("keeps the normal database at A1 and backfills older supported copies before binary migration", async () => {
  const directory = temp();
  for (const version of [4, 19]) {
    const fixture = fileURLToPath(new URL(`../../../packages/persistence/test/fixtures/schema-v${version}.sqlite`, import.meta.url));
    const copy = join(directory, `historical-v${version}.sqlite`);
    copyFileSync(fixture, copy);
    const originalHash = imageSha256(readFileSync(copy));
    const pilot = ArtworkStoragePilot.create(directory, copy), { db, store } = connect(pilot);
    expect(databaseSchemaVersion(db)).toBe(24);
    const projectId = project(db);
    migrate(db, projectId);
    expect(store.active(projectId)).toBe(true);
    expect(imageSha256(readFileSync(copy))).toBe(originalHash);
    db.close();
    expect(() => openDatabase(join(pilot.directory, "creator.sqlite"))).toThrow("unsupported_future_schema");
  }
  const ordinary = openDatabase();
  cleanup.push(() => ordinary.close());
  expect(databaseSchemaVersion(ordinary)).toBe(23);
  expect(artworkBinaryStore(ordinary)).toBeUndefined();
  const projectId = project(ordinary);
  const service = new AssetLibraryService(ordinary);
  const candidate = await service.upload(input(projectId), fixtureImage(), "ordinary.png", "image/png");
  expect(service.read(projectId, candidate.assetId).selected.originalAvailability).toBeUndefined();
  expect(IMAGE_ASSET_LIMITS).toMatchObject({ assets: 200, versions: 2000, projectFileBytes: 80_000_000 });
});

it("preserves a committed candidate and A1 cursor after conflicting binary imports and a failed receipt", async () => {
  const pilot = ArtworkStoragePilot.create(temp()), { db, store, repository } = connect(pilot), projectId = project(db);
  const service = new AssetLibraryService(db);
  const prepared = { image: encodeAssetPng(1, 1, Buffer.from([50, 75, 90, 255])),
    provenance: { kind: "user-upload" as const, sourceName: "cursor.png", sourceSha256: "a".repeat(64), sourceMimeType: "image/png" as const,
      normalization: "oriented-srgb-rgba-png-v1" as const, providerCalls: 0 as const } };
  transaction(db, () => {
    for (let index = 0; index < 26; index++) repository.candidateInTransaction(projectId, { metadata: imageMetadata }, { ...prepared, thumbnail: prepared.image });
  });
  const cursor = repository.list(projectId).nextCursor!;
  expect(cursor).toEqual(expect.any(String));
  migrate(db, projectId);
  expect(() => repository.list(projectId, "", 0, {}, cursor)).not.toThrow();
  const old = repository.list(projectId).items[0]!;
  const replacing = { ...input(projectId), assetId: old.assetId, expectedVersionId: old.versionId };
  const original = fixtureImage(213, 141, true);
  const before = canon(db, projectId), index = projection(db, projectId);
  db.exec("CREATE TEMP TRIGGER fail_binary_receipt BEFORE INSERT ON messages WHEN json_type(NEW.metadata_json,'$.assetOperation') IS NOT NULL BEGIN SELECT RAISE(ABORT,'binary receipt failure'); END");
  await expect(service.upload(replacing, original, "receipt.png", "image/png")).rejects.toThrow("binary receipt failure");
  expect(canon(db, projectId)).toEqual(before);
  expect(projection(db, projectId)).toEqual(index);
  expect(() => repository.list(projectId, "", 0, {}, cursor)).not.toThrow();
  db.exec("DROP TRIGGER fail_binary_receipt");
  const changed = { ...replacing, operationId: randomUUID() };
  const results = await Promise.allSettled([
    service.upload(replacing, original, "receipt.png", "image/png"),
    service.upload(changed, fixtureImage(250, 155), "second.png", "image/png"),
  ]);
  const winner = results.find((result) => result.status === "fulfilled")!;
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")?.reason.message).toContain("image_asset_head_stale");
  expect(repository.head(projectId, old.assetId)?.id).toBe(winner.value.versionId);
  expect(repository.history(projectId, old.assetId)).toHaveLength(2);
  expect(canon(db, projectId).receipts).toHaveLength(1);
  expect(() => repository.list(projectId, "", 0, {}, cursor)).toThrow("image_catalogue_cursor_stale");
  const lease = store.lease(projectId);
  expect(store.reconcile(projectId, Date.now() + 1).removed).toBe(0);
  lease();
  expect(store.reconcile(projectId, Date.now() + 1).removed).toBeGreaterThan(0);
  expect(store.originalAvailability(projectId, winner.value.versionId)).toBe("available");
  assertIndex(db, projectId);
});

it("reserves the combined byte limit transactionally before creating any additional objects", async () => {
  const pilot = ArtworkStoragePilot.create(temp()), { db, store } = connect(pilot), projectId = project(db);
  migrate(db, projectId);
  const fixtureJob = randomUUID();
  // A paused peer has reserved the full limit in the journal. No file can be published for a competing operation.
  db.prepare("INSERT INTO artwork_binary_jobs VALUES (?,?,'import','limit-fixture',0,?)").run(projectId, fixtureJob, Date.now());
  const reservation = db.prepare(`INSERT INTO artwork_binary_intents VALUES (?,?,?,?,0)`);
  for (let index = 0; index < 10; index++) reservation.run(projectId, fixtureJob, index.toString(16).padStart(64, "0"), 8_000_000);
  const source = fixtureImage(32, 23), binding = input(projectId);
  const service = new AssetLibraryService(db), before = canon(db, projectId);
  await expect(service.upload(binding, source, "quota.png", "image/png")).rejects.toThrow("image_binary_retained_quota_exceeded");
  expect(store.recoveryState(projectId).operations).toMatchObject([{ id: fixtureJob }]);
  expect(store.usage(projectId).total).toBe(0);
  expect(canon(db, projectId)).toEqual(before);
  store.reconcile(projectId, Date.now() + 1);
  const accepted = await service.upload(binding, source, "quota.png", "image/png");
  expect(store.readOriginal(projectId, accepted.assetId, accepted.versionId)).toEqual(source);
  assertIndex(db, projectId);
});

it("prevents a corrupted migration stage from publishing and recovers a simulated exhausted volume", async () => {
  const dir = temp(), pilot = ArtworkStoragePilot.create(dir);
  const { db, store } = connect(pilot), projectId = project(db);
  const service = new AssetLibraryService(db);
  const source = fixtureImage(320, 200), old = await service.upload(input(projectId), source, "source.png", "image/png");
  const oldHash = service.read(projectId, old.assetId).selected.image.sha256;
  store.beginMigration(projectId);
  while (store.copyMigrationBatch(projectId, 2)) { /* Journal promoted staged files. */ }
  const installed = bodyPath(db, pilot, projectId, oldHash), intact = readFileSync(installed);
  writeFileSync(installed, Buffer.alloc(intact.length + 1, 7));
  expect(() => store.finishMigration(projectId)).toThrow("image_binary_corrupt");
  expect(store.active(projectId)).toBe(false);
  expect(service.file(projectId, oldHash).sha256).toBe(oldHash);
  expect(store.reconcile(projectId, Date.now() + 1).ambiguous).toContain(oldHash);
  writeFileSync(installed, intact);
  store.reconcile(projectId, Date.now() + 1);
  migrate(db, projectId);
  const data = { ...input(projectId), metadata: { ...imageMetadata, title: "After quota recovery" } };
  const appliance = connect(ArtworkStoragePilot.reopen(pilot.directory, (boundary) => {
    if (boundary === "staged") throw Object.assign(new Error("write failed"), { code: "ENOSPC" });
  }));
  const before = canon(db, projectId);
  const next = fixtureImage(196, 165, true);
  await expect(new AssetLibraryService(appliance.db).upload(data, next, "space.png", "image/png")).rejects.toThrow("image_binary_space");
  expect(canon(db, projectId)).toEqual(before);
  const revision = await service.upload(data, next, "space.png", "image/png");
  expect(store.readOriginal(projectId, revision.assetId, revision.versionId)).toEqual(next);
  expect(service.file(projectId, oldHash).sha256).toBe(oldHash);
  assertIndex(db, projectId);
});

it.each(["openDatabase", "migrate"])("keeps ordinary schema 23 and rejects the old %s pilot bypass", (api) => {
  const path = join(temp(), "ordinary.sqlite");
  const initial = openDatabase(path);
  const projectId = project(initial);
  const record = new ProjectRepository(initial).get(projectId);
  const migrations = initial.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  initial.close();
  const ordinary = api === "openDatabase" ? Reflect.apply(openDatabase, undefined, [path, {}, true]) as StoryDatabase : openDatabase(path);
  try {
    if (api === "migrate") Reflect.apply(migratePublicDatabase, undefined, [ordinary, true]);
    expect(databaseSchemaVersion(ordinary)).toBe(23);
    expect(ordinary.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 23 });
    expect(ordinary.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'artwork_binary_%'").all()).toEqual([]);
    expect(ordinary.prepare("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(migrations);
    expect(new ProjectRepository(ordinary).get(projectId)).toEqual(record);
    expect(artworkBinaryStore(ordinary)).toBeUndefined();
  } finally { ordinary.close(); }
  expect(() => ArtworkStoragePilot.reopen(dirname(path))).toThrow("image_binary_not_disposable_pilot");
});

it("requires an intact guarded workspace for every schema 24 open", () => {
  const directory = temp(), ordinaryPath = join(directory, "ordinary.sqlite");
  const ordinary = openDatabase(ordinaryPath);
  project(ordinary);
  ordinary.close();
  const before = readFileSync(ordinaryPath);
  expect(() => Reflect.construct(ArtworkStoragePilot, [directory])).toThrow("image_binary_not_disposable_pilot");

  const pilot = ArtworkStoragePilot.create(directory), pilotPath = join(pilot.directory, "creator.sqlite");
  linkSync(ordinaryPath, pilotPath);
  expect(() => pilot.open()).toThrow("image_binary_ownership");
  expect(readFileSync(ordinaryPath).equals(before)).toBe(true);
  unlinkSync(pilotPath);

  const { db } = connect(pilot);
  expect(databaseSchemaVersion(db)).toBe(24);
  expect(() => Reflect.apply(migratePublicDatabase, undefined, [db, true])).toThrow("unsupported_future_schema");
  db.close();
  expect(() => Reflect.apply(openDatabase, undefined, [pilotPath, {}, true])).toThrow("unsupported_future_schema");
  unlinkSync(join(pilot.directory, ".artwork-pilot"));
  expect(() => pilot.open()).toThrow("image_binary_not_disposable_pilot");
});

function assetRequest(app: ReturnType<typeof buildApp>, projectId: string, endpoint: "candidates" | "import-capacity",
  bytes: Buffer, filename: string, mime: string, binding?: ReturnType<typeof input>) {
  const boundary = "creator-a21-pilot-regression";
  const metadata = binding
    ? `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify(binding)}\r\n`
    : "";
  return app.inject({
    method: "POST", url: `/api/long-form/projects/${projectId}/assets/${endpoint}`,
    headers: { host: "localhost", "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([Buffer.from(`${metadata}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
      bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}

async function pilotMcp(app: ReturnType<typeof buildApp>, token: string) {
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "pilot-artwork-regressions", version: "1" });
  cleanup.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent;
  };
}

function assertSingleBinaryImport(db: StoryDatabase, pilot: ArtworkStoragePilot, projectId: string, bytes: Buffer) {
  const registered = db.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=? ORDER BY digest").all(projectId);
  const namespace = db.prepare("SELECT namespace FROM artwork_binary_projects WHERE project_id=?").get(projectId)!.namespace as string;
  const objects = readdirSync(join(pilot.directory, "objects", namespace), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  expect(canon(db, projectId).receipts).toHaveLength(1);
  const repository = new ImageAssetRepository(db), catalogue = repository.list(projectId);
  expect(catalogue.total).toBe(1);
  const { assetId, versionId } = catalogue.items[0]!;
  expect(repository.history(projectId, assetId)).toHaveLength(1);
  const { fileSha256, thumbnailSha256 } = repository.version(projectId, versionId).content;
  const original = imageSha256(bytes);
  const expected = [...new Set([original, fileSha256, thumbnailSha256])].sort();
  expect(registered).toContainEqual({ digest: original, bytes: bytes.length });
  expect(registered.map((row) => row.digest)).toEqual(expected);
  expect(objects).toEqual(expected);
  expect(db.prepare("SELECT * FROM artwork_binary_jobs WHERE project_id=?").all(projectId)).toEqual([]);
  expect(db.prepare("SELECT * FROM artwork_binary_intents WHERE project_id=?").all(projectId)).toEqual([]);
}

it.each(["browser upload", "MCP staged import"])("replays concurrent identical %s across connections without leaving a reservation", async (surface) => {
  let commits = 0;
  const directory = temp(), pilot = ArtworkStoragePilot.create(directory, undefined, (boundary) => {
    if (boundary === "committed") commits++;
  }), { db } = connect(pilot), projectId = project(db);
  migrate(db, projectId);
  const token = "artwork-pilot-test-token-00000000000000";
  const appOptions = { artworkStoragePilot: pilot, assetStagingDirectory: directory, connectedEditing: { token, projectIds: [projectId] } };
  const first = buildApp(appOptions), second = buildApp(appOptions);
  cleanup.push(() => first.close(), () => second.close());
  const binding = input(projectId), source = fixtureImage(78, 59), filename = "identical.png";
  const importArgs = { ...binding, filename, sourceSha256: imageSha256(source) };
  writeFileSync(join(directory, filename), source);
  const browser = async (app: typeof first) => {
    const response = await assetRequest(app, projectId, "candidates", source, filename, "image/png", binding);
    expect(response.statusCode, response.body).toBe(201);
    return response.json();
  };
  let one = () => browser(first), two = () => browser(second);
  if (surface === "MCP staged import") {
    const firstMcp = await pilotMcp(first, token), secondMcp = await pilotMcp(second, token);
    one = () => firstMcp("import_staged_asset", importArgs);
    two = () => secondMcp("import_staged_asset", importArgs);
  }

  // Both requests have passed their initial receipt lookup when the second decoder starts.
  const bothPreparing = Promise.withResolvers<void>(), actual = preparation.prepareImageAsset;
  let entered = 0;
  const decoder = vi.spyOn(preparation, "prepareImageAsset").mockImplementation(async (...args) => {
    if (++entered === 2) bothPreparing.resolve();
    await bothPreparing.promise;
    return actual(...args);
  });
  cleanup.push(() => decoder.mockRestore());
  const results = await Promise.all([one(), two()]);
  expect(entered).toBe(2);
  expect(results[0]).toEqual(results[1]);
  expect(commits).toBe(1);
  assertSingleBinaryImport(db, pilot, projectId, source);
}, 15_000);

it("quotes original bytes and shared reservations identically over browser and MCP, preserving ordinary accounting", async () => {
  const directory = temp(), pilot = ArtworkStoragePilot.create(directory), { db, store } = connect(pilot);
  const projectId = project(db), inlineProjectId = project(db);
  migrate(db, projectId);
  const token = "artwork-pilot-test-token-00000000000000";
  const app = buildApp({ artworkStoragePilot: pilot, assetStagingDirectory: directory, connectedEditing: { token, projectIds: [projectId, inlineProjectId] } });
  cleanup.push(() => app.close());
  const mcp = await pilotMcp(app, token);
  const source = await sharp({ create: { width: 25, height: 19, channels: 3, background: "#5294ba" } }).jpeg().toBuffer();
  const filename = "combined.jpeg", mime = "image/jpeg", sourceSha256 = imageSha256(source);
  writeFileSync(join(directory, filename), source);
  const { image, thumbnail } = await preparation.prepareImageAsset(source, filename, "user-upload", mime);
  expect(image.sha256).toBe(thumbnail.sha256);
  expect(sourceSha256).not.toBe(image.sha256);
  const limitBytes = IMAGE_ASSET_LIMITS.projectFileBytes;

  const inspect = async (id: string, bytes = source, name = filename, type = mime) => {
    const response = await assetRequest(app, id, "import-capacity", bytes, name, type);
    expect(response.statusCode, response.body).toBe(200);
    const quote = response.json();
    expect(await mcp("inspect_staged_asset_capacity", { projectId: id, filename: name, sourceSha256: imageSha256(bytes) })).toEqual(quote);
    return quote;
  };
  const ordinaryPath = join(directory, "ordinary.sqlite");
  const ordinary = openDatabase(ordinaryPath);
  const ordinaryProject = project(ordinary);
  ordinary.close();
  const ordinaryApp = buildApp({ databasePath: ordinaryPath });
  cleanup.push(() => ordinaryApp.close());
  const ordinaryQuote = await assetRequest(ordinaryApp, ordinaryProject, "import-capacity", source, filename, mime);
  const legacyExpected = { retainedBytes: 0, limitBytes, remainingBytes: limitBytes, imageBytes: image.bytes, thumbnailBytes: image.bytes,
    additionalBytes: image.bytes, shortfallBytes: 0 };
  expect(ordinaryQuote.statusCode).toBe(200);
  expect(ordinaryQuote.json()).toEqual(legacyExpected);
  expect(await inspect(inlineProjectId)).toEqual(legacyExpected);
  const fresh = await inspect(projectId);
  expect(fresh).toMatchObject({ retainedBytes: 0, reservedBytes: 0, originalBytes: source.length, additionalBytes: image.bytes + source.length });

  const canonical = Buffer.from(image.base64, "base64"), canonicalName = "canonical.png";
  writeFileSync(join(directory, canonicalName), canonical);
  expect(await inspect(projectId, canonical, canonicalName, "image/png")).toMatchObject({ originalBytes: image.bytes, additionalBytes: image.bytes });
  const retained = await assetRequest(app, projectId, "candidates", canonical, canonicalName, "image/png", input(projectId));
  expect(retained.statusCode, retained.body).toBe(201);
  expect(await inspect(projectId)).toMatchObject({ retainedBytes: image.bytes, reservedBytes: 0, additionalBytes: source.length });
  expect(await inspect(projectId, canonical, canonicalName, "image/png")).toMatchObject({ additionalBytes: 0 });

  const jobId = randomUUID();
  const reserve = db.prepare("INSERT INTO artwork_binary_intents VALUES (?,?,?,?,0)");
  db.prepare("INSERT INTO artwork_binary_jobs VALUES (?,?,'import','capacity-fixture',0,?)").run(projectId, jobId, Date.now());
  reserve.run(projectId, jobId, image.sha256, image.bytes); // Overlaps the committed display, thumbnail and original.
  let reserved = limitBytes - image.bytes - source.length + 1;
  for (let i = 0, remaining = reserved; remaining > 0; i++) {
    const bytes = Math.min(remaining, IMAGE_ASSET_LIMITS.fileBytes);
    reserve.run(projectId, jobId, i.toString(16).padStart(64, "0"), bytes);
    remaining -= bytes;
  }
  const before = store.recoveryState(projectId);
  const constrained = await inspect(projectId);
  expect(constrained).toMatchObject({ retainedBytes: image.bytes, reservedBytes: reserved, remainingBytes: source.length - 1,
    originalBytes: source.length, additionalBytes: source.length, shortfallBytes: 1 });
  const blocked = await assetRequest(app, projectId, "candidates", source, filename, mime, input(projectId));
  expect(blocked.statusCode).toBe(400);
  expect(blocked.json()).toMatchObject({ error: "image_binary_retained_quota_exceeded" });
  await expect(mcp("import_staged_asset", { ...input(projectId), filename, sourceSha256 })).rejects.toThrow("image_binary_retained_quota_exceeded");
  expect(store.recoveryState(projectId)).toEqual(before);

  // The same bytes can also be part of a paused peer's reservation.
  db.prepare("DELETE FROM artwork_binary_intents WHERE project_id=? AND job_id=? AND digest=?").run(projectId, jobId, "0".repeat(64));
  reserve.run(projectId, jobId, sourceSha256, source.length);
  reserved += source.length - IMAGE_ASSET_LIMITS.fileBytes;
  expect(await inspect(projectId)).toMatchObject({ retainedBytes: image.bytes, reservedBytes: reserved, additionalBytes: 0, shortfallBytes: 0 });
  const staged = await mcp("import_staged_asset", { ...input(projectId), filename, sourceSha256 }) as { assetId: string; versionId: string };
  expect(store.readOriginal(projectId, staged.assetId, staged.versionId)).toEqual(source);
  expect(await inspect(projectId)).toMatchObject({ retainedBytes: image.bytes + source.length, reservedBytes: reserved - source.length, additionalBytes: 0 });
}, 15_000);

it("replays a competing process that commits after the first process reserves the same import", async () => {
  const directory = temp(), pilot = ArtworkStoragePilot.create(directory), { db, store } = connect(pilot);
  const projectId = project(db);
  migrate(db, projectId);
  const source = fixtureImage(348, 285), binding = input(projectId);
  const payload = join(directory, "competing-import.json");
  writeFileSync(payload, JSON.stringify({ binding, bytes: source.toString("base64") }));
  const worker = fileURLToPath(new URL("./fixtures/artwork-binary-crash.mjs", import.meta.url));
  const staging = store as unknown as { stage(projectId: string, jobId: string, bytes: Buffer, digest: string): boolean };
  const originalStage = staging.stage;
  let expected: unknown;
  const spy = vi.spyOn(staging, "stage").mockImplementationOnce((...args) => {
    expect(store.recoveryState(projectId).operations).toMatchObject([{ id: binding.operationId }]);
    const child = spawnSync(process.execPath, [worker, pilot.directory, "competing-import", "", payload], { encoding: "utf8", timeout: 10_000 });
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expected = JSON.parse(child.stdout);
    return originalStage.call(staging, ...args);
  });
  cleanup.push(() => spy.mockRestore());
  expect(await new AssetLibraryService(db).upload(binding, source, "crash.png", "image/png")).toEqual(expected);
  expect(spy).toHaveBeenCalledTimes(1);
  assertSingleBinaryImport(db, pilot, projectId, source);
}, 15_000);
