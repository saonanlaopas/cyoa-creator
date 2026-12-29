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

Create the authoring fixture in a new disposable file. The fixture uses Creator's offline history builder and includes accepted prose, native history, narrative review and repair history. It adds 962 total discussion messages through the existing repository. The workload adds 1,200 distinct original PNG, JPEG and WebP images and 4,800 immutable artwork lifecycle records. The synthetic raster seed uses Creator's normal image preparation. The scale fixture writes lifecycle history directly into the disposable SQLite copy and validates it through real backup, isolated import, restore, and duplication.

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
