import { createHmac, timingSafeEqual } from "node:crypto";
import { sourceDigest, type ImageAsset, type ImageCatalogueFilters, type ImageDesignation } from "@story-to-cyoa/domain";
import type { StoryDatabase } from "./database.js";

const pageSize = 25;
const filterColumns = {
  role: "role", characterId: "character_id", locationId: "location_id",
  expressionKey: "expression_key", stateKey: "state_key", status: "status",
} as const;
const registered = new WeakSet<StoryDatabase>();
export const foldArtworkSearch = (value: string) => value.normalize("NFC").toLowerCase();

export function registerArtworkSearch(database: StoryDatabase) {
  if (registered.has(database)) return;
  database.function("artwork_fold", { deterministic: true }, value => foldArtworkSearch(String(value)));
  registered.add(database);
}

type Cursor = { scope: string; revision: string; date: string; id: string; offset: number };
type CatalogueRow = {
  id: string; version: number; created_at: string; asset_id: string; status: ImageAsset["status"]; title: string;
  designation: string | null; thumbnail_hash: string; approved_id: string | null;
};

function signingKey(database: StoryDatabase) {
  return (database.prepare("SELECT key FROM artwork_cursor_key WHERE id=1").get() as { key: string }).key;
}
function sign(key: string, value: string) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(value).digest();
}
function encodeCursor(key: string, cursor: Cursor): string {
  const body = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return `${body}.${sign(key, body).toString("base64url")}`;
}
function decodeCursor(key: string, value: string, scope: string, revision: string): Cursor {
  const match = /^([\w-]+)\.([\w-]{43})$/.exec(value);
  if (!match) throw new Error("image_catalogue_cursor_invalid");
  const [, body, signature] = match;
  const decoded = Buffer.from(signature!, "base64url");
  if (decoded.toString("base64url") !== signature || !timingSafeEqual(sign(key, body!), decoded)) {
    throw new Error("image_catalogue_cursor_invalid");
  }
  const cursor = JSON.parse(Buffer.from(body!, "base64url").toString()) as Cursor;
  if (cursor.scope !== scope) throw new Error("image_catalogue_cursor_invalid");
  if (cursor.revision !== revision) throw new Error("image_catalogue_cursor_stale: restart from the first page");
  return cursor;
}

// A savepoint can be used by both read-only calls and reads inside an existing write transaction.
export function artworkReadSnapshot<T>(database: StoryDatabase, read: () => T): T {
  database.exec("SAVEPOINT artwork_read");
  try { return read(); }
  finally { database.exec("RELEASE SAVEPOINT artwork_read"); }
}

export function listArtwork(database: StoryDatabase, projectId: string, search: string, legacyOffset: number,
  filters: ImageCatalogueFilters, cursor?: string) {
  if (cursor && legacyOffset) throw new Error("image_catalogue_cursor_invalid: use a cursor or an offset");
  registerArtworkSearch(database);
  const query = foldArtworkSearch(search);
  const active = Object.entries(filterColumns).flatMap(([field, column]) => {
    const value = filters[field as keyof typeof filterColumns];
    return value === undefined ? [] : [{ column, value }];
  });
  const approved = filters.approvedOnly === true;
  const defaultEligible = filters.defaultEligible === true;
  const scope = sourceDigest({ projectId, query, approved, active, defaultEligible });
  const bound = (kind: "character" | "location", artifact: string) => `EXISTS (
    SELECT 1 FROM artwork_bindings b WHERE b.project_id=a.project_id AND b.kind='${kind}' AND b.binding_id=a.${kind}_id AND b.name IS NOT NULL
      AND b.owner_id=(SELECT v.id FROM artifact_versions v WHERE v.project_id=a.project_id AND v.artifact_id='${artifact}' ORDER BY v.version DESC LIMIT 1)
  )`;
  const where = `a.project_id=? ${approved ? "AND a.status='approved'" : ""}
    AND NOT EXISTS (SELECT 1 FROM artwork_versions newer
      WHERE newer.project_id=a.project_id AND newer.asset_id=a.asset_id AND newer.version>a.version
      ${approved ? "AND newer.status='approved'" : ""})
    ${query ? "AND instr(artwork_fold(a.title || ' ' || a.description || ' ' || a.tags),?)>0" : ""}
    ${defaultEligible ? `AND ((a.role='background' AND ${bound("location", "world-definition")})
      OR (a.role='portrait' AND a.expression_key IS NOT NULL AND ${bound("character", "bible")}))` : ""}
    ${active.map(({ column }) => `AND a.${column}=?`).join(" ")}`;
  const args = [projectId, ...(query ? [query] : []), ...active.map(({ value }) => value)];
  // Keep the revision, count and rows from one SQLite snapshot, including with another writer.
  return artworkReadSnapshot(database, () => {
    const revision = (database.prepare("SELECT revision FROM artwork_catalogue_state WHERE project_id=?").get(projectId) as { revision: string } | undefined)?.revision ?? "";
    const key = signingKey(database);
    const after = cursor ? decodeCursor(key, cursor, scope, revision) : undefined;
    const { total } = database.prepare(`SELECT COUNT(*) total FROM artwork_versions a WHERE ${where}`).get(...args) as { total: number };
    const rows = database.prepare(`SELECT a.id,a.version,a.created_at,a.asset_id,a.status,a.title,a.designation,a.thumbnail_hash,
        ${approved ? "a.id" : `(SELECT v.id FROM artwork_versions v WHERE v.project_id=a.project_id AND v.asset_id=a.asset_id
          AND v.status='approved' ORDER BY v.version DESC LIMIT 1)`} approved_id
      FROM artwork_versions a WHERE ${where}
      ${after ? "AND (a.created_at<? OR (a.created_at=? AND a.id>?))" : ""}
      ORDER BY a.created_at DESC,a.id LIMIT ? ${after ? "" : "OFFSET ?"}`)
      .all(...args, ...(after ? [after.date, after.date, after.id, pageSize + 1] : [pageSize + 1, legacyOffset])) as CatalogueRow[];
    const items = rows.slice(0, pageSize).map(row => ({
      assetId: row.asset_id, versionId: row.id, version: row.version, status: row.status, title: row.title,
      designation: row.designation ? JSON.parse(row.designation) as ImageDesignation : undefined,
      thumbnailHash: row.thumbnail_hash, approvedVersionId: row.approved_id,
    }));
    const offset = after?.offset ?? legacyOffset;
    const last = rows[pageSize - 1];
    const nextCursor = last && rows.length > pageSize
      ? encodeCursor(key, { scope, revision, date: last.created_at, id: last.id, offset: offset + pageSize }) : null;
    return { total, offset, items, nextCursor };
  });
}
