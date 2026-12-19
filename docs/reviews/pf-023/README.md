# PF-023 · Wait until in Explore

Independent review package. Base `5cc1cd8a535c196b580dc7de6d0c9464a0136cc7` is the accepted PF-022A revision.

The World editor now offers **Allow Wait until in Explore**. The optional setting flows through the existing review, Apply, compilation and native export contracts. The picker shows Today or Tomorrow, a game clock, shortcuts from the authored wait durations, and Next midnight. Choosing or canceling a time is free. A confirmed action advances canonical world time for at most 24 hours and can stop at a required encounter.

| Acceptance area | Evidence |
| --- | --- |
| Spoiler protection | The new preflight performs current-state checks and target arithmetic. It never dispatches the future time scan. The runtime regression compares the previews before and across a hidden encounter boundary. The browser checks the requested target and duration, availability of Confirm and absence of hidden names or predicted stops. |
| Runtime enforcement | Bounded projection removes the capability and reports the omission in author review. Bounds tests exercise direct dispatch with a valid confirmation fingerprint. Both hidden and disabled fixed exclusions are covered. Faithful preview manifests include the new capability and dispatch stops at the existing boundary. |
| Time boundaries | Runtime tests check one minute, zero, past, fractional and malformed values, exactly 24 hours, more than 24 hours and the absolute time cap. The browser changes today and tomorrow near midnight, tests exact and excessive durations and uses the same game clock in separate browser time zones. |
| Atomic interruption | Runtime tests compare visits, clock, turn, stationary turn, discoveries and event ledger. Waiting stops at the first required encounter or the requested target. The separate encounter action cannot resume the skipped interval. Offline browser runs verify the interrupted clock and pending encounter after reload. |
| Compatibility | Legacy definitions omit the new key. Fixed waits still require an exact authored duration. Old saves load with their original bundle. The new capability changes the opted-in build fingerprint, so existing saves continue on their old build. Existing native save, backup and preview validation remain part of the suite. |
| Author consent and stale operations | The browser checks the editor defaults, explicit review, a stale World review and lost-response retry. Runtime preflight rejects a fingerprint for a changed session or changed target. Load, restart, rewind and route replacement close pending picker UI. |
| Discoveries, saves and rewind | Journal-only and people fixtures prove short windows are observed, and the interrupted wait records discoveries only through its stop. Focused tests check deterministic replay, manual save/session encoding, rewind policies and saving a committed session after an autosave failure without advancing the time again. |
| Desktop, mobile and exports | Creator compiles disposable Worlds. With its process stopped, Chromium exercises standalone HTML, extracted static files and faithful and bounded preview exports. Browser checks include desktop and narrow widths, keyboard confirmation, Escape and focus return. Standalone runs with network offline. Static play uses only its local packaged files. |

The picker is disabled by policy in bounded playtests even when the source World enables it. Its review omits one named capability, while the existing fixed-duration exclusions remain exact and enforceable. Opting in does not change the behavior of fixed waits. The new picker does not forecast future mandatory encounter times. Existing fixed-wait interruption previews retain their behavior.

## Browser evidence

- [Standalone picker at desktop width](pf023-standalone-picker-1280.png)
- [Standalone picker at mobile width](pf023-standalone-picker-390.png)
- [Static player after the interrupted wait](pf023-static-interrupted.png)

All 45 focused runtime and player tests passed. All three focused browser scenarios passed with one worker using Playwright 1.62.0 and Chromium 151.0.7922.34, revision 1234. The screenshots use Chromium viewport emulation. They show a 60-minute request without a predicted stop, followed by a confirmed wait that advances only 10 minutes to midnight.

Reproduce the focused checks from a built checkout using the repository's pinned pnpm and matching installed Chromium.

```sh
pnpm test packages/runtime/test/wait-until.test.ts packages/runtime/test/native-preview.test.ts apps/web/test/native-player.test.tsx
pnpm test:e2e e2e/people.spec.ts e2e/partial-preview.spec.ts --workers=1
```

The fixtures use local offline services. These checks use disposable project databases and authored fixture content. Native desktop verification and acceptance are separate from this delivery.
