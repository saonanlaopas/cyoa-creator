# PF-024A2.2 open qualification runbook

Independent pilot review accepted the implementation at `d15b7baa8794cbf56449e0c88aaa7074b71ea35e`. This runbook carries forward five open qualification gates. It uses disposable Creator pilots, generated artwork and offline history. Production schema 23, binary migration and the 1 GB production tier stay gated. Record a gate as open when the required environment or evidence is unavailable. [Accepted measurements](worker-followup-measurements.json) · [A2 acceptance matrix](../pf-024a2/acceptance-matrix.md)

## Reference workload and records

1. Check out the accepted commit in a fresh clone. Record the commit, Node and pnpm versions, Creator build mode, browser and OS versions, architecture, CPU and available memory, filesystem/mount options, and any quotas. Run `pnpm install --frozen-lockfile` and `pnpm build`. Use a fresh random work directory under an explicitly named lab parent. Keep test logs outside any volume subject to a fault.
2. Create an offline authoring-history fixture using the [history fixture command](corrections.md#reproducing-qualification). Provision separate disposable source and restore parents. Use the state-file seed and actual Creator HTTP driver from the [worker review reproduction](worker-followup.md#reproducing-the-request-measurements). Expect 1,200 assets, 4,800 lifecycle rows and about 954 MB of retained binary bytes, with distinct PNG, JPEG and WebP originals and display assets. Record the actual role bytes, archive bytes and row counts. Create fresh equivalent fixtures for repeated trials.
3. First qualify serial backup, download with the advertised SHA-256, preview, strict restore and independent duplication in the same environment. Verify preview leaves no project, restore matches the verified fingerprint and all original artwork version IDs and approved pins, and duplicate uses new IDs and independent files with the exact original and display hashes. Check the native build, quarantine and authoring history. Reopen the app and repeat the checks. Log at least three runs per platform where possible and retain per-operation timings, peak browser/worker/HTTP process RSS, operating-system memory, peak allocated blocks on each volume, and competing GET/PATCH latency and status. Keep any omitted test visible in the result.
4. Record every fault boundary and operation ID before injecting the fault. Save sanitized result JSON, the observed error, time and phase, owner counts, pre/post committed content and receipt counts, retry outcome and cleanup result. Never publish fixture binaries, private source materials, unredacted network logs or external credentials. Use a fresh worker/app start when verifying recovery after abrupt exit.

The included `scripts/qualify-pf024a2-http-workers.mjs` runs actual serial HTTP operations and an independent competing edit. `scripts/profile-pf024a2-worker-phases.mjs` logs phase entry and exit. Gate-specific fault timing, browser actions and platform power interruption below require supervised runs. Preserve the verification assertions when adapting tool paths or process sampling.

## Dedicated-volume ENOSPC

Use a scratch VM or test host with an exclusively owned block image or quota for Creator's suspect workspace. Keep the clone, archives needed for retries, terminal and unrelated data on another volume. Run once per target filesystem. Prefer a plain temporary disk or filesystem quota whose exhaustion can be independently observed. On Linux with loop mount support, use this pattern within an empty dedicated lab parent. Verify the mount source and ownership before creating any Creator files there.

```sh
lab=$(mktemp -d /path/to/owned-lab/a22-enospc.XXXXXX)
mkdir "$lab/mount"
truncate -s 6G "$lab/pilot.ext4"
mkfs.ext4 -F "$lab/pilot.ext4"
sudo mount -o loop,nodev,nosuid,noexec "$lab/pilot.ext4" "$lab/mount"
findmnt --mountpoint "$lab/mount"
sudo chown "$(id -u):$(id -g)" "$lab/mount"
df -B1 "$lab/mount"
```

Use a plain directory under the mount as the affected source or target parent for each separate run. Reproduce one failure during backup capture or archive write, one during restore upload or extraction, one during duplicate object copy, and a failure at durable promotion or SQLite publication. Use the phase preloader or an audited disposable-only failpoint that signals and waits at a phase boundary. Allocate a named filler file on that same volume with a dense write such as `dd if=/dev/zero of="$lab/mount/owned-space-filler" bs=1M conv=fsync status=progress`. Stop on ENOSPC. Dense allocation and observed OS write failure matter. A sparse file or simulated throwing hook does not establish this gate. Arrange promotion tests to exhaust bytes or inodes needed by the intended phase. Identify the failing syscall or SQLite extended result instead of inferring the phase from free space. Capture client error and process state before releasing space.

Release only the owned filler. Reopen Creator, prove pre-existing projects and the source archive have their exact identity, and check zero false receipts, visible partial projects, and abandoned reservations. Repeat the same restore or duplicate with its original operation ID. A failure after a committed transaction must recover the verified committed result on replay. Backups use their existing receipt policy. Run a subsequent clean backup and verify original/display hashes and retained disk use. After all lab processes exit, unmount only the owned lab mount. Document ext4 or the actual tested filesystem, sector and allocation settings, observed peak blocks, and the failing syscall or the reason that boundary remains open.

## Hard 2 GiB memory

Use a dedicated 2 GiB, preferably two-core VM with swap disabled, or place Creator, workers and browser in one delegated cgroup v2 with `memory.max=2147483648` and `memory.swap.max=0`. Keep basic sampling outside the group. On a systemd host that delegates resource controls, a usable starting launch is `systemd-run --user --scope -p MemoryMax=2147483648 -p MemorySwapMax=0 bash`. Confirm the actual cgroup and the two file values from the scope before running. On a physically constrained host record usable RAM and swap independently. Prefer disk-backed fixtures in both cases. Seed outside the measured run when necessary, then release the seeder and page cache from the measured group before running the reference workload.

Sample `memory.current`, `memory.peak`, `memory.stat`, `memory.events`, swap and `/proc/<pid>/status` for each process. Run full Creator backup, isolated comparison, native download, preview, strict restore and duplication with Chromium included in the constrained group. Each integrated worker must stay under 512 MiB RSS. The group must complete within its hard limit without an OOM kill, false receipt or corrupted state. Separately force and observe a real worker memory failure in a smaller owned trial. Confirm cleanup and exact-operation retry. The accepted V8 heap fault and medium overlap provide useful control results. V8 heap ceilings alone leave this gate open.

## Sustained near-tier overlap

Provide capacity for both complete in-flight operations and SQLite WAL, extraction, download and duplicate staging. Budget against the previously measured peak allocation per workspace and leave additional headroom for a concurrent second operation. On a sufficiently sized dedicated host, perform these pairs at least three times through one Creator instance. Keep both operations in real work concurrently, with phase traces and process IDs as proof.

| Pair | Expected outcome |
| --- | --- |
| Two backups of the same project, with an edit between snapshots | Both can verify. Finishing order cannot make an older fingerprint current. A third active recovery receives the bounded busy response. |
| Two strict restores of the same identity with competing IDs | One committed project and receipt. The competing operation reports identity conflict and leaves no staged publication. The committed operation replays. |
| Backup with a duplicate of the same source, then two distinct duplicates | Valid backup and independently complete copies. Unique copy identities, correct remapping and no leaked scratch. |
| Restore and duplicate under a competing edit, followed by cancellation | Ordinary reads remain available. A writer can receive an explicit retryable response. An interruption before commit has no visible target. A completed commit is discoverable via its exact retry. |

Record simultaneous duration, throughput, capacity, writer latency and both receipt outcomes, including timeout or 503 counts. Sample worker and aggregate memory and disk high-water during the overlap. Repeat under the hard-host cap before recommending that overlap for a 2 GiB deployment. The accepted 75 MB overlap leaves near-tier overlap open.

## macOS and Windows durability

Use the same accepted source on an actual macOS/APFS and Windows/NTFS host. Record OS version, filesystem details, Node/Chromium versions, case behavior and whether the test runs as a normal user. Use a dismountable, disposable volume or VM snapshot. Extend coverage to other claimed filesystems only with separate evidence.

Run the prior kill-before-commit and kill-after-commit tests via a supervised child process, using platform-native force termination and waiting for the actual process to exit. Repeat at stage fsync, namespace rename, SQLite publication, attachment streaming and expired-spool cleanup. Check open-file handling, same-volume promotion, file identity seals and same-size changes before and after promotion. Exercise paths with spaces, Unicode and normal Windows path lengths. Verify pinned attachment reads fail visibly after damage or disappearance. Reopen Creator and compare exact fingerprints, binary namespace ownership and pin/approval history. Use at least one VM power interruption at each durability boundary and distinguish this from process termination. If supported file or directory flush behavior cannot be observed, record the durability assertion as open and name the syscall or platform limitation.

## Creator edit retry behavior

The accepted pilot can return HTTP 503 with a retry message and `Retry-After: 1` while publishing. A small subset of already-running writers can encounter SQLite contention. A successful server result alone does not qualify what an author sees.

1. Open a real editing surface in Chromium and the platform's other supported browser. Use a disposable project independent of the large recovery target. Start a near-tier restore or duplicate and wait for the publication permit and shared install/remap phase. Make the target edit in the UI once while the writer is held. Capture request time, body shape, response, visible error, focus and input state. Confirm that browsing remains available, the author sees why the save failed, and editable text/selections remain intact with an accessible way to retry.
2. After the writer releases, act on that retry and verify one committed edit and no duplicate side effects. Repeat on a retryable create/material mutation and a revision-bound edit. For every retry verify its normal operation binding, revision and idempotency rules. When a prior submit has an unknown outcome, first reconcile by the operation receipt or refreshed authoritative state. A changed head must surface a conflict and preserve local edits. Include concurrent tabs, keyboard-only use, network lost response, and an edit already in flight when publication starts.
3. Capture browser traces and committed result counts. If the accepted UI loses an edit, offers no safe way to retry, or hides an ambiguous outcome, record the exact surface and gate failure for a separately scoped correction. Avoid test-only retries that conceal the experience. Preserve the pilot review and capacity gate as separate decisions.
