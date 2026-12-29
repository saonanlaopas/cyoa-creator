// Run after pnpm build. Both arguments are existing, disposable storage parents.
// Each phase runs in a fresh, heap-limited process and the parent samples filesystem allocations.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { createReadStream, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [mode, first, second] = process.argv.slice(2);
if (mode === "--phase") {
  await runPhase(first, second);
} else if (mode === "--measure-writer") {
  await runWriter(first);
} else {
  if (!mode || !first) throw new Error("Specify source and restore disposable storage parents.");
  const source = mkdtempSync(join(resolve(mode), "qualification-source-"));
  const restore = mkdtempSync(join(resolve(first), "qualification-restore-"));
  const state = join(source, "qualification.json");
  const browser = process.env.CYOA_RECOVERY_BROWSER === "1";
  writeFileSync(state, JSON.stringify({ source, restore, browser, historyFixture: process.env.CYOA_RECOVERY_HISTORY_FIXTURE,
    mixed: process.env.CYOA_RECOVERY_ORIGINALS === "mixed" }), { mode: 0o600 });
  try {
    const steps = ["seed", "backup", ...(process.env.CYOA_RECOVERY_PRIOR_HEAD ? ["status-before"] : []), "status",
      "restore", ...(browser ? ["browser"] : []), "duplicate"];
    for (const step of steps) {
      const start = performance.now();
      const peaks = { source: 0, restore: 0 };
      const sample = () => {
        peaks.source = Math.max(peaks.source, allocated(source));
        peaks.restore = Math.max(peaks.restore, allocated(restore));
      };
      const child = spawn(process.execPath, ["--max-old-space-size=192", fileURLToPath(import.meta.url), "--phase", step, state],
        { stdio: ["ignore", "pipe", "inherit"] });
      let output = "";
      child.stdout.on("data", (chunk) => { output += String(chunk); });
      const timer = setInterval(sample, 400);
      const result = await new Promise((finish, reject) => {
        child.once("error", reject);
        child.once("close", (status, signal) => finish({ status, signal }));
      }).finally(() => clearInterval(timer));
      sample();
      console.log(JSON.stringify({ phase: step, elapsedSeconds: Math.round(performance.now() - start) / 1000,
        ...result, peaks, ...(output ? JSON.parse(output) : {}) }));
      if (result.status !== 0) throw new Error(`Qualification phase ${step} failed`);
    }
  } finally {
    rmSync(source, { recursive: true, force: true });
    rmSync(restore, { recursive: true, force: true });
  }
}

function allocated(path) {
  let entries;
  try { entries = readdirSync(path, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let bytes = 0;
  for (const entry of entries) {
    const child = join(path, entry.name);
    try {
      bytes += statSync(child).blocks * 512;
      if (entry.isDirectory()) bytes += allocated(child);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return bytes;
}

async function runPhase(step, statePath) {
  const { ArtworkStoragePilot, artworkBinaryStore, encodeAssetPng, ProjectRepository, transaction } =
    await import("../packages/persistence/dist/index.js");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const phaseStart = performance.now();
  if (step === "browser") {
    const { qualifyBrowser } = await import("./qualify-pf024a2-browser.mjs");
    try { console.log(JSON.stringify(await qualifyBrowser(state))); }
    finally { rmSync(state.archive, { force: true }); }
    return;
  }
  if (step === "seed") {
    const pilot = ArtworkStoragePilot.createQualification(state.source, state.historyFixture);
    const db = pilot.open();
    const policy = artworkBinaryStore(db).recoveryStoragePolicy();
    const projects = new ProjectRepository(db);
    const project = state.historyFixture ? projects.list()[0] : projects.create("Disposable near-tier recovery qualification", randomUUID(), "long-form");
    try {
      if (state.mixed) {
        const records = await seedMixedImages(db, project.id, state.source, artworkBinaryStore(db));
        assert(records.bytes > 900_000_000 && records.bytes <= policy.retainedBytes, `fixture bytes: ${records.bytes}`);
        Object.assign(state, { pilot: pilot.directory, projectId: project.id, bytes: records.bytes });
        writeFileSync(statePath, JSON.stringify(state));
        console.log(JSON.stringify({ ...records, history: historyCounts(db, project.id), rssKiB: process.resourceUsage().maxRSS }));
        return;
      }
      const artifacts = db.prepare(`INSERT INTO artifact_versions
        (id,project_id,artifact_id,artifact_type,version,schema_version,content_json,stale,created_at)
        VALUES (?,?,?,?,?,1,?,0,?)`);
      const objectBytes = new Map();
      const edges = [];
      const createdAt = "2026-01-01T00:00:00.000Z";
      function image(seed, width, height) {
        let entropy = seed;
        const rgba = Buffer.allocUnsafe(width * height * 4);
        for (let i = 0; i < rgba.length; i += 4) {
          entropy ^= entropy << 13; entropy ^= entropy >>> 17; entropy ^= entropy << 5;
          rgba[i] = entropy & 255; rgba[i + 1] = (entropy >>> 8) & 255; rgba[i + 2] = (entropy >>> 16) & 255; rgba[i + 3] = 255;
        }
        return encodeAssetPng(width, height, rgba);
      }
      for (let start = 0; start < 1_200; start += 24) {
        transaction(db, () => {
          for (let index = start; index < start + 24; index++) {
            const display = image(7211 + index, 475 + index % 80, 405 + index % 60);
            const thumbnail = image(100321 + index, 96 + index % 12, 85 + index % 15);
            for (const file of [display, thumbnail]) {
              objectBytes.set(file.sha256, file.bytes);
              artifacts.run(randomUUID(), project.id, `image-file:${file.sha256}`, "image-file", 1, JSON.stringify(file), createdAt);
            }
            const assetId = randomUUID();
            let previous = null;
            for (let version = 1; version <= 4; version++) {
              const id = randomUUID(), approved = version % 2 === 0;
              const content = { schemaId: "cyoa.image-asset", schemaVersion: 1, assetId, status: approved ? "approved" : "candidate",
                baseVersionId: previous, reviewedCandidateVersionId: approved ? previous : null,
                fileSha256: display.sha256, thumbnailSha256: thumbnail.sha256,
                metadata: { title: `Artwork ${index}`, description: "Synthetic bounded raster sample", altText: "Sample pixels", tags: [], credit: "", license: "CC0" },
                provenance: { sourceName: `sample-${index}.png`, sourceSha256: display.sha256, sourceMimeType: "image/png", kind: "user-upload",
                  normalization: "oriented-srgb-rgba-png-v1", providerCalls: 0 } };
              artifacts.run(id, project.id, `image-asset:${assetId}`, "image-asset", version, JSON.stringify(content), createdAt);
              edges.push({ versionId: id, role: "display", digest: display.sha256 }, { versionId: id, role: "thumbnail", digest: thumbnail.sha256 },
                { versionId: id, role: "original", digest: display.sha256 });
              previous = id;
            }
          }
        });
      }
      const bytes = [...objectBytes.values()].reduce((sum, value) => sum + value, 0);
      assert(bytes > 830_000_000 && bytes <= policy.retainedBytes, `fixture bytes: ${bytes}`);
      const row = db.prepare("SELECT content_json FROM artifact_versions WHERE project_id=? AND artifact_id=?");
      const objects = Array.from(objectBytes, ([digest, bytes]) => ({ digest, bytes }));
      transaction(db, () => artworkBinaryStore(db).installArchiveInTransaction(project.id, randomUUID(), objects, edges,
        ({ digest }) => Buffer.from(JSON.parse(row.get(project.id, `image-file:${digest}`).content_json).base64, "base64")));
      state.pilot = pilot.directory;
      state.projectId = project.id;
      state.bytes = bytes;
      writeFileSync(statePath, JSON.stringify(state));
      console.log(JSON.stringify({ bytes, assets: 1200, records: 4800, rssKiB: process.resourceUsage().maxRSS }));
    } finally { db.close(); }
    return;
  }
  const { V3RecoveryService } = await import("../apps/server/dist/services/recovery/v3-service.js");
  const before = step === "status-before" ? await loadPriorStatus() : undefined;
  const restorePilot = step === "restore" ? ArtworkStoragePilot.createQualification(state.restore) : undefined;
  const database = (restorePilot ?? ArtworkStoragePilot.reopen(state.pilot)).open();
  const lag = monitorEventLoopDelay({ resolution: 10 });
  const utilization = performance.eventLoopUtilization();
  lag.enable();
  try {
    const service = new (before?.service ?? V3RecoveryService)(database);
    const details = {};
    if (step === "backup") {
      const backup = await service.createBackup(state.projectId);
      state.archive = join(artworkBinaryStore(database).recoveryRoot(), "recovery-v3", backup.record.backupId, "backup.zip");
      state.receipt = backup.record;
      writeFileSync(statePath, JSON.stringify(state));
      Object.assign(details, { archiveBytes: backup.record.bytes, fingerprint: backup.record.fingerprint });
    } else if (step === "status" || step === "status-before") {
      const second = ArtworkStoragePilot.reopen(state.pilot).open();
      try {
        const measure = async () => {
          const from = performance.now();
          const status = await service.status(state.projectId);
          return { ms: Number((performance.now() - from).toFixed(1)), freshness: status.freshness };
        };
        const cold = await measure(), warm = [await measure(), await measure(), await measure()];
        assert.equal(cold.freshness, "current");
        const update = second.prepare("UPDATE projects SET name=? WHERE id=?");
        const name = new ProjectRepository(second).get(state.projectId).name;
        update.run("Disposable concurrent edit", state.projectId);
        const writer = spawn(process.execPath, [fileURLToPath(import.meta.url), "--measure-writer", statePath],
          { stdio: ["pipe", "pipe", "inherit"] });
        const lines = createInterface({ input: writer.stdout });
        let duringWrite, writerMilliseconds;
        try {
          const exited = once(writer, "exit");
          const ready = await Promise.race([once(lines, "line"), exited]);
          assert.equal(ready[0], "ready");
          const reply = Promise.race([once(lines, "line"), exited]);
          let requestedAt;
          const send = () => {
            requestedAt = Date.now();
            writer.stdin.write(JSON.stringify({ name, delay: 20 }) + "\n");
          };
          if (before) {
            const exec = database.exec;
            database.exec = function (sql) {
              const result = exec.call(this, sql);
              if (sql === "BEGIN IMMEDIATE" && requestedAt === undefined) send();
              return result;
            };
          } else send();
          try { duringWrite = await measure(); }
          finally { if (before) delete database.exec; }
          assert.notEqual(requestedAt, undefined);
          const result = await reply;
          writer.stdin.end();
          const { waitedForWriteMs, writeStartedAt } = JSON.parse(result[0]);
          writerMilliseconds = { waitedForWriteMs, beganAfterSignalMs: writeStartedAt - requestedAt,
            signaledAfterWriterLockAcquired: Boolean(before) };
          await exited;
        } finally {
          lines.close();
          if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGTERM");
        }
        const reverted = await measure();
        assert.equal(reverted.freshness, "current");
        Object.assign(details, { cold, warm, duringWrite, reverted, writerMilliseconds });
      } finally { second.close(); }
    } else if (step === "restore") {
      const restored = await service.upload(createReadStream(state.archive, { highWaterMark: 64 * 1024 }), {
        truncated: () => false, restore: { archiveSha256: state.receipt.archiveSha256, operationId: randomUUID(), projectId: state.projectId },
      });
      assert.equal(restored.fingerprint, state.receipt.fingerprint);
      if (!state.browser) rmSync(state.archive);
      Object.assign(details, { fingerprint: restored.fingerprint, history: historyCounts(database, restored.projectId) });
    } else {
      const copied = await service.duplicate(state.projectId, "Independent qualification copy");
      assert.notEqual(copied.id, state.projectId);
      assert.equal(artworkBinaryStore(database).usage(copied.id).total, state.bytes);
      const wrongRole = database.prepare(`SELECT s.version_id FROM artwork_binary_edges s
        JOIN artwork_versions sv ON sv.id=s.version_id
        LEFT JOIN artwork_versions cv ON cv.project_id=? AND cv.asset_id=sv.asset_id AND cv.version=sv.version
        LEFT JOIN artwork_binary_edges c ON c.version_id=cv.id AND c.role=s.role
        WHERE s.project_id=? AND (c.digest IS NOT s.digest OR s.version_id=cv.id) LIMIT 1`).get(copied.id, state.projectId);
      assert.equal(wrongRole, undefined);
      assert.deepEqual(historyCounts(database, copied.id), historyCounts(database, state.projectId));
      Object.assign(details, { copiedBytes: state.bytes, history: historyCounts(database, copied.id) });
    }
    await setTimeout(20);
    console.log(JSON.stringify({ seconds: Math.round(performance.now() - phaseStart) / 1000, rssKiB: process.resourceUsage().maxRSS,
      memoryBytes: process.memoryUsage(), eventLoop: { maxMs: lag.max / 1e6, p95Ms: lag.percentile(95) / 1e6,
        utilization: performance.eventLoopUtilization(utilization).utilization }, ...details }));
  } finally {
    database.close();
    if (before) rmSync(before.path, { force: true });
    if (restorePilot && state.browser) rmSync(restorePilot.directory, { recursive: true, force: true });
  }
}

async function seedMixedImages(db, projectId, parent, store) {
  const require = createRequire(new URL("../apps/server/package.json", import.meta.url));
  const sharp = require("sharp");
  const { prepareImageAsset } = await import("../apps/server/dist/services/image-asset-preparation.js");
  const { transaction } = await import("../packages/persistence/dist/index.js");
  const stage = mkdtempSync(join(parent, "original-seed-"));
  const assets = 1200, records = assets * 4, targetBytes = 952_000_000;
  const formats = { png: 0, jpeg: 0, webp: 0 };
  const roleBytes = { display: 0, thumbnail: 0, original: 0 };
  const startedAt = "2026-01-01T00:00:00.000Z";
  const objects = new Map(), edges = [];
  let bytes = 0, scale = 1;
  const insert = db.prepare(`INSERT INTO artifact_versions
    (id,project_id,artifact_id,artifact_type,version,schema_version,content_json,stale,created_at) VALUES (?,?,?,?,?,1,?,0,?)`);
  try {
    for (let index = 0; index < assets; index++) {
      if (index >= 30 && index % 30 === 0) {
        const perImage = (targetBytes - bytes) / (assets - index);
        scale = Math.max(0.8, Math.min(1.25, scale * (perImage / (bytes / index)) ** 0.2));
      }
      const width = Math.round((345 + index % 72) * scale), height = Math.round((312 + index % 68) * scale);
      const rgba = Buffer.allocUnsafe(width * height * 3);
      let entropy = 7211 + index;
      for (let i = 0; i < rgba.length; i++) {
        entropy ^= entropy << 13; entropy ^= entropy >>> 17; entropy ^= entropy << 5;
        rgba[i] = entropy & 255;
      }
      const format = ["png", "jpeg", "webp"][index % 3];
      formats[format]++;
      const pipeline = sharp(rgba, { raw: { width, height, channels: 3 } })
        .withExifMerge({ IFD0: { ImageDescription: `DISPOSABLE-SOURCE-${index}` } });
      const original = await pipeline[format]().toBuffer();
      const prepared = await prepareImageAsset(original, `disposable-${index}.${format}`, "user-upload", `image/${format}`);
      assert.notEqual(prepared.provenance.sourceSha256, prepared.image.sha256);
      const register = (role, digest, material) => {
        roleBytes[role] += material.length;
        if (!objects.has(digest)) {
          objects.set(digest, { digest, bytes: material.length });
          bytes += material.length;
          writeFileSync(join(stage, digest), material, { flag: "wx", mode: 0o600 });
        }
      };
      register("original", prepared.provenance.sourceSha256, original);
      for (const [role, file] of [["display", prepared.image], ["thumbnail", prepared.thumbnail]]) {
        register(role, file.sha256, Buffer.from(file.base64, "base64"));
      }
      transaction(db, () => {
        for (const file of [prepared.image, prepared.thumbnail]) {
          insert.run(randomUUID(), projectId, `image-file:${file.sha256}`, "image-file", 1, JSON.stringify(file), startedAt);
        }
        const assetId = randomUUID();
        let previous = null;
        for (let version = 1; version <= 4; version++) {
          const id = randomUUID(), approved = version % 2 === 0;
          const content = { schemaId: "cyoa.image-asset", schemaVersion: 1, assetId, status: approved ? "approved" : "candidate",
            baseVersionId: previous, reviewedCandidateVersionId: approved ? previous : null,
            fileSha256: prepared.image.sha256, thumbnailSha256: prepared.thumbnail.sha256,
            metadata: { title: `Disposable illustration ${index}`, description: "Synthetic raster", altText: "Noise sample", tags: [], credit: "", license: "CC0" },
            provenance: prepared.provenance };
          insert.run(id, projectId, `image-asset:${assetId}`, "image-asset", version, JSON.stringify(content), startedAt);
          edges.push({ versionId: id, role: "display", digest: prepared.image.sha256 },
            { versionId: id, role: "thumbnail", digest: prepared.thumbnail.sha256 },
            { versionId: id, role: "original", digest: prepared.provenance.sourceSha256 });
          previous = id;
        }
      });
    }
    transaction(db, () => store.installArchiveInTransaction(projectId, randomUUID(), objects.values(), edges,
      ({ digest }) => readFileSync(join(stage, digest))));
    return { bytes, assets, records, formats, roleBytes, distinctOriginals: assets };
  } finally { rmSync(stage, { force: true, recursive: true }); }
}

function historyCounts(db, projectId) {
  const count = (sql) => db.prepare(sql).get(projectId).count;
  return {
    drafts: count("SELECT COUNT(*) count FROM passage_draft_versions WHERE project_id=?"),
    messages: count("SELECT COUNT(*) count FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.project_id=?"),
    nativeBuilds: count("SELECT COUNT(*) count FROM artifact_versions WHERE project_id=? AND artifact_type='native-build'"),
    artworkHistory: count("SELECT COUNT(*) count FROM artwork_versions WHERE project_id=?"),
  };
}

async function loadPriorStatus() {
  const ref = process.env.CYOA_RECOVERY_PRIOR_HEAD;
  assert(/^[0-9a-f]{40}$/.test(ref), "The prior checkout must be an exact Git commit.");
  const ts = await import("typescript");
  const source = execFileSync("git", ["show", `${ref}:apps/server/src/services/recovery/v3-service.ts`], { encoding: "utf8" });
  const path = fileURLToPath(new URL(`../apps/server/dist/services/recovery/.qualification-before-${process.pid}.mjs`, import.meta.url));
  writeFileSync(path, ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText,
    { flag: "wx", mode: 0o600 });
  try { return { service: (await import(pathToFileURL(path))).V3RecoveryService, path }; }
  catch (error) { rmSync(path, { force: true }); throw error; }
}

async function runWriter(statePath) {
  const { ArtworkStoragePilot } = await import("../packages/persistence/dist/index.js");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const database = ArtworkStoragePilot.reopen(state.pilot).open();
  try {
    database.exec("PRAGMA busy_timeout=12000");
    const update = database.prepare("UPDATE projects SET name=? WHERE id=?");
    const lines = createInterface({ input: process.stdin });
    const pending = once(lines, "line");
    console.log("ready");
    const [command] = await pending;
    lines.close();
    process.stdin.destroy();
    const { name, delay } = JSON.parse(command);
    await setTimeout(delay);
    const writeStartedAt = Date.now(), started = performance.now();
    update.run(name, state.projectId);
    console.log(JSON.stringify({ writeStartedAt, waitedForWriteMs: Number((performance.now() - started).toFixed(1)) }));
  } finally { database.close(); }
}
