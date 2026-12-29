// Run after pnpm build. Both arguments are existing, disposable storage parents.
// Each phase runs in a fresh, heap-limited process and the parent samples filesystem allocations.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, first, second] = process.argv.slice(2);
if (mode === "--phase") {
  await runPhase(first, second);
} else {
  if (!mode || !first) throw new Error("Specify source and restore disposable storage parents.");
  const source = mkdtempSync(join(resolve(mode), "qualification-source-"));
  const restore = mkdtempSync(join(resolve(first), "qualification-restore-"));
  const state = join(source, "qualification.json");
  writeFileSync(state, JSON.stringify({ source, restore }), { mode: 0o600 });
  try {
    for (const step of ["seed", "backup", "restore", "duplicate"]) {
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
  return readdirSync(path, { recursive: true, withFileTypes: true }).reduce((sum, entry) => {
    try { return sum + statSync(join(entry.parentPath, entry.name)).blocks * 512; } catch (error) {
      if (error.code === "ENOENT") return sum;
      throw error;
    }
  }, 0);
}

async function runPhase(step, statePath) {
  const { ArtworkStoragePilot, artworkBinaryStore, encodeAssetPng, ProjectRepository, transaction } =
    await import("../packages/persistence/dist/index.js");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const phaseStart = performance.now();
  if (step === "seed") {
    const pilot = ArtworkStoragePilot.createQualification(state.source);
    const db = pilot.open();
    const policy = artworkBinaryStore(db).recoveryStoragePolicy();
    const project = new ProjectRepository(db).create("Disposable near-tier recovery qualification", randomUUID(), "long-form");
    try {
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
  const database = step === "restore" ? ArtworkStoragePilot.createQualification(state.restore).open() : ArtworkStoragePilot.reopen(state.pilot).open();
  try {
    const service = new V3RecoveryService(database);
    const details = {};
    if (step === "backup") {
      const backup = await service.createBackup(state.projectId);
      state.archive = join(artworkBinaryStore(database).recoveryRoot(), "recovery-v3", backup.record.backupId, "backup.zip");
      state.receipt = backup.record;
      writeFileSync(statePath, JSON.stringify(state));
      Object.assign(details, { archiveBytes: backup.record.bytes, fingerprint: backup.record.fingerprint });
    } else if (step === "restore") {
      const restored = await service.upload(createReadStream(state.archive, { highWaterMark: 64 * 1024 }), {
        truncated: () => false, restore: { archiveSha256: state.receipt.archiveSha256, operationId: randomUUID(), projectId: state.projectId },
      });
      assert.equal(restored.fingerprint, state.receipt.fingerprint);
      rmSync(state.archive);
      Object.assign(details, { fingerprint: restored.fingerprint });
    } else {
      const copied = await service.duplicate(state.projectId, "Independent qualification copy");
      assert.notEqual(copied.id, state.projectId);
      assert.equal(artworkBinaryStore(database).usage(copied.id).total, state.bytes);
      Object.assign(details, { copiedBytes: state.bytes });
    }
    console.log(JSON.stringify({ seconds: Math.round(performance.now() - phaseStart) / 1000, rssKiB: process.resourceUsage().maxRSS, ...details }));
  } finally { database.close(); }
}
