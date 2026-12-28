# PF-024A1 Artwork discovery and exact-version selection

Base `ae1d319420840a4b96ffd470acc6b16c66f0bfda`. Implementation branch `checkpoint/pf-024-artwork-library`.

Creator searches titles, descriptions and tags and combines those matches with status, designation, character, location, expression or state filters. The Asset Library and assignment pickers show one page at a time. Scene defaults use the same search with eligibility checks for designated backgrounds and portraits. Scene batches search saved defaults and display the exact pinned artwork in their before-and-after review.

An artwork card identifies the version being offered. An existing scene, default or map displays its saved title, thumbnail and version ID even after another version is approved. Selecting a result updates the editor draft. Review and Apply commit the change. Cancel and Escape close the picker and preserve the current selection.

## Data and migration

SQLite schema 23 projects compact file and lifecycle metadata, current binding options and exact scene/map/default references from canonical artifact rows. The migration installs SQLite triggers and backfills the projections in a single write transaction. The triggers also cover direct canonical inserts performed by the existing restore and duplication paths. Dropping a required index object causes startup to rebuild the projections. An explicit `rebuildArtworkIndex(database)` runs the same operation transactionally. Project archives carry the canonical rows. Index tables and cursor keys are database-local.

Catalogue ordering is newest listed-version creation time first, with version ID ascending for ties. Keyset continuation uses a signed cursor scoped to the project, normalized search, filters and a committed project revision. Counts and page rows share one SQLite read snapshot. Relevant writes invalidate that project's earlier cursors. Ordinary restart preserves a still-current cursor. A rebuild invalidates earlier cursors. Legacy catalogue offsets still work within their original range. Binding, history and usage requests retain bounded pages and can address later offsets.

Project imports, duplication and verified restore continue enforcing 200 logical assets, 2,000 charged lifecycle versions and 80,000,000 retained bytes. File formats, canonical PNG integrity, exact artwork review, operation receipts, published bundles and player save formats use their existing authorities. The verification program seeds canonical rows directly into a disposable database to exercise 1,200 assets. The setup runs only in the isolated verification program.

## Acceptance

| Area | Evidence |
| --- | --- |
| Catalogue continuity | The HTTP service returned all 1,200 approved logical assets once, traversing tied timestamps and identical titles. Continuation reached offset 1,100. The accepted build rejected offset 225. Combined role, location, character, expression and state queries found the intended versions, including Unicode searches. |
| Creator and exact pins | Matching Chromium traversed to page 10, searched for one late title, and discarded a deliberately delayed previous response. In World, Escape returned keyboard focus and preserved the historical map. Selecting the late result changed the draft. Review and Apply wrote the exact new map version. The illustrated scene still showed its original pinned version and its picker could be cancelled. The existing focused browser suite covers defaults, reviewed batches and ordinary asset management. |
| Authenticated MCP | The actual SDK transport with bearer authentication reached offset 250, combined exact filters, inspected the historical version and its scene/map assignments, and replayed a scene Apply. An allowlisted second project could not reuse the first project's cursor. The service rejected an unlisted project, a missing bearer token, mismatched filters and a stale cursor. |
| Index consistency | Opened a copy of the accepted schema 22 database in schema 23. Verified the same counts, retained byte accounting and exact pin after restart, explicit rebuild and startup repair of a missing trigger. Forced a write rollback while a second connection held the service, then continued the original cursor successfully. |
| Recovery and production limits | The existing supported-size restore and duplication regressions now check indexed results and remapped exact approvals. The large fixture rejected a normal attempt to revise beyond the production cap. |

[Desktop catalogue with the late result](desktop-catalogue.png) · [Mobile map picker with the original pin and a new exact result](mobile-picker.png)

## Performance

The isolated fixture contained 1,200 logical assets and 4,800 lifecycle records. Images varied by category, logical asset, approval status, binding and variant. The 72 distinct canonical and thumbnail files contributed 60,315,225 retained bytes and were reused across assets. The bitmaps are synthetic and deliberately high-entropy. The fixture included repeated and similar titles, Unicode tags and distinct older and later approved files.

Each service case used five warm-ups and 40 measured loopback HTTP requests. Time includes the complete authorization, query, serialization and client JSON read. Both builds used the same canonical fixture. Times are in milliseconds.

| Service query | Accepted p50 / p95 | PF-024A1 p50 / p95 |
| --- | ---: | ---: |
| First approved page | 184.7 / 242.7 | 3.8 / 5.2 |
| Approved page at legacy offset 200 | 173.7 / 202.9 | 4.2 / 5.0 |
| Approved continuation at item 1,101 | Unavailable | 4.3 / 5.1 |
| One late title with role, location and state filters | Unavailable | 10.5 / 17.2 |

All warmed catalogue p95 results were below 100 ms. Matching Chromium rendered the initial Creator catalogue in 441 ms and showed the exact late search result in 78 ms in the measured run. These observations use loopback and Chromium viewport emulation. They do not estimate physical-mobile or remote-network latency.

The Cloud machine ran Node 24.19.0, pnpm 11.9.0, Playwright 1.62.0, and Chromium 151.0.7922.34 revision 1234. It exposed 3 logical CPUs on an Intel Xeon Platinum 8370C with a two-CPU scheduling quota and an 8 GiB memory cap. The indexed SQLite file grew from 91.5 MB to 97.4 MB. Migration plus service startup and MCP connection took 350 ms. Approximate process RSS was 634 MiB after seeding, 633 MiB after baseline queries, and 610 MiB after indexed queries. The same process ran both builds sequentially, with retained heap and OS cache. These readings are snapshots of the harness and service, without browser memory or a peak-memory comparison.

[Raw measurements and fixture metadata](measurements.json)

## Release checks

Lint, typecheck and build passed on source commit `55de21fc122974beb448398d0478372dfef3d3b1`. All 107 focused unit tests and all three focused Chromium tests passed. The scale script completed its service, MCP and Creator assertions. The delivery records the complete unit and browser suite results with the exact-head GitHub Actions run.

An early migration check exposed an ambiguous SQLite column in the JSON projection. The corrected migration and rebuild were exercised on the schema 22 fixture. An early focused run timed out in the scene-batch test while a build was active. A one-worker rerun completed that test in 7.4 seconds with the original deadline. Two runs of the scale browser harness stopped at navigation waits. The final run used Creator's navigation and selected the exact opening passage. The original logs are retained in the Cloud evidence directory.

The initial GitHub browser run passed 67 tests and failed the World preview test because its image locator matched both the full map and the new pinned thumbnail. The test now scopes the original 640-pixel assertion to the map preview and also checks the thumbnail's lazy-loading attribute. [Initial CI run](https://github.com/saonanlaopas/cyoa-creator/actions/runs/52235041611)

## Reproduction

Build the accepted checkout and the checkpoint checkout with repository-pinned pnpm and Node 24. Install the matching Playwright Chromium. From the checkpoint checkout run

```sh
PF024_BASELINE=/absolute/path/to/built/accepted-checkout \
PF024_EVIDENCE=/absolute/path/to/disposable/evidence \
pnpm --filter @story-to-cyoa/server exec node --import tsx --conditions=development verification/artwork-discovery.ts
```

The program creates its own disposable databases and binds to loopback on operating-system-assigned ports. It talks to the real HTTP API and the bearer-authenticated MCP SDK transport. For local checks use `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test` and `pnpm test:e2e --workers=1`. The unit tests cover duplicate/restore of supported projects and production budget enforcement. The browser suite retains the existing illustrated-scene geometry assertions.

## Remaining work

Native desktop Codex registration and physical-mobile testing are separate verification gates. Storage, recovery capacity changes, and new publication architectures remain later checkpoints.

## Independent review follow-up

The focused Chromium tests reproduced all four failures on reviewed head `2ffb625f48115582be00c456e00b5af03334215a`. Enter in the character search submitted `POST /assets/candidates` with HTTP 201. Enter in the location search submitted `POST /assets/:assetId/revise` with HTTP 201. Both showed the candidate-saved confirmation. In both filter panels, reopening showed blank expression and state inputs while the previous criteria still affected results. Invalid text had no validation message.

The candidate form now consumes Enter in its binding search inputs. Tab still reaches the binding selector, and Enter on the save button creates or revises exactly one candidate. Both filter panels display their current expression and state values after reopening. **Clear binding filters** clears the character, location, expression and state criteria together. If a key is invalid, the field is marked invalid and the catalogue pauses with a visible explanation until the value is corrected or cleared.

All four new tests passed with Playwright 1.62.0 and Chromium 151.0.7922.34. They exercise real candidate writes and catalogue reads against disposable projects. The filter tests supply fixture options for character and location lookup. The existing Asset Library, illustrated-scene and World browser tests also passed, including the layout and exact artwork assertions.

```sh
pnpm build
pnpm test:e2e e2e/artwork-filter-review.spec.ts --workers=1 --trace=retain-on-failure
```
