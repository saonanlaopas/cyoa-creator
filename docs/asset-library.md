# Asset Library (V1)

The library accepts images as candidates, separately reviews/approves them, and preserves immutable replacement history. **To use an approved image in a passage or an offline game export, follow the [Illustrated scenes workflow](illustrated-scenes.md#upload-to-offline-export).** Scene assignment and rendering are separate Creator features, not library operations. The library does not generate images or call a provider.

## Creator

Open **Asset library** from any Long-form project. **New asset** accepts one static PNG, JPEG or WebP with title, description and alternative text. Credit, license and tags are authored metadata; an unspecified license remains a review warning, not a claim of permission.

Selecting an image sends it to the local Creator server to check its normalized full-image and thumbnail sizes without saving a candidate. The library shows project-wide retained and remaining bytes, and the check reports how many additional bytes the candidate would retain after deduplication. If the candidate does not fit, use the reported shortfall to choose a smaller source or use a separate project. Approving or rejecting a candidate never frees retained bytes.

An upload creates an unapproved candidate and rechecks capacity before writing. **Review candidate** shows its full image, metadata, license findings and any retained approved image. Explicitly review the exact content before **Approve candidate** or **Reject candidate**. Editing local fields invalidates the displayed review; saving metadata makes another candidate. Uploading a replacement binds to the exact current asset version and never silently replaces the retained approved image.

**History** inspects prior metadata and full image bytes, with bounded pagination. Historical views cannot overwrite newer work. **Return to current version** and **Refresh assets** recover after external edits or stale-version conflicts. **Inspect usage** reports library version references separately from scene and World map assignments. It does not infer usage from prose.

### Selecting artwork

In Illustrated scenes, Scene defaults or World, open the artwork picker and search approved artwork. Use the role and binding filters to narrow the results. Defaults show designated backgrounds and portraits with the required current bindings. A batch searches among saved defaults and shows the exact pins in its review.

Pick an image to edit the proposed assignment. Review it and explicitly Apply to write it to the project. Cancel or press Escape to close the picker. An existing pin shows its saved title, thumbnail and exact version, including when later approvals are available for the same logical asset.

### Designations

Add an optional designation to an upload or metadata revision. Existing images can stay unclassified. Use searchable tags alongside designations for free-form grouping.

| Role | Optional fields |
| --- | --- |
| `background`, `full-scene-illustration`, `map` | World `locationId`, authored `stateKey` |
| `portrait` | Story Bible `characterId`, authored `expressionKey` |
| `reference-sheet` | Story Bible `characterId`, World `locationId` |

For example, `metadata.designation: { "role": "portrait", "characterId": "character-protagonist", "expressionKey": "concerned" }`. Keys are case-sensitive, start with an ASCII letter or digit, and may contain letters, digits, underscores or hyphens (60 characters maximum). Variant keys are labels, not live state conditions. Use **Approved versions only** with role, status, character, location, expression or state filters. Search matches titles, descriptions and tags, using Unicode normalization and lowercase matching. Next and Previous browse one bounded page at a time.

Review and approve a designated candidate as usual. If a bound character or location is later removed, reads flag the missing target. Revise the asset and clear that binding, choose another canonical record, or select **Unclassified**; then review and approve the new candidate. MCP clients clear the designation by omitting `metadata.designation` from the complete replacement metadata, or clear one binding by omitting its field. Stale candidates may still be rejected after review. Historical approvals, backups, and exact scene/map references remain intact. A designation never assigns artwork or establishes a default. To set one explicitly, use [Defaults and reviewed batches](illustrated-scenes.md#defaults-and-reviewed-batches).

## Restricted Assistant Import

Configure an explicit local staging directory before starting the server:

```sh
export CYOA_ASSET_STAGING_DIR='/absolute/path/to/a/dedicated/staging-directory'
node apps/server/dist/main.js
```

Keep staging outside Git and put only files intended for import there. This is a server capability, disabled by default. The assistant's own authorized filesystem tools may place a supplied/generated image there; Creator does not expose a filesystem writer, image-generation provider or URL downloader.

These are the Asset Library tools. For current project capabilities, use authenticated MCP `tools/list` and the [desktop allowlist](examples/codex-local-mcp.toml); the library table is not the complete registry.

| Tool | Boundary |
| --- | --- |
| `list_assets` | Title/description/tag search with 25 compact summaries per page. Follow `nextCursor` with the same project, search and filters. Combine `status`, `role`, `characterId`, `locationId`, `expressionKey` and `stateKey`. With `approvedOnly: true`, filters apply to the latest approval for each asset. `defaultEligible: true` requires the designation and live bindings used by scene defaults. Capacity remains project-wide. |
| `list_asset_bindings` | Current canonical IDs/names; `kind: "character"` or `"location"`, optional search, 50 per page. |
| `read_asset` | Exact version metadata, provenance and image URLs, with 20 history records per page. Pass the recorded `versionId` when inspecting a pin. For assignment, use `review_scene` then `apply_scene`. |
| `asset_usage` | Exact library references and current scene, map and default assignments with their pinned version IDs. Pages contain up to 25 from each collection. Pass `versionId` to find assignments that use one historical version. |
| `list_staged_assets` | Regular image basenames, byte counts and SHA-256 only; no arbitrary paths |
| `inspect_staged_asset_capacity` | Read-only check of one exact `filename` and `sourceSha256`. Returns normalized image and thumbnail bytes, deduplicated additional bytes, project usage, limit, remaining bytes and shortfall. A check does not reserve space or authorize import. |
| `import_staged_asset` | Exact staged basename/digest to unapproved candidate; explicit consent and operation UUID |
| `revise_asset` | Metadata candidate bound to exact current head |
| `review_asset` | Exact current candidate, retained approval, warnings/usage and locally calculated fingerprint |
| `approve_asset` | Explicit consent to exact candidate and review fingerprint |
| `reject_asset` | Explicit rejection of exact candidate and review fingerprint; prior approval retained |

To browse beyond the legacy offset range, pass the opaque `nextCursor` returned by `list_assets` as `cursor`. Omit `offset` on continuation. Results are ordered by listed-version creation time (newest first) and then version ID. A committed catalogue or binding change in that project invalidates existing cursors. A stale cursor returns `image_catalogue_cursor_stale`; restart without a cursor. Cursors with modified contents, or from another project or filter set, return `image_catalogue_cursor_invalid`. Authenticated clients can continue across a server restart when the catalogue revision is the same.

Discover a staged file, then import it using its exact `sourceSha256`:

```json
{
  "projectId": "<configured-project-UUID>",
  "operationId": "<new-operation-UUID>",
  "approved": true,
  "filename": "harbor.png",
  "sourceSha256": "<digest-from-list_staged_assets>",
  "metadata": {
    "title": "Harbor",
    "description": "The harbor at dusk.",
    "altText": "A signal tower beside blue water.",
    "tags": ["harbor"],
    "credit": "<declared credit>",
    "license": "<declared license>"
  }
}
```

For replacement, also supply `assetId` and `expectedVersionId`. The existing `approved: true` input is unchanged. On import, metadata revision and rejection it authorizes the action only; successful MCP results report `consentKind: "action-authorization"` and the resulting status (candidate or rejected). Only a separate `review_asset` followed by `approve_asset` with the exact review fingerprint approves content; its result reports `consentKind: "content-approval"` and `status: "approved"`. Import reports `assistant-import`, never internal provider generation; it does not verify which generator produced a file.

Only a single basename ending in `.png`, `.jpg`, `.jpeg` or `.webp` is accepted. Absolute paths, path separators, symlinks, directories, devices and URLs are not accepted. An opened regular file is read with no-follow/nonblocking flags and a fixed byte bound, and its exact digest must match. Changing the staged file requires fresh discovery. Source files are not deleted or modified by import.

Reuse identical arguments and the same operation UUID after a lost response. Completed imports can replay even after the source file has disappeared. Changed arguments or reuse across connected editing/asset operations conflict. New imports after source loss require restoring the staged file, not inventing a success receipt.

## Storage And Validation

Image data is normalized through Sharp to oriented sRGB RGBA pixels and encoded as canonical PNG through PNGJS. Source EXIF and unknown PNG metadata chunks are not retained. Provenance retains the source basename, original SHA-256, detected MIME type and import kind, with zero provider calls. The stored content SHA-256 identifies normalized bytes, not the original uploaded encoding.

Images and thumbnails are content-addressed immutable `cyoa.image-file` v1 objects in SQLite's existing artifact storage. Base64 encoding keeps material inside the existing strictly validated portable-row format. A project stores identical bytes once; metadata/approval versions reference hashes without duplicating those bytes. SQLite schema 23 builds a compact discovery index from these authoritative records. SQLite triggers maintain it in the same transaction as canonical changes. Portable archives contain canonical data. The receiving database rebuilds its own index as it restores or duplicates that data.

`cyoa.image-asset` v1 records retain candidate/approved/rejected history, exact previous versions and reviewed-candidate bindings. Generic artifact restore cannot promote an old image approval. Direct persistence writes, archive import and duplication validate the lifecycle chain, project ownership, file references, dimensions and canonical bytes. PNG integrity validation checks hashes, CRCs and bounded dimensions before decoding; imported material cannot merely claim a new hash for invalid bytes.

| Limit | Value |
| --- | --- |
| Uploaded/staged source | 8,000,000 bytes |
| Normalized PNG | 8,000,000 bytes |
| Dimension / total pixels | 4,096 per side / 8,000,000 pixels |
| Thumbnail | At most 256 per side / 512,000 bytes |
| Concurrent decoding | 2; additional attempts receive a retryable busy result |
| Project image material | 80,000,000 bytes, including all retained history and thumbnails |
| Project library | 200 distinct assets / 2,000 charged lifecycle versions plus one current review outcome per asset (at most 2,200 total) |
| Staging catalogue | At most 2,000 directory entries / 500 eligible files |

The version budget charges every record except each asset's current approved/rejected head. This bounded completion allowance lets every pending candidate finish review, including existing projects at the former 2,000-record cap. Revising a reviewed head charges both its retained outcome and the new candidate; additional authoring is rejected when it would exceed 2,000 charged records. Approval/rejection preserves that charged count. Direct writes and archive validation use this same rule; no history is removed and no content/lineage checks are bypassed.

Animated and multi-page images, SVG/GIF, MIME mismatches, malformed/truncated inputs and oversized material are rejected before persistence. Resize/re-encode a rejected source within the limits and retry with a new binding when its bytes change. Budget errors retain existing history. Failed content/receipt writes roll back together. Busy decoding can be retried with the same operation ID.

Browser image routes require loopback Host/IP and same-origin requests, reject cross-site requests, and serve only canonical `image/png` with `nosniff`, restrictive CSP and content-addressed URLs. MCP retains its bearer token, configured project allowlist and stricter no-browser-Origin boundary. Binary images never enter tool text results.

## Portability And Compatibility

Full-fidelity archives and verified backups include every candidate, approval, rejection, replacement, thumbnail and immutable file. Privacy-redacted archives retain authored descriptions/credits/provenance and image bytes but omit conversation operation receipts, consistently with the existing privacy policy. Full-fidelity restoration retains retry recovery; duplicated/redacted projects require fresh operation IDs and authorization.

The higher retained-artwork limit does not change publication or recovery limits. Portable archives still cap the ZIP at 128,000,000 bytes and uncompressed contents at 256,000,000 bytes; verified backup and default restore upload cap the outer archive at 128,128,000 bytes. Non-artwork history still counts toward these separate limits. Projects above the former 48,000,000 artwork-byte limit need an updated Creator for archive import and restore.

To reproduce the near-capacity check, run this separately from the unit and browser suites. It takes several minutes and uses only temporary project databases and generated test images.

```sh
pnpm --filter @story-to-cyoa/server exec node --import tsx --conditions=development verification/retained-artwork.ts
```

Duplication gives records independent version identities while retaining project-scoped asset IDs and content hashes. The copied project's images remain usable after the original project is deleted. Missing, corrupt or mismatched material causes atomic import failure, not a partial project or falsely successful backup.

Historical archives without image artifacts remain supported. An older application that does not recognize these versioned image artifact types must reject them rather than silently discard material. Text-game compiler/runtime/save contracts remain unchanged. Unassigned library material is included in project archives, not injected into text-game publications.

Implementation references: [Sharp input limits](https://sharp.pixelplumbing.com/api-constructor/), [PNGJS strict decoding and encoding](https://github.com/pngjs/pngjs). Connected client setup remains project-scoped as described in [connected-editing.md](connected-editing.md).
