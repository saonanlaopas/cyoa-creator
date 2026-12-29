import { isUnavailableSource } from "@story-to-cyoa/domain";
import { readSourceMaterial, type StoryDatabase } from "@story-to-cyoa/persistence";
import { redactedDigest, redactedName } from "./v3-redaction.js";

export type FidelityOmission = "redacted-originals" | "redacted-artwork-provenance" | "unavailable-source-evidence" | "redacted-authoring-history";

export function fidelityOmissions(database: StoryDatabase, projectId: string, redactedOriginals: boolean) {
  const omissions: FidelityOmission[] = [];
  if (redactedOriginals) omissions.push("redacted-originals");
  else if (database.prepare(`SELECT 1 FROM artifact_versions WHERE project_id=? AND artifact_type='image-asset'
    AND json_extract(content_json,'$.provenance.sourceSha256')=? AND json_extract(content_json,'$.provenance.sourceName')=? LIMIT 1`)
    .get(projectId, redactedDigest, redactedName)) omissions.push("redacted-artwork-provenance");
  const source = database.prepare(`SELECT id FROM artifact_versions WHERE project_id=? AND artifact_id='source'
    AND artifact_type='source' AND json_extract(content_json,'$.schemaId')='cyoa.unavailable-source'`);
  for (const row of source.iterate(projectId)) {
    if (isUnavailableSource(readSourceMaterial(database, projectId, String(row.id)))) {
      omissions.push("unavailable-source-evidence");
      break;
    }
  }
  // Exact reattachment satisfies source-evidence omissions. Other redacted records
  // have no reattachment contract and retain their historical omission.
  if (database.prepare(`SELECT 1 FROM artifact_versions a,json_each(a.content_json,'$.omissions') o
    WHERE a.project_id=? AND a.artifact_id='studio-archive-evidence'
    AND coalesce(json_extract(o.value,'$.kind'),'') <> 'source-evidence-material' LIMIT 1`).get(projectId)) {
    omissions.push("redacted-authoring-history");
  }
  return omissions;
}
