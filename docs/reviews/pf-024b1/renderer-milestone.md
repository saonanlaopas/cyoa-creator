# PF-024B1 next renderer milestone

Start with the reviewed B1.1 data package and verified save namespace. Keep browser launch and format activation staged for separate review.

## Loader and local file access

- Start with bounded, validated manifest and gameplay bytes. Check version and exact core identities before opening deferred save storage. Open a scene's index range and verify only its required shards and approved objects. Keep static hosting on constrained same-origin relative media reads. Use inert user-selected directory handles or file inputs for an extracted local folder.
- Separate filesystem access from the playable state. A missing permission or unavailable directory keeps prose, choices and map controls usable. A chooser exposes clear selected, canceled, unsupported and expired states. Reconnect validates the same release and checks the requested bytes again. A different package opens deliberately through its own release and save policy.
- Exercise a directory move, a new browser session, re-selection after rendering an autosave, wrong/missing files, private storage denial and permission expiration. Qualify real Firefox, Safari, iOS file viewers and Android file managers separately from Linux Chromium. Keep executable iframe carriers in the disposable experiments from the design review.

## Scheduling and release

- Use view generation and bundle identity to cancel queued or in-flight for obsolete scenes. Prioritize active scene and map requests. A bounded queue may prefetch one already visible, eligible next background only after foreground work, with opt-out on data saver, hidden tabs and constrained devices. Deduplicate verified bytes by digest, retain exact per-use attribution and pin identity, and cap encoded bytes, decoded pixels, visible backing surfaces and concurrent readers independently.
- Build the first comparison around explicit bitmap ownership. Close evicted or abandoned `ImageBitmap` handles, release replaced drawing surfaces, and account for every active copy. Verify bytes, digest and dimensions before decode. Respect accessibility, scaling, transparency and portrait layering. A fallback needs the correct reserved aspect box, meaningful alternative text, attribution, an accessible retry and unchanged map controls. Consecutive rapid actions must be playable even while artwork is missing or delayed.
- Keep save restore and persistence on the B1 profile from B1.1. Visual repacks with identical gameplay and config can access the same save. Different gameplay or configuration remains isolated. Existing v1 compatibility policy stays separate.

## Qualification

Use approved historical Creator artwork with at least 6,000 references. Run at least 100 distinct scene transitions, warm returns, repeated map swaps, save/load, rewind, and PF-023 waiting. Compare ordinary image elements against explicit bitmap disposal under fresh profiles. Record per-process and whole-browser RSS, JS heap, native/decoder and backing-surface estimates, encoded and decoded cache high-water marks, requests, aborts, evictions and startup/scene latency. Include idle and reclaim observations without forced-collection assumptions, cold and warm states, constrained or physical mobile devices, offline play, slow transfer and concurrent tabs. Retest fixed art corruption with no change in gameplay or focus. The existing 899 to 524 MiB result is one Linux Chromium comparison and is the starting evidence for establishing a repeatable memory bound. [Design benchmark](measurements.md#sustained-browser-memory)
