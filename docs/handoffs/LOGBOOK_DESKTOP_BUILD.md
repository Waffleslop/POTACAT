# Desktop logbook backups · Phase 5F handoff

**Original local test build before rebase** · `feat/logbook-backups` at `d1b87268`, based on desktop `0408e83a`. The package version remains 1.14.11. Identify this build by commit. It is unsigned and was neither published nor submitted for notarization.

## Operator changes

The [quick start](../logbook-backups.md#quick-start-for-operators) covers backup location, seven-day retention, manual and protected copies, verification, export and interrupted recovery. The three recovery confirmations now warn about other writers and explain which automatic uploads are held. Cancel remains the default. These warnings cannot detect every external writer.

Recovery is local only. Keep connected writes disabled pending [Casey's Cloud review](DESKTOP_TO_CLOUD_LOGBOOK_RECOVERY.md). The operator must verify the file and profile, keep the radio idle and close other writers. An existing queue, manual upload, subsequent edit or moved file can still result in sync.

## Build verification

- Apple Silicon, Node 22, Electron 39.8.3. All five native modules were built from this checkout. FT8 and JS8 passed load and architecture checks. FreeDV and RADE passed loopback tests. The packaged MSK144 module loaded.
- Local packaging used the project's arm64 cloudflared fetch and the signature-verified macOS helpers from the installed 1.14.11 app for Hamlib, WSPR, Yaesu scope and Winlink. The corresponding helper sources and build script were unchanged from the version tag. The installed app was left untouched. Use the normal platform builds for distribution.
- The archive passed its integrity test. The 31 changed runtime files matched the checkout byte for byte. The extracted app started with a disposable profile, displayed the clock warning, preserved backup history and selected only the eligible record among three candidates. The active ADIF stayed unchanged.

## Test results and known exception

The standard runner reported all 1,097 files passing, with environment-dependent skips including unavailable radio captures. The focused run passed all 29 files, including the two offline Dire Wolf checks with the bundled binary. All six offline Pat integration files passed with the packaged helper. Native FT8, JS8, FreeDV and RADE checks ran on this Mac.

The shell set `ELECTRON_RUN_AS_NODE=1`, so the ordinary test run skipped rendered checks. With that variable unset and the CI requirements enabled, the TODAY counter, header layout, modem bridge, JS8 native and decode contract tests passed. One file failed. In `test/layout-alignment-test.js`, 35 assertions passed and four ECHOCAT Web decode cases exceeded the 1 px tolerance. The DF column moved from 83 to 84.1 px at widths 390 and 1,100 in both themes. The same four measurements reproduced on the unchanged base `0408e83a` using the same Electron binary. The logbook branch leaves those rows, styles and thresholds unchanged.

## PR verification against master

After rebasing onto `724012e4`, the unsigned arm64 app passed packaged startup and a disposable-profile comparison. It deferred cleanup for a future timestamp, retained the history and selected only the eligible contact. The active ADIF stayed unchanged. All 23 focused test files passed. Lint and type checking passed against the repository baselines.

Running the rendered alignment test separately produced the same four DF failures on the rebased branch and on unmodified `724012e4` with the same Electron binary. Both runs passed 35 assertions and measured 83 and 84.1 px in the four affected cases.

## Remaining validation

The shortened path went directly from the [local safety review](../logbook-recovery-safety-review.md) to operator guidance and build checks. No new cross-platform or physical station validation was performed. Before broad deployment, prioritize a representative operator recovery and restart, cancellation and memory use with dense histories on a Pi, removable-drive and power-loss tests, and simultaneous writers, renamed logs and pre-existing upload queues. Use disposable data for destructive tests. The operator guide includes a [recovery rehearsal](../logbook-backups.md#hands-on-validation-still-needed).
