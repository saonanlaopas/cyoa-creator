import type { StoryDatabase } from "./database.js";

const catalogueTypes = "'image-file','image-asset','bible','world-definition'";
const indexedTypes = catalogueTypes + ",'illustrated-scene','scene-defaults'";

const versionFields = `id,project_id,artifact_id,version,created_at,
  json_extract(content_json,'$.assetId'),
  json_extract(content_json,'$.status'),
  json_extract(content_json,'$.metadata.title'),
  json_extract(content_json,'$.metadata.description'),
  json_extract(content_json,'$.metadata.tags'),
  json_extract(content_json,'$.metadata.designation'),
  json_extract(content_json,'$.metadata.designation.role'),
  json_extract(content_json,'$.metadata.designation.characterId'),
  json_extract(content_json,'$.metadata.designation.locationId'),
  json_extract(content_json,'$.metadata.designation.expressionKey'),
  json_extract(content_json,'$.metadata.designation.stateKey'),
  json_extract(content_json,'$.fileSha256'),
  json_extract(content_json,'$.thumbnailSha256')`;

const fileFields = `id,project_id,artifact_id,json_extract(content_json,'$.sha256'),
  json_extract(content_json,'$.width'),json_extract(content_json,'$.height'),json_extract(content_json,'$.bytes')`;

// Scan the canonical rows once during backfill and each affected row once on writes.
// Neither the portable archive nor the canonical image/file schemas depend on these tables.
const projectVersion = (id?: string) => `
  INSERT INTO artwork_versions SELECT ${versionFields}
    FROM artifact_versions WHERE artifact_type='image-asset'${id ? ` AND id=${id}` : ""};
  INSERT INTO artwork_files SELECT ${fileFields}
    FROM artifact_versions WHERE artifact_type='image-file' AND version=1${id ? ` AND id=${id}` : ""};
  INSERT INTO artwork_bindings
    SELECT a.id,a.project_id,a.artifact_id,a.version,'character',json_extract(b.value,'$.id'),json_extract(b.value,'$.name')
    FROM artifact_versions a,json_each(a.content_json,'$.characters') b
    WHERE a.artifact_type='bible' AND a.artifact_id='bible' AND json_type(b.value,'$.id')='text'${id ? ` AND a.id=${id}` : ""};
  INSERT INTO artwork_bindings
    SELECT a.id,a.project_id,a.artifact_id,a.version,'location',json_extract(l.value,'$.id'),json_extract(l.value,'$.name')
    FROM artifact_versions a,json_each(a.content_json,'$.locations') l
    WHERE a.artifact_type='world-definition' AND a.artifact_id='world-definition' AND json_type(l.value,'$.id')='text'${id ? ` AND a.id=${id}` : ""};
  INSERT INTO artwork_assignments SELECT project_id,artifact_id,id,version,kind,target,context,slot,
    json_extract(ref,'$.assetId'),json_extract(ref,'$.versionId')
    FROM artwork_assignment_source ${id ? `WHERE id=${id} AND` : "WHERE"} json_type(ref,'$.assetId')='text'
    AND json_type(ref,'$.versionId')='text';
`;

const invalidate = (row: "NEW" | "OLD") => `
  INSERT INTO artwork_catalogue_state SELECT ${row}.project_id,lower(hex(randomblob(16)))
    WHERE ${row}.artifact_type IN (${catalogueTypes}) AND EXISTS(SELECT 1 FROM projects WHERE id=${row}.project_id)
    ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision;
`;

const removeVersion = `
  DELETE FROM artwork_assignments WHERE owner_id=OLD.id;
  DELETE FROM artwork_bindings WHERE owner_id=OLD.id;
  DELETE FROM artwork_versions WHERE id=OLD.id;
  DELETE FROM artwork_files WHERE id=OLD.id;
`;

const tables = [
  "artwork_versions", "artwork_files", "artwork_bindings", "artwork_assignments", "artwork_catalogue_state", "artwork_cursor_key",
];
const triggers = ["artwork_index_insert", "artwork_index_update", "artwork_index_delete"];
const indexes = ["artwork_versions_history", "artwork_approved_history", "artwork_versions_order", "artwork_versions_role",
  "artwork_versions_character", "artwork_versions_location", "artwork_binding_owner", "artwork_binding_lookup", "artwork_assignment_lookup"];

export function artworkIndexInstalled(database: StoryDatabase): boolean {
  const objects = [...tables, ...triggers, ...indexes, "artwork_assignment_source"];
  const found = database.prepare(`SELECT COUNT(*) count FROM sqlite_schema WHERE name IN (${objects.map(() => "?").join(",")})`)
    .get(...objects) as { count: number };
  return found.count === objects.length && Boolean(database.prepare("SELECT 1 FROM artwork_cursor_key WHERE id=1").get());
}

// Called by the schema migration inside its write transaction. A manual rebuild uses the same code.
export function rebuildArtworkIndexInTransaction(database: StoryDatabase): void {
  database.exec(`
    ${triggers.map(name => `DROP TRIGGER IF EXISTS ${name};`).join("\n")}
    DROP VIEW IF EXISTS artwork_assignment_source;
    ${tables.filter(name => name !== "artwork_cursor_key").map(name => `DROP TABLE IF EXISTS ${name};`).join("\n")}
    CREATE TABLE artwork_versions (
      id TEXT PRIMARY KEY REFERENCES artifact_versions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, artifact_id TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL,
      asset_id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, tags TEXT NOT NULL,
      designation TEXT, role TEXT, character_id TEXT, location_id TEXT, expression_key TEXT, state_key TEXT,
      file_hash TEXT NOT NULL, thumbnail_hash TEXT NOT NULL
    );
    CREATE UNIQUE INDEX artwork_versions_history ON artwork_versions(project_id,asset_id,version DESC);
    CREATE INDEX artwork_approved_history ON artwork_versions(project_id,asset_id,version DESC) WHERE status='approved';
    CREATE INDEX artwork_versions_order ON artwork_versions(project_id,created_at DESC,id);
    CREATE INDEX artwork_versions_role ON artwork_versions(project_id,role,created_at DESC,id);
    CREATE INDEX artwork_versions_character ON artwork_versions(project_id,character_id,created_at DESC,id);
    CREATE INDEX artwork_versions_location ON artwork_versions(project_id,location_id,created_at DESC,id);
    CREATE TABLE artwork_files (
      id TEXT PRIMARY KEY REFERENCES artifact_versions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, artifact_id TEXT NOT NULL, sha256 TEXT NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL,
      UNIQUE(project_id,artifact_id)
    );
    CREATE TABLE artwork_bindings (
      owner_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, artifact_id TEXT NOT NULL, owner_version INTEGER NOT NULL,
      kind TEXT NOT NULL, binding_id TEXT NOT NULL, name TEXT
    );
    CREATE INDEX artwork_binding_owner ON artwork_bindings(owner_id);
    CREATE INDEX artwork_binding_lookup ON artwork_bindings(project_id,kind,binding_id,owner_version);
    CREATE TABLE artwork_assignments (
      project_id TEXT NOT NULL, artifact_id TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE, owner_version INTEGER NOT NULL,
      kind TEXT NOT NULL, target TEXT NOT NULL, context TEXT, slot TEXT NOT NULL,
      asset_id TEXT NOT NULL, version_id TEXT NOT NULL,
      PRIMARY KEY(owner_id,slot)
    );
    CREATE INDEX artwork_assignment_lookup ON artwork_assignments(project_id,asset_id,kind,artifact_id,target);
    CREATE TABLE artwork_catalogue_state (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, revision TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS artwork_cursor_key (id INTEGER PRIMARY KEY CHECK(id=1), key TEXT NOT NULL);
    INSERT OR IGNORE INTO artwork_cursor_key VALUES (1,lower(hex(randomblob(32))));

    CREATE VIEW artwork_assignment_source(project_id,artifact_id,id,version,kind,target,context,slot,ref) AS
      SELECT project_id,artifact_id,id,version,'scene',
        json_extract(content_json,'$.passageId'),json_extract(content_json,'$.passageVersionId'),'background',
        json_extract(content_json,'$.background')
      FROM artifact_versions WHERE artifact_type='illustrated-scene'
      UNION ALL
      SELECT a.project_id,a.artifact_id,a.id,a.version,'scene',
        json_extract(a.content_json,'$.passageId'),json_extract(a.content_json,'$.passageVersionId'),'portrait:' || p.key,
        json_extract(p.value,'$.image')
      FROM artifact_versions a,json_each(a.content_json,'$.portraits') p WHERE a.artifact_type='illustrated-scene'
      UNION ALL
      SELECT a.project_id,a.artifact_id,a.id,a.version,'map',
        json_extract(l.value,'$.id'),NULL,'map:' || l.key,json_extract(l.value,'$.mapImage')
      FROM artifact_versions a,json_each(a.content_json,'$.locations') l WHERE a.artifact_id='world-definition' AND a.artifact_type='world-definition'
      UNION ALL
      SELECT a.project_id,a.artifact_id,a.id,a.version,'default',
        json_extract(e.value,'$.slot'),NULL,'default:' || e.key,json_extract(e.value,'$.image')
      FROM artifact_versions a,json_each(a.content_json,'$.entries') e WHERE a.artifact_id='scene-defaults' AND a.artifact_type='scene-defaults';

    ${projectVersion()}
    INSERT INTO artwork_catalogue_state
      SELECT DISTINCT project_id,'' FROM artwork_versions;
    UPDATE artwork_catalogue_state SET revision=lower(hex(randomblob(16)));

    CREATE TRIGGER artwork_index_insert AFTER INSERT ON artifact_versions WHEN NEW.artifact_type IN (${indexedTypes}) BEGIN
      ${projectVersion("NEW.id")}
      ${invalidate("NEW")}
    END;
    CREATE TRIGGER artwork_index_update AFTER UPDATE OF id,project_id,artifact_id,artifact_type,version,created_at,content_json
      ON artifact_versions WHEN OLD.artifact_type IN (${indexedTypes}) OR NEW.artifact_type IN (${indexedTypes}) BEGIN
      ${removeVersion}
      ${projectVersion("NEW.id")}
      ${invalidate("OLD")}
      ${invalidate("NEW")}
    END;
    CREATE TRIGGER artwork_index_delete AFTER DELETE ON artifact_versions WHEN OLD.artifact_type IN (${indexedTypes}) BEGIN
      ${removeVersion}
      ${invalidate("OLD")}
    END;
  `);
}

export function rebuildArtworkIndex(database: StoryDatabase): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    rebuildArtworkIndexInTransaction(database);
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* Preserve the rebuilding error. */ }
    throw error;
  }
}
