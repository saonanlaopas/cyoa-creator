import { createHash } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { ArtifactRepository, artworkReadSnapshot, type ArtworkStoragePilot, type StoryDatabase } from "@story-to-cyoa/persistence";
import { DEFERRED_PUBLICATION_LIMITS } from "@story-to-cyoa/runtime/deferred-publication";
import { archiveChunkBytes, writeAt } from "../services/recovery/zip64.js";
import { deferredPublicationPlayerKit } from "../services/deferred-publication-player.js";
import { verifyDeferredPackage, writeDeferredPackage } from "../services/deferred-publication-package.js";
import type { NativeCompilationService } from "../services/native-compilation-service.js";
import { assertRecoveryPilotRequest, connectionSignal } from "./recovery.js";

const query = z.object({ inputArtifactVersionId: z.string().min(1).max(200).optional() }).strict();
const projectId = z.string().min(1).max(200);
const archiveLimit = DEFERRED_PUBLICATION_LIMITS.archiveBytes;

async function verifySpool(file: FileHandle, signal: AbortSignal) {
  const before = await file.stat({ bigint: true });
  const verified = await verifyDeferredPackage(file, signal);
  const hash = createHash("sha256");
  for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: archiveChunkBytes, start: 0, signal })) hash.update(chunk);
  const after = await file.stat({ bigint: true });
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
    throw new Error("deferred_pilot_spool_changed");
  signal.throwIfAborted();
  return { verified, archiveSha256: hash.digest("hex"), bytes: Number(after.size) };
}

export function registerDeferredPublicationPilot(app: FastifyInstance, pilot: ArtworkStoragePilot, database: StoryDatabase,
  compiler: NativeCompilationService) {
  const artifacts = new ArtifactRepository(database);
  let active = false;
  let idle: Promise<void> | undefined;

  async function reserve() {
    if (active) throw new Error("deferred_pilot_busy");
    active = true;
    let released!: () => void;
    idle = new Promise(resolve => { released = resolve; });
    const directory = await mkdtemp(join(pilot.directory, "deferred-publication-")).catch(error => {
      active = false;
      released();
      throw error;
    });
    return {
      path: join(directory, "publication.zip"),
      release: async () => {
        try { await rm(directory, { recursive: true, force: true }); }
        finally { active = false; released(); }
      },
    };
  }

  app.addHook("onClose", async () => { await idle; });
  app.get("/api/pilot/deferred-publications/player-v1", async (request, reply) => {
    try {
      assertRecoveryPilotRequest(request);
      return reply.type("application/zip").header("cache-control", "no-store")
        .header("content-disposition", 'attachment; filename="cyoa-deferred-player-v1.zip"')
        .header("x-content-type-options", "nosniff").send(Buffer.from(await deferredPublicationPlayerKit()));
    } catch (error) { return sendError(reply, error); }
  });

  app.post<{ Params: { projectId: string } }>("/api/pilot/deferred-publications/:projectId/export", async (request, reply) => {
    try {
      assertRecoveryPilotRequest(request);
      const id = projectId.parse(request.params.projectId);
      const { inputArtifactVersionId } = query.parse(request.query);
      const signal = connectionSignal(reply);
      const spool = await reserve();
      let streamOwnsSpool = false;
      let file: FileHandle | undefined;
      try {
        const compiled = artworkReadSnapshot(database, () => compiler.compileDeferred(id, inputArtifactVersionId));
        const written = await writeDeferredPackage(spool.path, artifacts, compiled, signal);
        file = await open(spool.path, "r");
        const { verified, archiveSha256, bytes } = await verifySpool(file, signal);
        if (bytes !== written.bytes || verified.manifest.identities.release !== written.manifest.identities.release)
          throw new Error("deferred_pilot_readback_mismatch");
        const stream = file.createReadStream({ highWaterMark: archiveChunkBytes, start: 0, signal });
        stream.once("close", () => { void spool.release().catch(error => request.log.error({ error }, "Deferred publication spool cleanup failed")); });
        streamOwnsSpool = true;
        return reply.type("application/zip").header("content-length", written.bytes)
          .header("content-disposition", 'attachment; filename="cyoa-deferred-publication-v1.zip"')
          .header("x-cyoa-artifact-fingerprint", verified.manifest.identities.release)
          .header("x-cyoa-archive-sha256", archiveSha256)
          .header("cache-control", "no-store").header("x-content-type-options", "nosniff").send(stream);
      } finally {
        if (!streamOwnsSpool) {
          try { await file?.close(); } finally { await spool.release(); }
        }
      }
    } catch (error) { return sendError(reply, error); }
  });

  app.post("/api/pilot/deferred-publications/verify", async (request, reply) => {
    try {
      assertRecoveryPilotRequest(request);
      const signal = connectionSignal(reply);
      const spool = await reserve();
      try {
        const file = await open(spool.path, "wx", 0o600);
        try {
          let receivedFile = false;
          for await (const upload of request.parts({ limits: { fileSize: archiveLimit, files: 1, fields: 0, parts: 2 } })) {
            if (receivedFile || upload.type !== "file" || upload.fieldname !== "file") throw new Error("deferred_pilot_upload_required");
            let position = 0;
            for await (const chunk of upload.file) {
              signal.throwIfAborted();
              if (position + chunk.length > archiveLimit) throw new Error("deferred_pilot_upload_too_large");
              await writeAt(file, chunk, position);
              position += chunk.length;
            }
            if (upload.file.truncated) throw new Error("deferred_pilot_upload_too_large");
            receivedFile = true;
          }
          if (!receivedFile) throw new Error("deferred_pilot_upload_required");
        } finally { await file.close(); }
        const readback = await open(spool.path, "r");
        try {
          const { verified: { manifest, counts }, archiveSha256, bytes } = await verifySpool(readback, signal);
          return { verified: true, manifest, counts, archiveSha256, bytes };
        } finally { await readback.close(); }
      } finally { await spool.release(); }
    } catch (error) { return sendError(reply, error); }
  });
}

function sendError(reply: FastifyReply, error: unknown) {
  if (reply.raw.destroyed) return;
  const issue = error as { code?: string; errcode?: number; message?: string };
  if (issue.code === "recovery_v3_access_denied")
    return reply.code(403).send({ code: "deferred_pilot_access_denied", error: "The deferred publication pilot requires same-origin loopback access." });
  if (issue.message === "deferred_pilot_busy")
    return reply.code(503).header("retry-after", "1").send({ code: "deferred_pilot_busy", error: "A deferred publication operation is still active." });
  if (issue.message === "deferred_pilot_upload_too_large" || issue.code === "FST_REQ_FILE_TOO_LARGE")
    return reply.code(413).send({ code: "deferred_pilot_upload_too_large", error: "The deferred package exceeds the pilot byte limit." });
  if (issue.code === "ENOSPC" || issue.code === "EDQUOT" || issue.errcode === 13)
    return reply.code(507).send({ code: "deferred_pilot_storage_full", error: "Disposable publication storage is full." });
  const code = issue.code && /^[a-z0-9_]+$/.test(issue.code) ? issue.code : "deferred_pilot_failed";
  return reply.code(code === "project_not_found" || code === "native_input_not_found" ? 404 : 400).send({
    code, error: "Deferred publication could not validate the exact input or package.",
  });
}
