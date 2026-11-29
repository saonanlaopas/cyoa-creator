import assert from "node:assert/strict";
import { createCipheriv, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ArtworkImportCapacity } from "@story-to-cyoa/domain";
import { imageSha256 } from "@story-to-cyoa/persistence";
import { unzipSync } from "fflate";
import { buildApp } from "../src/app.js";
import { parseBackup, PROJECT_BACKUP_LIMITS } from "../src/services/recovery-service.js";
import { PORTABLE_PROJECT_LIMITS } from "../src/services/publication-export-service.js";
import { completeConnectedTextGame } from "../../../e2e/helpers/connected-text-game.js";
import { imageMetadata } from "../../../e2e/helpers/image-assets.js";

// High-entropy RGB makes normalized PNG and the backup exercise realistic byte pressure.
function image(width: number, height: number, seed: number) {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(seed);
  const pixels = createCipheriv("aes-128-ctr", Buffer.alloc(16), iv).update(Buffer.alloc(width * height * 3));
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
}

function fileUpload(name: string, mime: string, bytes: Buffer) {
  const boundary = randomUUID();
  return { headers: { host: "localhost", "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`),
      bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}

export async function verifyRetainedArtwork(recover: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "cyoa-retained-artwork-"));
  const databasePath = join(directory, "source.sqlite"), projectId = randomUUID(), token = randomUUID(), passageId = "passage-shared-opening";
  const source = buildApp({ databasePath, assetStagingDirectory: directory, connectedEditing: { token, projectIds: [projectId], allowProjectCreation: true } });

  const mcp = async (app: typeof source, name: string, args: Record<string, unknown>) => {
    const response = await app.inject({ method: "POST", url: "/mcp", headers: { host: "localhost", authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } } });
    assert.equal(response.statusCode, 200, response.body);
    const reply = response.json();
    if (reply.error || reply.result.isError) throw new Error(JSON.stringify(reply.error ?? reply.result.content));
    return reply.result.structuredContent;
  };
  const readAsset = (app: typeof source, { assetId, versionId }: { assetId: string; versionId: string }) => mcp(app, "read_asset", { projectId, assetId, versionId });

  async function authorFixture() {
    const call = (name: string, args: Record<string, unknown>) => mcp(source, name, args);
    await call("create_project", { projectId, operationId: randomUUID(), approved: true, name: "Retained artwork recovery fixture" });
    await completeConnectedTextGame(call, projectId);
    let seed = 0;
    const stage = (filename: string, bytes: Buffer) => {
      writeFileSync(join(directory, filename), bytes);
      return { projectId, filename, sourceSha256: imageSha256(bytes) };
    };
    const inspect = (staged: ReturnType<typeof stage>): Promise<ArtworkImportCapacity> => call("inspect_staged_asset_capacity", staged);
    const candidate = (staged: ReturnType<typeof stage>, extra = {}) => ({ ...staged, operationId: randomUUID(), approved: true, metadata: { ...imageMetadata, ...extra } });
    const approve = async (draft: { assetId: string; versionId: string }) => {
      const exact = { projectId, assetId: draft.assetId, versionId: draft.versionId };
      const review = await call("review_asset", exact);
      assert.equal(review.selected.content.status, "candidate");
      return call("approve_asset", { ...exact, fingerprint: review.fingerprint, operationId: randomUUID(), approved: true });
    };
    const list = () => call("list_assets", { projectId, approvedOnly: true });
    const snapshot = () => {
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try { return db.prepare("SELECT (SELECT COUNT(*) FROM artifact_versions) artifacts,(SELECT COUNT(*) FROM messages) messages").get(); }
      finally { db.close(); }
    };
    let pinned!: { assetId: string; versionId: string };
    for (let i = 0; i < 15; i++) {
      const staged = stage("baseline.png", await image(960, 900, ++seed));
      const approved = await approve(await call("import_staged_asset", candidate(staged)));
      if (!i) pinned = { assetId: approved.assetId, versionId: approved.versionId };
    }
    const original = (await call("read_scene", { projectId, passageId })).scene;
    const scene = { ...original, layout: "illustrated", background: pinned };
    const sceneReview = await call("review_scene", { projectId, scene });
    const appliedScene = await call("apply_scene", { projectId, scene, fingerprint: sceneReview.fingerprint, operationId: randomUUID(), approved: true });
    assert(appliedScene.versionId);
    const baseline = await list();
    assert.equal(baseline.total, 15);
    assert(baseline.capacity.retainedBytes > 46_000_000);
    assert(baseline.capacity.retainedBytes < 48_000_000);
    const portraitBytes = await image(720, 830, ++seed), portrait = stage("portrait.png", portraitBytes);
    const before = snapshot();
    const cost = await inspect(portrait);
    const previousShortfall = cost.retainedBytes + cost.additionalBytes - 48_000_000;
    assert(previousShortfall > 0);
    assert.equal(cost.limitBytes, 80_000_000);
    assert.equal(cost.shortfallBytes, 0);
    assert.equal(cost.additionalBytes, cost.imageBytes + cost.thumbnailBytes);
    const assetPath = `/api/long-form/projects/${projectId}/assets`;
    const browserQuote = await source.inject({ method: "POST", url: assetPath + "/import-capacity", ...fileUpload("portrait.png", "image/png", portraitBytes) });
    assert.equal(browserQuote.statusCode, 200, browserQuote.body);
    assert.deepEqual(browserQuote.json(), cost);
    assert.deepEqual(snapshot(), before);
    const portraitInput = candidate(portrait, { title: "Neutral portrait", designation: { role: "portrait" } });
    const portraitCandidate = await call("import_staged_asset", portraitInput);
    assert.equal(portraitCandidate.status, "candidate");
    assert.equal((await list()).total, 15);
    const portraitApproved = await approve(portraitCandidate);
    assert.equal((await list()).capacity.retainedBytes, cost.retainedBytes + cost.additionalBytes);
    assert.equal((await list()).total, 16);

    const older = (await readAsset(source, pinned)).selected;
    const latest = (await readAsset(source, portraitApproved)).selected;
    const replacement = stage("replacement.png", await image(1200, 1400, ++seed));
    const replacementApproved = await approve(await call("import_staged_asset", {
      ...candidate(replacement), assetId: pinned.assetId, expectedVersionId: pinned.versionId,
    }));
    assert.notEqual(replacementApproved.versionId, pinned.versionId);
    while ((await list()).capacity.remainingBytes > 6_000_000) {
      const staged = stage("padding.png", await image(1200, 1400, ++seed));
      await call("import_staged_asset", candidate(staged));
    }
    // Bracket the edge with one row's difference in normalized artwork.
    let low = 1, high = 3500;
    const edgeSeed = ++seed;
    const edge = async (height: number) => {
      const staged = stage("boundary.png", await image(512, height, edgeSeed));
      return { staged, quote: await inspect(staged) };
    };
    assert.equal((await edge(low)).quote.shortfallBytes, 0);
    assert((await edge(high)).quote.shortfallBytes > 0);
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if ((await edge(middle)).quote.shortfallBytes) high = middle;
      else low = middle;
    }
    const over = await edge(high), beforeOver = snapshot();
    assert(over.quote.shortfallBytes > 0);
    assert(over.quote.shortfallBytes < 5_000);
    const diagnostic = `limit 80000000 bytes; ${over.quote.retainedBytes} retained, ${over.quote.remainingBytes} remaining, ${over.quote.additionalBytes} additional bytes needed (short by ${over.quote.shortfallBytes} bytes)`;
    await assert.rejects(call("import_staged_asset", candidate(over.staged)), error => error instanceof Error && error.message.includes(diagnostic));
    assert.deepEqual(snapshot(), beforeOver);
    assert.equal((await list()).capacity.retainedBytes, over.quote.retainedBytes);
    const fit = await edge(low);
    await call("import_staged_asset", candidate(fit.staged));
    const nearCap = (await list()).capacity;
    assert(nearCap.remainingBytes < 5_000);
    assert.equal(nearCap.retainedBytes, fit.quote.retainedBytes + fit.quote.additionalBytes);
    console.info("PF-022A capacity evidence", { previousShortfall, cost, nearCap, rejectedShortfall: over.quote.shortfallBytes });
    return { pinned, older, latest, appliedScene, portraitApproved, portraitCandidate, portraitInput, replacementApproved, nearCap };
  }

  try {
    const authored = await authorFixture();
    if (!recover) return;
    const backupStart = performance.now();
    const backup = await source.inject({ method: "POST", url: `/api/projects/${projectId}/recovery/backups` });
    assert.equal(backup.statusCode, 200, backup.statusCode === 200 ? "" : backup.body);
    assert.equal(backup.headers["x-cyoa-backup-verification"], "verified");
    assert(backup.rawPayload.byteLength < PROJECT_BACKUP_LIMITS.archiveBytes);
    const { record, portableBytes } = parseBackup(backup.rawPayload);
    const portablePayloadBytes = unzipSync(portableBytes)["project.json"]!.byteLength;
    assert(portableBytes.byteLength < PORTABLE_PROJECT_LIMITS.archiveBytes);
    assert(portablePayloadBytes < PORTABLE_PROJECT_LIMITS.uncompressedBytes);
    console.info("PF-022A backup evidence", { backupBytes: backup.rawPayload.byteLength, portableArchiveBytes: portableBytes.byteLength, portablePayloadBytes,
      seconds: Math.round((performance.now() - backupStart) / 1000) });

    const { pinned, older, latest, appliedScene, portraitApproved, portraitCandidate, portraitInput, replacementApproved, nearCap } = authored;
    const target = buildApp({ databasePath: join(directory, "restored.sqlite"), connectedEditing: { token, projectIds: [projectId] } });
    const restoreStart = performance.now();
    try {
      const response = await target.inject({ method: "POST", url: "/api/recovery/backups/restore",
        ...fileUpload("artwork.cyoa-backup.zip", "application/zip", backup.rawPayload) });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(response.json().projectId, projectId);
      assert.equal(response.json().backupId, record.backupId);
      const restoredList = await mcp(target, "list_assets", { projectId, approvedOnly: true });
      assert.equal(restoredList.total, 16);
      assert.deepEqual(restoredList.capacity, nearCap);
      const restoredScene = await mcp(target, "read_scene", { projectId, passageId });
      assert.equal(restoredScene.currentVersionId, appliedScene.versionId);
      assert.deepEqual(restoredScene.scene.background, pinned);
      const restoredHead = await mcp(target, "read_asset", { projectId, assetId: pinned.assetId });
      assert.equal(restoredHead.approved.id, replacementApproved.versionId);
      for (const [ref, expected] of [[pinned, older], [portraitApproved, latest]] as const) {
        const actual = (await readAsset(target, ref)).selected;
        assert.deepEqual(actual, expected);
        for (const file of [actual.image, actual.thumbnail]) {
          const data = await target.inject({ method: "GET", url: file.url, headers: { host: "localhost" } });
          assert.equal(data.statusCode, 200);
          assert.equal(imageSha256(data.rawPayload), file.sha256);
        }
      }
      const replay = await mcp(target, "import_staged_asset", portraitInput);
      assert.deepEqual(replay, portraitCandidate);
      console.info("PF-022A restore verified: exact pinned artwork, approved portrait and import receipt",
        { seconds: Math.round((performance.now() - restoreStart) / 1000) });
    } finally { await target.close(); }
  } finally {
    await source.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  await verifyRetainedArtwork(true);
}
