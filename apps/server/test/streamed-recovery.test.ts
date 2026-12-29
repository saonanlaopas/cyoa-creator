import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, openSync, closeSync, writeSync } from "node:fs";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { ArtifactRepository, ArtworkStoragePilot, artworkBinaryStore, ConversationRepository, encodeAssetPng, ImageAssetRepository, PortableProjectRepository, ProjectRepository } from "@story-to-cyoa/persistence";
import { AssetLibraryService } from "../src/services/asset-library-service.js";
import { V3RecoveryWorkers } from "../src/services/recovery/v3-workers.js";
import { V3RecoveryService } from "../src/services/recovery/v3-service.js";
import { validatePortableAuthoringProject } from "../src/services/portable-project-validator.js";
import { unavailableSource } from "@story-to-cyoa/domain";
import { smallSource } from "../../../packages/persistence/test/source-analysis-fixture.js";
import * as verifiedFiles from "../src/services/recovery/verified-files.js";
import { Zip64SpoolReader, Zip64SpoolWriter } from "../src/services/recovery/zip64.js";
import { buildApp } from "../src/app.js";
import { imageMetadata } from "../../../e2e/helpers/image-assets.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function folder() {
  const directory = await mkdtemp(join(tmpdir(), "creator-v3-test-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fixture() {
  const root = await folder();
  const pilot = ArtworkStoragePilot.create(root);
  const database = pilot.open();
  cleanups.push(() => database.close());
  const projects = new ProjectRepository(database);
  const project = projects.create("Disposable ZIP64 harbor", randomUUID(), "long-form");
  const store = artworkBinaryStore(database)!;
  store.beginMigration(project.id);
  store.finishMigration(project.id);
  const source = await sharp({ create: { width: 27, height: 19, channels: 3, background: "#3b82b0" } })
    .withExifMerge({ IFD0: { ImageDescription: "PRIVATE-ORIGINAL-DISPOSABLE" } }).jpeg().toBuffer();
  const service = new AssetLibraryService(database);
  const candidate = await service.upload({ projectId: project.id, operationId: randomUUID(), approved: true, metadata: imageMetadata },
    source, "private-disposable.jpeg", "image/jpeg");
  const review = service.review(project.id, candidate.assetId, candidate.versionId);
  const approved = await service.call("approve_asset", { projectId: project.id, operationId: randomUUID(), approved: true,
    assetId: candidate.assetId, versionId: candidate.versionId, fingerprint: review.fingerprint }) as typeof candidate;
  return { root, pilot, database, projects, project, source, approved };
}

it("writes a bounded ZIP64 dialect and rejects changes to central names and data", async () => {
  const path = join(await folder(), "archive.zip"), writerFile = await open(path, "wx");
  try {
    const writer = new Zip64SpoolWriter(writerFile, 1024 * 1024);
    await writer.append("manifest.json", 6, [Buffer.from("abc"), Buffer.from("def")]);
    await writer.append("objects/test", 0, []);
    await writer.finish();
  } finally { await writerFile.close(); }
  const read = async () => {
    const zip = await Zip64SpoolReader.open(path, 1024 * 1024);
    try {
      const chunks = [];
      for await (const bytes of zip.read("manifest.json")) chunks.push(bytes);
      return Buffer.concat(chunks).toString();
    } finally { await zip.close(); }
  };
  expect(await read()).toBe("abcdef");
  const edit = await open(path, "r+");
  try { await edit.write(Buffer.from("z"), 0, 1, 30 + "manifest.json".length + 20); } finally { await edit.close(); }
  await expect(read()).rejects.toThrow("checksum");
});

it("streams a verified Creator backup attachment and restores the exact original with a bound retry", async () => {
  const { root, pilot, project, database, source, approved } = await fixture();
  const app = buildApp({ artworkStoragePilot: pilot });
  cleanups.push(() => app.close());
  const response = await app.inject({ method: "POST", url: `/api/projects/${project.id}/recovery/backups` });
  expect(response.statusCode, response.body).toBe(200);
  const { record, downloadUrl } = response.json();
  const archive = await app.inject(downloadUrl);
  expect(archive.statusCode, archive.body.slice(0, 200)).toBe(200);
  expect(archive.headers["content-disposition"]).toContain("attachment");
  expect(archive.rawPayload.length).toBe(record.bytes);
  expect((await app.inject(`/api/projects/${project.id}/recovery`)).json().freshness).toBe("current");

  const target = ArtworkStoragePilot.create(root).open();
  cleanups.push(() => target.close());
  const restored = new V3RecoveryService(target);
  async function* chunks() {
    for (let index = 0; index < archive.rawPayload.length; index += 1024) yield archive.rawPayload.subarray(index, index + 1024);
  }
  const preview = await restored.upload(chunks(), { truncated: () => false });
  if (!("archiveSha256" in preview)) throw new Error("Missing preview");
  expect(preview.manifest.fingerprint).toBe(record.fingerprint);
  expect(preview.conflict).toBe(false);
  const confirm = { projectId: project.id, archiveSha256: preview.archiveSha256, operationId: randomUUID() };
  await expect(restored.upload(chunks(), { truncated: () => false, restore: { ...confirm, archiveSha256: "0".repeat(64) } })).rejects.toThrow("differ from the preview");
  expect(new ProjectRepository(target).get(project.id)).toBeUndefined();
  const result = await restored.upload(chunks(), { truncated: () => false, restore: confirm });
  expect(await restored.upload(chunks(), { truncated: () => false, restore: confirm })).toEqual(result);
  expect(artworkBinaryStore(target)!.readOriginal(project.id, approved.assetId, approved.versionId)).toEqual(source);
  expect(new ImageAssetRepository(target).version(project.id, approved.versionId)).toEqual(new ImageAssetRepository(database).version(project.id, approved.versionId));
  expect((await restored.status(project.id)).currentProjectFingerprint).toBe(record.fingerprint);
}, 30_000);

it("keeps current coverage when an older verified capture completes last and supports a semantic revert", async () => {
  const { database, project } = await fixture();
  const started = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  let held = false;
  const service = new V3RecoveryService(database, async () => {
    if (held) return;
    held = true;
    started.resolve();
    await unblock.promise;
  });
  const first = service.createBackup(project.id);
  try {
    await started.promise;
    database.prepare("UPDATE projects SET name='Changed harbor' WHERE id=?").run(project.id);
    const second = await service.createBackup(project.id);
    expect((await service.status(project.id))).toMatchObject({ freshness: "current", latestVerifiedBackup: { backupId: second.record.backupId } });
    unblock.resolve();
    const older = await first;
    expect((await service.status(project.id))).toMatchObject({ freshness: "current", latestVerifiedBackup: { backupId: second.record.backupId } });
    database.prepare("UPDATE projects SET name=?,updated_at=? WHERE id=?").run(project.name, new Date().toISOString(), project.id);
    expect((await service.status(project.id))).toMatchObject({ freshness: "current", coverageBackupId: older.record.backupId });
  } finally { unblock.resolve(); await first.catch(() => {}); }
}, 30_000);

it("captures authoring rows from one snapshot while a competing connection adds prose", async () => {
  const { root, pilot, database, project } = await fixture();
  const writer = pilot.open();
  cleanups.push(() => writer.close());
  const conversations = new ConversationRepository(writer);
  const scope = { kind: "project" as const, projectId: project.id };
  const thread = conversations.create(project.id, scope, "Disposable authoring conversation");
  const service = new V3RecoveryService(database);
  const inFlight = service.createBackup(project.id);
  const message = await new Promise<ReturnType<ConversationRepository["addMessage"]>>((resolve, reject) => queueMicrotask(() => {
    try {
      resolve(conversations.addMessage({ conversationId: thread.id, role: "user", intent: "discuss", scope,
        content: "Retain these disposable author notes after the snapshot.", context: {}, metadata: {} }));
    } catch (error) { reject(error); }
  }));
  const old = await inFlight;
  expect(await service.status(project.id)).toMatchObject({ freshness: "changes-since-backup", coverageBackupId: null });
  const target = ArtworkStoragePilot.create(root).open();
  cleanups.push(() => target.close());
  const path = join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", old.record.backupId, "backup.zip");
  await new V3RecoveryService(target).upload(createReadStream(path), { truncated: () => false,
    restore: { projectId: project.id, operationId: randomUUID(), archiveSha256: old.record.archiveSha256 } });
  expect(new ConversationRepository(target).get(thread.id)).toMatchObject({ title: thread.title });
  expect(new ConversationRepository(target).getMessage(message.id)).toBeUndefined();
  const newer = await service.createBackup(project.id);
  expect(await service.status(project.id)).toMatchObject({ freshness: "current", coverageBackupId: newer.record.backupId });
}, 30_000);

it("cancels an upload without publishing a project", async () => {
  const directory = await folder(), target = ArtworkStoragePilot.create(directory).open();
  cleanups.push(() => target.close());
  const service = new V3RecoveryService(target);
  const controller = new AbortController();
  const path = join(directory, "bogus.zip"), file = await open(path, "wx");
  await file.write(Buffer.alloc(128));
  await file.close();
  controller.abort();
  await expect(service.upload(createReadStream(path), { truncated: () => false, signal: controller.signal })).rejects.toThrow();
  expect((await stat(path)).size).toBe(128);
  expect(new ProjectRepository(target).list()).toEqual([]);
});

it("copies exact private objects independently and replays the committed duplicate", async () => {
  const { database, pilot, project, source, approved } = await fixture();
  const app = buildApp({ artworkStoragePilot: pilot });
  cleanups.push(() => app.close());
  const operationId = randomUUID();
  const duplicate = () => app.inject({ method: "POST", url: `/api/projects/${project.id}/duplicate`,
    headers: { "x-cyoa-recovery-operation": operationId }, payload: { name: "Independent harbor" } });
  const response = await duplicate();
  expect(response.statusCode, response.body).toBe(201);
  const copy = response.json();
  expect((await duplicate()).json()).toEqual(copy);
  expect(copy.id).not.toBe(project.id);
  const repository = new ImageAssetRepository(database);
  const copiedAsset = repository.approved(copy.id, approved.assetId)!;
  expect(copiedAsset.id).not.toBe(approved.versionId);
  expect(copiedAsset.content.fileSha256).toBe(repository.version(project.id, approved.versionId).content.fileSha256);
  const store = artworkBinaryStore(database)!;
  expect(store.readOriginal(copy.id, approved.assetId, copiedAsset.id)).toEqual(source);
  const sourceStorage = database.prepare("SELECT namespace FROM artwork_binary_projects WHERE project_id=?").get(project.id)!;
  await rm(join(pilot.directory, "objects", String(sourceStorage.namespace)), { recursive: true });
  expect(store.readOriginal(copy.id, approved.assetId, copiedAsset.id)).toEqual(source);
  expect(() => store.readOriginal(project.id, approved.assetId, approved.versionId)).toThrow("image_binary_missing");
}, 30_000);

it("creates a distinct privacy-redacted archive, preserves the display, and excludes original provenance from coverage", async () => {
  const { root, database, project, approved, source } = await fixture();
  const service = new V3RecoveryService(database);
  const canonical = encodeAssetPng(1, 1, Buffer.from([24, 45, 87, 255]));
  const shared = await new AssetLibraryService(database).upload({
    projectId: project.id, operationId: randomUUID(), approved: true, metadata: imageMetadata,
  }, Buffer.from(canonical.base64, "base64"), "shared-disposable.png", "image/png");
  new ArtifactRepository(database).saveArtifact({ projectId: project.id, artifactId: "source",
    artifactType: "source", content: smallSource });
  const full = await service.createBackup(project.id);
  const redacted = await service.createBackup(project.id, undefined, "privacy-redacted");
  expect(redacted.record.fingerprint).not.toBe(full.record.fingerprint);
  expect((await service.status(project.id))).toMatchObject({ freshness: "current", coverageBackupId: full.record.backupId });
  const path = join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", redacted.record.backupId, "backup.zip");
  const zip = await Zip64SpoolReader.open(path, 192 * 1024 * 1024);
  try {
    for (const name of zip.names()) {
      const chunks = [];
      for await (const bytes of zip.read(name)) chunks.push(bytes);
      const body = Buffer.concat(chunks);
      expect(body.includes(source)).toBe(false);
      expect(body.includes("PRIVATE-ORIGINAL-DISPOSABLE")).toBe(false);
      expect(body.includes("private-disposable.jpeg")).toBe(false);
    }
  } finally { await zip.close(); }
  const target = ArtworkStoragePilot.create(root).open();
  cleanups.push(() => target.close());
  const imported = new V3RecoveryService(target);
  const preview = await imported.upload(createReadStream(path), { truncated: () => false });
  if (!("archiveSha256" in preview)) throw new Error("Missing preview");
  expect(preview.manifest.redactedOriginals).toContain(approved.versionId);
  await imported.upload(createReadStream(path), { truncated: () => false, restore: {
    operationId: randomUUID(), archiveSha256: preview.archiveSha256, projectId: project.id,
  } });
  const original = new ImageAssetRepository(database).version(project.id, approved.versionId);
  expect(new ImageAssetRepository(target).file(project.id, original.content.fileSha256))
    .toEqual(new ImageAssetRepository(database).file(project.id, original.content.fileSha256));
  expect(artworkBinaryStore(target)!.originalAvailability(project.id, approved.versionId)).toBe("redacted");
  expect(() => artworkBinaryStore(target)!.readOriginal(project.id, approved.assetId, approved.versionId)).toThrow("image_binary_original_unavailable");
  expect(artworkBinaryStore(target)!.originalAvailability(project.id, shared.versionId)).toBe("redacted");
  expect(() => artworkBinaryStore(target)!.readOriginal(project.id, shared.assetId, shared.versionId)).toThrow("image_binary_original_unavailable");
  expect(new ImageAssetRepository(target).file(project.id, canonical.sha256).base64).toBe(canonical.base64);
  await expect(imported.createBackup(project.id)).rejects.toMatchObject({ code: "recovery_v3_full_fidelity_unavailable" });
  expect((await imported.status(project.id))).toMatchObject({ freshness: "incomplete-source-material",
    coverageBackupId: null, fullFidelity: { eligible: false, omissions: expect.arrayContaining(["redacted-originals", "unavailable-source-evidence"]) } });
}, 30_000);

it.each(["before-restore-commit", "restore-committed"])("recovers from real process exit at %s", async (boundary) => {
  const { root, database, project, source, approved } = await fixture();
  const archive = await new V3RecoveryService(database).createBackup(project.id);
  const path = join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", archive.record.backupId, "backup.zip");
  const target = ArtworkStoragePilot.create(root);
  const input = { projectId: project.id, operationId: randomUUID(), archiveSha256: archive.record.archiveSha256 };
  const worker = fileURLToPath(new URL("./fixtures/streamed-recovery-worker.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [worker, target.directory, path, JSON.stringify(input), boundary], { encoding: "utf8", timeout: 20_000 });
  expect(child.error, child.stderr).toBeUndefined();
  expect(child.status, child.stderr).toBe(73);
  const restarted = target.open();
  cleanups.push(() => restarted.close());
  const service = new V3RecoveryService(restarted);
  expect(restarted.prepare("SELECT COUNT(*) count FROM recovery_v3_spools").get()).toMatchObject({ count: 0 });
  expect(Boolean(new ProjectRepository(restarted).get(project.id))).toBe(boundary === "restore-committed");
  const claim = restarted.prepare("SELECT namespace,result_json FROM recovery_v3_installs WHERE operation_id=?").get(input.operationId)!;
  expect(existsSync(join(target.directory, "objects", String(claim.namespace)))).toBe(true);
  const restore = () => service.upload(createReadStream(path), { truncated: () => false, restore: input });
  expect(await restore()).toMatchObject({ projectId: project.id, restoreId: input.operationId });
  expect(await restore()).toMatchObject({ projectId: project.id, restoreId: input.operationId });
  expect(artworkBinaryStore(restarted)!.readOriginal(project.id, approved.assetId, approved.versionId)).toEqual(source);
}, 30_000);

it("rejects an archive entry forged with valid ZIP checksums but unchanged manifest and fingerprints", async () => {
  const { root, database, project } = await fixture();
  const backup = await new V3RecoveryService(database).createBackup(project.id);
  const path = join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", backup.record.backupId, "backup.zip");
  const forged = join(root, "forged.zip"), reader = await Zip64SpoolReader.open(path, backup.record.bytes);
  const file = await open(forged, "wx");
  try {
    const writer = new Zip64SpoolWriter(file, backup.record.bytes);
    for (const name of reader.names()) {
      const source = reader.read(name);
      const changed = async function* () {
        let first = true;
        for await (const chunk of source) {
          if (first && name.startsWith("objects/")) {
            chunk[0] ^= 1;
            first = false;
          }
          yield chunk;
        }
      };
      await writer.append(name, reader.size(name)!, changed());
    }
    await writer.finish();
  } finally { await file.close(); await reader.close(); }
  const target = ArtworkStoragePilot.create(root).open();
  cleanups.push(() => target.close());
  await expect(new V3RecoveryService(target).upload(createReadStream(forged), { truncated: () => false }))
    .rejects.toThrow("entry digest differs");
  expect(new ProjectRepository(target).list()).toEqual([]);
});

it("keeps a current backup after an interrupted newer attempt and separates verified delivery expiry from coverage", async () => {
  const { database, project } = await fixture();
  const service = new V3RecoveryService(database);
  const baseline = await service.createBackup(project.id);
  const fails = new V3RecoveryService(database, async () => {
    throw Object.assign(new Error("disposable injected write failure"), { code: "ENOSPC" });
  });
  await expect(fails.createBackup(project.id)).rejects.toMatchObject({ code: "ENOSPC" });
  expect((await service.status(project.id))).toMatchObject({ freshness: "current", coverageBackupId: baseline.record.backupId });
  database.prepare("UPDATE recovery_v3_backups SET record_json=json_set(record_json,'$.expiresAt',0) WHERE id=?").run(baseline.record.backupId);
  await expect(service.attachment(project.id, baseline.record.backupId)).rejects.toThrow("expired");
  expect(existsSync(join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", baseline.record.backupId))).toBe(false);
  expect((await service.status(project.id))).toMatchObject({ freshness: "current", latestVerifiedBackup: { downloadAvailable: false } });
  expect(database.prepare("SELECT COUNT(*) count FROM recovery_v3_spools").get()).toMatchObject({ count: 0 });
  const replacement = await service.createBackup(project.id);
  expect(replacement.record.capturedRevision).toBe(baseline.record.capturedRevision);
  expect(await service.status(project.id)).toMatchObject({ freshness: "current",
    latestVerifiedBackup: { backupId: replacement.record.backupId, downloadState: "available" } });
});

it("recovers an exact restore retry after SQLite reaches a disposable database page quota", async () => {
  const { root, database, project } = await fixture();
  const raster = encodeAssetPng(256, 256, randomBytes(256 * 256 * 4));
  const material = Buffer.from(raster.base64, "base64");
  await new AssetLibraryService(database).upload({
    projectId: project.id, operationId: randomUUID(), approved: true, metadata: imageMetadata,
  }, material, "quota-source.png", "image/png");
  const backup = await new V3RecoveryService(database).createBackup(project.id);
  const path = join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", backup.record.backupId, "backup.zip");
  const target = ArtworkStoragePilot.create(root).open();
  cleanups.push(() => target.close());
  const service = new V3RecoveryService(target);
  const pages = Number(target.prepare("PRAGMA page_count").get()!.page_count);
  target.exec(`PRAGMA max_page_count=${pages}`);
  const input = { projectId: project.id, operationId: randomUUID(), archiveSha256: backup.record.archiveSha256 };
  const restore = () => service.upload(createReadStream(path), { truncated: () => false, restore: input });
  await expect(restore()).rejects.toThrow(/database or disk is full|SQLITE_FULL/);
  expect(new ProjectRepository(target).get(project.id)).toBeUndefined();
  target.exec("PRAGMA max_page_count=1073741823");
  await expect(restore()).resolves.toMatchObject({ projectId: project.id, restoreId: input.operationId });
}, 30_000);

it("reports corrupt and missing verified attachments separately from historical verification", async () => {
  const { database, pilot, project } = await fixture();
  const app = buildApp({ artworkStoragePilot: pilot });
  cleanups.push(() => app.close());
  const prefix = `/api/projects/${project.id}/recovery`;
  const backup = (await app.inject({ method: "POST", url: `${prefix}/backups` })).json();
  const path = join(artworkBinaryStore(database)!.recoveryRoot(), "recovery-v3", backup.record.backupId, "backup.zip");
  const file = await open(path, "r+");
  try { await file.write(Buffer.from("X"), 0, 1, 0); } finally { await file.close(); }
  const corrupt = await app.inject(backup.downloadUrl);
  const corruptStatus = (await app.inject(prefix)).json();
  expect(corruptStatus.latestVerifiedBackup.downloadState).toBe("damaged");
  const repair = await open(path, "r+");
  try { await repair.write(Buffer.from("P"), 0, 1, 0); } finally { await repair.close(); }
  expect((await app.inject(backup.downloadUrl)).statusCode).toBe(200);
  expect((await app.inject(prefix)).json().latestVerifiedBackup.downloadState).toBe("available");
  await rm(path);
  const missing = await app.inject(backup.downloadUrl);
  const missingStatus = (await app.inject(prefix)).json();
  expect(missingStatus.latestVerifiedBackup.downloadState).toBe("missing");
  expect([corrupt.statusCode, missing.statusCode]).toEqual([404, 404]);
  for (const status of [corruptStatus, missingStatus]) {
    expect(status).toMatchObject({ freshness: "current", latestVerifiedBackup: { verificationStatus: "verified", downloadAvailable: false } });
  }
});

it("keeps legacy artwork without originals eligible and requires exact reattachment of authoring source", async () => {
  const root = await folder(), database = ArtworkStoragePilot.create(root).open();
  cleanups.push(() => database.close());
  const project = new ProjectRepository(database).create("Legacy source coverage", randomUUID(), "long-form", false);
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#b6276f" } }).png().toBuffer();
  const legacy = await new AssetLibraryService(database).upload({ projectId: project.id, operationId: randomUUID(),
    approved: true, metadata: imageMetadata }, image, "unretained.png", "image/png");
  const store = artworkBinaryStore(database)!;
  store.beginMigration(project.id);
  while (store.copyMigrationBatch(project.id, 2)) { /* Disposable legacy source. */ }
  store.finishMigration(project.id);
  expect(store.originalAvailability(project.id, legacy.versionId)).toBe("legacy-unavailable");
  const source = new ArtifactRepository(database).saveArtifact({ projectId: project.id, artifactId: "source",
    artifactType: "source", content: unavailableSource(smallSource) });
  const service = new V3RecoveryService(database);
  expect(await service.status(project.id)).toMatchObject({ fullFidelity: { eligible: false, omissions: ["unavailable-source-evidence"] } });
  await expect(service.createBackup(project.id)).rejects.toMatchObject({ code: "recovery_v3_full_fidelity_unavailable" });
  new PortableProjectRepository(database).reattachSource(project.id, source.id, smallSource, validatePortableAuthoringProject);
  const { record } = await service.createBackup(project.id);
  expect(await service.status(project.id)).toMatchObject({ freshness: "current", coverageBackupId: record.backupId,
    fullFidelity: { eligible: true, omissions: [] } });
}, 30_000);

it("does not certify status after same-size committed binary corruption or deletion", async () => {
  const { database, project, source } = await fixture();
  const service = new V3RecoveryService(database);
  await service.createBackup(project.id);
  expect(await service.status(project.id)).toMatchObject({ freshness: "current" });
  const store = artworkBinaryStore(database)!;
  const digest = createHash("sha256").update(source).digest("hex");
  const path = store.archiveObjectPath(project.id, { digest, bytes: source.length });
  const file = await open(path, "r+");
  try { await file.write(Buffer.from("X"), 0, 1, 0); } finally { await file.close(); }
  expect(await service.status(project.id)).toMatchObject({ freshness: "backup-verification-failed", coverageBackupId: null,
    lastVerificationFailure: { code: "recovery_v3_committed_material_damaged" } });
  await rm(path);
  expect(await service.status(project.id)).toMatchObject({ freshness: "backup-verification-failed", coverageBackupId: null });
});

it("checks the pinned attachment again while delivering and safely expires an open copy", async () => {
  const { database, project } = await fixture();
  const store = artworkBinaryStore(database)!;
  const service = new V3RecoveryService(database);
  const { record } = await service.createBackup(project.id);
  const path = join(store.recoveryRoot(), "recovery-v3", record.backupId, "backup.zip");
  const pinned = await service.attachment(project.id, record.backupId);
  const file = await open(path, "r+");
  try { await file.write(Buffer.from("X"), 0, 1, 0); } finally { await file.close(); }
  const delivered = async (stream: typeof pinned.stream) => {
    const hash = createHash("sha256");
    for await (const data of stream) hash.update(data);
    return hash.digest("hex");
  };
  await expect(delivered(pinned.stream)).rejects.toThrow("recovery_attachment_changed");

  const repair = await open(path, "r+");
  try { await repair.write(Buffer.from("P"), 0, 1, 0); } finally { await repair.close(); }
  const active = await service.attachment(project.id, record.backupId);
  database.prepare("UPDATE recovery_v3_backups SET record_json=json_set(record_json,'$.expiresAt',0) WHERE id=?").run(record.backupId);
  await expect(service.attachment(project.id, record.backupId)).rejects.toThrow("expired");
  await expect(delivered(active.stream)).resolves.toBe(record.archiveSha256);
  expect(await service.status(project.id)).toMatchObject({ freshness: "current", latestVerifiedBackup: { downloadState: "expired" } });
});


it("refuses explicit redaction and invalid modes before the legacy backup service runs", async () => {
  const { pilot, database, project } = await fixture();
  const legacy = new ProjectRepository(database).create("Disposable inactive library");
  const pilotApp = buildApp({ artworkStoragePilot: pilot });
  const ordinaryApp = buildApp();
  cleanups.push(() => pilotApp.close(), () => ordinaryApp.close());
  const ordinary = (await ordinaryApp.inject({ method: "POST", url: "/api/projects", payload: { name: "Disposable legacy library" } })).json();
  const requests = [
    [ordinaryApp, ordinary.id, "mode=privacy-redacted"],
    [pilotApp, legacy.id, "mode=privacy-redacted"],
    [pilotApp, project.id, "mode=unknown"],
    [pilotApp, project.id, "mode="],
    [pilotApp, project.id, "mode=privacy-redacted&mode=full-fidelity"],
    [pilotApp, project.id, "mode%5B%5D=privacy-redacted"],
  ] as const;
  const responses = await Promise.all(requests.map(([app, id, query]) => app.inject({
    method: "POST", url: `/api/projects/${id}/recovery/backups?${query}`,
  })));
  expect(responses.map((response) => response.statusCode)).toEqual([409, 409, 400, 400, 400, 400]);
  for (const response of responses) expect(response.headers["content-disposition"]).toBeUndefined();
  expect(database.prepare("SELECT COUNT(*) count FROM recovery_v3_backups").get()).toMatchObject({ count: 0 });
});

it.each(["digest", "promotion", "commit"] as const)("rejects same-length duplicate corruption at the %s check and permits an exact retry", async (boundary) => {
  const { database, pilot, project, source, approved } = await fixture();
  const service = new V3RecoveryService(database);
  const digest = createHash("sha256").update(source).digest("hex");
  const store = artworkBinaryStore(database)!;
  const corrupt = (directory: string) => {
    const path = join(directory, digest.slice(0, 2), digest);
    const fd = openSync(path, "r+");
    try { writeSync(fd, Buffer.from([source[0]! ^ 0xff]), 0, 1, 0); } finally { closeSync(fd); }
  };
  const verify = verifiedFiles.verifyStageFiles;
  const original = store.duplicateArchiveInTransaction;
  const inject = boundary === "digest"
    ? vi.spyOn(verifiedFiles, "verifyStageFiles").mockImplementationOnce((directory, ...args) => {
      corrupt(directory);
      return verify(directory, ...args);
    })
    : vi.spyOn(Object.getPrototypeOf(store) as typeof store, "duplicateArchiveInTransaction").mockImplementationOnce(function (this: typeof store, ...args) {
      if (boundary === "promotion") corrupt(args[3]);
      const checkPublished = original.apply(this, args);
      if (boundary === "commit") corrupt(join(pilot.directory, "objects", args[2]));
      return checkPublished;
    });
  const operationId = randomUUID();
  try { await expect(service.duplicate(project.id, "Faulted copy", operationId)).rejects.toThrow(/stage.*changed|digest/i); }
  finally { inject.mockRestore(); }
  expect(new ProjectRepository(database).list()).toHaveLength(1);
  const claim = database.prepare("SELECT namespace,result_json FROM recovery_v3_duplicates WHERE operation_id=?").get(operationId)!;
  expect(claim.result_json).toBeNull();
  expect(existsSync(join(pilot.directory, "objects", String(claim.namespace)))).toBe(false);
  expect(database.prepare("SELECT COUNT(*) count FROM recovery_v3_spools").get()).toMatchObject({ count: 0 });
  expect(store.readOriginal(project.id, approved.assetId, approved.versionId)).toEqual(source);
  const copy = await service.duplicate(project.id, "Faulted copy", operationId);
  expect(await service.duplicate(project.id, "Faulted copy", operationId)).toEqual(copy);
});


it("bounds worker overlap and cancels a worker blocked in SQLite without blocking Creator reads", async () => {
  const { pilot, database, project } = await fixture();
  const service = new V3RecoveryService(database);
  const workers = new V3RecoveryWorkers(pilot.directory, database, service);
  const app = buildApp({ artworkStoragePilot: pilot });
  cleanups.push(() => app.close(), () => workers.close());
  const first = new AbortController(), second = new AbortController();
  database.exec("BEGIN IMMEDIATE");
  const canceled = workers.createBackup(project.id, first.signal);
  const other = workers.createBackup(project.id, second.signal);
  try {
    await expect(workers.createBackup(project.id)).rejects.toMatchObject({ code: "recovery_v3_busy" });
    expect((await app.inject(`/api/projects/${project.id}`)).statusCode).toBe(200);
    first.abort();
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" });
    expect(database.isTransaction).toBe(true);
  } finally {
    database.exec("ROLLBACK");
    first.abort();
    second.abort();
    await Promise.allSettled([canceled, other]);
  }
  const receipt = await workers.createBackup(project.id);
  expect(receipt.record.projectId).toBe(project.id);
  expect(database.prepare("SELECT COUNT(*) count FROM recovery_v3_spools").get()).toMatchObject({ count: 0 });
}, 30_000);

it("binds a privacy download to its verified archive mode", async () => {
  const { pilot, project } = await fixture();
  const app = buildApp({ artworkStoragePilot: pilot });
  cleanups.push(() => app.close());
  const path = `/api/projects/${project.id}/recovery/backups`;
  const full = (await app.inject({ method: "POST", url: path })).json();
  const redacted = await app.inject({ method: "POST", url: path + "?mode=privacy-redacted" });
  expect(redacted.statusCode, redacted.body).toBe(200);
  expect(redacted.json().record.exportMode).toBe("privacy-redacted");
  expect((await app.inject(full.downloadUrl + "?mode=privacy-redacted")).statusCode).toBe(404);
  expect((await app.inject(redacted.json().downloadUrl + "?mode=privacy-redacted")).statusCode).toBe(200);
});
