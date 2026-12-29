import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RecoveryOperationError, PROJECT_BACKUP_LIMITS, type RecoveryService } from "../services/recovery-service.js";

import type { V3RecoveryWorkers } from "../services/recovery/v3-workers.js";
import { V3OperationError, type V3RecoveryService } from "../services/recovery/v3-service.js";

interface ProjectParams { projectId: string }

export function registerRecoveryRoutes(
  app: FastifyInstance,
  service: RecoveryService,
  maximumUploadBytes = PROJECT_BACKUP_LIMITS.archiveBytes,
  v3?: V3RecoveryService,
  workers?: V3RecoveryWorkers,
): void {
  const uploadLimit = resolveBackupUploadLimit(maximumUploadBytes);

  app.get<{ Params: ProjectParams }>("/api/projects/:projectId/recovery", async (request, reply) => {
    try {
      if (v3?.active(request.params.projectId)) { assertRecoveryPilotRequest(request); return await v3.status(request.params.projectId, connectionSignal(reply)); }
      return service.status(request.params.projectId);
    }
    catch (error) { return sendRecoveryError(reply, error); }
  });

  app.post<{ Params: ProjectParams; Querystring: { mode?: string } }>("/api/projects/:projectId/recovery/backups", async (request, reply) => {
    try {
      const mode = recoveryExportMode(request.query);
      if (v3?.active(request.params.projectId)) {
        assertRecoveryPilotRequest(request);
        return await (workers ?? v3).createBackup(request.params.projectId, connectionSignal(reply), mode);
      }
      if (mode === "privacy-redacted") {
        throw new V3OperationError("recovery_v3_redaction_unavailable", "Privacy-redacted backup is unavailable for this project.");
      }
      const result = await service.createVerifiedBackup(request.params.projectId);
      return reply
        .header("content-type", "application/zip")
        .header("content-disposition", `attachment; filename="${result.filename}"`)
        .header("x-cyoa-backup-id", result.record.backupId)
        .header("x-cyoa-artifact-fingerprint", result.record.portableProjectFingerprint)
        .header("x-cyoa-backup-verification", "verified")
        .header("x-content-type-options", "nosniff")
        .send(Buffer.from(result.bytes));
    } catch (error) { return sendRecoveryError(reply, error); }
  });

  app.post<{ Params: ProjectParams; Body: { action?: "dismiss-current" | "snooze" | "reset"; days?: number } }>(
    "/api/projects/:projectId/recovery/reminder",
    async (request, reply) => {
      try {
        if (!request.body?.action) throw new RecoveryOperationError("reminder_action_required", "A reminder action is required.");
        if (v3?.active(request.params.projectId)) {
          assertRecoveryPilotRequest(request);
          return await v3.reminder(request.params.projectId, request.body.action, request.body.days);
        }
        return service.updateReminder(request.params.projectId, { action: request.body.action, days: request.body.days });
      } catch (error) { return sendRecoveryError(reply, error); }
    },
  );

  app.get<{ Params: ProjectParams }>("/api/projects/:projectId/recovery/deletion-preview", async (request, reply) => {
    try {
      if (v3?.active(request.params.projectId)) { assertRecoveryPilotRequest(request); return await v3.status(request.params.projectId, connectionSignal(reply)); }
      return service.deletionPreview(request.params.projectId);
    }
    catch (error) { return sendRecoveryError(reply, error); }
  });

  app.post<{ Params: ProjectParams; Body: { projectId?: string; projectFingerprint?: string } }>(
    "/api/projects/:projectId/recovery/permanent-delete",
    async (request, reply) => {
      try {
        if (v3?.active(request.params.projectId)) {
          assertRecoveryPilotRequest(request);
          const status = await v3.status(request.params.projectId, connectionSignal(reply));
          if (request.body?.projectId !== request.params.projectId || request.body.projectFingerprint !== status.currentProjectFingerprint) {
            throw new V3OperationError("delete_confirmation_stale", "The disposable project changed. Refresh its deletion preview.");
          }
          throw new V3OperationError("recovery_v3_deletion_gated", "Permanent deletion of the binary workspace remains gated.");
        }
        service.deleteProject(request.params.projectId, {
          projectId: request.body?.projectId ?? "",
          projectFingerprint: request.body?.projectFingerprint ?? "",
        });
        return reply.code(204).send();
      } catch (error) { return sendRecoveryError(reply, error); }
    },
  );

  app.post("/api/recovery/backups/preview", async (request, reply) => {
    try { return await service.previewBackup(await upload(request, uploadLimit)); }
    catch (error) { return sendRecoveryError(reply, error); }
  });

  app.post("/api/recovery/backups/restore", async (request, reply) => {
    try { return reply.code(201).send(await service.restoreBackup(await upload(request, uploadLimit))); }
    catch (error) { return sendRecoveryError(reply, error); }
  });

  app.post("/api/recovery/backups/recovery-preview", async (request, reply) => {
    try { return await service.previewNativeHistoryRecovery(await upload(request, uploadLimit)); }
    catch (error) { return sendRecoveryError(reply, error); }
  });

  app.post("/api/recovery/backups/recovery-restore", async (request, reply) => {
    try {
      return reply.code(201).send(await service.restoreNativeHistoryRecovery(await upload(request, uploadLimit), {
        approved: request.headers["x-cyoa-recovery-approved"] === "true",
        confirmationFingerprint: String(request.headers["x-cyoa-recovery-confirmation"] ?? ""),
        quarantineListFingerprint: String(request.headers["x-cyoa-recovery-quarantine-list"] ?? ""),
      }));
    } catch (error) { return sendRecoveryError(reply, error); }
  });

  if (v3) {
    app.get<{ Params: ProjectParams & { id: string }; Querystring: { mode?: string } }>("/api/projects/:projectId/recovery/backups/:id/download", async (request, reply) => {
      try {
        assertRecoveryPilotRequest(request);
        const { stream, record } = await v3.attachment(request.params.projectId, request.params.id, connectionSignal(reply), recoveryExportMode(request.query));
        return reply.header("content-type", "application/zip")
          .header("content-length", record.bytes)
          .header("content-disposition", `attachment; filename="${record.projectId}.cyoa-backup.zip"`)
          .header("cache-control", "private, no-store")
          .header("x-content-type-options", "nosniff").send(stream);
      } catch (error) { return sendRecoveryError(reply, error); }
    });
    for (const mode of ["preview", "restore"] as const) {
      app.post(`/api/recovery/streaming-backups/${mode}`, async (request, reply) => {
        try {
          assertRecoveryPilotRequest(request);
          const file = await request.file({ limits: { files: 1, fields: 0, fileSize: v3.uploadLimit } });
          if (!file) throw new V3OperationError("recovery_v3_file_required", "Choose a project archive to upload.");
          const restore = mode === "restore" ? {
            operationId: String(request.headers["x-cyoa-recovery-operation"] ?? ""),
            archiveSha256: String(request.headers["x-cyoa-recovery-digest"] ?? ""),
            projectId: String(request.headers["x-cyoa-recovery-project"] ?? ""),
          } : undefined;
          return reply.code(restore ? 201 : 200).send(await (workers ?? v3).upload(file.file, {
            restore, truncated: () => file.file.truncated, signal: connectionSignal(reply),
          }));
        } catch (error) { return sendRecoveryError(reply, error); }
      });
    }
  }

  app.get("/api/recovery/database", async () => service.integrityCheck().compatibility);
  app.post("/api/recovery/database/integrity", async (request, reply) => {
    try { return service.integrityCheck(); }
    catch (error) { return sendRecoveryError(reply, error); }
  });
}

export function resolveBackupUploadLimit(configured?: number): number {
  if (configured === undefined) return PROJECT_BACKUP_LIMITS.archiveBytes;
  if (!Number.isSafeInteger(configured) || configured <= 0) throw new Error("project_backup_upload_limit_invalid");
  return Math.min(configured, PROJECT_BACKUP_LIMITS.archiveBytes);
}

async function upload(
  request: { file(options: { limits: { files: number; fileSize: number } }): Promise<{ toBuffer(): Promise<Buffer>; file: { truncated: boolean } } | undefined> },
  maximumBytes: number,
): Promise<Uint8Array> {
  try {
    const file = await request.file({ limits: { files: 1, fileSize: maximumBytes } });
    if (!file) throw new RecoveryOperationError("backup_file_required", "A project backup file is required.");
    const buffer = await file.toBuffer();
    if (file.file.truncated || buffer.byteLength > maximumBytes) throw new RecoveryOperationError("backup_upload_too_large", "The project backup upload exceeds its byte limit.");
    return new Uint8Array(buffer);
  } catch (error) {
    if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
      throw new RecoveryOperationError("backup_upload_too_large", "The project backup upload exceeds its byte limit.");
    }
    throw error;
  }
}

export function assertRecoveryPilotRequest(request: FastifyRequest) {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip)
    || !/^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$/.test(request.headers.host ?? "")
    || request.headers["sec-fetch-site"] === "cross-site"
    || request.headers.origin !== undefined && request.headers.origin !== `${request.protocol}://${request.headers.host}`) {
    throw new V3OperationError("recovery_v3_access_denied", "Disposable recovery requires a same-origin loopback request.");
  }
}

function recoveryExportMode(query: Record<string, unknown>) {
  const { mode } = query;
  if (Object.keys(query).every((key) => key === "mode")
    && (mode === undefined || mode === "full-fidelity" || mode === "privacy-redacted")) return mode;
  throw new V3OperationError("recovery_v3_invalid_export_mode", "Choose a supported backup export mode.");
}

export function connectionSignal(reply: FastifyReply) {
  const controller = new AbortController();
  reply.raw.once("close", () => { if (!reply.raw.writableFinished) controller.abort(); });
  return controller.signal;
}

export function sendRecoveryError(reply: FastifyReply, error: unknown) {
  const io = error as { code?: string; errcode?: number };
  if (io.code === "ENOSPC" || io.code === "EDQUOT" || io.errcode === 13) {
    return reply.code(507).send({ code: "recovery_v3_disk_space", error: "Storage was exhausted. Free space and retry the exact operation." });
  }
  const operation = error instanceof RecoveryOperationError || error instanceof V3OperationError
    ? error
    : new RecoveryOperationError("recovery_operation_failed", "The recovery operation failed safely.", { cause: error });
  const status = operation.code === "recovery_v3_busy" || io.errcode !== undefined && (io.errcode & 255) === 5 ? 503
    : operation.code === "recovery_v3_access_denied" ? 403
    : operation.code === "project_not_found" ? 404
    : operation.code === "recovery_v3_redaction_unavailable" || operation.code.includes("conflict") || operation.code.includes("preview_stale") ? 409
      : operation.code.includes("attachment_unavailable") ? 404
      : operation.code.includes("disk_space") ? 507
      : operation.code.includes("too_large") ? 413
        : operation.code === "delete_confirmation_stale" ? 409 : 400;
  return reply.code(status).send({ code: operation.code, error: operation.message });
}
