import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  ArtworkStoragePilot, artworkBinaryStore, CURRENT_SCHEMA_VERSION,
  ArtifactRepository,
  PassageDraftRepository,
  PassagePlanRepository,
  PortableProjectRepository,
  ProjectRepository,
  RecoveryRepository,
  WorkflowRepository,
  openDatabase,
  type StoryDatabase,
} from "@story-to-cyoa/persistence";
import { sourceInputFingerprint, type NativeCompilationInput } from "@story-to-cyoa/pipeline";
import {
  currentNativePassage,
  initializeNativeGame,
  listNativeGameChoices,
  loadNativeGame,
  serializedBytes,
  stableFingerprint,
} from "@story-to-cyoa/runtime";
import { NativeCompilationService, type NativeBuildRecord } from "../src/services/native-compilation-service.js";
import { PublicationExportService } from "../src/services/publication-export-service.js";
import { V3RecoveryService } from "../src/services/recovery/v3-service.js";
import { parseBackup, RecoveryService } from "../src/services/recovery-service.js";
import {
  NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID,
  NATIVE_HISTORY_QUARANTINED_CODE,
  type NativeHistoryQuarantineEntry,
} from "../src/services/native-history-quarantine.js";

it("preserves quarantined native history across a pilot v3 backup, strict restore and independent duplication", async () => {
  const prior = await mismatchFixture();
  const root = mkdtempSync(join(tmpdir(), "cyoa-v3-native-quarantine-"));
  const source = context(ArtworkStoragePilot.create(root).open(), APPLICATION_VERSION);
  const destination = context(ArtworkStoragePilot.create(root).open(), APPLICATION_VERSION);
  try {
    const preview = await source.recovery.previewNativeHistoryRecovery(prior.bytes);
    await source.recovery.restoreNativeHistoryRecovery(prior.bytes, { approved: true,
      confirmationFingerprint: preview.recovery.confirmationFingerprint, quarantineListFingerprint: preview.recovery.quarantineListFingerprint });
    const projectId = prior.ids.projectId;
    const store = artworkBinaryStore(source.database)!;
    store.beginMigration(projectId);
    while (store.copyMigrationBatch(projectId, 4)) { /* Retain exact historical display assets. */ }
    store.finishMigration(projectId);
    const service = new V3RecoveryService(source.database);
    const backup = await service.createBackup(projectId);
    const archive = join(store.recoveryRoot(), "recovery-v3", backup.record.backupId, "backup.zip");
    await new V3RecoveryService(destination.database).upload(createReadStream(archive), { truncated: () => false, restore: {
      projectId, operationId: randomUUID(), archiveSha256: backup.record.archiveSha256,
    } });
    assertExactAndBlocked(destination, prior);
    const copy = await service.duplicate(projectId, "Quarantine copy");
    const quarantine = source.artifacts.getCurrent<{ quarantines: NativeHistoryQuarantineEntry[] }>(copy.id, NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID)!;
    const [{ inputArtifactVersionId, linkedBuildArtifactVersionIds }] = quarantine.content.quarantines;
    expect(inputArtifactVersionId).not.toBe(prior.ids.quarantinedInputId);
    expect(linkedBuildArtifactVersionIds).not.toContain(prior.ids.quarantinedBuildId);
    expect(() => source.compilation.validatePreviewInput(copy.id, inputArtifactVersionId)).toThrow(NATIVE_HISTORY_QUARANTINED_CODE);
    expect(() => source.compilation.loadPreviewBuild(copy.id, linkedBuildArtifactVersionIds[0]!)).toThrow(NATIVE_HISTORY_QUARANTINED_CODE);
  } finally {
    source.database.close(); destination.database.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

const APPLICATION_VERSION = "native-history-recovery-test";

function context(database: StoryDatabase = openDatabase(), applicationVersion: string | null = null) {
  const portable = new PortableProjectRepository(database);
  const artifacts = new ArtifactRepository(database);
  const projects = new ProjectRepository(database);
  const workflow = new WorkflowRepository(database);
  const drafts = new PassageDraftRepository(database);
  const plans = new PassagePlanRepository(database, (mutation) => drafts.handlePassagePlanMutationInTransaction(mutation));
  const compilation = new NativeCompilationService(projects, artifacts, workflow, plans, drafts);
  const publication = new PublicationExportService(portable, compilation);
  const receipts = new RecoveryRepository(database);
  return { database, artifacts, projects, compilation, publication, receipts,
    recovery: new RecoveryService(database, portable, publication, { applicationVersion }) };
}

describe("opt-in native-history recovery", () => {
  it.each([
    ["an unrelated project defect", (payload: StudioPayload, ids: FixtureIds) => { payload.rows.tables.projects[0]!.mode = "invalid-mode"; }],
    ["a second defect in the same input", (payload: StudioPayload, ids: FixtureIds) => {
      const row = artifact(payload, ids.quarantinedInputId); const content = JSON.parse(String(row.content_json));
      content.sourceInputFingerprint = "0".repeat(32); row.content_json = JSON.stringify(content);
    }],
    ["a second defect in its linked build", (payload: StudioPayload, ids: FixtureIds) => {
      const row = artifact(payload, ids.quarantinedBuildId); const content = JSON.parse(String(row.content_json));
      content.bundleFingerprint = "0".repeat(32); row.content_json = JSON.stringify(content);
    }],
  ] as const)("reports %s and leaves the destination empty", async (_label, mutate) => {
    const fixture = await mismatchFixture();
    const bytes = rewriteBackup(fixture.bytes, (payload) => mutate(payload, fixture.ids));
    const target = context();
    try {
      await expect(target.recovery.previewNativeHistoryRecovery(bytes)).rejects.toMatchObject({
        code: "recovery_additional_validation_failed",
      });
      await expect(target.recovery.restoreNativeHistoryRecovery(bytes, {
        approved: true, confirmationFingerprint: "0".repeat(32), quarantineListFingerprint: "0".repeat(32),
      })).rejects.toMatchObject({ code: "recovery_additional_validation_failed" });
      expect(target.projects.list({ includeArchived: true })).toEqual([]);
      expect(target.database.prepare("SELECT COUNT(*) AS count FROM artifact_versions").get()).toEqual({ count: 0 });
    } finally { target.database.close(); }
  }, 30_000);

  it("recovers a neutral fixture, keeps exact history non-executable, then survives a verified backup and strict restore", async () => {
    const fixture = await mismatchFixture();
    const strict = context(openDatabase(), APPLICATION_VERSION);
    const recovered = context(openDatabase(), APPLICATION_VERSION);
    const second = context(openDatabase(), APPLICATION_VERSION);
    try {
      await expect(strict.recovery.restoreBackup(fixture.bytes)).rejects.toThrow(/world_start_passage_must_match_game/);
      expect(strict.projects.list({ includeArchived: true })).toEqual([]);

      const preview = await recovered.recovery.previewNativeHistoryRecovery(fixture.bytes);
      expect(preview.conflict).toBe(false);
      expect(preview.recovery.quarantines).toEqual([expect.objectContaining({
        inputArtifactVersionId: fixture.ids.quarantinedInputId,
        linkedBuildArtifactVersionIds: [fixture.ids.quarantinedBuildId],
        worldStartPassageId: fixture.ids.worldStartPassageId,
        reviewedPreviewStartPassageId: fixture.ids.reviewedStartPassageId,
      })]);
      expect(preview.recovery.invariant).toBe("worldStartPassageId(world.presentation) === input.preview.selection.startPassageId");

      await expect(recovered.recovery.restoreNativeHistoryRecovery(fixture.bytes, {
        approved: true,
        confirmationFingerprint: preview.recovery.confirmationFingerprint,
        quarantineListFingerprint: "f".repeat(32),
      })).rejects.toMatchObject({ code: "recovery_confirmation_stale" });
      expect(recovered.projects.list({ includeArchived: true })).toEqual([]);

      const result = await recovered.recovery.restoreNativeHistoryRecovery(fixture.bytes, {
        approved: true,
        confirmationFingerprint: preview.recovery.confirmationFingerprint,
        quarantineListFingerprint: preview.recovery.quarantineListFingerprint,
      });
      expect(result.projectId).toBe(fixture.ids.projectId);
      assertExactAndBlocked(recovered, fixture);
      await expect(recovered.publication.exportPreviewStandalone(fixture.ids.projectId, fixture.ids.quarantinedBuildId))
        .rejects.toThrow(NATIVE_HISTORY_QUARANTINED_CODE);
      await expect(recovered.publication.exportStandalone(fixture.ids.projectId, fixture.ids.quarantinedInputId))
        .rejects.toThrow(NATIVE_HISTORY_QUARANTINED_CODE);
      expect(recovered.compilation.loadPreviewBuild(fixture.ids.projectId, fixture.ids.unaffectedBuildId).bundle.startPassageId)
        .toBe(fixture.ids.worldStartPassageId);

      const sourcePortable = recovered.publication.parsePortableArchive(parseBackup(fixture.bytes).portableBytes);
      const recoveredPortable = recovered.publication.parsePortableArchive(
        recovered.publication.exportStudioPortable(fixture.ids.projectId).bytes,
      );
      const quarantineRows = recoveredPortable.rows.tables.artifact_versions
        .filter((row) => row.artifact_id === NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID);
      expect(quarantineRows).toHaveLength(1);
      const recoveredWithoutQuarantine = structuredClone(recoveredPortable.rows);
      recoveredWithoutQuarantine.tables.artifact_versions = recoveredWithoutQuarantine.tables.artifact_versions
        .filter((row) => row.id !== quarantineRows[0]!.id);
      expect(recoveredWithoutQuarantine).toEqual(sourcePortable.rows);
      expect(recoveredPortable.manifest.projectFingerprint).not.toBe(sourcePortable.manifest.projectFingerprint);
      const persistedRecoveryReceipt = recovered.receipts.getRestore(fixture.ids.projectId, result.restore.restoreId);
      expect(persistedRecoveryReceipt).toMatchObject({
        restoreKind: "native-history-quarantine",
        portableProjectFingerprint: parseBackup(fixture.bytes).record.portableProjectFingerprint,
        restoredSemanticFingerprint: recoveredPortable.manifest.projectFingerprint,
      });

      const recoveredStatus = recovered.recovery.status(fixture.ids.projectId);
      expect(recoveredStatus.freshness).toBe("changes-since-backup");
      expect(recoveredStatus.currentSchemaVersion).toBe(parseBackup(fixture.bytes).record.sourceSqliteSchemaVersion);
      expect(recoveredStatus.latestVerifiedBackup?.applicationVersion).toBe(APPLICATION_VERSION);
      expect(recoveredStatus.currentProjectFingerprint).not.toBe(parseBackup(fixture.bytes).record.sourceChangeFingerprint);

      const nextBackup = await recovered.recovery.createVerifiedBackup(fixture.ids.projectId);
      const currentStatus = recovered.recovery.status(fixture.ids.projectId);
      expect(currentStatus.freshness).toBe("current");
      expect(currentStatus.latestVerifiedBackup?.backupId).toBe(nextBackup.record.backupId);
      expect(currentStatus.currentProjectFingerprint).toBe(nextBackup.record.sourceChangeFingerprint);
      const nextPortable = recovered.publication.parsePortableArchive(parseBackup(nextBackup.bytes).portableBytes);
      expect(nextPortable.rows.tables.artifact_versions.filter((row) => row.artifact_id === NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID)).toHaveLength(1);
      const strictRestore = await second.recovery.restoreBackup(nextBackup.bytes);
      assertExactAndBlocked(second, fixture);
      expect(second.receipts.getRestore(fixture.ids.projectId, strictRestore.restore.restoreId)).toMatchObject({
        restoreKind: "strict",
        portableProjectFingerprint: nextBackup.record.portableProjectFingerprint,
        restoredSemanticFingerprint: nextBackup.record.portableProjectFingerprint,
      });
      expect(second.artifacts.getCurrent(fixture.ids.projectId, NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID)?.content)
        .toEqual(result.quarantine);
      expect(second.recovery.status(fixture.ids.projectId).freshness).toBe("current");
      expect(second.compilation.loadPreviewBuild(fixture.ids.projectId, fixture.ids.unaffectedBuildId).bundle.startPassageId)
        .toBe(fixture.ids.worldStartPassageId);
    } finally {
      strict.database.close(); recovered.database.close(); second.database.close();
    }
  }, 60_000);
});

interface FixtureIds {
  projectId: string;
  quarantinedInputId: string;
  quarantinedBuildId: string;
  unaffectedInputId: string;
  unaffectedBuildId: string;
  worldStartPassageId: string;
  reviewedStartPassageId: string;
}

interface MismatchFixture {
  bytes: Uint8Array;
  ids: FixtureIds;
  exactInputContent: unknown;
  exactBuildContent: unknown;
}

type StudioPayload = {
  schemaId: string;
  schemaVersion: number;
  projectFingerprint: string;
  rows: {
    projectId: string;
    tables: Record<string, Array<Record<string, string | number | null>>>;
    studio: Record<string, Array<Record<string, string | number | null>>>;
  };
};

async function mismatchFixture(): Promise<MismatchFixture> {
  const original = readFileSync(new URL("./fixtures/legacy-world-preview.cyoa-backup.zip", import.meta.url));
  const db = context();
  try {
    await db.recovery.restoreBackup(original);
    const input = db.database.prepare("SELECT * FROM artifact_versions WHERE artifact_id = 'native-preview-inputs' ORDER BY version LIMIT 1").get() as ArtifactRow;
    const build = db.database.prepare("SELECT * FROM artifact_versions WHERE artifact_id = 'native-preview-builds' ORDER BY version LIMIT 1").get() as ArtifactRow;
    const originalInput = JSON.parse(input.content_json) as NativeCompilationInput;
    const originalBuild = JSON.parse(build.content_json) as NativeBuildRecord;
    const unaffectedInputId = randomUUID(), unaffectedBuildId = randomUUID();
    db.database.prepare(`INSERT INTO artifact_versions
      (id,project_id,artifact_id,artifact_type,version,schema_version,content_json,stale,restored_from_version_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(unaffectedInputId, input.project_id, input.artifact_id, input.artifact_type, 2, input.schema_version,
      input.content_json, input.stale, null, "2026-01-02T00:00:00.000Z");
    const unaffectedBuild: NativeBuildRecord = {
      ...originalBuild,
      compilationInputArtifactVersionId: unaffectedInputId,
      id: `nativebuild_${stableFingerprint({
        inputArtifactVersionId: unaffectedInputId,
        sourceInputFingerprint: originalBuild.sourceInputFingerprint,
        bundleFingerprint: originalBuild.bundleFingerprint,
      })}`,
    };
    db.database.prepare(`INSERT INTO artifact_versions
      (id,project_id,artifact_id,artifact_type,version,schema_version,content_json,stale,restored_from_version_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(unaffectedBuildId, build.project_id, build.artifact_id, build.artifact_type, 2, build.schema_version,
      JSON.stringify(unaffectedBuild), build.stale, null, "2026-01-02T00:00:01.000Z");

    const reviewedStartPassageId = originalInput.preview!.selection.stopPassageId;
    const { sourceInputFingerprint: _sourceFingerprint, ...identity } = originalInput;
    identity.preview = { ...identity.preview!, selection: { ...identity.preview!.selection, startPassageId: reviewedStartPassageId } };
    const changedInput: NativeCompilationInput = { ...identity, sourceInputFingerprint: sourceInputFingerprint(identity) };
    db.database.prepare("UPDATE artifact_versions SET content_json = ? WHERE id = ?").run(JSON.stringify(changedInput), input.id);

    const world = db.artifacts.getVersion<any>(changedInput.world!.versionId)!.content;
    const worldStartPassageId = world.introduction?.passageId
      ?? world.locations.find((location: any) => location.id === world.startLocationId)!.passage.passageId;
    const quarantine: NativeHistoryQuarantineEntry = {
      inputArtifactVersionId: input.id,
      linkedBuildArtifactVersionIds: [build.id],
      reviewedPreviewStartPassageId: reviewedStartPassageId,
      worldStartPassageId,
      invariant: "worldStartPassageId(world.presentation) === input.preview.selection.startPassageId",
    };
    const recoveredInput = db.compilation.validatePreviewInputForRecovery(input.project_id, input.id, quarantine);
    const options = { historicalWorldStartMismatch: { worldStartPassageId, gameStartPassageId: reviewedStartPassageId } };
    const game = loadNativeGame(recoveredInput.bundle, options);
    const initial = initializeNativeGame(game);
    const changedBuild: NativeBuildRecord = {
      ...originalBuild,
      id: `nativebuild_${stableFingerprint({
        inputArtifactVersionId: input.id,
        sourceInputFingerprint: changedInput.sourceInputFingerprint,
        bundleFingerprint: recoveredInput.bundle.bundleFingerprint,
      })}`,
      sourceInputFingerprint: changedInput.sourceInputFingerprint,
      bundleFingerprint: recoveredInput.bundle.bundleFingerprint,
      runtimeFingerprint: recoveredInput.bundle.runtimeFingerprint,
      passageCount: recoveredInput.bundle.passages.length,
      choiceCount: recoveredInput.bundle.choices.length,
      serializedBytes: serializedBytes(recoveredInput.bundle),
      validation: {
        valid: true,
        loaded: true,
        smokePassageId: currentNativePassage(game, initial).id,
        availableChoiceCount: listNativeGameChoices(game, initial).length,
      },
    };
    db.database.prepare("UPDATE artifact_versions SET content_json = ? WHERE id = ?").run(JSON.stringify(changedBuild), build.id);
    const portable = db.publication.exportStudioPortable(input.project_id);
    const originalRecord = parseBackup(original).record;
    const record = {
      ...originalRecord,
      sourceSqliteSchemaVersion: CURRENT_SCHEMA_VERSION,
      applicationVersion: APPLICATION_VERSION,
      portableProjectFingerprint: portable.manifest.projectFingerprint,
      restoredSemanticFingerprint: portable.manifest.projectFingerprint,
      sourceChangeFingerprint: portable.manifest.projectFingerprint,
      portableArchiveSha256: sha256(portable.bytes),
      portableArchiveByteCount: portable.bytes.byteLength,
    };
    const bytes = zipSync({
      "backup-record.json": strToU8(canonical(record)),
      "portable-project.cyoa.zip": [portable.bytes, { level: 0 }],
    });
    return {
      bytes,
      ids: {
        projectId: input.project_id,
        quarantinedInputId: input.id,
        quarantinedBuildId: build.id,
        unaffectedInputId,
        unaffectedBuildId,
        worldStartPassageId,
        reviewedStartPassageId,
      },
      exactInputContent: changedInput,
      exactBuildContent: changedBuild,
    };
  } finally { db.database.close(); }
}

function assertExactAndBlocked(value: ReturnType<typeof context>, fixture: MismatchFixture): void {
  expect(value.artifacts.getVersion(fixture.ids.quarantinedInputId)?.content).toEqual(fixture.exactInputContent);
  expect(value.artifacts.getVersion(fixture.ids.quarantinedBuildId)?.content).toEqual(fixture.exactBuildContent);
  expect(() => value.compilation.validatePreviewInput(fixture.ids.projectId, fixture.ids.quarantinedInputId))
    .toThrow(NATIVE_HISTORY_QUARANTINED_CODE);
  expect(() => value.compilation.loadPreviewBuild(fixture.ids.projectId, fixture.ids.quarantinedBuildId))
    .toThrow(NATIVE_HISTORY_QUARANTINED_CODE);
}

interface ArtifactRow {
  id: string; project_id: string; artifact_id: string; artifact_type: string; version: number;
  schema_version: number; content_json: string; stale: number; restored_from_version_id: string | null; created_at: string;
}

function artifact(payload: StudioPayload, id: string) {
  return payload.rows.tables.artifact_versions!.find((row) => row.id === id)!;
}

function rewriteBackup(bytes: Uint8Array, mutate: (payload: StudioPayload) => void): Uint8Array {
  const outer = unzipSync(bytes), portable = unzipSync(outer["portable-project.cyoa.zip"]!);
  const payload = JSON.parse(strFromU8(portable["project.json"]!)) as StudioPayload;
  const manifest = JSON.parse(strFromU8(portable["manifest.json"]!));
  mutate(payload);
  payload.projectFingerprint = stableFingerprint({
    schemaId: payload.schemaId,
    schemaVersion: payload.schemaVersion,
    exportContractVersion: 2,
    historyMode: manifest.historyMode,
    exportMode: manifest.exportMode,
    evidence: manifest.evidence,
    rows: payload.rows,
  });
  manifest.projectFingerprint = payload.projectFingerprint;
  manifest.counts = Object.fromEntries(manifest.includedSections.map((table: string) => [
    table, payload.rows.tables[table]?.length ?? payload.rows.studio[table]?.length ?? 0,
  ]));
  const payloadBytes = strToU8(canonical(payload));
  manifest.files = [{ path: "project.json", sha256: sha256(payloadBytes), bytes: payloadBytes.byteLength }];
  const portableBytes = zipSync({ "manifest.json": strToU8(canonical(manifest)), "project.json": payloadBytes });
  const record = JSON.parse(strFromU8(outer["backup-record.json"]!));
  record.portableProjectFingerprint = payload.projectFingerprint;
  record.restoredSemanticFingerprint = payload.projectFingerprint;
  record.sourceChangeFingerprint = payload.projectFingerprint;
  record.portableArchiveSha256 = sha256(portableBytes);
  record.portableArchiveByteCount = portableBytes.byteLength;
  return zipSync({ "backup-record.json": strToU8(canonical(record)), "portable-project.cyoa.zip": [portableBytes, { level: 0 }] });
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
