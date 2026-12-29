import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, open, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { IMAGE_ASSET_LIMITS } from "@story-to-cyoa/domain";
import {
  ArtifactRepository, ArtworkStoragePilot, artworkBinaryStore, artworkReadSnapshot, assertImageFileArtifact, openDatabase, PortableProjectRepository, ProjectRepository, RecoveryRepository, PORTABLE_PROJECT_TABLES, STUDIO_PORTABLE_TABLES, transaction,
  type PortableProjectRowSource, type PortableRow, type ProjectRecord, type StoryDatabase,
} from "@story-to-cyoa/persistence";
import { z } from "zod";
import { prepareImageAsset } from "../image-asset-preparation.js";
import { prepareStudioHistoryDuplicate } from "../studio-history-duplication.js";
import { validatePortableAuthoringProject } from "../portable-project-validator.js";
import { currentFileSeal, openVerifiedAttachment, readVerifiedObject, verifyFile, verifyStageFiles } from "./verified-files.js";
import { fidelityOmissions, type FidelityOmission } from "./v3-eligibility.js";
import { privacyProjection, redactedDigest, redactedName } from "./v3-redaction.js";
import { ArchiveFormatError, archiveChunkBytes, writeAt, Zip64SpoolReader, Zip64SpoolWriter } from "./zip64.js";
import {
  digestSchema, imageEnvelope, logicalFingerprint, manifestName, materializeImageEnvelope, maxArchiveBytes, maxManifestBytes,
  maxMetadataBytes, maxRecordBytes, parseManifest, qualificationArchiveBytes, readRows, recoveryTables, semanticRow, spoolRows, tableName,
  type RecoveryManifest, type RecoveryObject, type RecoveryShard,
} from "./v3-format.js";

const tableRow = z.object({ versionId: z.string().min(1).max(240), role: z.enum(["display", "thumbnail", "original"]), digest: digestSchema }).strict();
type Edge = z.infer<typeof tableRow>;
const uuid = z.string().uuid();
const ttl = 30 * 60 * 1000;
const integrityRecheckMs = 5 * 60 * 1000;
const compatiblePolicy = "isolated-canonical-v3" as const;
const objectName = (entry: RecoveryObject) => `objects/${entry.digest}`;
const objectPath = (folder: string, sha256: string) => join(folder, "objects", digestSchema.parse(sha256).slice(0, 2), sha256);
const shardPath = (folder: string, shard: RecoveryShard) => join(folder, tableName(shard.table));

interface V3Receipt {
  backupId: string; projectId: string; fingerprint: string; archiveSha256: string; bytes: number;
  capturedRevision: number; capturedAt: string; verifiedAt: string; expiresAt: number;
  verificationPolicy: typeof compatiblePolicy;
  exportMode: RecoveryManifest["exportMode"];
}
type InlineImageRow = { rowid: number; artifact_id: string; artifact_type: string; version: number; schema_version: number; content_json: string };
interface VerifiedStage { manifest: RecoveryManifest; projectName: string; directory: string; omissions: FidelityOmission[] }
interface RestoreResult { projectId: string; backupId: string; restoreId: string; fingerprint: string; restoredAt: string }
type SpoolKind = "backup" | "upload" | "delivery";
interface SpoolOwner { id: string; kind: SpoolKind; pid: number; projectId: string | null }
type InstallBoundary = "before-restore-commit" | "restore-committed";
export class V3OperationError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options); }
}

export class V3RecoveryService {
  private readonly store;
  private readonly root: string;
  private readonly repository: PortableProjectRepository;
  private running = 0;
  private readonly fingerprints = new Map<string, { revision: number; fingerprint: string }>();
  private readonly integrity = new Map<string, { seals: Map<string, string>; checkedAt: number }>();

  constructor(private readonly database: StoryDatabase, private readonly afterCapture?: (manifest: RecoveryManifest) => Promise<void>,
    private readonly installBoundary?: (boundary: InstallBoundary) => void,
    private readonly acquirePublication?: () => Promise<() => void>) {
    const store = artworkBinaryStore(database);
    if (!store) throw new Error("recovery_v3_requires_disposable_pilot");
    this.store = store;
    this.root = join(store.recoveryRoot(), "recovery-v3");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) throw new ArchiveFormatError("ambiguous recovery spool root");
    this.repository = new PortableProjectRepository(database);
    this.initialize();
    this.reconcileInterruptedSpools();
    this.reclaimExpiredDeliveries();
  }

  private initialize() {
    this.database.exec("PRAGMA journal_mode=WAL; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE");
    transaction(this.database, () => {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS recovery_v3_revisions (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery_v3_backups (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL, fingerprint TEXT NOT NULL, record_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery_v3_delivery_state (
          id TEXT PRIMARY KEY REFERENCES recovery_v3_backups(id) ON DELETE CASCADE,
          seal TEXT, reclaimed INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS recovery_v3_attachment_expiry
          ON recovery_v3_backups(CAST(json_extract(record_json,'$.expiresAt') AS INTEGER));
        CREATE INDEX IF NOT EXISTS recovery_v3_coverage ON recovery_v3_backups(project_id,revision DESC,id);
        CREATE TABLE IF NOT EXISTS recovery_v3_failures (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, fingerprint TEXT NOT NULL, failed_at TEXT NOT NULL, code TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS recovery_v3_installs (
          operation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, archive_sha256 TEXT NOT NULL, namespace TEXT NOT NULL UNIQUE, result_json TEXT);
        CREATE TABLE IF NOT EXISTS recovery_v3_spools (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('backup','upload','delivery')),
          pid INTEGER NOT NULL, project_id TEXT);
        CREATE TABLE IF NOT EXISTS artwork_binary_redactions (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          version_id TEXT PRIMARY KEY REFERENCES artifact_versions(id) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS artwork_binary_redactions_project ON artwork_binary_redactions(project_id,version_id);
        CREATE TABLE IF NOT EXISTS recovery_v3_duplicates (
          operation_id TEXT PRIMARY KEY, binding TEXT NOT NULL, namespace TEXT NOT NULL UNIQUE, result_json TEXT);
        INSERT OR IGNORE INTO recovery_v3_revisions SELECT id,0 FROM projects;
      `);
      for (const table of [...PORTABLE_PROJECT_TABLES, ...STUDIO_PORTABLE_TABLES, "artwork_binary_edges", "artwork_binary_redactions"]) {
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

  private spoolPath(id: string, kind: SpoolKind) {
    uuid.parse(id);
    return join(this.root, kind === "delivery" ? id : `${kind}-${id}`);
  }
  private allocateSpool(kind: SpoolKind, projectId?: string, id: string = randomUUID()) {
    transaction(this.database, () => {
      this.database.prepare("INSERT INTO recovery_v3_spools VALUES (?,?,?,?)").run(id, kind, process.pid, projectId ?? null);
      if (kind === "backup" && projectId) this.store.lease(projectId, id);
    });
    const path = this.spoolPath(id, kind);
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) {
      // This call never acquired the directory, so an existing path cannot be removed here.
      this.releaseSpool(id, kind, projectId ?? null);
      throw error;
    }
    return { id, path };
  }
  private releaseSpool(id: string, kind: SpoolKind, projectId: string | null) {
    transaction(this.database, () => {
      if (kind === "backup" && projectId) this.store.releaseLease(projectId, id);
      this.database.prepare("DELETE FROM recovery_v3_spools WHERE id=?").run(id);
    });
  }
  private cleanSpool(id: string, kind: SpoolKind, projectId: string | null) {
    const path = this.spoolPath(id, kind), stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) throw new ArchiveFormatError("ambiguous recovery spool ownership");
    if (stat) rmSync(path, { recursive: true, force: true });
    this.releaseSpool(id, kind, projectId);
  }
  private reconcileInterruptedSpools() {
    const rows = this.database.prepare("SELECT id,kind,pid,project_id projectId FROM recovery_v3_spools WHERE pid<>? LIMIT 200")
      .all(process.pid) as unknown as SpoolOwner[];
    for (const row of rows) {
      try { process.kill(row.pid, 0); }
      catch (error) {
        // A PID that is still live or not inspectable leaves its spool in place.
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          const committed = row.kind === "delivery" && this.database.prepare("SELECT 1 FROM recovery_v3_backups WHERE id=?").get(row.id);
          if (!committed) this.cleanSpool(row.id, row.kind, row.projectId);
        }
      }
    }
  }

  async reapInterruptedWorker(pid: number) {
    // A stopped worker is the only owner whose scratch the coordinator can
    // remove. An unpublished destination namespace is bound to its retry ID.
    try { process.kill(pid, 0); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
    const rows = this.database.prepare("SELECT id,kind,pid,project_id projectId FROM recovery_v3_spools WHERE pid=?")
      .all(pid) as unknown as SpoolOwner[];
    for (const { id, kind, projectId } of rows) {
      const committed = kind === "delivery" && this.database.prepare("SELECT 1 FROM recovery_v3_backups WHERE id=?").get(id);
      if (committed) continue;
      const path = this.spoolPath(id, kind), stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) continue;
      if (stat) await rm(path, { recursive: true, force: true });
      for (let attempt = 0; attempt < 20; attempt++) {
        const timeout = Number(this.database.prepare("PRAGMA busy_timeout").get()!.timeout);
        this.database.exec("PRAGMA busy_timeout=0");
        try { this.releaseSpool(id, kind, projectId); break; }
        catch (error) {
          if (((error as { errcode?: number }).errcode! & 255) !== 5) throw error;
        } finally { this.database.exec(`PRAGMA busy_timeout=${timeout}`); }
        await setTimeout(50);
      }
    }
  }

  private reclaimExpiredDeliveries() {
    const expired = this.database.prepare(`SELECT b.id FROM recovery_v3_backups b
      LEFT JOIN recovery_v3_delivery_state d ON d.id=b.id
      WHERE CAST(json_extract(b.record_json,'$.expiresAt') AS INTEGER)<=? AND coalesce(d.reclaimed,0)=0
      ORDER BY CAST(json_extract(b.record_json,'$.expiresAt') AS INTEGER) LIMIT 32`).all(Date.now());
    for (const row of expired) {
      const id = String(row.id), directory = this.spoolPath(id, "delivery"), path = join(directory, "backup.zip");
      try {
        const state = lstatSync(directory, { throwIfNoEntry: false });
        if (state) {
          if (!state.isDirectory() || realpathSync(directory) !== directory) continue;
          // Only remove the attachment belonging to the receipt. Preserve unknown files.
          const file = lstatSync(path, { throwIfNoEntry: false });
          if (file) {
            if (!file.isFile() || file.nlink !== 1) continue;
            unlinkSync(path);
          }
          rmdirSync(directory);
        }
        this.database.prepare(`INSERT INTO recovery_v3_delivery_state(id,reclaimed) VALUES (?,1)
          ON CONFLICT(id) DO UPDATE SET reclaimed=1,seal=NULL`).run(id);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
  }

  private remember<T>(cache: Map<string, T>, projectId: string, value: T) {
    cache.delete(projectId);
    cache.set(projectId, value);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  }

  private revision(projectId: string, database = this.database) {
    return database.prepare("SELECT revision FROM recovery_v3_revisions WHERE project_id=?").get(projectId)?.revision as number | undefined;
  }

  private requireFullFidelity(projectId: string, database = this.database) {
    const omissions = fidelityOmissions(database, projectId, this.redactedOriginals(projectId, database).length > 0);
    if (omissions.length) throw new V3OperationError("recovery_v3_full_fidelity_unavailable",
      "Full-fidelity protection is unavailable. This project has redacted originals, missing authoring source evidence, or redacted authoring history.");
  }

  get uploadLimit() { return this.store.recoveryStoragePolicy().qualification ? qualificationArchiveBytes : maxArchiveBytes; }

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

  private inventory(projectId: string, database = this.database) {
    return database.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=? ORDER BY digest").all(projectId) as RecoveryObject[];
  }
  private edges(projectId: string, database = this.database) {
    return database.prepare(`SELECT version_id versionId,role,digest FROM artwork_binary_edges
      WHERE project_id=? ORDER BY version_id,role`).iterate(projectId) as Iterable<Edge>;
  }

  private redactedOriginals(projectId: string, database = this.database) {
    return database.prepare("SELECT version_id FROM artwork_binary_redactions WHERE project_id=? ORDER BY version_id")
      .all(projectId).map(({ version_id }) => String(version_id));
  }

  private async readSnapshot<T>(read: (reader: StoryDatabase) => Promise<T>) {
    const reader = this.store.openRecoveryReader();
    try {
      reader.exec("BEGIN");
      return await read(reader);
    } finally { reader.close(); }
  }

  private capture(projectId: string, directory: string, exportMode: RecoveryManifest["exportMode"], signal?: AbortSignal) {
    return this.readSnapshot(async (reader) => {
      if (!reader.prepare("SELECT 1 FROM artwork_binary_projects WHERE project_id=? AND mode='binary'").get(projectId)) {
        throw new V3OperationError("recovery_v3_project_unavailable", "This project has no active disposable binary library.");
      }
      const revision = this.revision(projectId, reader)!;
      const capturedAt = new Date().toISOString();
      if (exportMode === "full-fidelity") this.requireFullFidelity(projectId, reader);
      const backupId = randomUUID();
      const artwork = new ArtifactRepository(this.database);
      const projection = exportMode === "privacy-redacted" ? privacyProjection(reader, projectId, artwork.readArtworkFile.bind(artwork)) : undefined;
      const objects = projection ? reader.prepare(`SELECT o.digest,o.bytes FROM artwork_binary_objects o JOIN artwork_files f
        ON f.project_id=o.project_id AND f.sha256=o.digest WHERE o.project_id=? ORDER BY o.digest`).all(projectId) as RecoveryObject[] : this.inventory(projectId, reader);
      const rows = projection?.rows ?? new PortableProjectRepository(reader).rowSource(projectId);
      const omit = new Set(this.redactedOriginals(projectId, reader));
      const edges = this.edges(projectId, reader);
      if (projection) for (const edge of edges) if (edge.role === "original") omit.add(edge.versionId);
      const displayAndThumbnail = function* (all: Iterable<Edge>) { for (const edge of all) if (edge.role !== "original") yield edge; };
      const artifactRows = function* () {
        for (const row of rows.tables.artifact_versions) yield imageEnvelope(row);
        if (projection) for (const row of projection.displayEnvelopes()) yield imageEnvelope(row);
      };
      const tables: RecoveryShard[] = [];
      let remaining = maxMetadataBytes;
      for (const table of recoveryTables) {
        signal?.throwIfAborted();
        const source = table === "binary-roles" ? (projection ? displayAndThumbnail(this.edges(projectId, reader)) : edges)
          : table === "artifact_versions" ? artifactRows()
            : table in rows.tables ? rows.tables[table as keyof typeof rows.tables] : rows.studio![table as keyof NonNullable<typeof rows.studio>];
        const meta = await spoolRows(join(directory, tableName(table)), table, source, remaining, signal);
        tables.push(meta);
        remaining -= meta.bytes;
      }
      const manifest = { schemaId: "cyoa.portable-project" as const, exportContractVersion: 3 as const,
        verificationPolicy: compatiblePolicy, exportMode, redactedOriginals: [...omit].sort(),
        projectId, backupId, capturedRevision: revision, capturedAt, tables, objects };
      const encoded = Buffer.from(JSON.stringify({ ...manifest, fingerprint: logicalFingerprint(manifest) }));
      return { manifest: parseManifest(encoded, this.store.recoveryStoragePolicy().retainedBytes), encoded };
    });
  }

  async createBackup(projectId: string, signal?: AbortSignal, exportMode: RecoveryManifest["exportMode"] = "full-fidelity") {
    return this.withSlot(async () => {
      signal?.throwIfAborted();
      if (exportMode !== "full-fidelity" && exportMode !== "privacy-redacted") {
        throw new V3OperationError("recovery_v3_invalid_export_mode", "Choose a supported backup export mode.");
      }
      this.requireProject(projectId);
      this.reclaimExpiredDeliveries();
      if (exportMode === "full-fidelity") this.requireFullFidelity(projectId);
      const work = this.allocateSpool("backup", projectId);
      const stage = work.path;
      let deliveryId: string | undefined, verified = false, capturedFingerprint: string | undefined;
      try {
        mkdirSync(join(stage, "rows"));
        const captured = await this.capture(projectId, stage, exportMode, signal);
        const { manifest } = captured;
        capturedFingerprint = manifest.fingerprint;
        await this.afterCapture?.(manifest);
        const payload = manifest.objects.reduce((n, object) => n + object.bytes, 0);
        const metadata = manifest.tables.reduce((n, table) => n + table.bytes, 0);
        await this.space(3 * payload + 3 * metadata);
        const delivery = this.allocateSpool("delivery", undefined, manifest.backupId);
        deliveryId = delivery.id;
        const path = join(delivery.path, "backup.zip");
        const file = await open(path, "wx", 0o600);
        let size: number;
        const hashes = createHash("sha256");
        try {
          const writer = new Zip64SpoolWriter(file, this.uploadLimit);
          await writer.append(manifestName, captured.encoded.length, [captured.encoded], signal);
          for (const shard of manifest.tables) {
            await writer.append(tableName(shard.table), shard.bytes, createReadStream(shardPath(stage, shard), { highWaterMark: archiveChunkBytes }), signal);
          }
          for (const object of manifest.objects) {
            signal?.throwIfAborted();
            const source = this.store.archiveObjectPath(projectId, object);
            await writer.append(objectName(object), object.bytes, readVerifiedObject(source, object.bytes, object.digest, signal), signal);
          }
          size = await writer.finish();
        } finally { await file.close(); }
        const seal = await currentFileSeal(path, size);
        const target = await this.verify(path, stage, signal);
        if (exportMode === "full-fidelity" && target.omissions.length) throw new ArchiveFormatError("full-fidelity capture has unavailable source material");
        if (target.manifest.fingerprint !== manifest.fingerprint) throw new ArchiveFormatError("captured state differs from restored state");
        for await (const chunk of createReadStream(path, { highWaterMark: archiveChunkBytes, signal })) hashes.update(chunk);
        const record: V3Receipt = {
          backupId: manifest.backupId, projectId, fingerprint: manifest.fingerprint, bytes: size, archiveSha256: hashes.digest("hex"),
          capturedRevision: manifest.capturedRevision, capturedAt: manifest.capturedAt, verifiedAt: new Date().toISOString(),
          expiresAt: Date.now() + ttl, verificationPolicy: compatiblePolicy, exportMode,
        };
        signal?.throwIfAborted();
        if (await currentFileSeal(path, size) !== seal) throw new ArchiveFormatError("verified archive changed before receipt");
        await flushDirectory(delivery.path);
        await flushDirectory(this.root);
        transaction(this.database, () => {
          this.database.prepare("INSERT INTO recovery_v3_backups VALUES (?,?,?,?,?)")
            .run(record.backupId, projectId, record.capturedRevision, record.fingerprint, JSON.stringify(record));
          this.database.prepare("INSERT INTO recovery_v3_delivery_state(id,seal) VALUES (?,?)").run(record.backupId, seal);
          this.database.prepare("DELETE FROM recovery_v3_spools WHERE id=?").run(record.backupId);
        });
        verified = true;
        return { record, projectName: target.projectName, downloadUrl: `/api/projects/${projectId}/recovery/backups/${record.backupId}/download` };
      } catch (error) {
        if (capturedFingerprint && !signal?.aborted && exportMode === "full-fidelity") {
          try {
            this.database.prepare(`INSERT INTO recovery_v3_failures VALUES (?,?,?,?)
              ON CONFLICT(project_id) DO UPDATE SET fingerprint=excluded.fingerprint,failed_at=excluded.failed_at,code=excluded.code`)
              .run(projectId, capturedFingerprint, new Date().toISOString(), error instanceof V3OperationError ? error.code : "recovery_v3_verification_failed");
          } catch { /* Keep the primary failure, including SQLite full. */ }
        }
        throw error;
      } finally {
        this.cleanSpool(work.id, "backup", projectId);
        if (deliveryId && !verified) this.cleanSpool(deliveryId, "delivery", null);
      }
    });
  }

  async status(projectId: string, signal?: AbortSignal) {
    this.requireProject(projectId);
    this.reclaimExpiredDeliveries();
    const state = await this.readSnapshot(async (reader) => {
      const revision = this.revision(projectId, reader)!;
      const saved = reader.prepare(`SELECT b.record_json,d.seal FROM recovery_v3_backups b
        LEFT JOIN recovery_v3_delivery_state d ON d.id=b.id WHERE b.project_id=?
        ORDER BY b.revision DESC,json_extract(b.record_json,'$.verifiedAt') DESC,b.id`).all(projectId);
      const records = saved.map((row) => JSON.parse(String(row.record_json)) as V3Receipt);
      const seals = new Map(saved.flatMap((row, index) => typeof row.seal === "string" ? [[records[index]!.backupId, row.seal] as const] : []));
      const redacted = this.redactedOriginals(projectId, reader);
      const omissions = fidelityOmissions(reader, projectId, redacted.length > 0);
      const objects = this.inventory(projectId, reader);
      const eligible = records.find((record) => record.capturedRevision === revision && record.verificationPolicy === compatiblePolicy && record.exportMode === "full-fidelity");
      const cached = this.fingerprints.get(projectId);
      let fingerprint = eligible?.fingerprint ?? (cached?.revision === revision ? cached.fingerprint : undefined);
      if (!fingerprint) {
        const tables = await this.semanticTables(projectId, reader, signal);
        fingerprint = logicalFingerprint({ projectId, objects, exportMode: "full-fidelity", redactedOriginals: redacted, verificationPolicy: compatiblePolicy, tables });
        this.remember(this.fingerprints, projectId, { revision, fingerprint });
      }
      return { records, fingerprint, revision, objects, seals, omissions };
    });
    const damaged = await this.materialDamaged(projectId, state.objects, signal);
    const downloadStates = new Map<string, string>();
    for (const record of state.records) {
      if (record.expiresAt <= Date.now()) { downloadStates.set(record.backupId, "expired"); continue; }
      try {
        const path = join(this.spoolPath(record.backupId, "delivery"), "backup.zip");
        const seal = await currentFileSeal(path, record.bytes);
        if (state.seals.get(record.backupId) !== seal) {
          const checked = await verifyFile(path, record.bytes, record.archiveSha256, signal);
          if (record.expiresAt <= Date.now()) { downloadStates.set(record.backupId, "expired"); continue; }
          this.database.prepare(`INSERT INTO recovery_v3_delivery_state(id,seal) VALUES (?,?)
            ON CONFLICT(id) DO UPDATE SET seal=excluded.seal WHERE reclaimed=0`).run(record.backupId, checked);
        }
        downloadStates.set(record.backupId, "available");
      } catch (error) {
        signal?.throwIfAborted();
        downloadStates.set(record.backupId, (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "damaged");
      }
    }
    const changed = this.revision(projectId) !== state.revision;
    const legacy = new RecoveryRepository(this.database);
    const reminders = legacy.getState(projectId);
    const priorLegacy = legacy.latestVerifiedBackup(projectId);
    const covered = !changed && !damaged && !state.omissions.length ? state.records.find((record) => record.fingerprint === state.fingerprint && record.verificationPolicy === compatiblePolicy && record.exportMode === "full-fidelity") : undefined;
    const failure = this.database.prepare("SELECT failed_at,code FROM recovery_v3_failures WHERE project_id=? AND fingerprint=?")
      .get(projectId, state.fingerprint);
    const latest = state.records.find((record) => record.exportMode === "full-fidelity");
    const freshness = changed ? "unknown" : state.omissions.length ? "incomplete-source-material" : damaged ? "backup-verification-failed" : covered ? "current" : failure ? "backup-verification-failed"
      : latest ? "changes-since-backup" : priorLegacy ? "schema-upgrade-since-backup" : "never-backed-up";
    const dismissed = reminders?.reminderDismissedForFingerprint === state.fingerprint;
    const snoozedUntil = reminders?.reminderSnoozedUntil ?? null;
    const display = (record: V3Receipt) => ({
      ...record, schemaId: "cyoa.project-backup-record", schemaVersion: 3, gameId: record.projectId,
      portableProjectFingerprint: record.fingerprint, restoredSemanticFingerprint: record.fingerprint,
      sourceChangeFingerprint: record.fingerprint, portableArchiveByteCount: record.bytes, portableArchiveSha256: record.archiveSha256,
      sourceSqliteSchemaVersion: 24, verificationStatus: "verified", verificationMethod: compatiblePolicy,
      verificationMethodVersion: 3, applicationVersion: null, downloadState: downloadStates.get(record.backupId), downloadAvailable: downloadStates.get(record.backupId) === "available",
      verificationDiagnostics: [{ code: "isolated_v3_restore_verified", message: "Canonical rows, binary roles and material were verified in an isolated restore." }],
    });
    return { projectId, streamingBackup: true, fullFidelity: { eligible: !changed && state.omissions.length === 0, omissions: state.omissions }, currentProjectFingerprint: state.fingerprint, currentSchemaVersion: 24, supportedSchemaVersion: 24, freshness,
      latestVerifiedBackup: latest ? display(latest) : priorLegacy ?? null,
      coverageBackupId: covered?.backupId ?? null, reminder: { visible: freshness !== "current" && !dismissed && !(snoozedUntil && Date.parse(snoozedUntil) > Date.now()),
        dismissedForCurrentVersion: dismissed, snoozedUntil },
      lastVerificationFailure: damaged ? { at: new Date().toISOString(), code: "recovery_v3_committed_material_damaged" }
        : failure && (!covered || String(failure.failed_at) > covered.verifiedAt) ? { at: String(failure.failed_at), code: String(failure.code) } : null,
      backups: [...state.records.map(display), ...legacy.listBackups(projectId)],
      restores: [...this.database.prepare("SELECT result_json FROM recovery_v3_installs WHERE project_id=? AND result_json IS NOT NULL ORDER BY rowid DESC")
        .all(projectId).map((row) => {
          const result = JSON.parse(String(row.result_json)) as RestoreResult;
          return { ...result, schemaId: "cyoa.project-restore-record", schemaVersion: 3, restoreKind: "strict", sourceProjectId: result.projectId,
            portableProjectFingerprint: result.fingerprint, restoredSemanticFingerprint: result.fingerprint, outcome: "restored",
            diagnostics: [{ code: "atomic_v3_restore_verified", message: "The streamed archive was validated and installed atomically." }] };
        }), ...legacy.listRestores(projectId)] };
  }

  private async semanticTables(projectId: string, reader: StoryDatabase, signal?: AbortSignal) {
    const rows = new PortableProjectRepository(reader).rowSource(projectId);
    const tables: RecoveryShard[] = [];
    let nextYield = performance.now() + 8, total = 0;
    for (const table of recoveryTables) {
      const source = table === "binary-roles" ? this.edges(projectId, reader) : table in rows.tables
        ? rows.tables[table as keyof typeof rows.tables] : rows.studio![table as keyof NonNullable<typeof rows.studio>];
      const hash = createHash("sha256");
      let records = 0;
      for (const row of source) {
        signal?.throwIfAborted();
        const text = semanticRow(table, table === "artifact_versions" ? imageEnvelope(row) : row) + "\n";
        const bytes = Buffer.byteLength(text);
        total += bytes;
        if (bytes > maxRecordBytes || total > maxMetadataBytes || ++records > 200_000) throw new ArchiveFormatError("semantic rows exceed bounds");
        hash.update(text);
        if (performance.now() >= nextYield) {
          await setImmediate();
          nextYield = performance.now() + 8;
        }
      }
      tables.push({ table, bytes: 0, sha256: "", semanticSha256: hash.digest("hex"), records });
    }
    return tables;
  }

  private async materialDamaged(projectId: string, objects: RecoveryObject[], signal?: AbortSignal) {
    const checked = this.integrity.get(projectId);
    const recheck = !checked || Date.now() - checked.checkedAt >= integrityRecheckMs;
    const seals = new Map<string, string>();
    try {
      for (const object of objects) {
        signal?.throwIfAborted();
        const path = this.store.archiveObjectPath(projectId, object);
        const stamp = await currentFileSeal(path, object.bytes);
        const seal = !recheck && checked.seals.get(object.digest) === stamp
          ? stamp : await verifyFile(path, object.bytes, object.digest, signal);
        seals.set(object.digest, seal);
      }
      this.remember(this.integrity, projectId, { seals, checkedAt: recheck ? Date.now() : checked.checkedAt });
      return false;
    } catch {
      signal?.throwIfAborted();
      this.integrity.delete(projectId);
      return true;
    }
  }

  async reminder(projectId: string, action: string, days = 7) {
    const recovery = new RecoveryRepository(this.database);
    const status = await this.status(projectId);
    if (action === "dismiss-current") recovery.setReminder(projectId, { dismissedForFingerprint: status.currentProjectFingerprint, snoozedUntil: null });
    else if (action === "reset") recovery.setReminder(projectId, { dismissedForFingerprint: null, snoozedUntil: null });
    else if (action === "snooze" && Number.isInteger(days) && days >= 1 && days <= 7) {
      recovery.setReminder(projectId, { dismissedForFingerprint: null, snoozedUntil: new Date(Date.now() + days * 86_400_000).toISOString() });
    } else throw new V3OperationError("recovery_v3_bad_reminder", "Invalid reminder action or duration.");
    return this.status(projectId);
  }

  async attachment(projectId: string, backupId: string, signal?: AbortSignal, exportMode?: RecoveryManifest["exportMode"]) {
    this.requireProject(projectId);
    const saved = this.database.prepare("SELECT record_json FROM recovery_v3_backups WHERE id=? AND project_id=?")
      .get(uuid.parse(backupId), projectId);
    if (!saved) throw new V3OperationError("recovery_v3_attachment_unavailable", "This download is unavailable.");
    const record = JSON.parse(String(saved.record_json)) as V3Receipt;
    if (exportMode !== undefined && record.exportMode !== exportMode) {
      throw new V3OperationError("recovery_v3_attachment_unavailable", "The verified attachment does not match the requested export mode.");
    }
    if (record.expiresAt <= Date.now()) {
      this.reclaimExpiredDeliveries();
      throw new V3OperationError("recovery_v3_attachment_unavailable", "This download has expired.");
    }
    try {
      const directory = this.spoolPath(record.backupId, "delivery");
      if (realpathSync(directory) !== directory) throw new Error("recovery_attachment_ownership");
      const path = join(directory, "backup.zip");
      const { stream } = await openVerifiedAttachment(path, record.bytes, record.archiveSha256, signal);
      return { record, stream };
    } catch (error) {
      signal?.throwIfAborted();
      throw new V3OperationError("recovery_v3_attachment_unavailable", "The verified attachment is missing or damaged.", { cause: error });
    }
  }

  async upload(source: AsyncIterable<Buffer>, options: { restore?: { operationId: string; archiveSha256: string; projectId: string }; truncated: () => boolean; signal?: AbortSignal }) {
    return this.withSlot(async () => {
      const spool = this.allocateSpool("upload");
      const directory = spool.path;
      try {
        await this.space(0);
        const path = join(directory, "upload.zip");
        const file = await open(path, "wx", 0o600);
        const hash = createHash("sha256");
        let position = 0;
        try {
          for await (const chunk of source) {
            options.signal?.throwIfAborted();
            if (position + chunk.length > this.uploadLimit) throw new V3OperationError("recovery_v3_upload_too_large", "The archive exceeds the pilot upload limit.");
            await writeAt(file, chunk, position);
            position += chunk.length;
            hash.update(chunk);
          }
          if (options.truncated()) throw new V3OperationError("recovery_v3_upload_too_large", "The archive exceeds the pilot upload limit.");
          await file.sync();
        } finally { await file.close(); }
        const archiveSha256 = hash.digest("hex");
        if (options.restore && archiveSha256 !== options.restore.archiveSha256) throw new V3OperationError("recovery_v3_preview_stale", "The uploaded bytes differ from the preview.");
        if (options.restore) {
          const operationId = uuid.parse(options.restore.operationId);
          const previous = this.database.prepare("SELECT * FROM recovery_v3_installs WHERE operation_id=?").get(operationId);
          if (previous && (previous.archive_sha256 !== archiveSha256 || previous.project_id !== options.restore.projectId)) {
            throw new V3OperationError("recovery_v3_operation_conflict", "This operation has another exact archive binding.");
          }
          if (previous?.result_json) return JSON.parse(String(previous.result_json)) as RestoreResult;
        }
        const stage = await this.verify(path, directory, options.signal);
        if (!options.restore) return { archiveSha256, manifest: stage.manifest, projectName: stage.projectName, omissions: stage.omissions,
          conflict: !!this.repository.projectName(stage.manifest.projectId) };
        if (options.restore.projectId !== stage.manifest.projectId) throw new V3OperationError("recovery_v3_wrong_target", "The preview belongs to another project.");
        options.signal?.throwIfAborted();
        const checkRows = await verifyStageFiles(stage.directory, stage.manifest.tables.map((shard) =>
          ({ name: tableName(shard.table), bytes: shard.bytes, sha256: shard.sha256 })), options.signal);
        const checkObjects = await verifyStageFiles(join(stage.directory, "objects"), archiveObjectEntries(stage.manifest.objects), options.signal);
        const release = await this.acquirePublication?.();
        try {
          options.signal?.throwIfAborted();
          return this.install(stage, archiveSha256, uuid.parse(options.restore.operationId), checkRows, checkObjects);
        } finally { release?.(); }
      } finally { this.cleanSpool(spool.id, "upload", null); }
    });
  }

  async duplicate(projectId: string, name: string | undefined, operationId: string = randomUUID(), signal?: AbortSignal) {
    return this.withSlot(async () => {
      signal?.throwIfAborted();
      this.requireProject(projectId);
      uuid.parse(operationId);
      const binding = JSON.stringify([projectId, name ?? null]);
      this.database.prepare("INSERT OR IGNORE INTO recovery_v3_duplicates VALUES (?,?,?,NULL)").run(operationId, binding, randomUUID());
      const namespace = String(this.database.prepare("SELECT namespace FROM recovery_v3_duplicates WHERE operation_id=?").get(operationId)!.namespace);
      const replay = () => {
        const claim = this.database.prepare("SELECT * FROM recovery_v3_duplicates WHERE operation_id=?").get(operationId);
        if (claim?.binding !== binding) throw new V3OperationError("recovery_v3_operation_conflict", "This duplication has another exact binding.");
        return claim.result_json ? JSON.parse(String(claim.result_json)) as ProjectRecord : undefined;
      };
      const prior = replay();
      if (prior) return prior;
      const spool = this.allocateSpool("backup", projectId);
      try {
        const revision = () => this.database.prepare("SELECT revision FROM recovery_v3_revisions WHERE project_id=?").get(projectId)?.revision;
        const captured = artworkReadSnapshot(this.database, () => ({ revision: revision(), objects: this.inventory(projectId) }));
        const bytes = captured.objects.reduce((total, object) => total + object.bytes, 0);
        await this.space(Math.ceil(2.36 * bytes));
        const directory = join(spool.path, "objects");
        mkdirSync(directory);
        for (const object of captured.objects) {
          const path = objectPath(spool.path, object.digest);
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          const source = this.store.archiveObjectPath(projectId, object);
          const file = await open(path, "wx", 0o600);
          try {
            let position = 0;
            for await (const bytes of readVerifiedObject(source, object.bytes, object.digest, signal)) {
              await writeAt(file, bytes, position);
              position += bytes.length;
            }
            await file.sync();
          } finally { await file.close(); }
        }
        // Work in short read transactions. The final writer transaction requires
        // this exact revision, so a concurrent edit cannot publish stale proofs.
        const findFiles = this.database.prepare(`SELECT rowid,artifact_id,artifact_type,version,schema_version,content_json FROM artifact_versions NOT INDEXED
          WHERE project_id=? AND artifact_type='image-file' AND rowid>? ORDER BY rowid LIMIT 1`);
        for (let cursor = 0;;) {
          signal?.throwIfAborted();
          const row = findFiles.get(projectId, cursor) as InlineImageRow | undefined;
          if (!row) break;
          this.assertInlineImage(row);
          cursor = row.rowid;
          await setImmediate();
        }
        await flushObjectTree(spool.path, captured.objects);
        const checkStage = await verifyStageFiles(directory, archiveObjectEntries(captured.objects), signal);
        const release = await this.acquirePublication?.();
        try {
          signal?.throwIfAborted();
          return new ProjectRepository(this.database).duplicate(projectId, name,
            (database, id) => validatePortableAuthoringProject(database, id, { imageHistoryValidated: true }), prepareStudioHistoryDuplicate, {
              namespace, directory, replay, checkStage,
              checkCapture: () => {
                if (revision() !== captured.revision) throw new V3OperationError("recovery_v3_duplicate_source_changed", "The project changed during duplication. Retry for a fresh snapshot.");
              },
              record: (project) => this.database.prepare("UPDATE recovery_v3_duplicates SET result_json=? WHERE operation_id=?")
                .run(JSON.stringify(project), operationId),
            });
        } finally { release?.(); }
      } catch (error) {
        transaction(this.database, () => { if (!replay()) this.store.discardUnpublishedArchiveInTransaction(namespace); });
        throw error;
      } finally { this.cleanSpool(spool.id, "backup", projectId); }
    });
  }

  private async verify(path: string, parent: string, signal?: AbortSignal): Promise<VerifiedStage> {
    const reader = await Zip64SpoolReader.open(path, this.uploadLimit);
    const directory = mkdtempSync(join(parent, "validated-"));
    try {
      const size = reader.size(manifestName);
      if (size === undefined || size > maxManifestBytes) throw new ArchiveFormatError("manifest size");
      const chunks = [];
      for await (const bytes of reader.read(manifestName, signal)) chunks.push(bytes);
      const manifest = parseManifest(Buffer.concat(chunks, size), this.store.recoveryStoragePolicy().retainedBytes);
      const expected = [manifestName, ...manifest.tables.map(({ table }) => tableName(table)), ...manifest.objects.map(objectName)];
      if ([...reader.names()].join("\0") !== expected.join("\0")) throw new ArchiveFormatError("entries differ from manifest");
      await this.space(Math.ceil(2.36 * manifest.objects.reduce((sum, entry) => sum + entry.bytes, 0))
        + 2 * manifest.tables.reduce((sum, entry) => sum + entry.bytes, 0));
      await mkdir(join(directory, "rows"));
      await mkdir(join(directory, "objects"));
      for (const shard of manifest.tables) await extract(reader, tableName(shard.table), shardPath(directory, shard), shard.bytes, shard.sha256, signal);
      for (const object of manifest.objects) {
        const path = objectPath(directory, object.digest);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await extract(reader, objectName(object), path, object.bytes, object.digest, signal);
      }
      await flushObjectTree(directory, manifest.objects);
      const stage: VerifiedStage = { manifest, directory, projectName: "", omissions: [] };
      const qualification = this.store.recoveryStoragePolicy().qualification ? ArtworkStoragePilot.createQualification(directory) : undefined;
      const isolatedPath = join(directory, "isolated.sqlite");
      const database = qualification?.open() ?? openDatabase(isolatedPath);
      try {
        database.exec("PRAGMA cache_size=-8192; PRAGMA temp_store=FILE");
        const repository = new PortableProjectRepository(database);
        await this.verifyInlineImages(stage, signal);
        transaction(database, () => repository.importRowsInTransaction(this.rows(stage),
          (database, projectId) => validatePortableAuthoringProject(database, projectId, { imageHistoryValidated: true }), { inlineFilesVerified: true }));
        this.checkClosure(database, stage);
        await this.verifyOriginalMedia(database, stage, signal);
        this.verifyRows(database, stage);
        if (database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new ArchiveFormatError("isolated database integrity");
        stage.projectName = repository.projectName(manifest.projectId)!;
        stage.omissions = fidelityOmissions(database, manifest.projectId, manifest.redactedOriginals.length > 0);
        return stage;
      } finally {
        database.close();
        await rm(qualification?.directory ?? isolatedPath, { force: true, recursive: Boolean(qualification) });
      }
    } finally { await reader.close(); }
  }

  private assertInlineImage(row: Omit<InlineImageRow, "rowid">) {
    assertImageFileArtifact(row, JSON.parse(row.content_json));
  }

  private async verifyInlineImages(stage: VerifiedStage, signal?: AbortSignal) {
    const shard = stage.manifest.tables.find(({ table }) => table === "artifact_versions")!;
    for (const row of readRows(shardPath(stage.directory, shard))) {
      signal?.throwIfAborted();
      if (row.artifact_type !== "image-file") continue;
      const hydrated = materializeImageEnvelope(row, (sha256) => readFileSync(objectPath(stage.directory, sha256)));
      this.assertInlineImage(hydrated as Omit<InlineImageRow, "rowid">);
      // Allow zlib/PNG stream cleanup and GC between objects. A synchronous
      // full-history loop retains native buffers owned by queued callbacks.
      await setImmediate();
    }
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
    const redaction = database.prepare(`SELECT 1 FROM artifact_versions a WHERE a.id=? AND a.artifact_type='image-asset'
      AND json_extract(a.content_json,'$.provenance.sourceSha256')=? AND json_extract(a.content_json,'$.provenance.sourceName')=?
      AND NOT EXISTS(SELECT 1 FROM v3_roles r WHERE r.versionId=a.id AND r.role='original')`);
    for (const id of stage.manifest.redactedOriginals) {
      if (!redaction.get(id, redactedDigest, redactedName)) throw new ArchiveFormatError("original omission differs from canonical metadata");
    }
    if (stage.manifest.exportMode === "privacy-redacted") {
      if (database.prepare("SELECT 1 FROM v3_roles WHERE role='original' LIMIT 1").get()
        || database.prepare(`SELECT 1 FROM artifact_versions WHERE artifact_type='image-asset' AND
          (json_extract(content_json,'$.provenance.sourceSha256') IS NOT ? OR json_extract(content_json,'$.provenance.sourceName') IS NOT ?) LIMIT 1`)
            .get(redactedDigest, redactedName)
        || stage.manifest.tables.some((shard) => STUDIO_PORTABLE_TABLES.includes(shard.table as typeof STUDIO_PORTABLE_TABLES[number]) && shard.records !== 0)) {
        throw new ArchiveFormatError("redacted archive contains private artwork or studio material");
      }
    }
  }

  private async verifyOriginalMedia(database: StoryDatabase, stage: VerifiedStage, signal?: AbortSignal) {
    const rows = database.prepare(`SELECT DISTINCT r.digest,json_extract(a.content_json,'$.provenance.sourceMimeType') mime,
      EXISTS(SELECT 1 FROM artwork_files f WHERE f.sha256=r.digest) canonical
      FROM v3_roles r JOIN artifact_versions a ON a.id=r.versionId WHERE r.role='original'`);
    for (const row of rows.iterate()) {
      signal?.throwIfAborted();
      if (row.canonical) {
        if (row.mime !== "image/png") throw new ArchiveFormatError("original media type differs from shared canonical PNG");
      } else {
        try {
          await prepareImageAsset(readFileSync(objectPath(stage.directory, String(row.digest))), "retained-original", "user-upload", String(row.mime));
        } catch { throw new ArchiveFormatError("original media failed static decoding"); }
      }
    }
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

  private install(stage: VerifiedStage, archiveSha256: string, operationId: string, checkRows: () => void, checkObjects: (directory: string) => void): RestoreResult {
    const { projectId, backupId, fingerprint } = stage.manifest;
    this.database.prepare("INSERT OR IGNORE INTO recovery_v3_installs VALUES (?,?,?,?,NULL)").run(operationId, projectId, archiveSha256, randomUUID());
    let committed = false;
    try {
      const restored = transaction(this.database, () => {
        const claim = this.database.prepare("SELECT * FROM recovery_v3_installs WHERE operation_id=?").get(operationId);
        if (claim?.archive_sha256 !== archiveSha256 || claim.project_id !== projectId) {
          throw new V3OperationError("recovery_v3_operation_conflict", "This operation has another exact archive binding.");
        }
        if (claim.result_json) return JSON.parse(String(claim.result_json)) as RestoreResult;
        if (this.repository.projectName(projectId) !== undefined) throw new V3OperationError("recovery_v3_project_conflict", "A project with this identity exists.");
        const namespace = String(claim.namespace);
        checkRows();
        this.store.discardUnpublishedArchiveInTransaction(namespace);
        this.repository.importRowsInTransaction(this.rows(stage),
          (database, projectId) => validatePortableAuthoringProject(database, projectId, { imageHistoryValidated: true }), { inlineFilesVerified: true });
        checkRows();
        const checkPublished = this.store.promoteArchiveInTransaction(projectId, namespace, join(stage.directory, "objects"),
          stage.manifest.objects, this.readEdges(stage), checkObjects);
        const redaction = this.database.prepare("INSERT INTO artwork_binary_redactions VALUES (?,?)");
        for (const id of stage.manifest.redactedOriginals) redaction.run(projectId, id);
        this.verifyRows(this.database, stage);
        const result = { projectId, backupId, fingerprint, restoreId: operationId, restoredAt: new Date().toISOString() };
        this.database.prepare("UPDATE recovery_v3_installs SET result_json=? WHERE operation_id=?").run(JSON.stringify(result), operationId);
        this.installBoundary?.("before-restore-commit");
        checkPublished();
        committed = true;
        return result;
      });
      if (committed) this.installBoundary?.("restore-committed");
      return restored;
    } catch (error) {
      transaction(this.database, () => {
        const claim = this.database.prepare("SELECT * FROM recovery_v3_installs WHERE operation_id=?").get(operationId);
        if (claim?.archive_sha256 === archiveSha256 && !claim.result_json) this.store.discardUnpublishedArchiveInTransaction(String(claim.namespace));
      });
      throw error;
    }
  }
}

function* archiveObjectEntries(objects: Iterable<RecoveryObject>) {
  for (const { digest, bytes } of objects) yield { name: join(digest.slice(0, 2), digest), bytes, sha256: digest };
}

async function flushObjectTree(path: string, objects: Iterable<RecoveryObject>) {
  const shards = new Set([...objects].map((object) => dirname(objectPath(path, object.digest))));
  for (const shard of shards) await flushDirectory(shard);
  await flushDirectory(join(path, "objects"));
  await flushDirectory(path);
}

async function flushDirectory(path: string) {
  const directory = await open(path, "r");
  try { await directory.sync(); } finally { await directory.close(); }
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
