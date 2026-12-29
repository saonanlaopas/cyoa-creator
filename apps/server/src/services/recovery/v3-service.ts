import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { mkdir, open, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { IMAGE_ASSET_LIMITS } from "@story-to-cyoa/domain";
import {
  artworkBinaryStore, openDatabase, PortableProjectRepository, ProjectRepository, RecoveryRepository, PORTABLE_PROJECT_TABLES, STUDIO_PORTABLE_TABLES, transaction,
  type PortableProjectRowSource, type PortableRow, type ProjectRecord, type StoryDatabase,
} from "@story-to-cyoa/persistence";
import { z } from "zod";
import { prepareStudioHistoryDuplicate } from "../studio-history-duplication.js";
import { validatePortableAuthoringProject } from "../portable-project-validator.js";
import { ArchiveFormatError, archiveChunkBytes, writeAt, Zip64SpoolReader, Zip64SpoolWriter } from "./zip64.js";
import {
  digestSchema, imageEnvelope, logicalFingerprint, manifestName, materializeImageEnvelope, maxArchiveBytes, maxManifestBytes,
  maxMetadataBytes, maxRecordBytes, parseManifest, readRows, recoveryTables, semanticRow, spoolRows, tableName,
  type RecoveryManifest, type RecoveryObject, type RecoveryShard,
} from "./v3-format.js";

const tableRow = z.object({ versionId: z.string().min(1).max(240), role: z.enum(["display", "thumbnail", "original"]), digest: digestSchema }).strict();
type Edge = z.infer<typeof tableRow>;
const uuid = z.string().uuid();
const ttl = 30 * 60 * 1000;
const compatiblePolicy = "isolated-canonical-v3" as const;
const objectName = (entry: RecoveryObject) => `objects/${entry.digest}`;
const objectPath = (folder: string, sha256: string) => join(folder, "objects", digestSchema.parse(sha256));
const shardPath = (folder: string, shard: RecoveryShard) => join(folder, tableName(shard.table));

interface V3Receipt {
  backupId: string; projectId: string; fingerprint: string; archiveSha256: string; bytes: number;
  capturedRevision: number; capturedAt: string; verifiedAt: string; expiresAt: number;
  verificationPolicy: typeof compatiblePolicy;
}
interface VerifiedStage { manifest: RecoveryManifest; projectName: string; directory: string }
interface RestoreResult { projectId: string; backupId: string; restoreId: string; fingerprint: string }
export class V3OperationError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options); }
}

export class V3RecoveryService {
  private readonly store;
  private readonly root: string;
  private readonly repository: PortableProjectRepository;
  private running = 0;

  constructor(private readonly database: StoryDatabase, private readonly afterCapture?: (manifest: RecoveryManifest) => Promise<void>) {
    const store = artworkBinaryStore(database);
    if (!store) throw new Error("recovery_v3_requires_disposable_pilot");
    this.store = store;
    this.root = join(store.recoveryRoot(), "recovery-v3");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.repository = new PortableProjectRepository(database);
    this.initialize();
  }

  private initialize() {
    transaction(this.database, () => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS recovery_v3_revisions (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery_v3_backups (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL, fingerprint TEXT NOT NULL, record_json TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS recovery_v3_coverage ON recovery_v3_backups(project_id,revision DESC,id);
        CREATE TABLE IF NOT EXISTS recovery_v3_installs (
          operation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, archive_sha256 TEXT NOT NULL, result_json TEXT);
        CREATE TABLE IF NOT EXISTS recovery_v3_duplicates (
          operation_id TEXT PRIMARY KEY, binding TEXT NOT NULL, result_json TEXT);
        INSERT OR IGNORE INTO recovery_v3_revisions SELECT id,0 FROM projects;
      `);
      for (const table of [...PORTABLE_PROJECT_TABLES, ...STUDIO_PORTABLE_TABLES, "artwork_binary_edges"]) {
        for (const [event, ref] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]]) {
          const owner = table === "projects" ? `${ref}.id` : table === "messages"
            ? `(SELECT project_id FROM conversations WHERE id=${ref}.conversation_id)`
            : table === "passage_plan_snapshot_items" ? `(SELECT project_id FROM passage_plan_snapshots WHERE id=${ref}.snapshot_id)` : `${ref}.project_id`;
          const change = table === "projects" && event === "INSERT"
            ? "INSERT OR IGNORE INTO recovery_v3_revisions VALUES (NEW.id,0)"
            : `UPDATE recovery_v3_revisions SET revision=revision+1 WHERE project_id=${owner}`;
          this.database.exec(`CREATE TRIGGER IF NOT EXISTS recovery_v3_revision_${table}_${event} AFTER ${event} ON ${table}
            BEGIN ${change}; END`);
        }
      }
    });
  }

  active(projectId: string) { return this.store.active(projectId); }
  private requireProject(projectId: string) {
    uuid.parse(projectId);
    if (!this.active(projectId)) throw new V3OperationError("recovery_v3_project_unavailable", "This project has no active disposable binary library.");
  }
  private async withSlot<T>(run: () => Promise<T>) {
    if (this.running >= 2) throw new V3OperationError("recovery_v3_busy", "Two recovery operations are active. Retry when one finishes.");
    this.running++;
    try { return await run(); } finally { this.running--; }
  }
  private async space(bytes: number) {
    const volume = await statfs(this.root, { bigint: true });
    if (volume.bavail * volume.bsize < BigInt(bytes + 16 * 1024 * 1024)) {
      throw new V3OperationError("recovery_v3_disk_space", "The disposable recovery workspace has insufficient free space.");
    }
  }

  private inventory(projectId: string) {
    return this.database.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=? ORDER BY digest").all(projectId) as RecoveryObject[];
  }
  private edges(projectId: string) {
    return this.database.prepare(`SELECT version_id versionId,role,digest FROM artwork_binary_edges
      WHERE project_id=? ORDER BY version_id,role`).iterate(projectId) as Iterable<Edge>;
  }

  private capture(projectId: string, directory: string, signal?: AbortSignal) {
    return transaction(this.database, () => {
      this.requireProject(projectId);
      const revision = this.database.prepare("SELECT revision FROM recovery_v3_revisions WHERE project_id=?").get(projectId)!.revision as number;
      const backupId = randomUUID(), objects = this.inventory(projectId);
      const rows = this.repository.rowSource(projectId);
      const edges = this.edges(projectId);
      const tables: RecoveryShard[] = [];
      let remaining = maxMetadataBytes;
      for (const table of recoveryTables) {
        signal?.throwIfAborted();
        const source = table === "binary-roles" ? edges : table in rows.tables
          ? rows.tables[table as keyof typeof rows.tables] : rows.studio![table as keyof NonNullable<typeof rows.studio>];
        const imageRows = function* () { for (const row of source) yield imageEnvelope(row); };
        const meta = spoolRows(join(directory, tableName(table)), table, table === "artifact_versions" ? imageRows() : source, remaining);
        tables.push(meta);
        remaining -= meta.bytes;
      }
      const manifest = { schemaId: "cyoa.portable-project" as const, exportContractVersion: 3 as const,
        verificationPolicy: compatiblePolicy, exportMode: "full-fidelity" as const,
        projectId, backupId, capturedRevision: revision, capturedAt: new Date().toISOString(), tables, objects };
      const encoded = Buffer.from(JSON.stringify({ ...manifest, fingerprint: logicalFingerprint(manifest) }));
      return { manifest: parseManifest(encoded), encoded };
    });
  }

  async createBackup(projectId: string, signal?: AbortSignal) {
    return this.withSlot(async () => {
      this.requireProject(projectId);
      const release = this.store.lease(projectId);
      const stage = mkdtempSync(join(this.root, "backup-"));
      let delivery: string | undefined, verified = false;
      try {
        mkdirSync(join(stage, "rows"));
        const captured = this.capture(projectId, stage, signal);
        const { manifest } = captured;
        await this.afterCapture?.(manifest);
        const payload = manifest.objects.reduce((n, object) => n + object.bytes, 0);
        const metadata = manifest.tables.reduce((n, table) => n + table.bytes, 0);
        await this.space(3 * payload + 3 * metadata);
        delivery = join(this.root, manifest.backupId);
        await mkdir(delivery, { mode: 0o700 });
        const path = join(delivery, "backup.zip");
        const file = await open(path, "wx", 0o600);
        let size: number;
        const hashes = createHash("sha256");
        try {
          const writer = new Zip64SpoolWriter(file, maxArchiveBytes);
          await writer.append(manifestName, captured.encoded.length, [captured.encoded], signal);
          for (const shard of manifest.tables) {
            await writer.append(tableName(shard.table), shard.bytes, createReadStream(shardPath(stage, shard), { highWaterMark: archiveChunkBytes }), signal);
          }
          for (const object of manifest.objects) {
            signal?.throwIfAborted();
            const bytes = this.store.archiveObject(projectId, object);
            await writer.append(objectName(object), bytes.length, [bytes], signal);
          }
          size = await writer.finish();
        } finally { await file.close(); }
        const target = await this.verify(path, stage, signal);
        if (target.manifest.fingerprint !== manifest.fingerprint) throw new ArchiveFormatError("captured state differs from restored state");
        for await (const chunk of createReadStream(path, { highWaterMark: archiveChunkBytes, signal })) hashes.update(chunk);
        const record: V3Receipt = {
          backupId: manifest.backupId, projectId, fingerprint: manifest.fingerprint, bytes: size, archiveSha256: hashes.digest("hex"),
          capturedRevision: manifest.capturedRevision, capturedAt: manifest.capturedAt, verifiedAt: new Date().toISOString(),
          expiresAt: Date.now() + ttl, verificationPolicy: compatiblePolicy,
        };
        signal?.throwIfAborted();
        this.database.prepare("INSERT INTO recovery_v3_backups VALUES (?,?,?,?,?)")
          .run(record.backupId, projectId, record.capturedRevision, record.fingerprint, JSON.stringify(record));
        verified = true;
        return { record, projectName: target.projectName, downloadUrl: `/api/projects/${projectId}/recovery/backups/${record.backupId}/download` };
      } finally {
        release();
        await rm(stage, { force: true, recursive: true });
        if (delivery && !verified) await rm(delivery, { force: true, recursive: true });
      }
    });
  }

  status(projectId: string) {
    this.requireProject(projectId);
    const state = transaction(this.database, () => {
      const revision = this.database.prepare("SELECT revision FROM recovery_v3_revisions WHERE project_id=?").get(projectId)!.revision as number;
      const records = (this.database.prepare("SELECT record_json FROM recovery_v3_backups WHERE project_id=? ORDER BY revision DESC,id")
        .all(projectId) as Array<{ record_json: string }>).map((row) => JSON.parse(row.record_json) as V3Receipt);
      const objects = this.inventory(projectId);
      const eligible = records.find((record) => record.capturedRevision === revision && record.verificationPolicy === compatiblePolicy);
      const rows = this.repository.rowSource(projectId);
      const fingerprint = eligible?.fingerprint ?? logicalFingerprint({ projectId, objects, exportMode: "full-fidelity",
        verificationPolicy: compatiblePolicy, tables: recoveryTables.map((table) => {
          const source = table === "binary-roles" ? this.edges(projectId) : table in rows.tables
            ? rows.tables[table as keyof typeof rows.tables] : rows.studio![table as keyof NonNullable<typeof rows.studio>];
          const hash = createHash("sha256");
          let records = 0, total = 0;
          for (const row of source) {
            const text = semanticRow(table, table === "artifact_versions" ? imageEnvelope(row) : row) + "\n";
            const bytes = Buffer.byteLength(text);
            total += bytes;
            if (bytes > maxRecordBytes || total > maxMetadataBytes || ++records > 200_000) throw new ArchiveFormatError("semantic rows exceed bounds");
            hash.update(text);
          }
          return { table, bytes: 0, sha256: "", semanticSha256: hash.digest("hex"), records };
        }) });
      // Coverage must fail visibly when promised local material is lost, even at the same revision.
      let damaged = false;
      for (const object of objects) {
        try { this.store.archiveObject(projectId, object); }
        catch { damaged = true; break; }
      }
      return { records, fingerprint, damaged };
    });
    const legacy = new RecoveryRepository(this.database);
    const reminders = legacy.getState(projectId);
    const covered = state.records.find((record) => record.fingerprint === state.fingerprint && record.verificationPolicy === compatiblePolicy);
    const freshness = state.damaged ? "backup-verification-failed" : covered ? "current"
      : state.records.length ? "changes-since-backup" : "never-backed-up";
    const dismissed = reminders?.reminderDismissedForFingerprint === state.fingerprint;
    const snoozedUntil = reminders?.reminderSnoozedUntil ?? null;
    const display = (record: V3Receipt) => ({
      ...record, schemaId: "cyoa.project-backup-record", schemaVersion: 3, gameId: record.projectId,
      portableProjectFingerprint: record.fingerprint, restoredSemanticFingerprint: record.fingerprint,
      sourceChangeFingerprint: record.fingerprint, portableArchiveByteCount: record.bytes, portableArchiveSha256: record.archiveSha256,
      sourceSqliteSchemaVersion: 24, verificationStatus: "verified", verificationMethod: compatiblePolicy,
      verificationMethodVersion: 3, applicationVersion: null, downloadAvailable: record.expiresAt > Date.now(),
      verificationDiagnostics: [{ code: "isolated_v3_restore_verified", message: "Canonical rows, binary roles and material were verified in an isolated restore." }],
    });
    return { projectId, currentProjectFingerprint: state.fingerprint, currentSchemaVersion: 24, supportedSchemaVersion: 24, freshness,
      latestVerifiedBackup: state.records[0] ? display(state.records[0]) : legacy.latestVerifiedBackup(projectId) ?? null,
      coverageBackupId: covered?.backupId ?? null, reminder: { visible: freshness !== "current" && !dismissed && !(snoozedUntil && Date.parse(snoozedUntil) > Date.now()),
        dismissedForCurrentVersion: dismissed, snoozedUntil },
      lastVerificationFailure: state.damaged ? { at: new Date().toISOString(), code: "recovery_v3_committed_material_damaged" } : null,
      backups: [...state.records.map(display), ...legacy.listBackups(projectId)], restores: legacy.listRestores(projectId) };
  }

  reminder(projectId: string, action: string, days = 7) {
    const recovery = new RecoveryRepository(this.database);
    const status = this.status(projectId);
    if (action === "dismiss-current") recovery.setReminder(projectId, { dismissedForFingerprint: status.currentProjectFingerprint, snoozedUntil: null });
    else if (action === "reset") recovery.setReminder(projectId, { dismissedForFingerprint: null, snoozedUntil: null });
    else if (action === "snooze" && Number.isInteger(days) && days >= 1 && days <= 7) {
      recovery.setReminder(projectId, { dismissedForFingerprint: null, snoozedUntil: new Date(Date.now() + days * 86_400_000).toISOString() });
    } else throw new V3OperationError("recovery_v3_bad_reminder", "Invalid reminder action or duration.");
    return this.status(projectId);
  }

  attachment(projectId: string, backupId: string) {
    this.requireProject(projectId);
    const saved = this.database.prepare("SELECT record_json FROM recovery_v3_backups WHERE id=? AND project_id=?")
      .get(uuid.parse(backupId), projectId);
    if (!saved) throw new V3OperationError("recovery_v3_attachment_unavailable", "This download is unavailable.");
    const record = JSON.parse(String(saved.record_json)) as V3Receipt;
    const path = join(this.root, record.backupId, "backup.zip");
    if (record.expiresAt <= Date.now() || statSync(path, { throwIfNoEntry: false })?.size !== record.bytes) {
      throw new V3OperationError("recovery_v3_attachment_unavailable", "This download is unavailable or has expired.");
    }
    return { record, stream: createReadStream(path, { highWaterMark: archiveChunkBytes }) };
  }

  async upload(source: AsyncIterable<Buffer>, options: { restore?: { operationId: string; archiveSha256: string; projectId: string }; truncated: () => boolean; signal?: AbortSignal }) {
    return this.withSlot(async () => {
      const directory = mkdtempSync(join(this.root, "upload-"));
      try {
        await this.space(0);
        const path = join(directory, "upload.zip");
        const file = await open(path, "wx", 0o600);
        const hash = createHash("sha256");
        let position = 0;
        try {
          for await (const chunk of source) {
            options.signal?.throwIfAborted();
            if (position + chunk.length > maxArchiveBytes) throw new V3OperationError("recovery_v3_upload_too_large", "The archive exceeds the pilot upload limit.");
            await writeAt(file, chunk, position);
            position += chunk.length;
            hash.update(chunk);
          }
          if (options.truncated()) throw new V3OperationError("recovery_v3_upload_too_large", "The archive exceeds the pilot upload limit.");
          await file.sync();
        } finally { await file.close(); }
        const archiveSha256 = hash.digest("hex");
        if (options.restore && archiveSha256 !== options.restore.archiveSha256) throw new V3OperationError("recovery_v3_preview_stale", "The uploaded bytes differ from the preview.");
        const stage = await this.verify(path, directory, options.signal);
        if (!options.restore) return { archiveSha256, manifest: stage.manifest, projectName: stage.projectName,
          conflict: !!this.repository.projectName(stage.manifest.projectId) };
        if (options.restore.projectId !== stage.manifest.projectId) throw new V3OperationError("recovery_v3_wrong_target", "The preview belongs to another project.");
        options.signal?.throwIfAborted();
        return this.install(stage, archiveSha256, uuid.parse(options.restore.operationId));
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }

  async duplicate(projectId: string, name: string | undefined, operationId: string = randomUUID()) {
    return this.withSlot(async () => {
      this.requireProject(projectId);
      uuid.parse(operationId);
      const binding = JSON.stringify([projectId, name ?? null]);
      this.database.prepare("INSERT OR IGNORE INTO recovery_v3_duplicates VALUES (?,?,NULL)").run(operationId, binding);
      const replay = () => {
        const claim = this.database.prepare("SELECT * FROM recovery_v3_duplicates WHERE operation_id=?").get(operationId);
        if (claim?.binding !== binding) throw new V3OperationError("recovery_v3_operation_conflict", "This duplication has another exact binding.");
        return claim.result_json ? JSON.parse(String(claim.result_json)) as ProjectRecord : undefined;
      };
      const prior = replay();
      if (prior) return prior;
      const bytes = this.inventory(projectId).reduce((total, object) => total + object.bytes, 0);
      await this.space(3 * bytes);
      const release = this.store.lease(projectId);
      try {
        return new ProjectRepository(this.database).duplicate(projectId, name, validatePortableAuthoringProject, prepareStudioHistoryDuplicate, {
          namespace: operationId, replay,
          record: (project) => this.database.prepare("UPDATE recovery_v3_duplicates SET result_json=? WHERE operation_id=?")
            .run(JSON.stringify(project), operationId),
        });
      } catch (error) {
        transaction(this.database, () => { if (!replay()) this.store.discardUnpublishedArchiveInTransaction(operationId); });
        throw error;
      } finally { release(); }
    });
  }

  private async verify(path: string, parent: string, signal?: AbortSignal): Promise<VerifiedStage> {
    const reader = await Zip64SpoolReader.open(path, maxArchiveBytes);
    const directory = mkdtempSync(join(parent, "validated-"));
    try {
      const size = reader.size(manifestName);
      if (size === undefined || size > maxManifestBytes) throw new ArchiveFormatError("manifest size");
      const chunks = [];
      for await (const bytes of reader.read(manifestName, signal)) chunks.push(bytes);
      const manifest = parseManifest(Buffer.concat(chunks, size));
      const expected = [manifestName, ...manifest.tables.map(({ table }) => tableName(table)), ...manifest.objects.map(objectName)];
      if ([...reader.names()].join("\0") !== expected.join("\0")) throw new ArchiveFormatError("entries differ from manifest");
      await this.space(3 * manifest.objects.reduce((sum, entry) => sum + entry.bytes, 0) + manifest.tables.reduce((sum, entry) => sum + entry.bytes, 0));
      await mkdir(join(directory, "rows"));
      await mkdir(join(directory, "objects"));
      for (const shard of manifest.tables) await extract(reader, tableName(shard.table), shardPath(directory, shard), shard.bytes, shard.sha256, signal);
      for (const object of manifest.objects) await extract(reader, objectName(object), objectPath(directory, object.digest), object.bytes, object.digest, signal);
      const stage = { manifest, directory, projectName: "" };
      const database = openDatabase(join(directory, "isolated.sqlite"));
      try {
        const repository = new PortableProjectRepository(database);
        transaction(database, () => repository.importRowsInTransaction(this.rows(stage), validatePortableAuthoringProject));
        this.checkClosure(database, stage);
        this.verifyRows(database, stage);
        if (database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new ArchiveFormatError("isolated database integrity");
        stage.projectName = repository.projectName(manifest.projectId)!;
        return stage;
      } finally { database.close(); }
    } finally { await reader.close(); }
  }

  private rows(stage: VerifiedStage): PortableProjectRowSource {
    const inputs = new Map(stage.manifest.tables.map((shard) => [shard.table, shard]));
    const source = (name: RecoveryShard["table"]): Iterable<PortableRow> => ({ *[Symbol.iterator]() {
      for (const row of readRows(shardPath(stage.directory, inputs.get(name)!))) {
        yield name === "artifact_versions" ? materializeImageEnvelope(row, (sha256) => readFileSync(objectPath(stage.directory, sha256))) : row;
      }
    } });
    return {
      projectId: stage.manifest.projectId,
      tables: Object.fromEntries(PORTABLE_PROJECT_TABLES.map((table) => [table, source(table)])) as PortableProjectRowSource["tables"],
      studio: Object.fromEntries(STUDIO_PORTABLE_TABLES.map((table) => [table, source(table)])) as NonNullable<PortableProjectRowSource["studio"]>,
    };
  }

  private *readEdges(stage: VerifiedStage) {
    const shard = stage.manifest.tables.find(({ table }) => table === "binary-roles")!;
    for (const row of readRows(shardPath(stage.directory, shard))) yield tableRow.parse(row);
  }

  private checkClosure(database: StoryDatabase, stage: VerifiedStage) {
    database.exec(`CREATE TEMP TABLE v3_objects(digest TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
      CREATE TEMP TABLE v3_roles(versionId TEXT NOT NULL, role TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(versionId,role))`);
    const insertObject = database.prepare("INSERT INTO v3_objects VALUES (?,?)");
    for (const object of stage.manifest.objects) insertObject.run(object.digest, object.bytes);
    const insertRole = database.prepare("INSERT INTO v3_roles VALUES (?,?,?)");
    const semantic = createHash("sha256");
    let records = 0;
    for (const edge of this.readEdges(stage)) {
      insertRole.run(edge.versionId, edge.role, edge.digest);
      semantic.update(semanticRow("binary-roles", edge) + "\n");
      records++;
    }
    const roleShard = stage.manifest.tables.find(({ table }) => table === "binary-roles")!;
    if (records !== roleShard.records || semantic.digest("hex") !== roleShard.semanticSha256) throw new ArchiveFormatError("role semantic fingerprint");
    const invalid = database.prepare(`SELECT 1 FROM v3_roles r LEFT JOIN v3_objects o ON o.digest=r.digest
      LEFT JOIN artifact_versions a ON a.id=r.versionId AND a.artifact_type='image-asset'
      WHERE o.digest IS NULL OR a.id IS NULL OR r.digest IS NOT CASE r.role
        WHEN 'display' THEN json_extract(a.content_json,'$.fileSha256')
        WHEN 'thumbnail' THEN json_extract(a.content_json,'$.thumbnailSha256')
        ELSE json_extract(a.content_json,'$.provenance.sourceSha256') END LIMIT 1`).get();
    const missing = database.prepare(`SELECT 1 FROM artifact_versions a WHERE a.artifact_type='image-asset'
      AND (SELECT COUNT(*) FROM v3_roles r WHERE r.versionId=a.id AND r.role IN ('display','thumbnail')) <> 2 LIMIT 1`).get();
    const invalidFiles = database.prepare(`SELECT 1 FROM artwork_files f LEFT JOIN v3_objects o ON o.digest=f.sha256
      WHERE o.bytes IS NULL OR o.bytes<>f.bytes LIMIT 1`).get();
    const extra = database.prepare(`SELECT 1 FROM v3_objects o WHERE NOT EXISTS(SELECT 1 FROM artwork_files f WHERE f.sha256=o.digest)
      AND NOT EXISTS(SELECT 1 FROM v3_roles r WHERE r.digest=o.digest) LIMIT 1`).get();
    if (invalid || missing || invalidFiles || extra) throw new ArchiveFormatError("object or role closure");
  }

  private verifyRows(database: StoryDatabase, stage: VerifiedStage) {
    const rows = new PortableProjectRepository(database).rowSource(stage.manifest.projectId);
    for (const shard of stage.manifest.tables) {
      if (shard.table === "binary-roles") continue;
      const source = shard.table in rows.tables ? rows.tables[shard.table as keyof typeof rows.tables]
        : rows.studio![shard.table as keyof NonNullable<typeof rows.studio>];
      const hash = createHash("sha256");
      let count = 0;
      for (const row of source) {
        hash.update(semanticRow(shard.table, shard.table === "artifact_versions" ? imageEnvelope(row) : row) + "\n");
        count++;
      }
      if (count !== shard.records || hash.digest("hex") !== shard.semanticSha256) throw new ArchiveFormatError(`restored semantic rows differ in ${shard.table}`);
    }
  }

  private install(stage: VerifiedStage, archiveSha256: string, operationId: string): RestoreResult {
    const { projectId, backupId, fingerprint } = stage.manifest;
    this.database.prepare("INSERT OR IGNORE INTO recovery_v3_installs VALUES (?,?,?,NULL)").run(operationId, projectId, archiveSha256);
    try {
      return transaction(this.database, () => {
        const claim = this.database.prepare("SELECT * FROM recovery_v3_installs WHERE operation_id=?").get(operationId);
        if (claim?.archive_sha256 !== archiveSha256 || claim.project_id !== projectId) {
          throw new V3OperationError("recovery_v3_operation_conflict", "This operation has another exact archive binding.");
        }
        if (claim.result_json) return JSON.parse(String(claim.result_json)) as RestoreResult;
        if (this.repository.projectName(projectId) !== undefined) throw new V3OperationError("recovery_v3_project_conflict", "A project with this identity exists.");
        this.store.discardUnpublishedArchiveInTransaction(operationId);
        this.repository.importRowsInTransaction(this.rows(stage), validatePortableAuthoringProject);
        this.store.installArchiveInTransaction(projectId, operationId, stage.manifest.objects, this.readEdges(stage),
          (object) => readFileSync(objectPath(stage.directory, object.digest)));
        this.verifyRows(this.database, stage);
        const result = { projectId, backupId, fingerprint, restoreId: operationId };
        this.database.prepare("UPDATE recovery_v3_installs SET result_json=? WHERE operation_id=?").run(JSON.stringify(result), operationId);
        return result;
      });
    } catch (error) {
      transaction(this.database, () => {
        const claim = this.database.prepare("SELECT * FROM recovery_v3_installs WHERE operation_id=?").get(operationId);
        if (claim?.archive_sha256 === archiveSha256 && !claim.result_json) this.store.discardUnpublishedArchiveInTransaction(operationId);
      });
      throw error;
    }
  }
}

async function extract(reader: Zip64SpoolReader, name: string, target: string, bytes: number, expected: string, signal?: AbortSignal) {
  if (reader.size(name) !== bytes) throw new ArchiveFormatError("entry length differs from manifest");
  const hash = createHash("sha256");
  const file = await open(target, "wx", 0o600);
  try {
    let position = 0;
    for await (const chunk of reader.read(name, signal)) {
      hash.update(chunk);
      await writeAt(file, chunk, position);
      position += chunk.length;
    }
    if (position !== bytes || hash.digest("hex") !== expected) throw new ArchiveFormatError("entry digest differs from manifest");
    await file.sync();
  } finally { await file.close(); }
}
