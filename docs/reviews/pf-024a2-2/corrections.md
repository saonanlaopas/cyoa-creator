# PF-024A2.2 independent-review corrections

The corrections build on the reviewed checkpoint `81198d8fac5ba03e574f891be4590bb9dc94c215`. The disposable pilot remains the only entry point. Production still opens schema 23, keeps its existing artwork and lifecycle limits, and uses the existing publication and save formats. The qualification tier is available only in explicitly marked disposable workspaces. [Design and acceptance matrix](../pf-024a2/acceptance-matrix.md)

## Before and after

| Finding | Reviewed checkpoint | Correction |
| --- | --- | --- |
| Recovery memory | Profiling showed native Buffer backing stores exceeding 1.2 GB during repeated synchronous PNG checks. During the duplicate validation loop they reached over 1.8 GB. A 600-image probe reproduced the growth outside SQLite. | Recovery checks every canonical PNG with the same decoder, digest and canonical encoder before entering the writer transaction and yields between objects. Restore imports and independently compares exact SQL rows. It rechecks the validated files before committing. Duplication copies the unchanged inline envelopes in SQLite after validating the source and rechecks the exact captured revision. It streams binary objects with fixed-size buffers. |
| False full-fidelity protection | Re-export after redacted restore resolved successfully and wrote a full-fidelity receipt. Ordinary missing legacy originals already had a distinct availability state. | Capture refuses redacted originals, stripped artwork provenance, unavailable source evidence and unsupported reattachment of omitted authoring history. Exact source reattachment can restore eligibility. Legacy originals that were never kept remain eligible. Status withholds current coverage, and Creator presents the omissions and disables the full-fidelity action. Old v3 uploads retain their historical label and expose actual omissions on preview. |
| Verified attachment damage | A same-length change received HTTP 200. Deleting the same file produced HTTP 404 while status still reported the attachment as available. | Historical receipts, current semantic coverage and attachment availability each have their own state. Downloads check the exact SHA-256 before sending headers and check each streamed chunk again against the preflight digest. The pinned file descriptor prevents path replacement from changing the data mid-stream. Exact repair remains deliverable after verification. Expired files are reclaimed in bounded, receipt-owned batches. The historical receipt stays visible. |
| Recovery status contention | Status took a SQLite writer lock while checking every object synchronously. It also rebuilt the full semantic snapshot on any unmatched revision. | Recovery reads through a dedicated read-only connection with WAL confined to the disposable pilot. Semantic recomputation yields during a consistent snapshot. Object checks run asynchronously and reuse seals across unrelated edits. Missing, replaced or modified objects are checked on the next status request. A five-minute integrity refresh also rehashes unchanged objects on demand. Backups, downloads, restore and duplication retain exact content verification. |

The Browser ZIP64 regression covers full and redacted delivery and fresh restores. Source reattachment, true worker interruption before and after commit, missing and corrupted committed objects, an exact lost-response retry, and omission reporting have focused server coverage. The legacy schema 23 service keeps its existing paths.

## Reproducing qualification

Create the authoring fixture in a new disposable file. The fixture uses Creator's offline history builder and includes accepted prose, native history, narrative review and repair history. The fixture contains 962 discussion messages after seeding through the existing repository. The workload adds 1,200 distinct original PNG, JPEG and WebP images and 4,800 immutable artwork lifecycle records. The synthetic raster seed uses Creator's normal image preparation. The scale fixture writes lifecycle history directly into the disposable SQLite copy and validates it through real backup, isolated import, restore, and duplication.

```sh
pnpm build
NODE_ENV=test pnpm --filter @story-to-cyoa/server exec tsx --conditions=development \
  test/fixtures/qualify-recovery-history.ts /absolute/disposable/history.sqlite
CYOA_RECOVERY_HISTORY_FIXTURE=/absolute/disposable/history.sqlite \
CYOA_RECOVERY_ORIGINALS=mixed CYOA_RECOVERY_BROWSER=1 \
CYOA_RECOVERY_PRIOR_HEAD=81198d8fac5ba03e574f891be4590bb9dc94c215 \
  node scripts/qualify-pf024a2-recovery.mjs /absolute/disposable/source-parent /absolute/disposable/restore-parent
```

Both storage parents must exist and have space for the retained binaries, the intact inline compatibility bodies, the ZIP64 attachment and validation scratch. The driver removes only the fixture directories it creates. Source and destination allocation peaks are sampled independently. Each server phase runs in a fresh process with a 192 MiB old-generation setting. Browser measurements report process-tree RSS and proportional set size separately. The status comparison executes the reviewed status implementation on the same corrected fixture and measures an independent SQLite writer. The optional Linux sampler uses `NODE_OPTIONS=--import=/absolute/repo/scripts/profile-pf024a2-memory.mjs` and a writable `CYOA_RECOVERY_PROFILE` output prefix. It samples V8 heap, native Buffer backing stores and Linux resident mappings by phase. SQLite page-cache size is configured and disk allocation is observed separately. Node does not expose SQLite allocator counters, so the report does not attribute residual native RSS to SQLite.

## Disk qualification boundary

The Cloud worker has no effective mount capabilities. Creating a private filesystem failed with `unshare: cannot open /proc/self/uid_map: Read-only file system`. There was also no FUSE device. The review evidence covers injected filesystem exhaustion and a real disposable SQLite page limit with exact retry. Actual dedicated-volume ENOSPC and platform-specific power-loss durability remain open.

## Measured results

The mixed project retained 953,683,882 unique bytes, including 1,200 exact, distinct originals divided equally among PNG, JPEG and WebP. Its 4,800 artwork lifecycle records shared the project with 37 prose draft versions, 962 discussion messages, and native build, review and repair history. The large restore and duplicate retained those counts. Smaller focused tests cover quarantined builds and approved historical artwork pins. [Complete measurements](corrections-measurements.json)

| Operation | Wall time | Peak worker RSS | Peak allocated blocks |
| --- | ---: | ---: | --- |
| Backup and isolated verification | 265.0 s | 386 MiB | 4.96 GB on source |
| Strict restore | 178.3 s | 408 MiB | 2.95 GB on source, 3.83 GB on target |
| Independent duplication | 113.7 s | 320 MiB | 4.98 GB on the instance hosting both projects |

Each measured recovery worker stayed below the 512 MiB budget. The two large backup runs measured 196.8 s and 265.0 s. The direct restore matched the first capture. The later Chromium run matched the refreshed capture both at commit and after opening the project. The duplicate remapped all artwork version IDs and checked every mapped role. A separate check temporarily took the disposable source namespace offline and rehashed all 3,600 objects in the copy. The exact original reads for PNG, JPEG and WebP succeeded in the copy. Every corresponding source and destination object had a distinct filesystem identity.

The reviewed build's separate near-tier corpus shared original and display PNG digests. Its worker peaks were 1,613 MiB for backup, 1,616 MiB for restore and 2,705 MiB for duplication. Those workloads differ from the mixed corpus. The matched 600-image PNG probe isolated the native allocation change. The synchronous loop peaked at 729 MiB RSS and the yielding loop at 174 MiB. The reviewed duplicate's samples reached 2,332 MiB in ArrayBuffer backing stores. The corrected duplicate's sampled ArrayBuffer peak is recorded separately from total RSS in the measurements.

On the same mixed project, the matched warm status measurements fell from 2.53–2.79 s to 0.90–1.42 s. The longest observed status event-loop pause fell from 8.00 s to 111 ms. The cold status remained sensitive to a complete integrity pass and took 9.95 s in that run. A competing writer, signaled after the reviewed status had acquired its writer lock, waited 7.50 s. With the corrected read-only snapshot and concurrent browser restore on a separate installation, the same writer operation took 11.1 ms. A changed revision can temporarily report unknown coverage while the snapshot is being checked. The revert recovered the matching historical receipt.

Chromium natively downloaded the 972,923,552-byte ZIP64 archive in 19.4 s. Under the configured 24 MiB/s upload limit, a partial upload was canceled after 0.93 s, then preview completed in 224.7 s and strict restore in 278.2 s. Preview left the target unpublished. Chromium's process tree peaked at 251 MiB sampled RSS and 168 MiB sampled proportional set size. The target Creator worker peaked at 428 MiB sampled RSS. The two Creator workers together peaked at 540 MiB sampled RSS. The separate 8 MiB/s backpressure probe took 120.5 s including attachment verification and matched the exact archive SHA-256.

Windows and macOS recovery, a 2 GiB reference-host rerun, sustained overlapping near-tier operations and dedicated-volume exhaustion still need qualification. Synchronous SQLite import, row comparison and remapping still produced 14–20 s event-loop pauses during the large recovery operations. The status path no longer holds that writer lock during archive or library integrity work. Production binary activation and the 1 GB production tier remain gated for independent review.
