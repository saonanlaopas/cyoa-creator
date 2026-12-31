# PF-024B1.1 deferred publication foundation

This checkpoint implements the package foundation from reviewed design commit `593af4ed1018258d9f660b1be07eb7055fe0ffb7`. It exposes a data package through an explicit disposable Creator pilot. The package has no player script, HTML, iframe carrier or authoring entry point. The renderer and offline launch experience belong to the [next milestone](renderer-milestone.md). The accepted [A2.2 qualification gates](../pf-024a2-2/qualification-runbook.md) remain separate from publication.

## Entry point and publication authority

A local test or review harness supplies both a guarded `ArtworkStoragePilot` and `deferredPublicationPilot: true` to `buildApp`. Creator's normal startup and its existing export routes have no selector for the pilot. The only entry points are same-origin loopback requests to:

- `POST /api/pilot/deferred-publications/<projectId>/export`. Omit the query for the current approved project, or pass the exact `inputArtifactVersionId` of a normal, non-quarantined historical native compilation input.
- `POST /api/pilot/deferred-publications/verify`. Upload one ZIP in multipart field `file`. Verification returns a manifest, integrity identities and closure counts. It does not extract files, install a game, create an authoring project or open save storage.

The current path reuses Creator's native readiness, frozen graph, accepted prose, World, runtime and player configuration checks. It captures scene sources and World pins before releasing its read snapshot. The historical path checks the exact input, provenance, immutable dependencies and quarantine. It recalculates the legacy scene and map presentation fingerprints using one approved rendition at a time. An ephemeral media-free input drives the same native compiler and is never saved as legacy history. The compiler removes artwork presentation and debug provenance from the generated gameplay projection. A new deferred release can exceed the legacy inline artwork-table limit. Reissuing it from a persistent deferred-only compilation record requires a separately reviewed history format. Historical replay in this pilot uses an existing native compilation input. Native locations, routes, traversal, time, progression and choice payloads still pass the existing runtime validator.

The publisher reads an exact pinned version through the same approved display resolver and the persistence display-role access path. Each referenced approval must have its own valid display edge, including when two approvals share a hash. The publisher validates each edge and reads the underlying rendition once per digest. Scene and map version IDs bind the original associations. A default contributes artwork when a reviewed scene batch has materialized that exact default into a scene; unused defaults do not enter the package. Display descriptors contain only version IDs, digest, approved alt text, credit and license. Media entries carry byte-exact canonical PNGs. A change to an approval or its attribution changes the presentation identity even if the media digest is shared. The writer never requests original-only bytes, thumbnails, filenames, original availability, provenance or provider data. An unavailable or redacted original has no effect on an exact approved display.

## Wire format and integrity

| File | Contract |
| --- | --- |
| `manifest.json` | `cyoa.deferred-artwork-publication` v1. Declares the stored ZIP32 profile, exact gameplay and presentation files, build and compatibility policy. |
| `gameplay.json` | `cyoa.deferred-gameplay` v1. Validated media-free native gameplay and player configuration. |
| `presentation/index.json` | `cyoa.deferred-presentation` v1. Bounded, ordered shard ranges and exact size and SHA-256 for each shard. |
| `presentation/shard-NNNNN.json` | `cyoa.deferred-presentation-shard` v1. Sorted records keyed by kind and stable scene/map/approval/object identity. |
| `media/<sha256>.png` | Stored canonical display bytes. All other entries, executable or inert, are rejected by the verifier. |

Gameplay identity is SHA-256 over the gameplay profile, game ID and native semantic payload. It excludes source lineage and artwork presentation. Configuration has its own SHA-256. Presentation identity is the SHA-256 of the index, which binds every shard and all referenced hashes. Release identity binds the declared schema, carrier, exact gameplay and index bytes, build provenance and save profile. The HTTP responses expose the distinct archive byte digest. Checksums support integrity and deterministic comparison. Detached verification checks the package's internal consistency. Creator establishes approval when exporting. Publisher authenticity remains a distribution concern.

Canonical JSON uses sorted code-unit keys and strict schemas. The verifier checks byte limits before allocation, bounds JSON nesting, requires exact canonical encoding, and rejects duplicate JSON keys, unknown versions and extra fields. It checks archive path grammar, exact central/local agreement, record placement, CRC and media SHA-256, canonical PNG decoding, dimensions and pixel limits. It checks shard intervals and enforces a complete closure across native passage/location IDs, scenes/maps, approvals and distinct media. Extra files or missing declarations fail verification.

The foundation uses classic stored ZIP under its fixed 1.1 GB archive ceiling, with 64 KiB writes and reads, constant ZIP timestamps, and fixed deterministic output ordering for each phase. The position-based writer and reader reuse A2.2's existing archive primitives. The original recovery dialect remains ZIP64. Metadata is bounded independently of the archive, including a 512 KiB manifest and index, 2 MiB shard budget and 32 MiB aggregate presentation metadata budget. The native gameplay payload is a separately bounded document. Both the current inline repository and the guarded binary read path materialize a single canonical rendition at a time. The publisher never builds an aggregate Base64 catalogue or a whole archive buffer.

The pilot reserves one private spool operation per instance. After a complete archive is written, the server independently verifies the archive and computes the transport digest from the same open descriptor it will stream. Cancellation and normal errors use the owned spool cleanup path. Abrupt host/process loss can leave a disposable spool. Cross-process spool reclamation, physical disk exhaustion qualification and multi-instance admission remain open and are not added to the accepted A2.2 gates by this checkpoint.

## Save compatibility

The exported save policy is `cyoa.deferred-save-v1` with an exact compatibility identity over gameplay and configuration. The runtime helper uses a separate namespace and wrapper around the existing validated native session. Visual-only changes share the deferred save identity. A different gameplay contract, game ID or player config requires a separate namespace. Native v1 save blobs are explicitly rejected by the deferred restore helper. Conversion requires a future reviewed compatibility proof and explicit opt-in copy. Native storage, native saves and compatibility rules for Standalone HTML, Static ZIP and Compact ZIP use their existing code. The deferred contracts are exported only through the dedicated runtime package subpath. The existing compiled browser bundle was checked for absence of the new schemas. B1.1 implements the save policy and native state validation. Browser storage and folder reconnection are renderer work.

## Verification and reproduction

The focused Creator test builds an approved disposable project through its usual authoring interfaces. It uses scene defaults and an applied batch, an approved historical scene and map, shared canonical bytes, distinct original bytes containing a private marker, a legacy original that was never retained, and a privacy-redacted recovery. It compares native wait, rewind and save state, observes reproducible archive bytes for a fixed historical release, rejects unapproved scene selection, and verifies that malformed packages cannot install or change a project. Browser compatibility coverage for the original formats remains in the standard suite. [Creator end-to-end test](../../../e2e/deferred-publication.spec.ts) · [Focused protocol tests](../../../apps/server/test/deferred-publication.test.ts)

The disposable scale harness isolates the package writer/reader from Creator authoring. It generates native gameplay and canonical on-disk artwork, invokes the exact package writer and verifier under a 192 MiB V8 old-generation setting, and compares release identity and closure. It removes its own generated fixture. The retained originals, approvals and historical snapshot checks above come from the actual Creator test. [Scale harness](bench-foundation.mjs)

```sh
pnpm build
pnpm test apps/server/test/deferred-publication.test.ts apps/server/test/streamed-recovery.test.ts
pnpm exec playwright test e2e/deferred-publication.spec.ts --workers=1
node --max-old-space-size=192 --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  docs/reviews/pf-024b1/bench-foundation.mjs /absolute/path/to/owned-lab
```

### Recorded results

The full Creator test preserved exact two-version/one-digest closure for the historical release. It produced identical bytes on historical re-export, used a distinct presentation identity after a visual revision, and retained the same gameplay and deferred-save identity. Redacted restore kept the current presentation and gameplay identities while exposing no original material. The fixture also confirmed that existing storage protections prevent removal of a committed display edge. Verification rejected a CRC-correct same-length media change, a missing media file, an undeclared executable carrier, an unsupported version and a truncated package. A partial upload canceled through the real HTTP connection released the spool, and a competing operation received the pilot's retry response. The test observed no additional legacy native history writes.

The isolated scale run packaged 2,050 scenes and 6,150 references with 1,200 distinct PNG objects. It streamed 115,251,926 display bytes into a 119,046,852-byte ZIP. Archive creation took 13.1 seconds, independent verification 12.4 seconds and peak process RSS was 311 MiB. The 192 MiB setting capped JavaScript old generation rather than total memory. This run did not use a near-ceiling archive or measure Creator compilation, a hard host limit, or HTTP transfer time. [Sanitized Creator and scale evidence](foundation-measurements.json)

The [B1 design acceptance matrix](acceptance-matrix.md) remains the release checklist. This package milestone provides compilation, closure, identity, validation and save-profile evidence. Browser opening, physical-platform support, sustained memory, folder permission behavior, and final production authorization remain separate gates.
