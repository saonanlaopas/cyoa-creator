# PF-022B.1 · Validated publication installation

Independent review package. Base `12c89fb2f0b18c01c5e5ce6aeb0bef04607679fd` is the approved PF-023 revision. Compact ZIP remains a separate product change.

## Implementation

Standalone and hosted Static publications validate the incoming bundle and player config once when opening the page. The validator still checks the bundle size, schema, references, runtime and bundle fingerprints, config identity and applicability, and the assembled installation size. The installation's render data and config are immutable owned copies. The loaded runtime and lookup maps stay in a closure. An in-process ownership check rejects copied or fabricated handles.

Publication playback uses that installation directly. IndexedDB still stores autosaves and manual slots under the existing namespaces. An inaccessible database uses the in-memory fallback and its existing warning. If a later save write fails, the user can retry that write without replaying the turn. The Creator route continues to authorize debug and read and validate its stored installation. A publication handle carries no debug authorization. Replacing a route or publication starts a fresh player screen, including when a new installation has the same bundle identity.

The bound operations and raw entry points share the checks for sessions, saves, history, and world commands. Raw bundle and config calls still validate their inputs. The publication path leaves bundle and config fingerprints, exact historical pins, save formats, and current recovery rules intact. Sessions, manual and auto saves, and persisted installation records remain separate validation inputs. PF-023 confirmation and bounded playtest checks use the same implementation for both paths.

## Focused evidence

| Boundary | Checks |
| --- | --- |
| Immutable ownership and validation count | Runtime tests count one full bundle parse when a publication opens, then exercise view, choice, rewind, save, manual slot, compatibility and restore. They check that mutation of the caller's copy cannot affect the publication, that nested exposed presentation data is frozen, and that copied handles cannot enter the direct path. |
| Raw validation and saves | Runtime tests reject an altered bundle with the original identity, a stale config fingerprint, a corrupted save, a different-build save and a forged session. The existing raw and publication paths produce equal canonical sessions and saves for the same actions. |
| Storage unavailability, quota and retry | A standalone browser fixture blocks opening IndexedDB and plays with memory-backed saves for that page. Another injects a quota error at the first autosave write. The same committed turn is saved on retry, restores after reload, and the test observes no installation transactions. A damaged stored save blocks progression and stays available for explicit recovery. |
| Installation replacement and debug | The player replaces the publication without showing the prior passage or reading Creator installation storage. The same storage still opens the existing Creator installation and restores its own progress. Publication debug is refused. |
| World and presentation | Runtime tests cover exact, missing, changed and stale PF-023 confirmation, direct calls in bounded playtests, and the faithful stop after saving and restoring. Focused browser checks include standalone and Static exports, faithful and bounded previews, scheduled encounters, and the unchanged illustrated-scene layout assertion. |

## Frozen-fixture performance

The comparison uses synthetic fixtures and unpacked artifacts from the approved PF-022B.1 investigation at the same exact build, config and gameplay identity. Their canonical bundle sizes are 4.40 MB, 23.00 MB and 62.32 MB. Standalone and the reversible Compact diagnostic use offline `file://` playback. Static uses local HTTP. Compact transport is the scratch proof only and is unchanged for this comparison.

The harness runs one isolated headless Chromium process per case. Cold start measures navigation through the illustrated opening, image decode completion and two frames. The OS file cache was not reset. Interaction times include an observed completed autosave for the specific choice. Manual save waits for the saved status. The existing 55-second observation budget stays in effect, and incomplete phases are censored. Sampled browser process-tree proportional set size (PSS) can miss short peaks and is a Cloud measurement. Browser timings use Chromium 151.0.7922.34, Playwright 1.62.0, Linux with two allocated CPUs, and Node 24.22.3. Hosted timings use loopback and exclude internet transfer.

Times are seconds. The original control measurements come from the approved investigation. Its isolated cold repeats supply the small starts, and all medium/heavy controls reached the cutoff before interactions. The earlier small interaction trace has an overlap caveat. Two fresh release starts were measured per small/medium cell and three per heavy cell. Interaction timings are individual observations. The small Compact control's first choice and autosave took 12.69 seconds. Two fresh control checks during release benchmarking reproduced a 19.66 s small Compact start and the 55 s heavy Compact cutoff.

| Fixture | Format | Baseline cold start | Release cold starts, median (range) | First choice + autosave | Choices 2/3 + autosave | Manual save | Reload |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Small | Standalone HTML | 19.38 | 1.96 (1.95–1.97) | 0.29 | 0.09 / 0.09 | 0.22 | 1.49 |
| Small | Hosted Static ZIP | 20.53 | 1.53 (1.45–1.60) | 0.22 | 0.10 / 0.06 | 0.22 | 0.94 |
| Small | Reversible Compact probe | 18.00 | 1.34 (1.22–1.47) | 0.15 | 0.09 / 0.09 | 0.26 | 1.41 |
| Medium | Standalone HTML | >55 | 10.07 (9.75–10.40) | 0.29 | 0.26 / 0.22 | 0.18 | 6.38 |
| Medium | Hosted Static ZIP | >55 | 4.99 (4.34–5.64) | 0.25 | 0.29 / 0.27 | 0.19 | 5.24 |
| Medium | Reversible Compact probe | >55 | 6.78 (6.51–7.04) | 0.23 | 0.27 / 0.23 | 0.38 | 6.44 |
| Heavy | Standalone HTML | >55 | 27.16 (20.16–30.53) | 0.28 | 0.38 / 0.31 | 0.24 | 27.64 |
| Heavy | Hosted Static ZIP | >55 | 13.90 (13.17–17.44) | 0.25 | 0.38 / 0.24 | 0.24 | 14.22 |
| Heavy | Reversible Compact probe | >55 | 20.37 (18.76–22.04) | 0.32 | 0.60 / 0.55 | 0.55 | 20.34 |

Every release launch and reload completed one full native bundle validation. None of the measured decisions, choices, autosaves, manual saves, loads or rewinds performed another. On heavy Compact, the full run spent 2.45 s decoding artwork Base64, 0.63 s inflating bytes, and 0.08 s on asset digest verification. Native bundle validation took 11.50 s, including 9.93 s of fingerprinting and 0.51 s of schema parsing. The heavy Compact peak across the measured release cases was **1.26 GiB PSS**. The earlier censored control peaked at 1.30 GiB, and the fresh control peaked at 1.12 GiB. The two windows differ, and these samples do not establish a device memory ceiling. The one-time whole-bundle work and input decoding remain large on heavy builds. Mobile/device budgets remain a release consideration for Compact ZIP.

[Machine-readable measurements](measurements.json)

The downloadable review evidence contains the frozen fixture generator, diagnostic transport, source instrumentation, driver and raw spans. Use the pinned checkout and Playwright Chromium, generate the frozen inputs, and run the source instrumentation before launching the harness. The monitored commands were the full matrix, a cold-start-only repeat of the full matrix, a third cold start for each heavy format, and fresh small and heavy Compact controls. The harness also records saved-game operations separately from the startup measurements.

## Local validation

Pinned pnpm 11.9.0 built the workspace. The final focused suites passed 48 unit/component tests, with a further targeted pass for the same-build historical save under a changed rewind policy. Nine matching-Chromium tests passed in one worker. The release workflow runs the complete lint, typecheck, build, unit and browser checks against the pushed revision.

The first exact-head browser run exposed reloads that could overtake manual-save and autosave completion. A controlled database-open delay reproduced both outcomes in the publication player. An early reload restored the prior passage or left the manual slot absent, and waiting for the write preserved it. The follow-up adds completion checks to the affected tests. It retains their existing assertions, layout checks and deadlines. Production code and the measured benchmark build are identical across these two commits. The runner recorded separate evidence for each failure. [First CI run](https://github.com/saonanlaopas/cyoa-creator/actions/runs/51838158065)

All nine focused cases passed again with two workers after the test synchronization change, including all five cases reported by the first CI run.

## IndexedDB getter correction

Independent review found that reading `globalThis.indexedDB` can itself throw `SecurityError` while the storage adapter is being constructed. Against `e40a852d95bd66fc1edcc544ab06e181361f5761`, a standalone export with a throwing getter showed the injected error as a fatal alert instead of opening in memory-backed mode.

Publication startup now uses the same in-memory fallback for storage construction and the availability check. The browser regression exercises separate getter and `open()` failures with the same play, save and reload assertions. All six focused Chromium cases passed, including quota failure and retry, persistent restore and corrupt-save protection. All 48 focused unit/component tests passed, including the single-validation and installation-replacement checks. The validated installation and successful storage paths are unchanged.
