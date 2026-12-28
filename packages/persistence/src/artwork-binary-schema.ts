// The next SQLite version is reserved for explicitly opened disposable pilots.
// Normal installations retain the accepted schema and never install these tables.
export const ARTWORK_PILOT_SCHEMA_VERSION = 24;

export const artworkBinarySchema = `
CREATE TABLE artwork_binary_projects (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE RESTRICT,
  namespace TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK(mode IN ('inline','binary')),
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE artwork_binary_objects (
  project_id TEXT NOT NULL REFERENCES artwork_binary_projects(project_id),
  digest TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0 AND bytes <= 8000000),
  PRIMARY KEY(project_id,digest)
);
CREATE TABLE artwork_binary_edges (
  version_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('display','thumbnail','original')),
  project_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY(version_id,role),
  FOREIGN KEY(project_id,digest) REFERENCES artwork_binary_objects(project_id,digest)
);
CREATE INDEX artwork_binary_edges_object ON artwork_binary_edges(project_id,digest,role);
CREATE TABLE artwork_binary_jobs (
  project_id TEXT NOT NULL REFERENCES artwork_binary_projects(project_id),
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('import','migration')),
  binding TEXT NOT NULL,
  revision INTEGER NOT NULL,
  touched INTEGER NOT NULL,
  PRIMARY KEY(project_id,id)
);
CREATE UNIQUE INDEX artwork_binary_one_migration ON artwork_binary_jobs(project_id) WHERE kind='migration';
CREATE TABLE artwork_binary_intents (
  project_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0 AND bytes <= 8000000),
  ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)),
  PRIMARY KEY(project_id,job_id,digest),
  FOREIGN KEY(project_id,job_id) REFERENCES artwork_binary_jobs(project_id,id) ON DELETE CASCADE
);
CREATE INDEX artwork_binary_intents_object ON artwork_binary_intents(project_id,digest);
CREATE TABLE artwork_binary_cutovers (
  project_id TEXT NOT NULL REFERENCES artwork_binary_projects(project_id),
  id TEXT NOT NULL,
  source_revision INTEGER NOT NULL,
  legacy_fingerprint TEXT,
  committed_at TEXT NOT NULL,
  rolled_back_at TEXT,
  PRIMARY KEY(project_id,id)
);
CREATE TABLE artwork_binary_leases (
  project_id TEXT NOT NULL REFERENCES artwork_binary_projects(project_id),
  id TEXT NOT NULL,
  PRIMARY KEY(project_id,id)
);

CREATE TRIGGER artwork_binary_revision_insert AFTER INSERT ON artifact_versions BEGIN
  UPDATE artwork_binary_projects SET revision=revision+1 WHERE project_id=NEW.project_id;
END;
CREATE TRIGGER artwork_binary_revision_update AFTER UPDATE ON artifact_versions BEGIN
  UPDATE artwork_binary_projects SET revision=revision+1 WHERE project_id IN (OLD.project_id,NEW.project_id);
END;
CREATE TRIGGER artwork_binary_revision_delete AFTER DELETE ON artifact_versions BEGIN
  UPDATE artwork_binary_projects SET revision=revision+1 WHERE project_id=OLD.project_id;
END;
CREATE TRIGGER artwork_binary_immutable_update BEFORE UPDATE OF id,project_id,artifact_id,artifact_type,version,schema_version,content_json ON artifact_versions
WHEN OLD.artifact_type IN ('image-asset','image-file') AND EXISTS
  (SELECT 1 FROM artwork_binary_projects WHERE project_id=OLD.project_id AND mode='binary')
BEGIN SELECT RAISE(ABORT,'image_binary_artifact_immutable'); END;
CREATE TRIGGER artwork_binary_immutable_delete BEFORE DELETE ON artifact_versions
WHEN OLD.artifact_type IN ('image-asset','image-file') AND EXISTS
  (SELECT 1 FROM artwork_binary_projects WHERE project_id=OLD.project_id AND mode='binary')
BEGIN SELECT RAISE(ABORT,'image_binary_artifact_immutable'); END;

CREATE TRIGGER artwork_binary_role_insert BEFORE INSERT ON artwork_binary_edges
WHEN NOT EXISTS (
  SELECT 1 FROM artifact_versions a WHERE a.id=NEW.version_id AND a.project_id=NEW.project_id
    AND a.artifact_type='image-asset' AND NEW.digest=CASE NEW.role
      WHEN 'display' THEN json_extract(a.content_json,'$.fileSha256')
      WHEN 'thumbnail' THEN json_extract(a.content_json,'$.thumbnailSha256')
      WHEN 'original' THEN json_extract(a.content_json,'$.provenance.sourceSha256') END
)
BEGIN SELECT RAISE(ABORT,'image_binary_role_lineage_invalid'); END;
CREATE TRIGGER artwork_binary_role_immutable BEFORE UPDATE ON artwork_binary_edges
BEGIN SELECT RAISE(ABORT,'image_binary_role_immutable'); END;
CREATE TRIGGER artwork_binary_role_preserved BEFORE DELETE ON artwork_binary_edges
WHEN EXISTS (SELECT 1 FROM artwork_binary_projects p WHERE p.project_id=OLD.project_id AND p.mode='binary')
BEGIN SELECT RAISE(ABORT,'image_binary_role_immutable'); END;
CREATE TRIGGER artwork_binary_file_registered BEFORE INSERT ON artifact_versions
WHEN NEW.artifact_type='image-file' AND EXISTS
  (SELECT 1 FROM artwork_binary_projects WHERE project_id=NEW.project_id AND mode='binary')
  AND NOT EXISTS (SELECT 1 FROM artwork_binary_objects o WHERE o.project_id=NEW.project_id
    AND o.digest=json_extract(NEW.content_json,'$.sha256') AND o.bytes=json_extract(NEW.content_json,'$.bytes'))
BEGIN SELECT RAISE(ABORT,'image_binary_body_not_registered'); END;

-- Artwork versions and the A1 projection are committed with these role edges.
CREATE TRIGGER artwork_binary_link_version AFTER INSERT ON artifact_versions
WHEN NEW.artifact_type='image-asset' AND EXISTS
  (SELECT 1 FROM artwork_binary_projects WHERE project_id=NEW.project_id AND mode='binary')
BEGIN
  INSERT INTO artwork_binary_edges VALUES (NEW.id,'display',NEW.project_id,json_extract(NEW.content_json,'$.fileSha256'));
  INSERT INTO artwork_binary_edges VALUES (NEW.id,'thumbnail',NEW.project_id,json_extract(NEW.content_json,'$.thumbnailSha256'));
  INSERT INTO artwork_binary_edges SELECT NEW.id,'original',project_id,digest FROM artwork_binary_edges
    WHERE version_id=json_extract(NEW.content_json,'$.baseVersionId') AND project_id=NEW.project_id
      AND role='original' AND digest=json_extract(NEW.content_json,'$.provenance.sourceSha256');
END;
`;
