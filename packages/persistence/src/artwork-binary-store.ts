import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IMAGE_ASSET_LIMITS, ImageDigestSchema, type ArtworkImportCapacity, type ImageFile } from "@story-to-cyoa/domain";
import { ARTWORK_PILOT_SCHEMA_VERSION, artworkBinarySchema } from "./artwork-binary-schema.js";
import { artworkStoragePolicy, enrollArtworkQualification, isArtworkQualification } from "./artwork-storage-policy.js";
import { transaction, type StoryDatabase } from "./database.js";
import { assertImageArtifact, assertImageProjectBudget, imageFileKey, imageSha256, validateImageFile } from "./image-asset-validation.js";

import { validateIllustratedScenes } from "./illustrated-scene-validation.js";
import { validateWorldHistory } from "./world-validation.js";
import { assertSupportedDatabaseVersion, databaseSchemaVersion, migrateBaseSchemaInTransaction } from "./migrate.js";

const databases = new WeakMap<StoryDatabase, ArtworkBinaryStore>();
const namespacePattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const marker = "creator-disposable-artwork-pilot-v1\n";
const qualificationMarker = "creator-disposable-artwork-qualification-v1\n";
const pilotWorkspace = Symbol("artwork pilot workspace");
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
export type ArtworkStorageBoundary = "staged" | "file-flushed" | "linked" | "promoted" | "registry" | "indexed" | "committed" | "copy-recorded" | "before-cutover" | "cutover-committed";
type FaultHook = (boundary: ArtworkStorageBoundary) => void;
type ObjectInfo = { digest: string; bytes: number };
type ProjectStorage = { namespace: string; mode: "inline" | "binary"; revision: number };
type Job = { id: string; kind: "import" | "migration"; binding: string; revision: number };
type Intent = ObjectInfo & { ready: number };
type Rendition = { sha256: string; width: number; height: number; bytes: number };

export class ArtworkStorageError extends Error {
  constructor(code: "missing" | "corrupt" | "ownership" | "index" | "space", detail: string, options?: ErrorOptions) {
    super(`image_binary_${code}: ${detail}`, options);
  }
}

function requirePilotWorkspace(directory: string) {
  const root = lstatSync(directory, { throwIfNoEntry: false });
  if (!root?.isDirectory() || (root.mode & 0o077) !== 0 || realpathSync(directory) !== directory
    || !basename(directory).startsWith("creator-artwork-pilot-")) throw new Error("image_binary_not_disposable_pilot");
  const proof = join(directory, ".artwork-pilot");
  const entry = lstatSync(proof, { throwIfNoEntry: false });
  if (!entry?.isFile() || entry.nlink !== 1 || entry.size > qualificationMarker.length) throw new Error("image_binary_not_disposable_pilot");
  const value = readFileSync(proof, "utf8");
  const qualification = basename(directory).startsWith("creator-artwork-pilot-qualification-");
  if (value !== (qualification ? qualificationMarker : marker)) throw new Error("image_binary_not_disposable_pilot");
  return qualification;
}

// A fresh private workspace is mandatory. The application has no environment or HTTP switch for this capability.
export class ArtworkStoragePilot {
  readonly #directory: string;
  readonly #fault?: FaultHook;

  private constructor(key: typeof pilotWorkspace, directory: string, fault?: FaultHook) {
    if (key !== pilotWorkspace) throw new Error("image_binary_not_disposable_pilot");
    this.#directory = directory;
    this.#fault = fault;
  }

  get directory() { return this.#directory; }

  static create(parent: string, closedFixture?: string, fault?: FaultHook) {
    return this.createWorkspace(parent, false, closedFixture, fault);
  }
  static createQualification(parent: string, closedFixture?: string) {
    return this.createWorkspace(parent, true, closedFixture);
  }
  private static createWorkspace(parent: string, qualification: boolean, closedFixture?: string, fault?: FaultHook) {
    const directory = mkdtempSync(join(realpathSync(parent), qualification ? "creator-artwork-pilot-qualification-" : "creator-artwork-pilot-"));
    if (closedFixture) {
      const fixture = realpathSync(closedFixture);
      if (existsSync(`${fixture}-wal`) || existsSync(`${fixture}-journal`)) throw new Error("image_binary_fixture_must_be_closed");
      copyFileSync(fixture, join(directory, "creator.sqlite"), constants.COPYFILE_EXCL);
    }
    mkdirSync(join(directory, "objects"), { mode: 0o700 });
    writeFileSync(join(directory, ".artwork-pilot"), qualification ? qualificationMarker : marker, { mode: 0o600, flag: "wx" });
    syncDirectory(directory);
    syncDirectory(dirname(directory));
    return new ArtworkStoragePilot(pilotWorkspace, directory, fault);
  }
  static reopen(directory: string, fault?: FaultHook) {
    requirePilotWorkspace(directory);
    return new ArtworkStoragePilot(pilotWorkspace, directory, fault);
  }
  open() { return this.openConnection(2_000); }

  openRecoveryWorker() { return this.openConnection(60_000); }

  private openConnection(busyTimeout: number) {
    const qualification = requirePilotWorkspace(this.#directory);
    const root = join(this.#directory, "objects");
    requireDirectory(root);
    const path = join(this.#directory, "creator.sqlite");
    for (const file of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) {
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new ArtworkStorageError("ownership", "unsafe pilot database path");
    }

    const database = new DatabaseSync(path);
    try {
      database.exec(`PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=${busyTimeout}`);
      transaction(database, () => {
        const target = ARTWORK_PILOT_SCHEMA_VERSION;
        const { user_version: userVersion } = database.prepare("PRAGMA user_version").get() as { user_version: number };
        const existingPilot = userVersion === target && databaseSchemaVersion(database) === target;
        if (!existingPilot) assertSupportedDatabaseVersion(database);
        migrateBaseSchemaInTransaction(database);
        if (existingPilot) return;
        database.exec(artworkBinarySchema);
        database.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(target, new Date().toISOString());
        database.exec(`PRAGMA user_version = ${target}`);
      });
      if (qualification) enrollArtworkQualification(database);
      databases.set(database, new ArtworkBinaryStore(database, root, this.#fault));
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }
}

export function artworkBinaryStore(database: StoryDatabase) { return databases.get(database); }

function requireDirectory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) {
    throw new ArtworkStorageError("ownership", "unsafe binary directory");
  }
}

function syncDirectory(path: string) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function regularBytes(path: string, object: ObjectInfo, role: string) {
  const label = `${role} ${object.digest}`;
  try {
    const fd = openSync(path, constants.O_RDONLY | noFollow);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size !== object.bytes || info.size < 1 || info.size > IMAGE_ASSET_LIMITS.fileBytes) {
        throw new ArtworkStorageError("corrupt", label);
      }
      const bytes = Buffer.allocUnsafe(object.bytes);
      const digest = createHash("sha256");
      let offset = 0;
      while (offset < bytes.length) {
        const length = readSync(fd, bytes, offset, Math.min(64 * 1024, bytes.length - offset), null);
        if (!length) throw new ArtworkStorageError("corrupt", label);
        digest.update(bytes.subarray(offset, offset + length));
        offset += length;
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, null) || digest.digest("hex") !== object.digest) throw new ArtworkStorageError("corrupt", label);
      return bytes;
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof ArtworkStorageError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new ArtworkStorageError(code === "ENOENT" ? "missing" : "corrupt", label, { cause: error });
  }
}

function checkedFile(input: string, expected: ObjectInfo) {
  const file = validateImageFile(JSON.parse(input));
  if (file.sha256 !== expected.digest || file.bytes !== expected.bytes) throw new ArtworkStorageError("corrupt", expected.digest);
  return file;
}

export class ArtworkBinaryStore {
  constructor(private readonly database: StoryDatabase, private readonly root: string, private readonly fault?: FaultHook) {}
  private project(projectId: string) {
    return this.database.prepare("SELECT namespace,mode,revision FROM artwork_binary_projects WHERE project_id=?").get(projectId) as ProjectStorage | undefined;
  }
  active(projectId: string) { return this.project(projectId)?.mode === "binary"; }
  private storage(projectId: string) {
    const row = this.project(projectId);
    if (!row || !namespacePattern.test(row.namespace)) throw new ArtworkStorageError("ownership", "unregistered project namespace");
    return row;
  }
  private path(projectId: string, digest: string, create = false) {
    ImageDigestSchema.parse(digest);
    const folder = join(this.root, this.storage(projectId).namespace);
    const shard = join(folder, digest.slice(0, 2));
    requireDirectory(this.root);
    for (const directory of [folder, shard]) {
      if (!lstatSync(directory, { throwIfNoEntry: false })) {
        if (!create) break;
        mkdirSync(directory, { mode: 0o700 });
        syncDirectory(dirname(directory));
      }
      requireDirectory(directory);
    }
    return join(shard, digest);
  }
  private part(path: string, jobId: string) {
    if (!namespacePattern.test(jobId)) throw new ArtworkStorageError("ownership", "invalid operation owner");
    return join(dirname(path), `.${jobId}-${basename(path)}.part`);
  }
  private object(projectId: string, digest: string) {
    return this.database.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=? AND digest=?").get(projectId, digest) as ObjectInfo | undefined;
  }
  private intent(projectId: string, jobId: string, digest: string) {
    return this.database.prepare("SELECT digest,bytes,ready FROM artwork_binary_intents WHERE project_id=? AND job_id=? AND digest=?").get(projectId, jobId, digest) as Intent | undefined;
  }
  private job(projectId: string, id: string) {
    return this.database.prepare("SELECT id,kind,binding,revision FROM artwork_binary_jobs WHERE project_id=? AND id=?").get(projectId, id) as Job | undefined;
  }
  private migration(projectId: string) {
    const job = this.database.prepare("SELECT id,kind,binding,revision FROM artwork_binary_jobs WHERE project_id=? AND kind='migration'").get(projectId) as Job | undefined;
    if (!job) throw new Error("image_binary_migration_not_prepared");
    if (this.storage(projectId).revision !== job.revision) throw new Error("image_binary_migration_source_changed");
    return job;
  }
  private quota(projectId: string, incoming: ObjectInfo[] = []) {
    // The highest ownership level wins for a digest, whether it is committed, reserved or new.
    const inventory = this.database.prepare(`WITH inventory AS (
      SELECT digest, MAX(bytes) bytes, MIN(bytes) smallest, MAX(ownership) ownership FROM (
        SELECT digest,bytes,2 ownership FROM artwork_binary_objects WHERE project_id=?
        UNION ALL SELECT digest,bytes,1 FROM artwork_binary_intents WHERE project_id=?
        UNION ALL SELECT json_extract(value,'$.digest'),json_extract(value,'$.bytes'),0 FROM json_each(?)
      ) GROUP BY digest
    ) SELECT
      COALESCE(SUM(CASE WHEN ownership=2 THEN bytes END),0) retainedBytes,
      COALESCE(SUM(CASE WHEN ownership=1 THEN bytes END),0) reservedBytes,
      COALESCE(SUM(CASE WHEN ownership=0 THEN bytes END),0) additionalBytes,
      MAX(CASE WHEN smallest<>bytes THEN digest END) conflictDigest
    FROM inventory`).get(projectId, projectId, JSON.stringify(incoming)) as {
      retainedBytes: number; reservedBytes: number; additionalBytes: number; conflictDigest: string | null;
    };
    const { retainedBytes, reservedBytes, additionalBytes, conflictDigest } = inventory;
    if (conflictDigest) throw new ArtworkStorageError("corrupt", `conflicting lengths for ${conflictDigest}`);
    const limitBytes = artworkStoragePolicy(this.database).projectFileBytes;
    const charged = retainedBytes + reservedBytes;
    return { retainedBytes, reservedBytes, limitBytes, remainingBytes: Math.max(0, limitBytes - charged),
      additionalBytes, shortfallBytes: Math.max(0, charged + additionalBytes - limitBytes) };
  }
  capacity(projectId: string) {
    const { retainedBytes, reservedBytes, limitBytes, remainingBytes } = this.quota(projectId);
    return { retainedBytes, reservedBytes, limitBytes, remainingBytes };
  }
  importCapacity(projectId: string, image: ImageFile, thumbnail: ImageFile, original: ObjectInfo): ArtworkImportCapacity {
    const quota = this.quota(projectId, [{ digest: image.sha256, bytes: image.bytes }, { digest: thumbnail.sha256, bytes: thumbnail.bytes }, original]);
    return { ...quota, imageBytes: image.bytes, thumbnailBytes: thumbnail.bytes, originalBytes: original.bytes };
  }
  private reserve(projectId: string) {
    if (this.quota(projectId).shortfallBytes > 0) throw new Error("image_binary_retained_quota_exceeded");
  }
  private checkFreeSpace(bytes: number) {
    const volume = statfsSync(this.root, { bigint: true });
    if (volume.bavail * volume.bsize < BigInt(bytes + 1_048_576)) throw new ArtworkStorageError("space", "insufficient staging reserve");
  }
  private recordIntents(projectId: string, jobId: string, objects: ObjectInfo[]) {
    const insert = this.database.prepare("INSERT INTO artwork_binary_intents (project_id,job_id,digest,bytes) VALUES (?,?,?,?) ON CONFLICT DO NOTHING");
    for (const object of objects) {
      insert.run(projectId, jobId, object.digest, object.bytes);
      if (this.intent(projectId, jobId, object.digest)?.bytes !== object.bytes) throw new ArtworkStorageError("corrupt", object.digest);
    }
    this.reserve(projectId);
  }
  private stage(projectId: string, jobId: string, bytes: Buffer, digest: string) {
    try {
      const staged = transaction(this.database, () => {
        const intent = this.intent(projectId, jobId, digest);
        if (!intent && !this.job(projectId, jobId)) return false;
        if (!intent || bytes.length !== intent.bytes || imageSha256(bytes) !== digest) throw new ArtworkStorageError("corrupt", digest);
        const path = this.path(projectId, digest, true);
        const part = this.part(path, jobId);
        const registered = this.object(projectId, digest);
        if (registered) {
          if (registered.bytes !== intent.bytes) throw new ArtworkStorageError("corrupt", digest);
          regularBytes(path, registered, "registered");
        } else if (lstatSync(path, { throwIfNoEntry: false })) {
          const known = this.database.prepare("SELECT 1 FROM artwork_binary_intents WHERE project_id=? AND digest=? AND ready=1").get(projectId, digest);
          if (!known && !this.ownsPromotion(projectId, digest, path)) throw new ArtworkStorageError("ownership", `ambiguous object ${digest}`);
          regularBytes(path, intent, "staged");
          // A previous process can exit immediately after linking, before flushing the shard.
          syncDirectory(dirname(path));
        } else {
          this.checkFreeSpace(bytes.length);
          this.unlinkPart(part);
          const fd = openSync(part, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
          try {
            const digestOnDisk = createHash("sha256");
            let offset = 0;
            while (offset < bytes.length) {
              const length = writeSync(fd, bytes, offset, Math.min(64 * 1024, bytes.length - offset));
              if (!length) throw new ArtworkStorageError("space", "incomplete object write");
              digestOnDisk.update(bytes.subarray(offset, offset + length));
              offset += length;
            }
            if (digestOnDisk.digest("hex") !== digest) throw new ArtworkStorageError("corrupt", digest);
            this.fault?.("staged");
            fsyncSync(fd);
            this.fault?.("file-flushed");
          } finally { closeSync(fd); }
          linkSync(part, path);
          this.fault?.("linked");
          syncDirectory(dirname(path));
          this.fault?.("promoted");
        }
        this.database.prepare("UPDATE artwork_binary_intents SET ready=1 WHERE project_id=? AND job_id=? AND digest=?").run(projectId, jobId, digest);
        this.database.prepare("UPDATE artwork_binary_jobs SET touched=? WHERE project_id=? AND id=?").run(Date.now(), projectId, jobId);
        return true;
      });
      if (!staged) return false;
      // Keep the hard link until the journal durably records ownership.
      transaction(this.database, () => {
        if (this.intent(projectId, jobId, digest)?.ready) this.unlinkPart(this.part(this.path(projectId, digest), jobId));
      });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new ArtworkStorageError("space", "filesystem staging failed", { cause: error });
      throw error;
    }
  }
  private unlinkPart(part: string) {
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile()) throw new ArtworkStorageError("ownership", "unsafe staging file");
    unlinkSync(part);
    syncDirectory(dirname(part));
  }
  private ownsPromotion(projectId: string, digest: string, path: string, owner?: string) {
    const installed = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!installed?.isFile()) return false;
    const owners = owner ? [{ job_id: owner }] : this.database.prepare("SELECT job_id FROM artwork_binary_intents WHERE project_id=? AND digest=?").all(projectId, digest) as Array<{ job_id: string }>;
    return owners.some(({ job_id }) => {
      const part = lstatSync(this.part(path, job_id), { bigint: true, throwIfNoEntry: false });
      return part?.isFile() && part.dev === installed.dev && part.ino === installed.ino;
    });
  }
  private verifyPrepared(projectId: string, jobId: string) {
    const rows = this.database.prepare("SELECT digest,bytes,ready FROM artwork_binary_intents WHERE project_id=? AND job_id=?");
    for (const row of rows.iterate(projectId, jobId) as Iterable<Intent>) {
      if (!row.ready) throw new Error("image_binary_copy_incomplete");
      const path = this.path(projectId, row.digest);
      regularBytes(path, row, "prepared");
    }
  }
  private register(projectId: string, jobId: string) {
    const rows = this.database.prepare("SELECT digest,bytes,ready FROM artwork_binary_intents WHERE project_id=? AND job_id=?");
    const insert = this.database.prepare("INSERT INTO artwork_binary_objects VALUES (?,?,?) ON CONFLICT DO NOTHING");
    this.reserve(projectId);
    for (const row of rows.iterate(projectId, jobId) as Iterable<Intent>) {
      if (!row.ready) throw new Error("image_binary_copy_incomplete");
      this.unlinkPart(this.part(this.path(projectId, row.digest), jobId));
      insert.run(projectId, row.digest, row.bytes);
      if (this.object(projectId, row.digest)?.bytes !== row.bytes) throw new ArtworkStorageError("corrupt", row.digest);
    }
    this.fault?.("registry");
  }
  private forget(projectId: string, jobId: string) {
    this.database.prepare("DELETE FROM artwork_binary_jobs WHERE project_id=? AND id=?").run(projectId, jobId);
  }
  stageImport<T>(projectId: string, operationId: string, binding: string, source: Buffer, originalDigest: string, image: ImageFile,
    thumbnail: ImageFile, replay: () => T | undefined): T | undefined {
    if (imageSha256(source) !== originalDigest || !namespacePattern.test(operationId)) throw new Error("image_binary_import_binding_invalid");
    const material = new Map([[image.sha256, Buffer.from(image.base64, "base64")], [thumbnail.sha256, Buffer.from(thumbnail.base64, "base64")], [originalDigest, source]]);
    const existing = transaction(this.database, () => {
      const committed = replay();
      if (committed !== undefined) return committed;
      const storage = this.storage(projectId), job = this.job(projectId, operationId);
      if (storage.mode !== "binary") throw new Error("image_binary_mode_changed_retry");
      if (job && (job.kind !== "import" || job.binding !== binding)) throw new Error("image_operation_id_conflict");
      this.database.prepare("INSERT INTO artwork_binary_jobs VALUES (?,?,'import',?,?,?) ON CONFLICT DO NOTHING")
        .run(projectId, operationId, binding, storage.revision, Date.now());
      this.recordIntents(projectId, operationId, [...material].map(([digest, bytes]) => ({ digest, bytes: bytes.length })));
    });
    if (existing !== undefined) return existing;
    for (const [digest, bytes] of material) {
      if (this.stage(projectId, operationId, bytes, digest)) continue;
      // A peer may publish the shared journal between two object transactions.
      const committed = replay();
      if (committed === undefined) throw new Error("image_binary_import_not_prepared");
      return committed;
    }
  }
  registerImportInTransaction(projectId: string, operationId: string, binding: string) {
    const job = this.job(projectId, operationId);
    if (!this.active(projectId) || job?.kind !== "import" || job.binding !== binding) throw new Error("image_binary_import_not_prepared");
    this.verifyPrepared(projectId, operationId);
    this.register(projectId, operationId);
  }
  commitImportInTransaction(projectId: string, operationId: string, versionId: string, digest: string) {
    this.database.prepare(`INSERT INTO artwork_binary_edges VALUES (?,'original',?,?)
      ON CONFLICT(version_id,role) DO NOTHING`).run(versionId, projectId, digest);
    this.fault?.("indexed");
    this.forget(projectId, operationId);
  }
  importCommitted() { this.fault?.("committed"); }

  beginMigration(projectId: string, legacyFingerprint?: string) {
    if (legacyFingerprint !== undefined && !/^[a-f0-9]{32}$/.test(legacyFingerprint)) throw new Error("image_binary_legacy_fingerprint_invalid");
    return transaction(this.database, () => {
      this.database.prepare("INSERT INTO artwork_binary_projects(project_id,namespace,mode) VALUES (?,?,'inline') ON CONFLICT DO NOTHING").run(projectId, randomUUID());
      const storage = this.storage(projectId);
      if (storage.mode !== "inline") throw new Error("image_binary_already_migrated");
      const id = randomUUID();
      this.database.prepare("INSERT INTO artwork_binary_jobs VALUES (?,?,'migration',?,?,?)").run(projectId, id, legacyFingerprint ?? "", storage.revision, Date.now());
      const rows = this.database.prepare(`SELECT json_extract(content_json,'$.sha256') digest,json_extract(content_json,'$.bytes') bytes
        FROM artifact_versions WHERE project_id=? AND artifact_type='image-file'`).all(projectId) as ObjectInfo[];
      this.recordIntents(projectId, id, rows);
      const additional = rows.reduce((bytes, row) => bytes + (this.object(projectId, row.digest) ? 0 : row.bytes), 0);
      this.checkFreeSpace(additional);
      return id;
    });
  }
  copyMigrationBatch(projectId: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("image_binary_migration_batch_invalid");
    const job = this.migration(projectId);
    const objects = this.database.prepare(`SELECT digest,bytes FROM artwork_binary_intents WHERE project_id=? AND job_id=? AND ready=0
      ORDER BY digest LIMIT ?`).all(projectId, job.id, limit) as ObjectInfo[];
    for (const object of objects) {
      this.migration(projectId);
      const file = this.inlineFile(projectId, object);
      if (!this.stage(projectId, job.id, Buffer.from(file.base64, "base64"), object.digest)) {
        throw new Error("image_binary_migration_not_prepared");
      }
      this.fault?.("copy-recorded");
    }
    return objects.length;
  }
  private inlineFile(projectId: string, expected: ObjectInfo) {
    const row = this.database.prepare(`SELECT content_json FROM artifact_versions
      WHERE project_id=? AND artifact_id=? AND artifact_type='image-file' AND version=1`).get(projectId, imageFileKey(expected.digest)) as { content_json: string } | undefined;
    if (!row) throw new ArtworkStorageError("missing", `inline ${expected.digest}`);
    return checkedFile(row.content_json, expected);
  }
  finishMigration(projectId: string, expectedJobId?: string) {
    const completed = () => expectedJobId !== undefined && Boolean(this.database.prepare(
      "SELECT 1 FROM artwork_binary_cutovers WHERE project_id=? AND id=? AND rolled_back_at IS NULL",
    ).get(projectId, expectedJobId));
    if (completed()) return;
    const job = this.migration(projectId);
    if (expectedJobId !== undefined && job.id !== expectedJobId) throw new Error("image_binary_migration_operation_mismatch");
    const release = this.lease(projectId);
    try {
      this.verifyPrepared(projectId, job.id);
      transaction(this.database, () => {
        if (completed()) return;
        if (this.migration(projectId).id !== job.id) throw new Error("image_binary_migration_source_changed");
        const assets = this.database.prepare(`SELECT id,project_id,artifact_id,artifact_type,version,schema_version,content_json
          FROM artifact_versions WHERE project_id=? AND (artifact_type='image-asset' OR artifact_id LIKE 'image-asset:%')`);
        for (const row of assets.iterate(projectId) as Iterable<Parameters<typeof assertImageArtifact>[1]>) {
          assertImageArtifact(this.database, row, JSON.parse(row.content_json));
        }
        assertImageProjectBudget(this.database, projectId);
        validateIllustratedScenes(this.database, projectId);
        validateWorldHistory(this.database, projectId);
        this.register(projectId, job.id);
        this.database.prepare(`INSERT INTO artwork_binary_edges
          SELECT id,'display',project_id,json_extract(content_json,'$.fileSha256') FROM artifact_versions WHERE project_id=? AND artifact_type='image-asset'
          UNION ALL SELECT id,'thumbnail',project_id,json_extract(content_json,'$.thumbnailSha256') FROM artifact_versions WHERE project_id=? AND artifact_type='image-asset'`).run(projectId, projectId);
        const invalidIndex = this.database.prepare(`SELECT 1 FROM artwork_binary_intents i LEFT JOIN artwork_files f
          ON f.project_id=i.project_id AND f.artifact_id='image-file:'||i.digest AND f.sha256=i.digest AND f.bytes=i.bytes
          WHERE i.project_id=? AND i.job_id=? AND f.id IS NULL`).get(projectId, job.id);
        if (invalidIndex) throw new ArtworkStorageError("index", "file projection differs from canonical history");
        this.fault?.("before-cutover");
        this.database.prepare("UPDATE artwork_binary_projects SET mode='binary' WHERE project_id=?").run(projectId);
        this.database.prepare("INSERT INTO artwork_binary_cutovers VALUES (?,?,?,?,?,NULL)")
          .run(projectId, job.id, job.revision, job.binding || null, new Date().toISOString());
        this.forget(projectId, job.id);
      });
      this.fault?.("cutover-committed");
    } finally { release(); }
  }
  recoveryState(projectId: string) {
    return {
      mode: this.project(projectId)?.mode ?? "inline",
      operations: this.database.prepare("SELECT id,kind,touched FROM artwork_binary_jobs WHERE project_id=? ORDER BY id").all(projectId),
      cutovers: this.database.prepare("SELECT id,source_revision,legacy_fingerprint,committed_at,rolled_back_at FROM artwork_binary_cutovers WHERE project_id=? ORDER BY committed_at,id").all(projectId),
      leases: this.database.prepare("SELECT id FROM artwork_binary_leases WHERE project_id=? ORDER BY id").all(projectId).map((lease) => String(lease.id)),
    };
  }
  releaseLease(projectId: string, id: string) {
    this.database.prepare("DELETE FROM artwork_binary_leases WHERE project_id=? AND id=?").run(projectId, id);
  }
  rollback(projectId: string) {
    transaction(this.database, () => {
      if (!this.active(projectId)) return;
      if (this.hasOriginals(projectId)) throw new Error("image_binary_full_recovery_required_for_rollback");
      const objects = this.database.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=?");
      for (const object of objects.iterate(projectId) as Iterable<ObjectInfo>) this.inlineFile(projectId, object);
      this.database.prepare("UPDATE artwork_binary_projects SET mode='inline' WHERE project_id=?").run(projectId);
      this.database.prepare("DELETE FROM artwork_binary_edges WHERE project_id=?").run(projectId);
      this.database.prepare("UPDATE artwork_binary_cutovers SET rolled_back_at=? WHERE project_id=? AND rolled_back_at IS NULL").run(new Date().toISOString(), projectId);
    });
  }

  assertDisplayBinding(projectId: string, digest: string, approvedVersionId: string) {
    const edge = this.database.prepare("SELECT 1 FROM artwork_binary_edges WHERE project_id=? AND digest=? AND version_id=? AND role='display'")
      .get(projectId, digest, approvedVersionId);
    if (!edge) throw new ArtworkStorageError("missing", `display ${approvedVersionId} ${digest}`);
  }

  rendition(projectId: string, digest: string, approvedVersionId?: string): ImageFile {
    if (approvedVersionId) this.assertDisplayBinding(projectId, digest, approvedVersionId);
    else if (!this.database.prepare("SELECT 1 FROM artwork_binary_edges WHERE project_id=? AND digest=? AND role IN ('display','thumbnail')").get(projectId, digest)) {
      throw new Error("image_file_not_found");
    }
    const descriptor = this.database.prepare(`SELECT f.sha256,f.width,f.height,f.bytes FROM artwork_files f
      JOIN artifact_versions a ON a.id=f.id AND a.project_id=f.project_id AND a.artifact_id=f.artifact_id AND a.artifact_type='image-file'
      WHERE f.project_id=? AND f.artifact_id=? AND f.sha256=? AND a.version=1`).get(projectId, imageFileKey(digest), digest) as Rendition | undefined;
    const object = this.object(projectId, digest);
    if (!descriptor || descriptor.bytes !== object?.bytes) throw new ArtworkStorageError("index", `rendition ${digest}`);
    const body = regularBytes(this.path(projectId, digest), object, approvedVersionId ? `display ${approvedVersionId}` : "preview");
    try {
      return validateImageFile({ schemaId: "cyoa.image-file", schemaVersion: 1, mimeType: "image/png", ...descriptor, base64: body.toString("base64") });
    } catch (cause) {
      throw new ArtworkStorageError("index", `rendition descriptor ${digest}`, { cause });
    }
  }
  originalAvailability(projectId: string, versionId: string) {
    if (this.database.prepare("SELECT 1 FROM artwork_binary_edges WHERE project_id=? AND version_id=? AND role='original'").get(projectId, versionId)) return "available" as const;
    if (this.hasRedactionRegistry() && this.database.prepare(
      "SELECT 1 FROM artwork_binary_redactions WHERE project_id=? AND version_id=?").get(projectId, versionId)) return "redacted" as const;
    return "legacy-unavailable" as const;
  }

  private hasRedactionRegistry() {
    return Boolean(this.database.prepare("SELECT 1 FROM sqlite_schema WHERE name='artwork_binary_redactions'").get());
  }

  // Internal recovery capability. Preview and playable code only have access to rendition().
  readOriginal(projectId: string, assetId: string, versionId: string) {
    const object = this.database.prepare(`SELECT o.digest,o.bytes FROM artwork_binary_edges e
      JOIN artwork_binary_objects o ON o.project_id=e.project_id AND o.digest=e.digest
      JOIN artifact_versions a ON a.id=e.version_id AND a.project_id=e.project_id
      WHERE e.project_id=? AND e.version_id=? AND e.role='original' AND a.artifact_id=? AND a.artifact_type='image-asset'`)
      .get(projectId, versionId, `image-asset:${assetId}`) as ObjectInfo | undefined;
    if (!object) throw new Error("image_binary_original_unavailable");
    return regularBytes(this.path(projectId, object.digest), object, `original ${versionId}`);
  }
  hasOriginals(projectId: string) {
    return Boolean(this.database.prepare("SELECT 1 FROM artwork_binary_edges WHERE project_id=? AND role='original' LIMIT 1").get(projectId));
  }
  // The archive worker is available only on a guarded pilot connection.
  recoveryRoot() { return dirname(this.root); }
  openRecoveryReader() {
    const directory = this.recoveryRoot(), path = join(directory, "creator.sqlite");
    requirePilotWorkspace(directory);
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1) throw new ArtworkStorageError("ownership", "unsafe pilot database path");
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      reader.exec("PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA busy_timeout=2000");
      return reader;
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  recoveryStoragePolicy() {
    return { retainedBytes: artworkStoragePolicy(this.database).projectFileBytes, qualification: isArtworkQualification(this.database) };
  }

  archiveObjectPath(projectId: string, object: ObjectInfo) {
    const registered = this.object(projectId, object.digest);
    if (registered?.bytes !== object.bytes) throw new ArtworkStorageError("missing", "archive inventory differs from registry");
    return this.path(projectId, object.digest);
  }

  archiveObject(projectId: string, object: ObjectInfo) {
    return regularBytes(this.archiveObjectPath(projectId, object), object, "archive");
  }

  // The caller owns the prevalidated flat extraction spool and holds the destination transaction.
  installArchiveInTransaction(projectId: string, namespace: string, objects: Iterable<ObjectInfo>, edges: Iterable<{ versionId: string; role: string; digest: string }>,
    readObject: (object: ObjectInfo) => Buffer) {
    if (!this.database.isTransaction) throw new Error("image_binary_install_requires_transaction");
    if (!namespacePattern.test(namespace)) throw new ArtworkStorageError("ownership", "invalid recovery namespace");
    this.database.prepare("INSERT INTO artwork_binary_projects(project_id,namespace,mode) VALUES (?,?,'inline')").run(projectId, namespace);
    const register = this.database.prepare("INSERT INTO artwork_binary_objects VALUES (?,?,?)");
    let total = 0;
    for (const object of objects) {
      total += object.bytes;
      if (total > artworkStoragePolicy(this.database).projectFileBytes) throw new Error("image_binary_retained_quota_exceeded");
      const material = readObject(object);
      if (material.length !== object.bytes || imageSha256(material) !== object.digest) throw new ArtworkStorageError("corrupt", object.digest);
      const path = this.path(projectId, object.digest, true);
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
      try { writeFileSync(fd, material); fsyncSync(fd); } finally { closeSync(fd); }
      syncDirectory(dirname(path));
      register.run(projectId, object.digest, object.bytes);
    }
    const insert = this.database.prepare("INSERT INTO artwork_binary_edges VALUES (?,?,?,?)");
    for (const edge of edges) insert.run(edge.versionId, edge.role, projectId, edge.digest);
    this.database.prepare("UPDATE artwork_binary_projects SET mode='binary' WHERE project_id=?").run(projectId);
  }

  // The recovery service has already hashed the files and flushed the owned sharded directory.
  promoteArchiveInTransaction(projectId: string, namespace: string, directory: string, objects: Iterable<ObjectInfo>,
    edges: Iterable<{ versionId: string; role: string; digest: string }>, checkStage: (directory: string) => void) {
    if (!this.database.isTransaction || !namespacePattern.test(namespace)) throw new ArtworkStorageError("ownership", "invalid archive promotion");
    const workspace = join(this.recoveryRoot(), "recovery-v3");
    const location = relative(workspace, directory);
    if (!location || isAbsolute(location) || location === ".." || location.startsWith(`..${sep}`) || basename(directory) !== "objects") {
      throw new ArtworkStorageError("ownership", "archive stage is not owned");
    }
    requireDirectory(directory);
    const final = join(this.root, namespace);
    requireDirectory(this.root);
    if (lstatSync(final, { throwIfNoEntry: false })) throw new ArtworkStorageError("ownership", "archive target exists");
    this.database.prepare("INSERT INTO artwork_binary_projects(project_id,namespace,mode) VALUES (?,?,'inline')").run(projectId, namespace);
    const register = this.database.prepare("INSERT INTO artwork_binary_objects VALUES (?,?,?)");
    let total = 0;
    for (const object of objects) {
      ImageDigestSchema.parse(object.digest);
      total += object.bytes;
      if (total > artworkStoragePolicy(this.database).projectFileBytes) throw new Error("image_binary_retained_quota_exceeded");
      const shard = join(directory, object.digest.slice(0, 2));
      requireDirectory(shard);
      const stat = lstatSync(join(shard, object.digest), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== object.bytes) throw new ArtworkStorageError("corrupt", "archive stage changed");
      register.run(projectId, object.digest, object.bytes);
    }
    checkStage(directory);
    renameSync(directory, final);
    syncDirectory(this.root);
    syncDirectory(dirname(directory));
    const insert = this.database.prepare("INSERT INTO artwork_binary_edges VALUES (?,?,?,?)");
    for (const edge of edges) insert.run(edge.versionId, edge.role, projectId, edge.digest);
    this.database.prepare("UPDATE artwork_binary_projects SET mode='binary' WHERE project_id=?").run(projectId);
    return () => checkStage(final);
  }

  duplicateArchiveInTransaction(source: string, destination: string, namespace: string, directory: string, ids: ReadonlyMap<string, string>,
    checkStage: (directory: string) => void) {
    if (!this.active(source) || !this.database.isTransaction) throw new Error("image_binary_install_requires_transaction");
    const objects = this.database.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=? ORDER BY digest");
    const sourceEdges = this.database.prepare("SELECT version_id versionId,role,digest FROM artwork_binary_edges WHERE project_id=?");
    const copyEdges = function* () {
      for (const edge of sourceEdges.iterate(source) as Iterable<{ versionId: string; role: string; digest: string }>) {
        const versionId = ids.get(edge.versionId);
        if (!versionId) throw new ArtworkStorageError("ownership", "duplicate image role has no mapped version");
        yield { ...edge, versionId };
      }
    };
    const checkPublished = this.promoteArchiveInTransaction(destination, namespace, directory, objects.iterate(source) as Iterable<ObjectInfo>, copyEdges(), checkStage);
    if (this.hasRedactionRegistry()) {
      const rows = this.database.prepare("SELECT version_id FROM artwork_binary_redactions WHERE project_id=?");
      const insert = this.database.prepare("INSERT INTO artwork_binary_redactions VALUES (?,?)");
      for (const row of rows.iterate(source)) {
        const versionId = ids.get(String(row.version_id));
        if (!versionId) throw new ArtworkStorageError("ownership", "duplicate original omission has no mapped version");
        insert.run(destination, versionId);
      }
    }
    return checkPublished;
  }

  discardUnpublishedArchiveInTransaction(namespace: string) {
    if (!this.database.isTransaction || !namespacePattern.test(namespace)) throw new ArtworkStorageError("ownership", "invalid recovery cleanup");
    if (this.database.prepare("SELECT 1 FROM artwork_binary_projects WHERE namespace=?").get(namespace)) {
      throw new ArtworkStorageError("ownership", "recovery namespace is committed");
    }
    const folder = join(this.root, namespace);
    if (!lstatSync(folder, { throwIfNoEntry: false })) return;
    requireDirectory(folder);
    rmSync(folder, { recursive: true });
    syncDirectory(this.root);
  }

  verifyLegacyExport(projectId: string) {
    if (this.hasOriginals(projectId) || this.hasRedactionRegistry() && this.database.prepare(
      "SELECT 1 FROM artwork_binary_redactions WHERE project_id=? LIMIT 1").get(projectId)) {
      throw new Error("image_binary_full_recovery_required_for_legacy_export");
    }
    if (!this.active(projectId)) return;
    const objects = this.database.prepare("SELECT digest,bytes FROM artwork_binary_objects WHERE project_id=?");
    for (const object of objects.iterate(projectId) as Iterable<ObjectInfo>) regularBytes(this.path(projectId, object.digest), object, "legacy export");
  }
  usage(projectId: string) {
    const rows = this.database.prepare(`SELECT role,COALESCE(SUM(bytes),0) bytes FROM (
      SELECT DISTINCT e.role,o.digest,o.bytes FROM artwork_binary_edges e JOIN artwork_binary_objects o USING(project_id,digest)
      WHERE e.project_id=?) GROUP BY role`).all(projectId);
    const total = this.database.prepare("SELECT COALESCE(SUM(bytes),0) bytes FROM artwork_binary_objects WHERE project_id=?").get(projectId);
    return { roles: rows, total: total?.bytes };
  }
  lease(projectId: string, id: string = randomUUID()) {
    if (!namespacePattern.test(id)) throw new ArtworkStorageError("ownership", "invalid lease identity");
    this.database.prepare("INSERT INTO artwork_binary_leases VALUES (?,?)").run(projectId, id);
    return () => this.releaseLease(projectId, id);
  }
  // Called by disposable maintenance, never by application startup or a production timer.
  reconcile(projectId: string, staleBefore: number) {
    return transaction(this.database, () => {
      if (this.database.prepare("SELECT 1 FROM artwork_binary_leases WHERE project_id=?").get(projectId)) return { removed: 0, ambiguous: [] as string[] };
      const stale = this.database.prepare("SELECT id FROM artwork_binary_jobs WHERE project_id=? AND touched<?").all(projectId, staleBefore) as Array<{ id: string }>;
      const others = this.database.prepare("SELECT 1 FROM artwork_binary_intents WHERE project_id=? AND digest=? AND job_id<>?");
      const ambiguous: string[] = [];
      let removed = 0;
      for (const { id } of stale) {
        const objects = this.database.prepare("SELECT digest,bytes,ready FROM artwork_binary_intents WHERE project_id=? AND job_id=?").all(projectId, id) as Intent[];
        for (const object of objects) {
          const path = this.path(projectId, object.digest);
          if (!this.object(projectId, object.digest) && others.get(projectId, object.digest, id)
            && (object.ready || this.ownsPromotion(projectId, object.digest, path, id))
            && !this.database.prepare("SELECT 1 FROM artwork_binary_intents WHERE project_id=? AND digest=? AND job_id<>? AND ready=1")
              .get(projectId, object.digest, id)) {
            // Preserve the durable inode proof until the surviving job can validate and record ownership.
            continue;
          }
          if (!this.object(projectId, object.digest) && !others.get(projectId, object.digest, id)
            && lstatSync(path, { throwIfNoEntry: false })) {
            if (!object.ready && !this.ownsPromotion(projectId, object.digest, path)) {
              ambiguous.push(object.digest);
              continue;
            }
            try { regularBytes(path, object, "orphan"); } catch { ambiguous.push(object.digest); continue; }
            unlinkSync(path);
            syncDirectory(dirname(path));
            removed++;
          }
          this.unlinkPart(this.part(path, id));
          this.database.prepare("DELETE FROM artwork_binary_intents WHERE project_id=? AND job_id=? AND digest=?").run(projectId, id, object.digest);
        }
        if (!this.database.prepare("SELECT 1 FROM artwork_binary_intents WHERE project_id=? AND job_id=?").get(projectId, id)) this.forget(projectId, id);
      }
      const released = this.database.prepare(`SELECT digest,bytes FROM artwork_binary_objects o WHERE project_id=?
        AND NOT EXISTS(SELECT 1 FROM artwork_binary_edges e WHERE e.project_id=o.project_id AND e.digest=o.digest)
        AND NOT EXISTS(SELECT 1 FROM artwork_binary_intents i WHERE i.project_id=o.project_id AND i.digest=o.digest)`).all(projectId) as ObjectInfo[];
      for (const object of released) {
        // Unlinked legacy image-file rows are still canonical while binary resolution is active.
        if (this.active(projectId)) continue;
        const path = this.path(projectId, object.digest);
        if (lstatSync(path, { throwIfNoEntry: false })) {
          try { regularBytes(path, object, "released"); } catch { ambiguous.push(object.digest); continue; }
          unlinkSync(path);
          syncDirectory(dirname(path));
          removed++;
        }
        this.database.prepare("DELETE FROM artwork_binary_objects WHERE project_id=? AND digest=?").run(projectId, object.digest);
      }
      const folder = join(this.root, this.storage(projectId).namespace);
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        requireDirectory(folder);
        for (const shard of readdirSync(folder, { withFileTypes: true })) {
          if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) { ambiguous.push("unknown namespace entry"); continue; }
          for (const entry of readdirSync(join(folder, shard.name))) {
            if (/^[a-f0-9]{64}$/.test(entry) && entry.startsWith(shard.name)) {
              if (!this.object(projectId, entry) && !this.database.prepare("SELECT 1 FROM artwork_binary_intents WHERE project_id=? AND digest=?").get(projectId, entry)) ambiguous.push(entry);
            } else {
              const part = /^\.([0-9a-f-]{36})-([a-f0-9]{64})\.part$/.exec(entry);
              if (!part || !part[2]!.startsWith(shard.name) || !this.intent(projectId, part[1]!, part[2]!)) ambiguous.push("unknown shard entry");
            }
          }
        }
      }
      return { removed, ambiguous };
    });
  }
}
