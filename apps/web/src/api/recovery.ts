export interface BackupRecord {
  schemaId: "cyoa.project-backup-record";
  schemaVersion: 1;
  backupId: string;
  projectId: string;
  gameId: string;
  portableSchemaId: "cyoa.portable-project";
  portableSchemaVersion: 1;
  portableProjectFingerprint: string;
  portableArchiveSha256: string;
  portableArchiveByteCount: number;
  sourceSqliteSchemaVersion: number;
  applicationVersion: string | null;
  createdAt: string;
  verificationStatus: "verified";
  verifiedAt: string;
  verificationMethod: "isolated-portable-restore";
  verificationMethodVersion: 1;
  restoredSemanticFingerprint: string;
  verificationDiagnostics: Array<{ code: string; message: string }>;
  sourceChangeFingerprint: string;
  downloadAvailable?: boolean;
  downloadState?: "available" | "expired" | "damaged" | "missing";
  exportMode?: "full-fidelity" | "privacy-redacted";
}

export interface RestoreRecord {
  schemaId: "cyoa.project-restore-record";
  schemaVersion: 2;
  restoreId: string;
  projectId: string;
  backupId: string;
  sourceProjectId: string;
  restoreKind: "strict" | "native-history-quarantine";
  portableProjectFingerprint: string;
  restoredSemanticFingerprint: string;
  restoredAt: string;
  outcome: "restored";
  diagnostics: Array<{ code: string; message: string }>;
}

export type FidelityOmission = "redacted-originals" | "redacted-artwork-provenance" | "unavailable-source-evidence" | "redacted-authoring-history";

export interface RecoveryStatus {
  projectId: string;
  streamingBackup?: boolean;
  fullFidelity?: { eligible: boolean; omissions: FidelityOmission[] };
  coverageBackupId?: string | null;
  currentProjectFingerprint: string;
  currentSchemaVersion: number;
  supportedSchemaVersion: number;
  freshness: "never-backed-up" | "current" | "changes-since-backup" | "schema-upgrade-since-backup" | "backup-verification-failed" | "incomplete-source-material" | "unknown";
  latestVerifiedBackup: BackupRecord | null;
  reminder: { visible: boolean; dismissedForCurrentVersion: boolean; snoozedUntil: string | null };
  lastVerificationFailure: { at: string; code: string } | null;
  backups: BackupRecord[];
  restores: RestoreRecord[];
}

export interface BackupPreview {
  streamed?: { archiveSha256: string; operationId: string; omissions: FidelityOmission[] };
  record: Pick<BackupRecord, "backupId" | "projectId" | "portableProjectFingerprint">;

  manifest: {
    projectId: string;
    projectFingerprint: string;
    historyMode: string;
    counts: Record<string, number>;
    exclusions: string[];
  };
  projectName: string;
  conflict: boolean;
  verification: { verified: true; method: "isolated-portable-restore"; diagnostics: string[] };
}

export interface NativeHistoryRecoveryPreview {
  record: BackupRecord;
  manifest: BackupPreview["manifest"];
  projectName: string;
  conflict: boolean;
  recovery: {
    mode: "native-history-quarantine";
    invariant: string;
    sourceBackupSha256: string;
    quarantineListFingerprint: string;
    confirmationFingerprint: string;
    quarantines: Array<{
      inputArtifactVersionId: string;
      linkedBuildArtifactVersionIds: string[];
      reviewedPreviewStartPassageId: string;
      worldStartPassageId: string;
      invariant: string;
    }>;
  };
  verification: { verified: true; method: "isolated-quarantine-recovery"; diagnostics: string[] };
}

async function json<T>(response: Response): Promise<T> {
  const body = await response.json() as T | { error?: string };
  if (!response.ok) throw new Error((body as { error?: string }).error ?? "Recovery request failed");
  return body as T;
}

const root = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/recovery`;

export const loadRecoveryStatus = async (projectId: string) => json<RecoveryStatus>(await fetch(root(projectId)));

export async function createAndDownloadVerifiedBackup(projectId: string, mode?: "privacy-redacted"): Promise<{ backupId: string; fingerprint: string }> {
  if (mode !== undefined && mode !== "privacy-redacted") throw new Error("Unsupported backup export mode.");
  const response = await fetch(`${root(projectId)}/backups${mode ? `?mode=${mode}` : ""}`, {
    method: "POST", ...(mode ? { redirect: "error" as const } : {}),
  });
  if (!response.ok) {
    const body = await response.json() as { error?: string };
    throw new Error(body.error ?? "Verified backup creation failed");
  }
  const isReceipt = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
  const redactionUnconfirmed = "The server did not confirm a privacy-redacted archive.";
  if (mode === "privacy-redacted" && !isReceipt) {
    void response.body?.cancel().catch(() => {});
    throw new Error(redactionUnconfirmed);
  }
  if (isReceipt) {
    const { downloadUrl, record } = await json<{ downloadUrl: string; record: { projectId: string; backupId: string; fingerprint: string; exportMode?: string } }>(response);
    if (mode === "privacy-redacted" && record?.exportMode !== mode) throw new Error(redactionUnconfirmed);
    if (record?.projectId !== projectId || typeof record.backupId !== "string"
      || downloadUrl !== `${root(projectId)}/backups/${encodeURIComponent(record.backupId)}/download`) throw new Error("Invalid backup download handle");
    const anchor = document.createElement("a");
    anchor.href = mode ? `${downloadUrl}?mode=${mode}` : downloadUrl;
    anchor.download = `${projectId}.cyoa-backup.zip`;
    anchor.click();
    return { backupId: record.backupId, fingerprint: record.fingerprint };
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] ?? `${projectId}.cyoa-backup.zip`;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
  return {
    backupId: response.headers.get("x-cyoa-backup-id") ?? "verified-backup",
    fingerprint: response.headers.get("x-cyoa-artifact-fingerprint") ?? "unknown",
  };
}

async function backupUpload<T>(
  path: "preview" | "restore" | "recovery-preview" | "recovery-restore",
  file: File,
  headers?: Record<string, string>,
): Promise<T> {
  const data = new FormData(); data.append("file", file);
  return json<T>(await fetch(`/api/recovery/backups/${path}`, { method: "POST", body: data, headers }));
}

interface StreamedPreview {
  archiveSha256: string;
  omissions?: FidelityOmission[];
  manifest: { projectId: string; backupId: string; fingerprint: string; exportMode: "full-fidelity" | "privacy-redacted"; tables: Array<{ table: string; records: number }> };
  projectName: string;
  conflict: boolean;
}

async function isStreamedBackup(file: File) {
  const header = file.slice(0, 43);
  const buffer = typeof header.arrayBuffer === "function" ? await header.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(header);
  });
  const bytes = new Uint8Array(buffer);
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4
    && bytes[4] === 45 && bytes[5] === 0 && new TextDecoder().decode(bytes.subarray(30, 43)) === "manifest.json";
}

export async function previewProjectBackup(file: File): Promise<BackupPreview> {
  if (!await isStreamedBackup(file)) return backupUpload<BackupPreview>("preview", file);
  const data = new FormData();
  data.append("file", file);
  const result = await json<StreamedPreview>(await fetch("/api/recovery/streaming-backups/preview", { method: "POST", body: data }));
  const { manifest } = result;
  return {
    streamed: { archiveSha256: result.archiveSha256, operationId: crypto.randomUUID(), omissions: result.omissions ?? [] },
    record: { projectId: manifest.projectId, backupId: manifest.backupId, portableProjectFingerprint: manifest.fingerprint },
    manifest: { projectId: manifest.projectId, projectFingerprint: manifest.fingerprint, historyMode: manifest.exportMode === "privacy-redacted" ? "Privacy-redacted ZIP64" : result.omissions?.length ? "Incomplete ZIP64 capture" : "Full-fidelity ZIP64",
      counts: Object.fromEntries(manifest.tables.map(({ table, records }) => [table, records])),
      exclusions: ["Browser-local player saves", "Credentials and application preferences", "Temporary files and derived indexes"] },
    projectName: result.projectName, conflict: result.conflict,
    verification: { verified: true, method: "isolated-portable-restore", diagnostics: ["Isolated ZIP64 restore verified."] },
  };
}

export async function restoreProjectBackup(file: File, preview?: BackupPreview): Promise<{ projectId: string; backupId: string }> {
  if (!preview?.streamed) return backupUpload<{ projectId: string; backupId: string }>("restore", file);
  const data = new FormData();
  data.append("file", file);
  return json(await fetch("/api/recovery/streaming-backups/restore", {
    method: "POST", body: data,
    headers: { "x-cyoa-recovery-operation": preview.streamed.operationId, "x-cyoa-recovery-digest": preview.streamed.archiveSha256,
      "x-cyoa-recovery-project": preview.record.projectId },
  }));
}
export const previewNativeHistoryRecovery = (file: File) => backupUpload<NativeHistoryRecoveryPreview>("recovery-preview", file);
export const restoreNativeHistoryRecovery = (file: File, preview: NativeHistoryRecoveryPreview) => backupUpload<{
  projectId: string; backupId: string; restore: RestoreRecord;
}>("recovery-restore", file, {
  "x-cyoa-recovery-approved": "true",
  "x-cyoa-recovery-confirmation": preview.recovery.confirmationFingerprint,
  "x-cyoa-recovery-quarantine-list": preview.recovery.quarantineListFingerprint,
});

export const updateBackupReminder = async (projectId: string, input: { action: "dismiss-current" | "snooze" | "reset"; days?: number }) =>
  json<RecoveryStatus>(await fetch(`${root(projectId)}/reminder`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  }));

export const runDatabaseQuickCheck = async () => json<{
  compatibility: { compatible: true; schemaVersion: number; supportedSchemaVersion: number; integrityStatus: "not-run" };
  integrity: { ok: boolean; method: "quick_check"; checkedAt: string; results: string[] };
}>(await fetch("/api/recovery/database/integrity", { method: "POST" }));

export const permanentlyDeleteProject = async (projectId: string, projectFingerprint: string): Promise<void> => {
  const response = await fetch(`${root(projectId)}/permanent-delete`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId, projectFingerprint }),
  });
  if (!response.ok) {
    const body = await response.json() as { error?: string };
    throw new Error(body.error ?? "Permanent deletion failed");
  }
};
