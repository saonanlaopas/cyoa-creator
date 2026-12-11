import { createHash } from "node:crypto";
import { z } from "zod";
import { stableFingerprint } from "@story-to-cyoa/runtime";
import type { ArtifactRepository, PortableProjectRows, PortableRow } from "@story-to-cyoa/persistence";

export const NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID = "native-history-quarantines";
export const NATIVE_HISTORY_QUARANTINE_ARTIFACT_TYPE = "native-history-quarantine";
export const NATIVE_HISTORY_QUARANTINE_INVARIANT =
  "worldStartPassageId(world.presentation) === input.preview.selection.startPassageId" as const;
export const NATIVE_HISTORY_QUARANTINED_CODE = "native_historical_record_quarantined";

const Id = z.string().min(1).max(200);
const Fingerprint = z.string().regex(/^[0-9a-f]{32}$/);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const NativeHistoryQuarantineEntrySchema = z.object({
  inputArtifactVersionId: Id,
  linkedBuildArtifactVersionIds: z.array(Id).max(10_000),
  reviewedPreviewStartPassageId: Id,
  worldStartPassageId: Id,
  invariant: z.literal(NATIVE_HISTORY_QUARANTINE_INVARIANT),
}).strict();

export const NativeHistoryQuarantineSchema = z.object({
  schemaId: z.literal("cyoa.native-history-quarantine"),
  schemaVersion: z.literal(1),
  projectId: Id,
  sourceBackupSha256: Sha256,
  sourcePortableArchiveSha256: Sha256,
  quarantineListFingerprint: Fingerprint,
  confirmationFingerprint: Fingerprint,
  quarantines: z.array(NativeHistoryQuarantineEntrySchema).min(1).max(1_000),
}).strict().superRefine((value, context) => {
  const sorted = sortQuarantines(value.quarantines);
  if (canonical(sorted) !== canonical(value.quarantines)) {
    context.addIssue({ code: "custom", path: ["quarantines"], message: "Quarantine entries and linked builds must use canonical order" });
  }
  if (new Set(value.quarantines.map((item) => item.inputArtifactVersionId)).size !== value.quarantines.length) {
    context.addIssue({ code: "custom", path: ["quarantines"], message: "Each quarantined input must be unique" });
  }
  if (value.quarantines.some((item) => new Set(item.linkedBuildArtifactVersionIds).size !== item.linkedBuildArtifactVersionIds.length)) {
    context.addIssue({ code: "custom", path: ["quarantines"], message: "Each linked build must be unique" });
  }
  const listFingerprint = stableFingerprint(sorted);
  if (value.quarantineListFingerprint !== listFingerprint) {
    context.addIssue({ code: "custom", path: ["quarantineListFingerprint"], message: "Quarantine-list fingerprint differs" });
  }
  const confirmation = recoveryConfirmationFingerprint(value.sourceBackupSha256, listFingerprint);
  if (value.confirmationFingerprint !== confirmation) {
    context.addIssue({ code: "custom", path: ["confirmationFingerprint"], message: "Recovery confirmation differs" });
  }
});

export type NativeHistoryQuarantineEntry = z.infer<typeof NativeHistoryQuarantineEntrySchema>;
export type NativeHistoryQuarantine = z.infer<typeof NativeHistoryQuarantineSchema>;

export interface NativeHistoryQuarantineRegistry {
  byInput: ReadonlyMap<string, NativeHistoryQuarantineEntry>;
  byBuild: ReadonlyMap<string, NativeHistoryQuarantineEntry>;
  records: NativeHistoryQuarantine[];
}

export function inspectRecoverableNativeHistory(rows: PortableProjectRows | PortableRow[]): NativeHistoryQuarantineEntry[] {
  const artifacts = Array.isArray(rows) ? rows : rows.tables.artifact_versions;
  const byVersionId = new Map(artifacts.map((row) => [String(row.id), row]));
  const entries: NativeHistoryQuarantineEntry[] = [];
  for (const row of artifacts) {
    if (row.artifact_id !== "native-preview-inputs" || row.artifact_type !== "native-compilation-input") continue;
    const input = parseObject(row.content_json);
    const preview = object(input.preview), selection = object(preview?.selection), worldReference = object(input.world);
    const reviewedStart = string(selection?.startPassageId), worldVersionId = string(worldReference?.versionId);
    if (!reviewedStart || !worldVersionId) continue;
    const worldRow = byVersionId.get(worldVersionId);
    if (!worldRow || worldRow.artifact_id !== "world-definition" || worldRow.artifact_type !== "world-definition") continue;
    const world = parseObject(worldRow.content_json);
    const introduction = object(world.introduction);
    const startLocationId = string(world.startLocationId);
    const locations = Array.isArray(world.locations) ? world.locations.map(object).filter(Boolean) : [];
    const startLocation = locations.find((location) => string(location?.id) === startLocationId);
    const locationPassage = object(startLocation?.passage);
    const worldStart = string(introduction?.passageId) ?? string(locationPassage?.passageId);
    if (!worldStart || worldStart === reviewedStart) continue;
    const linkedBuildArtifactVersionIds = artifacts.filter((candidate) => {
      if (candidate.artifact_id !== "native-preview-builds" || candidate.artifact_type !== "native-build") return false;
      return string(parseObject(candidate.content_json).compilationInputArtifactVersionId) === row.id;
    }).map((candidate) => String(candidate.id)).sort();
    entries.push({
      inputArtifactVersionId: String(row.id),
      linkedBuildArtifactVersionIds,
      reviewedPreviewStartPassageId: reviewedStart,
      worldStartPassageId: worldStart,
      invariant: NATIVE_HISTORY_QUARANTINE_INVARIANT,
    });
  }
  return sortQuarantines(entries);
}

export function createNativeHistoryQuarantine(input: {
  projectId: string;
  backupBytes: Uint8Array;
  portableArchiveSha256: string;
  quarantines: NativeHistoryQuarantineEntry[];
}): NativeHistoryQuarantine {
  const quarantines = sortQuarantines(input.quarantines);
  const sourceBackupSha256 = sha256(input.backupBytes);
  const quarantineListFingerprint = stableFingerprint(quarantines);
  return NativeHistoryQuarantineSchema.parse({
    schemaId: "cyoa.native-history-quarantine",
    schemaVersion: 1,
    projectId: input.projectId,
    sourceBackupSha256,
    sourcePortableArchiveSha256: input.portableArchiveSha256,
    quarantineListFingerprint,
    confirmationFingerprint: recoveryConfirmationFingerprint(sourceBackupSha256, quarantineListFingerprint),
    quarantines,
  });
}

export function nativeHistoryQuarantineRegistry(
  artifacts: ArtifactRepository,
  projectId: string,
): NativeHistoryQuarantineRegistry {
  const records = artifacts.listVersions<unknown>(projectId, NATIVE_HISTORY_QUARANTINE_ARTIFACT_ID)
    .map((version) => {
      if (version.artifactType !== NATIVE_HISTORY_QUARANTINE_ARTIFACT_TYPE || version.schemaVersion !== 1) {
        throw new Error(`native_history_quarantine_invalid: ${version.id} has an invalid artifact identity`);
      }
      const record = NativeHistoryQuarantineSchema.parse(version.content);
      if (record.projectId !== projectId) throw new Error(`native_history_quarantine_invalid: ${version.id} belongs to another project`);
      return record;
    });
  const byInput = new Map<string, NativeHistoryQuarantineEntry>();
  const byBuild = new Map<string, NativeHistoryQuarantineEntry>();
  for (const record of records) for (const entry of record.quarantines) {
    if (byInput.has(entry.inputArtifactVersionId)) throw new Error("native_history_quarantine_invalid: input appears in more than one quarantine record");
    byInput.set(entry.inputArtifactVersionId, entry);
    for (const buildId of entry.linkedBuildArtifactVersionIds) {
      if (byBuild.has(buildId)) throw new Error("native_history_quarantine_invalid: build appears in more than one quarantine record");
      byBuild.set(buildId, entry);
    }
  }
  return { byInput, byBuild, records };
}

export function assertNativeHistoryExecutable(
  artifacts: ArtifactRepository,
  projectId: string,
  kind: "input" | "build",
  artifactVersionId: string,
): void {
  const registry = nativeHistoryQuarantineRegistry(artifacts, projectId);
  const entry = kind === "input" ? registry.byInput.get(artifactVersionId) : registry.byBuild.get(artifactVersionId);
  if (!entry) return;
  throw new Error(`${NATIVE_HISTORY_QUARANTINED_CODE}: ${kind} ${artifactVersionId} is preserved as non-executable history; `
    + `${entry.invariant} failed (${entry.worldStartPassageId} !== ${entry.reviewedPreviewStartPassageId})`);
}

export function recoveryConfirmationFingerprint(sourceBackupSha256: string, quarantineListFingerprint: string): string {
  return stableFingerprint({ sourceBackupSha256, quarantineListFingerprint });
}

function sortQuarantines(entries: readonly NativeHistoryQuarantineEntry[]): NativeHistoryQuarantineEntry[] {
  return entries.map((entry) => ({ ...entry, linkedBuildArtifactVersionIds: [...entry.linkedBuildArtifactVersionIds].sort() }))
    .sort((left, right) => left.inputArtifactVersionId.localeCompare(right.inputArtifactVersionId));
}

function parseObject(value: unknown): Record<string, unknown> {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return object(parsed) ?? {};
  } catch { return {}; }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
