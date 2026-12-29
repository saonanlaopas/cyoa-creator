# PF-024B1 full-player qualification

The tested application source was `d15b7baa8794cbf56449e0c88aaa7074b71ea35e`. Benchmark inputs were generated synthetic landscape textures, portraits and a map. Images used varied PNG dimensions and meaningful-size encoded payloads. The matched fixture had 120 passages, 185 unique artwork objects, 361 references, and 46,267,732 raw display bytes. The large fixture had 2,048 passages, 2,113 artwork objects, 6,145 references, and 686,817,612 display bytes. The first three passages connect to native locations. The remaining passages are on a native choice route. Recurring portraits create realistic cross-scene sharing alongside a unique background for each passage. [Design](README.md)

## Method

- Legacy Standalone HTML, Static ZIP and Compact ZIP came from the actual publication exporter with a deterministic compiled-bundle fixture. It used the existing native bundle, player configuration, publication loaders and rendering. The same 120-passage fixture fed both deferred carriers. The large fixture uses a separate media catalog. A matched legacy projection with small valid payloads accepted 200 referenced artwork rows and rejected 201 at `illustratedPresentation.assets`. No legacy schema or limit was raised for either fixture.
- The disposable harness bundles the actual `NativePlayer`, native configuration and validation, UI, save storage, World views, and wait and travel preflights from the accepted checkpoint. An esbuild hook replaces only the location of scene and map image rendering. The deferred projection omits v1 scene data and uses a tiny map placeholder to satisfy the legacy map schema while the deferred renderer loads real display bytes. This adapter proves the browser/player behavior independently of a publisher or approval resolver implementation. The fixture supplies validated game state but bypasses Creator authoring for the large corpus.
- Each measured run launches a fresh Chromium instance and profile. File runs put the browser context offline and navigate directly to the extracted local entry. The loopback server hosts only the static or binary assets beneath a nested path. No Creator service, network provider or cache priming is used. Operating system disk caches are not flushed and format order is fixed. The host is Linux. Desktop runs used 1280 × 900 and mobile emulation used 390 × 844 with touch and DPR 2 in the same Chromium build.
- Control startup is from the start of navigation to the first passage header and visible native Decisions control. Complete art startup waits on three current images with successful decoding. For each measured choice, the harness clicks the real control, observes the next native passage heading, and checks its three visible images. Playwright scheduling is included. Arrival and save correctness uses IndexedDB. Browser-tree RSS includes shared pages and is sampled every 125 ms. CDP provides the first-scene JavaScript/embedded allocation counters. The prototype also logs its own concurrent reads, verified bytes, estimated decoded working set and evictions. Its byte and pixel accounting cannot see native decoder/GPU caches or untrusted iframe messages before dispatch.
- The journey cancels `Wait until`, confirms a cross-midnight PF-023 wait interrupted by a required event, rewinds, chooses the route, opens an illustrated map, inspects a destination, confirms 20-minute travel, saves, advances, rewinds, loads the manual save, reloads its autosave and compares state and history across equivalent players. Notes include maps with missing artwork, damaged deferred images and canceled stale reads. The file capability probe uses the browser automation file chooser for one selected inert file.

## Full-player results

Seven formats/fixture combinations ran three times each at each viewport. Figures below show desktop and emulated mobile in that order. The full JSON includes min/median/max, nearest-rank p95, per-choice samples and browser allocation counters. Each per-viewport startup median represents three independent launches and each per-viewport choice p95 represents 48 actual choices. [Sanitized measurements](measurements.json)

| Format | Median controls, ms | Median complete scene, ms | p95 choice to complete scene, ms | Peak Chromium tree RSS, MiB |
| --- | ---: | ---: | ---: | ---: |
| Standalone HTML | 3786 / 3390 | 3814 / 3429 | 159 / 150 | 882 / 881 |
| Static ZIP over HTTP | 2940 / 4013 | 2964 / 4048 | 148 / 141 | 657 / 638 |
| Compact ZIP · offline file | 4508 / 4516 | 4534 / 4540 | 148 / 159 | 854 / 850 |
| Matched deferred · offline frames | 446 / 402 | 502 / 469 | 311 / 282 | 520 / 509 |
| Matched deferred · HTTP binaries | 466 / 440 | 491 / 472 | 202 / 184 | 454 / 429 |
| Large deferred · offline frames | 1108 / 1140 | 1159 / 1181 | 272 / 268 | 541 / 530 |
| Large deferred · HTTP binaries | 1125 / 1143 | 1154 / 1167 | 202 / 185 | 513 / 501 |

Three visible objects were requested at startup in the large runs. One matched folder group sometimes started a fourth object as prefetch. The full routes verified at most 58 deferred objects before reload, reached at most two simultaneous reads, and held at most eight cached objects and 12.0 MiB of estimated decoded pixels. The largest observed eviction count was 50. Every primary journey retained its native save state and history, with zero external requests. The new transports trade some subsequent image-ready latency for earlier startup. Text and controls appeared ahead of the image-ready point.

The eager matched exports produced an 83.0 MB Standalone HTML, a 47.8 MB Static ZIP and a 47.8 MB Compact ZIP. The matched deferred bootstrap including JS and CSS was 0.69 MB before current images. Large startup was 3.80 MB, of which 2.37 MB was the gameplay JSON and 0.95 MB the presentation catalog. The large folder carrier occupied 920.2 MB extracted. The equivalent HTTP binaries occupied 690.6 MB extracted including the player. Those are folder sizes. A streaming B1 archive was not built or timed.

The large controls medians exceeded the provisional desktop 1-second target. The measured fixture used a single eager gameplay payload and one complete metadata catalog. Sharding presentation and profiling native gameplay parsing and validation are still required at this tier. The 2,048-passage run does not establish behavior at the proposed 10,000-scene envelope.

Both deferred carriers rejected a same-length damaged scene background, a missing subsequent background and a missing map. The map's travel action stayed available. After repairing the disposable files, reload restored the unchanged autosave and valid artwork. A separate HTTP probe delayed each object response by 650 ms, moved on during the read, and recorded four abandoned requests. No stale art appeared in the current scene.

In the Linux Chromium offline capability probe, an adjacent PNG decoded as an image but direct file fetch failed with `TypeError` and canvas pixel readback failed with `SecurityError`. A selected inert file verified with the published digest. The original Static ZIP reported a startup error when opened directly as a file. Its supported loopback/static hosting path played successfully throughout qualification.

## Inert offline selection and slower reads

The inert directory variant completed the same large native course offline at both viewports. Native controls appeared in 1.16 seconds at desktop size and 1.12 seconds at mobile size. Automated selection of the local 2,113-file directory took 513 and 412 ms. The first complete illustrated scene appeared at 1.75 and 1.60 seconds respectively, including selection. The browser produced no network media requests. It read and verified 58 requested files over the route, then reopened the exact save before the harness selected the folder again. These figures cover Playwright local selection mechanics and native playback. Human chooser time, operating-system permissions and browser viewer behavior require separate device tests.

With 180 ms of artificial media response delay and 30 ms per 64 KiB, controls appeared at 1.13 seconds on desktop and 1.29 seconds at mobile size. Complete art appeared at 1.51 and 1.72 seconds. Choice-to-art p95 was 818 and 829 ms. The journey kept exact native state and preserved the two-read budget while canceling abandoned reads. The test imposed the delay only on media requests.

## Sustained browser memory

The HTTP object-URL variant completed 104 choices, verified 322 objects and evicted 314. Its estimated decoded cache remained at or below 12.0 MiB, but median Chromium tree RSS rose from 446 MiB in the first third to 663 MiB in the middle and 817 MiB in the last third. It peaked at 900 MiB. This run is evidence of sustained growth even with a bounded application cache.

A second full native journey profiled browser process categories. Renderer RSS rose from 145 MiB after the first scene to 669 MiB before reload. The renderer's used JavaScript heap was 9.1 MiB and 25.8 MiB at those points. Four seconds idle after reload left 557 MiB of renderer RSS. Forced JavaScript GC reduced used heap to 9.0 MiB and renderer RSS to 446 MiB. A simulated browser memory-pressure notification reduced renderer RSS further to 116 MiB. The measurements identify the renderer process and reclaimable memory outside the reported active JS heap. They do not identify individual native allocators. Neither simulated notification nor forced GC is a production eviction strategy.

A separate renderer variant decoded the same verified PNGs into explicit `ImageBitmap` objects, drew visible artwork on canvas, closed evicted bitmaps and released canvas backing surfaces on replacement. It completed the same 104 choices and verified the same 322 objects with the same saved state.

| One instrumented long desktop run per renderer | Object URLs and image elements | Explicit bitmaps and canvas |
| --- | ---: | ---: |
| Peak Chromium tree RSS | 899 MiB | 524 MiB |
| Renderer RSS before reload | 669 MiB | 313 MiB |
| Renderer RSS after idle/reload | 557 MiB | 244 MiB |
| Median tree RSS by thirds | 463 / 701 / 812 MiB | 395 / 463 / 474 MiB |
| p95 choice to complete scene | 273 ms | 299 ms |

The explicit bitmap trial reduced the peak by about 42% and showed less growth over this run. It adds renderer and accessibility work and needs repeated comparison, canvas working-set accounting, decode failure coverage, and mobile and cross-browser validation. This qualifies it for further design work. A durable browser memory bound remains open.

## Existing Creator compatibility

At the accepted application commit, existing Creator compilation and publication tests passed the authoring-to-play illustrated scene, World and PF-023 routes, Standalone/Static/Compact startup and integrity checks, and native save and rewind coverage. Ten tests passed in the first run. The SugarCube equivalence test needed the existing Tweego binary on this checkout and passed in a focused rerun with `TWEEGO_PATH` set. No test assertions changed. A fresh 24-passage regeneration from the final prototype sources also passed five player configurations, both damaged-media runs, and the rapid navigation check. [Publication browser tests](../../../e2e/publication-exports.spec.ts) · [Illustrated scenes](../../../e2e/illustrated-scenes.spec.ts) · [World and PF-023](../../../e2e/people.spec.ts)

## Reproduction

Use the accepted source as the current directory, with its dependencies installed. Keep the docs checkout separate. Set `PLAYWRIGHT_BROWSERS_PATH` if Chromium is preinstalled elsewhere. Install the project's configured Chromium if it is absent. Provide free workspace for both carrier encodings and all just-generated images. The full corpus occupied roughly 2 GB before any repeated fixture or additional packaging trial.

```sh
bench=/absolute/docs-checkout/docs/reviews/pf-024b1/prototype
lab=$(mktemp -d /path/to/owned-lab/pf024b1-review.XXXXXX)
export NODE_ENV=test
node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/make.mjs" "$lab" 2048 120 > "$lab/seed.jsonl"
fixture=$(jq -er .root "$lab/seed.jsonl")
node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/play.mjs" "$fixture" > "$lab/native-play.jsonl"
node "$bench/local-capabilities.mjs" "$fixture" > "$lab/capabilities.jsonl"
node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/make.mjs" --add-directory "$fixture" > "$lab/directory-package.jsonl"
PF024B1_ROUNDS=1 PF024B1_VARIANTS=large-directory PF024B1_FAULTS=0 \
  node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/play.mjs" "$fixture" > "$lab/directory.jsonl"
PF024B1_ROUNDS=1 PF024B1_VARIANTS=large-http PF024B1_FAULTS=0 \
PF024B1_HTTP_DELAY_MS=180 PF024B1_HTTP_CHUNK_DELAY_MS=30 \
  node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/play.mjs" "$fixture" > "$lab/slow.jsonl"
PF024B1_ROUNDS=1 PF024B1_VARIANTS=large-http PF024B1_FAULTS=0 \
PF024B1_LAST_PASSAGE=105 PF024B1_DESKTOP_ONLY=1 \
  node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/play.mjs" "$fixture" > "$lab/extended.jsonl"
PF024B1_ROUNDS=1 PF024B1_VARIANTS=large-http PF024B1_FAULTS=0 \
PF024B1_LAST_PASSAGE=105 PF024B1_DESKTOP_ONLY=1 PF024B1_PROFILE_BROWSER=1 \
  node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/play.mjs" "$fixture" > "$lab/browser-memory.jsonl"
node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/make.mjs" --add-bitmap "$fixture" > "$lab/bitmap-package.jsonl"
PF024B1_ROUNDS=1 PF024B1_VARIANTS=large-bitmap-http PF024B1_FAULTS=0 \
PF024B1_LAST_PASSAGE=105 PF024B1_DESKTOP_ONLY=1 PF024B1_PROFILE_BROWSER=1 \
  node --conditions=development --import ./apps/server/node_modules/tsx/dist/loader.mjs \
  "$bench/play.mjs" "$fixture" > "$lab/bitmap-memory.jsonl"
python "$bench/summarize.py" --seed "$lab/seed.jsonl" --play "$lab/native-play.jsonl" \
  --slow "$lab/slow.jsonl" --extended "$lab/extended.jsonl" --capabilities "$lab/capabilities.jsonl" \
  --directory "$lab/directory.jsonl" --directory-package "$lab/directory-package.jsonl" \
  --browser-memory "$lab/browser-memory.jsonl" --bitmap-memory "$lab/bitmap-memory.jsonl" \
  --bitmap-package "$lab/bitmap-package.jsonl" \
  > "$lab/measurements.json"
```

The slow profile delays each deferred image response by 180 ms and paces its 64 KiB chunks by 30 ms. It does not throttle metadata, create packet loss or model radio switching. Remove only the owned fixture directories after retaining sanitized summaries. The committed JSON strips local fixture paths and process arguments and records the actual compiled player digests. The primary player, inert directory variant and bitmap variant were built in stages against the same accepted native source; later optional probe code changes the emitted script digests. Full synthetic binary files stay in the lab, outside Git.
