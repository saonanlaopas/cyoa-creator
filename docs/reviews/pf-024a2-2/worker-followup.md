# PF-024A2.2 fail-closed export and isolated recovery workers

This review starts at `731dcdb18438c4a5141030bc681df988488602e8`. The application changes were measured at `04aed7837f54c9ff6d114df5345ce1bfa451ec32`. All operations used generated disposable projects. [Architecture and earlier qualification](README.md)

## Before and after

| Finding | Reproduction at the reviewed checkpoint | Correction and verification |
| --- | --- | --- |
| Privacy fallback | An explicit privacy request on an ordinary database or inactive binary library returned a legacy full-fidelity ZIP. An unsupported mode on an active library could enter the full-fidelity path. Stale Creator UI initiated downloads for a legacy ZIP, an unmarked JSON receipt and an explicitly full-fidelity receipt. | The server validates the complete query before mode selection and rejects redaction when the pilot library is unavailable. Creator requires the exact redacted receipt and same-project attachment handle before creating a download link. The GET binds the declared mode again. Tests cover legacy and inactive storage, invalid and repeated modes, a valid redacted receipt and a full-fidelity attachment bound to a redacted GET. Legacy backup with the default request keeps its existing format. |
| Duplicate destination integrity | A same-length change to a staged original immediately before promotion still produced a visible project and a successful receipt. | Recovery hashes the staged destination independently of the source-copy hash. The promotion transaction checks each verified file seal before rename and again after rename, before commit. Fault tests corrupt the bytes before hashing, before rename and after rename. Each leaves the source readable, no visible copy, no success receipt and no owned scratch. An exact retry publishes one valid copy and replays its receipt. |
| Request responsiveness | SQLite import and history remapping ran synchronously inside the HTTP server process. An authoring request could wait behind isolated verification even though it concerned another project. | The guarded pilot uses up to two child recovery processes per Creator instance. Multipart bytes travel through a backpressured pipe. SQLite still owns each complete publication transaction, and verified promotion remains inside it. During shared publication, incoming authoring writes wait asynchronously for up to two seconds. Continued contention returns a retryable 503. Ordinary reads remain available under WAL. SQLite serializes writer transactions across connections. Disconnect triggers cooperative cancellation, with a 750 ms grace before forced termination of an unresponsive worker. Recovery reclaims known dead-process scratch. An interrupted destination namespace remains bound to the original operation for safe retry. |

## Matched near-tier Creator requests

The matched workload retained 953,683,882 unique binary bytes across 1,200 assets and 4,800 lifecycle records. The 1,200 exact originals were distinct from their display images and split evenly among PNG, JPEG and WebP. It also contained 37 drafts, 962 discussion messages and native build, review and repair history. The corrected run started from a disposable copy of the reviewed restore. [Sanitized measurements](worker-followup-measurements.json)

| Active operation | Reviewed GET p95 / max | Corrected GET p95 / max | Corrected PATCH p95 / max | Corrected peak worker RSS | Reviewed / corrected wall time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Backup and isolated verification | 107 ms / 19.00 s | 27 ms / 236 ms | 48 ms / 110 ms | 397 MiB | 338.7 / 250.4 s |
| Strict restore | 53 ms / 19.73 s | 41 ms / 284 ms | 59 ms / 2.03 s | 397 MiB | 210.2 / 284.2 s |
| Duplication | 51 ms / 23.04 s | 10 ms / 520 ms | 60 ms / 2.01 s | 324 MiB | 125.0 / 127.4 s |

The reviewed backup spent 17.10 seconds importing into the isolated SQLite database. Reviewed restore held its shared install transaction for 19.67 seconds, including canonical comparison. The reviewed duplicate spent 22.95 seconds in its repository publication and remapping transaction. These synchronous phases now run in the worker. The largest logged HTTP event-loop pause in the corrected run was 549 ms. All 4,877 Creator reads succeeded. Of 1,230 competing edits, 1,216 succeeded and 14 returned a retryable 503 during publication. Each worker stayed under the 512 MiB budget. Sampled summed RSS for the HTTP process and its worker reached 519 MiB and includes shared pages. Restore took longer in the corrected trial. Part of that trial shared the two-core host with the separate medium overlap probe.

Strict restore matched the backup fingerprint and retained all 4,800 artwork version IDs. A read-only audit of the committed duplicate matched 14,400 binary role mappings and found independent files for all 3,600 binary objects. Restored and duplicated history counts matched the source. Both databases had zero scratch rows.

## Overlap, cancellation and memory faults

On the 75,231,194-byte disposable legacy fixture, three successive rounds each ran two simultaneous verified backups for roughly 18–20 sampled seconds. A third request received 503. The app was started with a 64 MiB V8 old-generation limit and each recovery worker with a 192 MiB old-generation limit. The maximum sampled app-and-workers RSS was 596 MiB. The highest single recovery worker was 339 MiB. In a separate same-instance probe, two restores for the same project identity produced one committed project and receipt and one HTTP 409. Two concurrent duplicates of that project committed distinct identities and receipts. No scratch rows remained. Restore and duplicate pairs took 28.2 and 27.4 seconds respectively, with both workers resident for 49.6 sampled seconds across the two pairs. The highest sampled worker was 313 MiB and summed app-and-worker RSS peaked at 732 MiB.

| Aborted HTTP operation and observed boundary | Reviewed next Creator read | Corrected client abort | Corrected next Creator read | Corrected worker exit and scratch reclamation |
| --- | ---: | ---: | ---: | ---: |
| Backup during isolated import | 2,001 ms | 33.8 ms | 20.9 ms | 875 ms |
| Restore entering its shared transaction | 1,888 ms | 2.3 ms | 46.8 ms | 854 ms |
| Duplicate entering its shared transaction | 1,592 ms | 5.6 ms | 23.7 ms | 889 ms |

The reviewed restore and duplicate both finished publication after the client canceled at their shared transaction entry. At the same observed boundaries, the corrected operations left no visible target, false backup receipt or spool row. A cancellation received after the database has committed can still leave a complete project with a replayable receipt. Strict restore and duplication then succeeded with the same operation IDs. The duplicate retry returned the same committed project on replay.

A separate fault trial started the same worker entry with a 24 MiB old-generation limit. V8 exhausted its heap and the process exited with SIGABRT after recording two scratch owners. Reconciliation removed both, the verified receipt count stayed zero, and a normal 192 MiB retry completed. This tests real worker heap exhaustion and is separate from a hard host-memory limit.

## Reproducing the request measurements

Use the [offline history seeder](corrections.md#reproducing-qualification) to create the history fixture. Create fresh source and restore parents for each run. Build the worktree being measured. For a separate worktree, set `CYOA_QUALIFICATION_REPO` to its absolute path when launching the HTTP driver.

```sh
jq -n --arg source /absolute/disposable/source-parent \
  --arg restore /absolute/disposable/restore-parent \
  --arg historyFixture /absolute/disposable/history.sqlite \
  '{ $source, $restore, $historyFixture, mixed: true }' > /absolute/disposable/STATE.json
node scripts/qualify-pf024a2-recovery.mjs --phase seed /absolute/disposable/STATE.json
CYOA_WORKER_PHASE_LOG=/absolute/disposable/phases.jsonl \
NODE_OPTIONS=--import="$PWD/scripts/profile-pf024a2-worker-phases.mjs" \
  node scripts/qualify-pf024a2-http-workers.mjs --run /absolute/disposable/STATE.json \
  > /absolute/disposable/requests.jsonl 2> /absolute/disposable/http-loop.jsonl
```

The driver uses real loopback HTTP with a streaming multipart restore. GET and PATCH probes target a separate project in the same SQLite database as the operation. The probe intervals are 125 ms and 500 ms respectively. Linux process RSS is sampled every 200 ms and reports both the worker and its HTTP parent. The phase preload distinguishes isolated verification from Creator publication and logs process RSS high-water on ordinary exit. A pause under 100 ms is below the HTTP loop log threshold. Retain the operation outputs per build, and release only the disposable directories created for the run.

## Qualification boundaries

[Runbook for the outstanding qualification gates](qualification-runbook.md)

- Dedicated-volume ENOSPC still requires a host that can mount or provision a private quota. Cloud denied a user mount namespace with a read-only `/proc/self/uid_map`. The sandbox had no mount capabilities or FUSE device. The existing real SQLite page-quota test and injected filesystem-write fault remain covered. The dedicated-volume exercise needs exhaustion during staging, extraction and publication, followed by a reopen and exact retry with committed data intact.
- Linux cgroup controls were read-only. An actual 2 GiB reference-host or dedicated cgroup run remains open, including overlapping near-tier operations. The measured sustained same-instance overlap uses the separate 75 MB workload.
- macOS and Windows still require independent verification of worker termination, rename and file identity behavior, SQLite publication, and crash durability. These checks remain gates.
- Production retains schema 23 and the existing artwork and archive limits. Binary activation, the 1 GB production tier and A2.3 remain gated.
