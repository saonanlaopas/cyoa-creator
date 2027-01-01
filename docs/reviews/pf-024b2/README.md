# PF-024B2 integrated qualification

This review uses the accepted disposable-pilot source at `776844a2847601e3c03f53dff8c55c5c715236f6`. The qualification branch contains the driver and evidence. Production storage, migration, capacity and publication gates remain closed.

## Corpus and provenance

The driver creates a fresh, guarded qualification workspace. It builds the original eight-passage harbor fixture through authenticated MCP, independently reviews foundations, planning, prose and artwork, and captures a small historical native compilation input. It extends the graph through applied MCP proposals, then submits generated neutral prose as exact authored candidates and accepts them in reviewed batches. The large corpus is a workflow-volume fixture. Its prose and raster designs are deliberately repetitive.

Each staged raster enters Creator as a candidate. Review and approval create an exact first approval. A later metadata candidate and approval add history without changing the rendition. Scenes pin the earlier approval expressly. The first pre-binary import remains legacy-original-unavailable. Creator's Asset Library browser UI supplies one metadata revision and approval. The remaining artwork operations use authenticated MCP over actual loopback HTTP. The generator supplies input files and never inserts artwork, scene or authoring records into SQLite. Read-only inspection counts stored data, checks original bytes and compares restored state.

The existing guarded qualification capability supplies the disposable tier. The driver does not add another enrollment path or override production limits. The historical control exercises the accepted binary pilot migration on its disposable project solely to enter the existing binary import and recovery path.

The prior B1.2 synthetic renderer benchmark constructed a package without Creator authoring and remains a separate reference. This report uses real Creator persistence, compilation, export and recovery. An authored version count measures the records created by the real workflow. It does not certify creative variety. [Earlier synthetic and small Creator evidence](../pf-024b1/renderer-checkpoint.md)

## Reproduce

Use the pinned Node, pnpm, Tweego and Chromium setup and build the accepted product once with `pnpm build`. Run the evidence checkout from its repository root. Keep the workspaces and logs on disposable storage. The phase paths are emitted by the driver.

```bash
loader=./apps/server/node_modules/tsx/dist/loader.mjs
driver=docs/reviews/pf-024b2/creator.mjs
node --import "$loader" "$driver" init /tmp
lab=/tmp/pf024b2-disposable-REPLACE-WITH-GENERATED-PATH
for phase in graph art scenes publish play recover legacy; do
  node --import "$loader" "$driver" "$phase" "$lab" || break
done
```

The independent `legacy` probe can run after the other stages. Its Creator process is separate because legacy readiness materializes inline artwork. Keep raw logs and the workspace when a phase fails. Run a fresh workspace for an independently repeated complete run. The scale defaults are 1,100 assets and 520 additional passages. `B2_ASSETS=24 B2_PASSAGES=20` at initialization runs a diagnostic smoke corpus. It is never a substitute for the scale run. The scripts create random scoped MCP credentials at launch and keep them out of the evidence. Each fixture has fresh project and version identifiers. Archive byte-identity comparisons are made within the same run.

The fixture uses PNG, JPEG and WebP originals between 384 × 512 and 1280 × 720. The large authored route runs through the normal native choices, time and map controls. The browser uses the Creator-delivered renderer kit and exact exported files. The offline box uses Chromium's file-selection protocol to open paths on the same machine. Human chooser duration and native desktop MCP installation remain separate.

## Independent review observations

A 14-passage authoring proposal exceeded the existing MCP output-scope bound. Batches of five kept the authored graph within the review contract. On the smoke corpus, changing graph links marked four accepted original passages stale. Creator blocked export until the same text was resubmitted against the current authoring context and separately reviewed and accepted. The driver uses that normal authoring path.

The two-tab stale-deletion probe targets an existing manual slot. Tab A opens the confirmation. Tab B reloads that namespace, advances play, and overwrites the same slot. Tab A confirms its earlier dialog. The browser inspects the persisted key and content before and after. A second trial deletes and recreates under a new key while Tab A's dialog stays open. The new key serves as the isolation control.

## Measurements

| Creator authoring phase | Elapsed | Observed result |
| --- | ---: | --- |
| Foundations, original native build and pilot anchor | 4.4 s | Eight original passages plus a verified historical release with two artwork references |
| Reviewed MCP graph expansion | 47.7 s | 520 new passages through 104 bounded edit proposals |
| Context-bound draft submission and acceptance | 310.8 s | 520 accepted survey passages and 81,328 words of neutral fixture prose |
| Artwork upload, revision and approval | 879.7 s | 1,100 assets, 4,400 lifecycle records, 2,200 approvals, and 289,392,906 retained binary bytes |
| Historical scene assignment | 16.8 s | 520 survey scenes plus the opening, four use positions per scene, and 2,085 current scene and map references |
| Stale-prose reconciliation | 6.9 s | Four original accepted passages re-reviewed with exact prose |
| Catalogue and original-preview boundary | 1.4 s | The last asset's four versions were available in Creator, and its original-only preview request returned 404 |
| Historical native input replay after scale edits | 0.4 s | The exact historical deferred ZIP matched the pre-expansion archive SHA-256 |

Role storage was 191,079,488 display bytes, 77,336,903 source-original bytes, and 20,976,515 thumbnail bytes. The source inputs were 367 PNGs, 367 JPEGs, and 366 WebPs. The pre-publication workspace occupied about 668 MB on disk. Workspace allocation includes SQLite, retained inline image records and history in addition to binary rendition files. These figures qualify the catalogue and reference counts exercised here. The retained binaries are well below the proposed 1 GB tier, so these operations cannot establish its integrated recovery capacity.

The first current deferred export took 154.9 seconds and delivered a 192,940,940-byte ZIP. Its 521 scenes and one map reference 1,100 distinct display objects through 2,085 exact pins. All 1,100 approvals in its closure were historical. No original-only digest appeared in the closure. Spot probes to the same Creator process remained available during export, with 133 ms p95 and 198 ms maximum across 382 samples. These probes measured a small loopback read. Authoring latency during export remains unmeasured. A visual-only re-export took 150.5 seconds. It retained gameplay and configuration identity, changed presentation identity, and added one approved version while reusing the existing display objects.

### Offline playback

| Measure | Integrated Creator result |
| --- | ---: |
| Folder selection to first controls | 596 ms |
| Folder selection to all opening artwork | 872 ms |
| Opening file reads | 2,581,313 bytes including four PNGs |
| 240 sequential transitions to controls | 66 ms p50, 107 ms p95 |
| 240 sequential transitions to all four canvases | 160 ms p50, 272 ms p95 |
| Additional transitions with both tabs active | 12 |
| Map area changes | 48 |
| Browser-tree RSS peak | 702 MiB |
| Browser-tree RSS after closing the second tab and 20 seconds idle | 339 MiB |
| First-tab encoded artwork cache high water | 2,104,376 bytes |
| First-tab bitmap opens and closes | 1,130 each |

The Chromium journey waited until midnight in game, inspected and used map routes, reached a new scene while its folder was disconnected, and reconnected to a moved folder. Same-length PNG corruption left dialogue and three working canvases visible. Reselecting the repaired folder restored the fourth. Autosave, manual load and rewind worked across the visual-only repack. The offline journey made zero HTTP requests. Chrome's time includes selecting openable files through its automation interface. The fixture had just been extracted and this was one startup observation.

### Recovery and portability

| Operation | Time | Result |
| --- | ---: | --- |
| Creator backup verification and browser download | 173.5 s to receipt, 176.8 s to delivery | 359,466,063-byte full-fidelity archive, matching digest and current recovery status |
| Same-length damaged restore | 4.9 s | HTTP 409 with `recovery_v3_preview_stale` and no destination project |
| Browser preview and strict restore | 164.5 s preview, 183.2 s restore | Destination appears only after confirmation and successful restore |
| Re-export of restored project | 145.2 s | Exact current deferred archive and earlier historical archive both match the source SHA-256 |
| Independent duplication through Creator | 112.0 s to duplicate response | Same history counts and byte accounting, distinct identity, all 2,085 published pins remapped |

Restoration preserved 528 passages, 1,064 draft versions, 1,175 passage entity versions, 106 passage structure versions, 523 scene versions, two native builds, and all 4,400 artwork lifecycle records. Five retained source-file samples matched their original digests and the legacy original remained unavailable. The duplicate used a separate save namespace, retained byte-exact originals in three samples, and accepted a name edit while leaving the source project name intact. Retrying the same duplication operation returned the same copy.

The sampled recovery worker peaks were 457 MiB for backup, 487 MiB for preview and strict restore combined, and 449 MiB for duplication. Each observed peak was below the existing 512 MiB worker target for this fixture. The largest sampled qualification-process tree during recovery was 1,522 MiB. RSS sums can count shared mappings, sampling was every two seconds, and the host was outside the hard 2 GiB test conditions. The largest sampled workspace disk use was 3.33 GB during duplication and republishing. Preview and restore increased used space on the disposable volume by up to 1.40 GB during that phase. These figures include overlapping files from the lab workflow. [Sanitized measurements](measurements.json)

### Bottlenecks observed

- Artwork ingestion and approval took 14.7 minutes. Canonical rendition generation and validation happen on the real Creator path, and persisted inline image records coexist with binary objects under the reversible pilot. Retained binary bytes alone understate the workspace allocation.
- Deferred publication spent roughly 2.5 minutes preparing, checking and delivering each release. Changing one presentation pin still repackaged the full playable closure. Creator verifies the archive before delivery. The export measurements cover that complete route.
- The isolated legacy native-readiness probe took 79.0 seconds, reached approximately 3.0 GiB RSS, and rejected the 1,100-image projection at the existing 200-asset limit. The legacy path assembles inline artwork before applying that validation. The verified current deferred export and the exact small historical replay exercise separate paths. Capturing and replaying a large immutable historical deferred release remains open.
- The scale run measured complete recovery with 289 MB of retained binary artwork. The prior B1.2 synthetic renderer test used 1,200 objects, 6,154 references and a 741 MB archive without Creator authoring or recovery. This integrated run complements that renderer benchmark. Its larger authoring history and smaller art payload support different conclusions.

## Save concurrency finding

The diagnostic and integrated runs each stored two manual saves from simultaneous tabs under distinct keys. Both reproduced a stale same-key deletion. Tab A opened confirmation for the older contents. Tab B overwrote that slot with a later passage and the same key. Tab A's earlier confirmation removed the updated entry. When the other tab created a replacement under a different key, the same stale confirmation preserved the replacement. The result demonstrates that the current scope protects the storage key from cross-slot substitution, while confirmation has no binding to the contents the player reviewed. Concurrent manual-save safety remains open.

## Gate interpretation

The accepted pilot can be exercised at a higher catalogue count without enrolling a normal Creator database. An ordinary in-memory Creator instance returned 404 for the pilot kit and used schema 23 with the existing limits of 200 assets, 2,000 lifecycle versions and 80,000,000 retained artwork bytes. The qualification host has two CPU quota cores, an 8 GiB cgroup limit and a roughly 4.9 GiB disposable filesystem. It is outside the dedicated ENOSPC and hard 2 GiB conditions.

| Boundary | Disposition |
| --- | --- |
| Large Creator authoring, approval and deferred publication | Pilot evidence complete at the tested count and payload |
| Linux Chromium offline gameplay and approved-pin rendering | Pilot evidence complete for the 240-transition trace, folder recovery and compatible visual repack |
| Full-fidelity backup, strict recovery and independent duplication | Pilot evidence complete for this integrated 289 MB artwork fixture |
| Concurrent manual-save safety | Open. A stale dialog deleted an overwrite at the same key |
| Large immutable historical release and legacy-format support at this count | Open. The existing native cap blocked legacy readiness. Exact historical replay was demonstrated on the smaller capture |
| Production activation | Closed to users. No production activation gate was cleared by this run |

The [B1 acceptance matrix](../pf-024b1/acceptance-matrix.md) and the [A2 recovery runbook](../pf-024a2-2/qualification-runbook.md) remain in force. Physical devices and file viewers, macOS and Windows durability, dedicated-volume ENOSPC, hard host memory limits, sustained near-tier overlapping work and user-facing edit retry remain separate gates. A binary tier measured by retained bytes requires its own integrated byte-tier evidence.
