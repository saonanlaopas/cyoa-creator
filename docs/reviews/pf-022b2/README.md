# PF-022B.2 · Native publication startup and memory

Implemented from independently reviewed PF-022B.1 base `fa0a603a03e00f49c1a92601ba002c17dadbb4f9`. This package is for independent review.

## Implementation and compatibility

- Standalone publishes the same Base64 payload in an inert script element and retains its single-file CSP. The updated player also reads the historical global-variable carrier. Both paths decode with `Uint8Array.fromBase64` when available and use `atob` with an indexed copy on older browsers. A native syntax rejection uses the original diagnostic path. Allocation failures propagate directly. UTF-8 decoding is still fatal for the embedded payload.
- Fingerprint arithmetic processes the same canonical UTF-8 bytes with the same FNV-1a seeds, prime and fixed-width output. The limb loop computes both accumulators while visiting each byte once. The general raw-object serializer keeps its ordering and historical JavaScript behavior. Tests compare the new paths to the previous BigInt loop and verify the behavior of raw objects with custom array methods.
- Native publication JSON is parsed within the runtime before using bounded canonical chunks for raw bundle size, gameplay fingerprint and installation size. These are three independent checks on different values. Static uses the same decoded JSON documents and strict validation. The bundle size guard runs before schema validation. Schema, references, runtime and gameplay identities, player config and exact installation size are still checked. The parser establishes provenance by parsing the text itself.
- PF-022B.1's private validated installation is shared by view, play, rewind and saves. Raw and stored installation APIs and Creator authorization continue to enforce their original checks. Player and export fingerprint meanings, save namespaces, restore and recovery rules and world actions remain the same. The transport change is scoped to Standalone HTML. Compact ZIP has its own design and review.

## Correctness evidence

| Area | Checks |
| --- | --- |
| Canonical data and identities | Differential BigInt oracle across Unicode and buffer edges, escaped and lone surrogate cases, stable ordering and randomized JSON. Raw JS custom `map` still works. Frozen runs compare persisted state, turn sequence and save fingerprint. |
| Input rejection | Bundle limit exercised one byte below, exactly at and one byte above, with a schema spy checking order. Matching Chromium compared 8,216 Base64 samples across the original, native and forced fallback paths. Five actual file-page rejection messages matched the accepted player. Another browser regression checks that native allocation failure surfaces without a retry. |
| Playback and ownership | The runtime counts one bundle parse for each JSON publication and exercises identical save and world-command fingerprints, stale confirmation rejection, immutable data, replay and rewind. Real offline HTML resumes a save written under the legacy carrier into the new carrier with the indexed decoder forced. |
| Storage and presentation | Existing regressions exercise a throwing IndexedDB getter and open call, quota retry, corrupted saves, replacement, debug authorization and the illustrated layout. The normal suites cover historical and bounded-playtest behavior. |

## Frozen performance

The same 4.40, 23.00 and 62.32 MB canonical bundles were run under matching Playwright 1.62.0 and Chromium 151.0.7922.34, revision 1234, on two-vCPU Linux Cloud. Each timed run opened a separate browser process and fresh context. The order alternated for control and updated runs. The OS file cache was left to the host. The updated player was built from the release source, with the timing markers also applied to the accepted control. The standalone and Static contents shared the frozen build and configuration identities. Standalone ran offline as extracted file HTML. Static ran over loopback only. Each successful cold start waited for the opening art to decode and two animation frames. Reload ended when the restored passage and autosave confirmation were visible. Choice timings included the specific completed autosave.

Two cold starts were collected per small or medium cell and three per heavy cell. The compatibility configurations use the same updated player and the same heavy Standalone input. One uses the old global-variable carrier. The other opens the new inert carrier with native decoding disabled. Sampled browser-tree proportional set size (PSS) is the largest startup sample across the repeats, collected every 500 ms. It can miss transient allocations. The 55-second observation budget stayed in place.

| Fixture | Surface | Control / updated cold startup, median (range) s | Control / updated peak startup browser PSS MiB | Control / updated reload s |
| --- | --- | ---: | ---: | ---: |
| Small | Standalone HTML | 2.68 (2.65–2.71) / 0.92 (0.85–0.99) | 390.1 / 234.4 | 1.66 / 0.61 |
| Small | Hosted Static ZIP | 1.94 (1.60–2.28) / 0.76 (0.73–0.79) | 329.1 / 222.1 | 1.56 / 0.59 |
| Medium | Standalone HTML | 12.56 (11.94–13.18) / 3.25 (3.10–3.40) | 774.1 / 330.7 | 9.45 / 3.22 |
| Medium | Hosted Static ZIP | 7.11 (6.61–7.60) / 3.15 (3.12–3.18) | 705.2 / 285.4 | 5.86 / 2.61 |
| Heavy | Standalone HTML | 32.23 (31.02–37.78) / 5.93 (5.82–7.84) | 1,721.4 / 553.8 | 30.05 / 10.72 |
| Heavy | Hosted Static ZIP | 19.44 (18.84–25.32) / 6.90 (3.98–7.59) | 1,154.8 / 392.0 | 16.53 / 5.32 |
| Heavy | Updated player, legacy HTML carrier | 32.23 (31.02–37.78) / 10.25 (9.62–11.37) | 1,721.4 / 629.2 | 30.05 / 8.85 |
| Heavy | Standalone HTML, forced indexed fallback | 32.23 (31.02–37.78) / 5.95 (5.69–7.75) | 1,721.4 / 542.9 | 30.05 / 8.82 |

Control / updated. Each interaction column uses the single complete run.

| Fixture | Surface | First choice + autosave s | Choices 2 and 3 + autosave s | Manual save s | Rewind / manual load s |
| --- | --- | ---: | ---: | ---: | ---: |
| Small | Standalone HTML | 0.19 / 0.28 | 0.10 / 0.09 and 0.09 / 0.07 | 0.25 / 0.35 | 0.18 / 0.27 and 0.45 / 0.11 |
| Small | Hosted Static ZIP | 0.31 / 0.36 | 0.09 / 0.24 and 0.09 / 0.16 | 0.36 / 0.20 | 0.11 / 0.12 and 0.14 / 0.14 |
| Medium | Standalone HTML | 0.29 / 0.36 | 0.52 / 0.36 and 0.40 / 0.34 | 0.23 / 0.17 | 0.42 / 0.28 and 0.13 / 0.14 |
| Medium | Hosted Static ZIP | 0.18 / 0.21 | 0.48 / 0.43 and 0.37 / 0.45 | 0.38 / 0.31 | 0.28 / 0.45 and 0.21 / 0.16 |
| Heavy | Standalone HTML | 0.86 / 0.30 | 0.62 / 0.50 and 0.53 / 0.47 | 0.34 / 0.17 | 0.56 / 0.29 and 0.14 / 0.28 |
| Heavy | Hosted Static ZIP | 0.83 / 0.22 | 0.50 / 0.63 and 0.40 / 0.35 | 0.23 / 0.31 | 0.80 / 0.30 and 0.63 / 0.27 |
| Heavy | Updated player, legacy HTML carrier | 0.86 / 0.40 | 0.62 / 0.43 and 0.53 / 0.50 | 0.34 / 0.45 | 0.56 / 0.38 and 0.14 / 0.28 |
| Heavy | Standalone HTML, forced indexed fallback | 0.86 / 0.41 | 0.62 / 0.58 and 0.53 / 0.52 | 0.34 / 0.33 | 0.56 / 0.35 and 0.14 / 0.27 |

The new Standalone carrier and hosted Static each finished under 10 seconds in all three heavy cold starts, with a 68% and 66% reduction in sampled peak startup PSS respectively. All three forced-fallback cold starts also met the target. Two of the three updated legacy-carrier cold starts exceeded 10 seconds. The one heavy Standalone reload observation took 10.72 seconds. Its accepted comparison took 30.05 seconds. The narrow Linux sample leaves actual mobile and alternate-engine performance unverified.

In the first heavy Standalone run, the accepted per-character byte copy took 8.58 s and the native decoder took 0.12 s. The bundle fingerprint fell from 10.48 to 1.99 s. The bundle and installation byte checks together fell from 4.54 to 0.39 s. These remain separate checks. The trace also shows the time spent reading the carrier before decoder entry. The two carriers carry identical Base64 bytes. The updated legacy-carrier sample continued to spend more time before decoding.

Across the paired runs the saved state, sequence and fingerprint matched for every recorded action, rewind, restore and reload. Startup and reload each had one full bundle validation. Steady-state interactions had zero additional bundle validations or installation-storage reads or writes. The first choice, subsequent choices and save timings are individual observations. The comparison establishes a cold startup and reload improvement under the measured conditions.

[Machine-readable measurements](measurements.json)

## Reproduction

The release evidence ZIP includes raw browser traces, scripts and checksums for the frozen inputs. Its nested fixture-generator archive documents how to reconstruct the disposable fixture exports. Use pinned Node 24.22.3, pnpm 11.9.0 and matching Chromium. Build the review revision and point `PF_REPO`, `PF_FROZEN` and `PLAYWRIGHT_BROWSERS_PATH` at the checkout, fixture exports and browser install. From the evidence directory, run `node frozen-parity.mjs`, `bash benchmark.sh`, `node browser-boundaries.mjs`, then `python summarize.py`. The fixture checksums are verified before timing. Run the browser timing jobs alone.


## Release validation

Local lint, typecheck and build passed. The focused pass covered 29 unit tests and eight Chromium tests. The separate Base64 differential and accepted-runtime frozen save/replay comparisons passed. The normal release suite uses `pnpm test` and `pnpm test:e2e` with the same pinned tools. Exact-head workflow results are recorded with delivery.

The first CI run passed all 1,782 unit tests and 66 of 67 browser tests. The remaining Creator player test failed to restore the final passage after reloading immediately. A controlled delay in opening IndexedDB reproduced the missing final passage. Reload restored Passage 10 without the wait and Passage 11 after waiting for the busy controls to re-enable and the autosave confirmation to appear. The browser test now waits at both autosave-dependent reloads. Its existing assertions and deadlines remain in place. The focused Chromium test passed with those waits and the original assertions. The synchronization commit makes no player or exporter change. [First CI run](https://github.com/saonanlaopas/cyoa-creator/actions/runs/51962457363)

The local two-worker unit attempt recorded timing failures in the existing PF-005 passage-plan and V1 staged-asset SDK cases. Both passed in the full CI unit job. The evidence retains the partial local attempt and the isolated retries.
