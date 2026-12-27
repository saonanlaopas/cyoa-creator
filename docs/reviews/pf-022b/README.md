# PF-022B · Compact ZIP

Built from independently accepted PF-022B.2 `3e4bde2f9061044ebd3861c206129e68e1b1d0ac`. This review covers the reversible PNG transport, Creator and MCP export, and offline native playback.

## Open an export

| Option | Playback |
| --- | --- |
| Standalone HTML | Open the single `.html` file. |
| Compact ZIP | Extract the entire archive into a folder, then open `index.html` from that folder. Keep `assets` alongside it. |
| Static ZIP | Extract under a web server and visit the hosted page. |

The current build’s **Export Compact ZIP** link is in Publication. Individual build rows offer the same download for their exact compilation input. MCP `export_game` accepts `format: "compact"` and delivers a download path. Request `allowHistorical: true` to select an older build explicitly. Exports use the existing player-config selection policy.

Compact opens without Creator, an HTTP server, network access or a provider. Use a current browser that supports Web Crypto in its local-file context and `DecompressionStream` for compressed artwork. The indexed Base64 paths support engines without the newer typed-array Base64 methods. Browser file storage determines whether saves persist. Use the same extracted path and browser profile across sessions. If IndexedDB is unavailable, the player displays the existing in-memory warning. Existing native saves remain compatible with the exact same game, bundle and player policy. Copying an export to another path does not transfer browser storage.

## Format and validation

- One SHA-256 catalog represents the canonical PNG bytes that the exact native bundle references. Scene backgrounds, portraits and maps may share entries. Each versioned assignment retains its own ID, alt text, credit and license. Approved originals and their history remain in Creator.
- Each image is eligible for a reversible DEFLATE wrapper at a 5% binary saving. Packaging compares the actual all-PNG and mixed ZIP lengths and selects the smaller eligible archive. Final extracted length is capped at 96,000,000 bytes and ZIP length at 128,000,000 bytes. The native reconstructed bundle still has a 64,000,000-byte limit. A single PNG retains its 8,000,000-byte, 4,096-pixel side and 8,000,000-pixel area bounds. Reconstruction counts every reference, including duplicates, before recovery begins.
- `index.html` carries an inert, digest-checked game skeleton and an inline artwork catalog. The packaged classic script and stylesheet load over relative file URLs. The CSP disallows connections. The browser verifies stored and original artwork lengths and SHA-256 digests, checks PNG dimensions, and recreates the exact original data URLs. The player then uses one native bundle validation with bounded canonical processing and retains the private immutable installation. The same save, history and stale-command checks run during play.
- The external `manifest.json` records the input, game and config identities, the artwork descriptors, and each player file’s length and hash. The server verifies the exact four-file archive and file digests by reading back the archive before delivery. The player verifies the embedded game and artwork locally and surfaces missing player code or style files. The external manifest is a distribution check. The extracted program cannot authenticate itself as a publisher signature or read back arbitrary local code/CSS bytes.

## Verification

Local lint, typecheck and build passed. The focused run passed 32 unit tests and 11 matching Chromium tests. The browser used Playwright 1.62.0 and Chromium 151.0.7922.34 revision 1234. The full lint, typecheck, build, unit and browser results are recorded by exact-head CI with delivery.

| Area | Evidence |
| --- | --- |
| Creator export and complete playthrough | Downloaded the chapter-led W6 build from the Compact link in Creator. Extracted it into a folder with spaces and non-ASCII characters. Stopped its Creator host before playing at 1280 and 390 px with offline browser contexts. Played through travel, shop purchase, gift, relationship changes, required encounter, chapter transition and ending. Identical final saved state at both widths and across exported formats. Manual save, resume, rewind and replay matched the compiled runtime. |
| Historical MCP export and PF-023 | Approved a different map version and compiled a newer chapter-free build. The newer build contained the replacement map. Historical Compact export required explicit approval and packaged only the earlier pinned map. The extracted older build still played with the authored Wait until option. The test covered cancellation, midnight and mandatory interruption, save, restore and rewind after its Creator process stopped. |
| Bytes, validation and storage | Deterministic ZIPs round-tripped canonical artwork exactly. Three role assignments used one PNG catalog entry, retaining separate credits and IDs. The server rejected damaged and missing ZIP files. The extracted player rejected missing and damaged artwork, incorrect dimensions, altered game and config, and missing JS or CSS before opening save storage. The valid player fell back to memory storage when access was denied. |
| Compatibility | Chromium played all extracted fixtures with zero HTTP(S) or WebSocket requests. Two additional small starts worked with both typed-array Base64 methods disabled. Firefox 153 was installed but its headless browser could not initialize in this Cloud sandbox. Firefox playback, Safari and physical mobile file-open workflows remain unverified. The mobile screenshots use viewport emulation. |

The first focused browser run served stale Creator UI assets and could not find the Compact link. Its historical download also exposed an `fflate` async worker failure under Node’s eval-module test host. The same failure reproduced in a minimal 200 KB ZIP call. The release rebuilds the web UI and uses the existing synchronous ZIP writer. The rebuilt browser run passed both paths. Reversible per-image compression still uses Node zlib.

## Frozen performance

The frozen small, medium and heavy compiled fixtures carry the same 4, 12 and 24 unique canonical PNGs as the design investigation, plus additional references to identical bytes. Both formats used the same exact build/config and published service. The benchmark used the system `unzip` tool for CRC testing and extraction. The edition below opens the production-built player from `file://` in a fresh Chromium process and offline context for every run. Timing ends after both opening pictures decode and two frames complete. Memory is sampled browser-process proportional set size at 500 ms. Packaging is one local observation per format and fixture. The OS cache was left to the host. MB is decimal.

| Fixture | Static / Compact ZIP MB | ZIP reduction | Static / Compact extracted MB | Compact cold starts s | Peak startup PSS MiB | Static / Compact packaging s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Small | 2.75 / 1.73 | 37.4% | 4.88 / 2.55 | 1.62, 1.25 | 245 | 2.19 / 2.42 |
| Medium | 14.36 / 10.85 | 24.4% | 23.48 / 14.37 | 4.89, 4.74 | 403 | 3.29 / 5.82 |
| Heavy | 39.28 / 30.88 | 21.4% | 62.80 / 40.31 | 7.32, 5.86, 6.44 | 527 | 11.16 / 22.43 |

The heavy archive saved 8.39 MB against Static ZIP and all three heavy cold starts finished below ten seconds. The heavier export takes longer to produce because it examines each PNG and compares two complete ZIP candidates. Compression ratios, startup and memory vary with the artwork, browser and device. These desktop measurements do not forecast physical mobile startup or low-memory behavior.

[Machine-readable measurements](measurements.json)

## Reproduce

The release evidence archive includes the fixture-generator evidence, `export-fixtures.mjs`, `cold-start.mjs` and the raw logs. From the evidence directory, set `PF_REPO` to the built checkout, `PF_FROZEN` to the frozen fixture exports and `PLAYWRIGHT_BROWSERS_PATH` to the matching browser install. Run `node export-fixtures.mjs`, then `node cold-start.mjs` with other browser or unit jobs idle. The packaged W6 example opens via its extracted `index.html`. The evidence also includes the mobile and desktop captures, saved states and interrupted Wait until screen.
