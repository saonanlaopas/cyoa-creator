# PF-024B1.2 independent-review corrections

Reviewed base `a47ba89349d071a95034c05830386f7dc67c832b` on `checkpoint/pf-024b1-2`. The corrections use the existing disposable renderer kit and B1 archive, release identity and save profiles. Production activation gates remain closed.

## Before and after

| Finding | Reproduction on the reviewed head | Corrected browser behavior |
| --- | --- | --- |
| Unreadable manual save at capacity | A one-slot game persisted a save. After corruption and reload, Load was disabled and the Delete button did not exist. The IndexedDB record still occupied the slot. | The load dialog lists the unreadable save and disables Load. The save dialog reports one of one slots used. Cancel preserves the record. Confirm deletes the row identified by IndexedDB's primary key in the current save namespace. Two canary rows in another namespace survive, including one with the same key suffix. The replacement save occupies the freed slot and is loadable. |
| Dialogue lost when disconnecting the artwork folder | The opening dialogue was visible with the folder connected. Disconnect released the stage and removed the authored dialogue from the DOM. | The opening dialogue survives disconnect. After moving the folder, a choice reaches a previously unvisited passage and its authored dialogue appears with the folder still disconnected. Reconnecting with the second passage's image missing shows the artwork fallback and keeps the dialogue. A repaired folder restores the exact image. A separate test damages a scene shard and confirms launch and save storage wait for verified narrative. The hosted retry succeeds with intact bytes. |
| Artwork read stalls the rest of the view | A real HTTP response stalled in two ways. In one test the server withheld headers. In the other it sent headers and 32 bytes of the PNG and left the body open. After 12 seconds on Chromium's clock the healthy portrait was still absent in both cases. | A request with no progress aborts after 10 seconds and frees the reader so the independent portrait can load. A screen-reader status and keyboard-operable retry expose recovery. The browser cancels a newly stalled request when leaving the scene before its deadline, ignores a late completion attempt, and restores the autosaved destination on reload. |

The first four regression cases ran unchanged in their central observations on both revisions. They failed at the missing Delete action, missing dialogue after disconnect, and missing portraits for the two stall cases. The final suite also covers a damaged narrative shard, an actual selected-folder move, mid-body response headers, a healthy transfer that lasts more than ten seconds, and a trickling transfer that reaches the overall deadline.

Run the focused comparison with `pnpm test:e2e e2e/deferred-renderer-recovery.spec.ts e2e/deferred-publication.spec.ts --workers=1` after `pnpm build`. To reproduce the original four failures on the reviewed revision, apply the new browser spec alone at the reviewed base and use `--grep 'an unreadable save occupies|authored dialogue survives|stalled artwork'`. The suite generates its own verified disposable package and runs a loopback HTTP server for stall injection. Playwright advances Chromium's clock while the actual HTTP connection stays open, and the tests verify that the server sees the connection close.

## Implementation details

- The manual-slot listing pairs the IndexedDB cursor's primary key with its record in a bounded read transaction. The storage adapter keeps that key when the content is unreadable. A slot with mismatched payload identity remains unreadable, and its label and contents cannot address deletion. Confirmation deletes the key in the current compatibility namespace. Native save validation and legacy storage behavior are preserved.
- A B1 archive stores dialogue in verified scene records. Startup reads only index ranges that can contain scene records, one shard at a time, and retains the dialogue independently of the selectable artwork folder. The existing 32 MiB aggregate presentation limit, per-shard checks and 10,000-scene limit bound this read. An unavailable narrative shard surfaces an error before opening saves. Reconnecting the same release retains its verified dialogue and verifies newly requested artwork through the existing exact approval and digest path.
- Each presentation shard and PNG request has a 10-second idle deadline and a 60-second overall deadline. Accepting headers or receiving body bytes resets the idle deadline while the overall deadline stays fixed. The deadlines work alongside scene-generation cancellation and use the existing bounded streaming reader. Failed reads are excluded from the cache. View exit cancels foreground work and prefetch; stale responses cannot mount a bitmap. The deadline covers reading and digest verification. Bitmap ownership and disposal still follow the existing renderer rules.

## Scale recheck


The existing renderer benchmark generated and independently verified the same 741,387,056-byte release used for the reviewed checkpoint. It then ran a fresh Chromium profile against 6,154 artwork references, 2,050 scenes, 1,200 distinct images and 120 transitions. The measured dialogue and artwork are disposable. [Sanitized outcomes and raw measurements](renderer-corrections-evidence.json)

| Measure | Reviewed checkpoint | Corrected checkpoint |
| --- | ---: | ---: |
| Hosted cold controls | 1,023 ms | 1,182 ms |
| Hosted cold opening artwork | 1,218 ms | 1,277 ms |
| Presentation shard reads at cold startup | 7 | 16 |
| Opening artwork objects | 3 | 3 |
| Offline bytes read through opening artwork | 3,621,357 | 4,364,152 |
| Artwork ready across 120 transitions, p95 | 231 ms | 215 ms |
| Encoded artwork cache high water | 4,599,377 bytes | 4,599,377 bytes |
| Browser-tree RSS peak | 737 MiB | 786 MiB |
| Browser-tree RSS after 20 seconds idle | 478 MiB | 479 MiB |

Opening now verifies dialogue eagerly. It adds nine shard reads in this corpus while keeping the three first-view PNG reads and the existing decoded-surface bounds. A second corrected run recorded 1,041 ms to hosted controls and the same opening artwork count. The corrected run opened three PNG files offline and made zero HTTP requests. It closed all 417 bitmap allocations, and the slow-response scenario canceled one obsolete read while the next choice committed in 114 ms. Chromium RSS and startup vary across runs. The one-second hosted target and physical-device and longer-session qualification remain open.
