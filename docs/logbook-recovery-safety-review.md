# Phase 5A · Local logbook recovery safety review

Reviewed desktop revision `a001a70e`. Hold release of the recovery feature until findings 1–4 have regression coverage and fixes. Keep connected recovery disabled pending the [Cloud handoff](handoffs/DESKTOP_TO_CLOUD_LOGBOOK_RECOVERY.md).

This review follows the [backup and recovery contract](logbook-backups.md) from capture and rotation through comparison, selection, confirmation, replacement, restart and upload filtering. Reproductions used disposable ADIF files. Production behavior is unchanged by this review.

## Remediation status

Phase 5A.1 addresses finding 1. Verify, Compare and cleanup now share [ADIF parsing](../lib/logbook-adif.js). Cleanup verifies the newest automatic copy and the copies that cause removals through thinning or the storage limit. A failed check stops the entire batch before policy persistence or deletion. Raw export remains available for intact archives containing malformed ADIF.

Regression cases cover startup, daily maintenance, operator confirmation and policy changes, including the case where a valid new day would otherwise mask a damaged previous day.

Phase 5A.2 addresses findings 2 and 3 in [local recovery](../lib/logbook-review.js). When a legacy value fits both 3 cm in MHz and 30 m in kHz, the recorded 30 m band supports checking the kHz interpretation. The comparison uses whole hertz and includes the 5,000 Hz boundary. Tests cover both directions, competing records within the backup, desktop selection and unchanged ADIF export. Shared import, sync and Find Duplicates behavior remains unchanged.

Phase 5A.3 addresses finding 4. When enabling backups without automatic history, the [backup manager](../lib/logbook-backup-manager.js) checks the first snapshot before publication. After confirmation, rotation checks the removal list again and verifies the retained copy before saving settings or removing anything. An empty log can resume scheduling with cleanup deferred. Regression cases cover cancellation, changed history, an empty log, drive disconnection, a full disk during manifest creation, an incomplete or malformed first capture, and a successful retry.

All four findings have fixes and regression tests. The follow-up review in Phase 5A.4 is pending.

## Findings reproduced with synthetic records

### 1. High · Cleanup can delete the only comparable automatic backup

At the reviewed revision, [archive inspection](../lib/logbook-backup.js#L43) checked the byte count, digest, record delimiters and presence of a call. [Comparison](../lib/logbook-compare.js) also checked each declared field length and rejects repeated fields. [Rotation](../lib/logbook-backup.js#L304) relied on the first check to approve deletion.

1. In a fresh store, create an automatic version containing a valid contact.
2. In the same hourly interval, replace the disposable source with `<CALL:5>W1ABC <COMMENT:80>partial<EOR>` and take another automatic version.
3. Verify the second version, run default rotation and try to compare the survivor against a valid active file.

Verify accepted one contact. Rotation removed the good version and kept only the malformed one. Compare rejected the survivor. Raw export can still preserve the malformed bytes. This does not damage the active file, but removes a known recovery option.

**Acceptance check.** An archive that cannot be parsed for comparison must never authorize pruning a usable version. Share structural checks between verification for cleanup and comparison. Preserve the ability to archive and export unusual input for manual repair. Exercise scheduled cleanup and operator-confirmed cleanup with short fields, repeated tags, invalid encoding and a valid older archive. Preserve the special handling for empty protected copies.

### 2. High · A 30 m unit ambiguity can reach Select all

At the reviewed revision, [recovery frequency interpretation](../lib/logbook-review.js) considered kHz only if the raw value is outside every known MHz band. A legacy 30 m entry of 10125 kHz also falls inside the 3 cm range when read as MHz.

Use a backup contact with a fresh unique UUID, call W1ABC, date 20261231, time 120000 UTC, mode CW and both operator and station K1ABC. Use the same active profile and operator. Put one otherwise identical contact in the active log without the UUID. Set both bands to 30m, the backup frequency to `10.125` and active frequency to `10125`.

The planner reported one eligible missing contact and zero review rows. Selecting all and passing the verified additions to the local transaction appended a second contact. The equivalent 20 m control with `14.030` and `14030` went to review.

**Acceptance check.** Treat contradictory band and unit evidence as uncertain when a plausible interpretation matches the other record. Check both directions, including within the backup. Keep genuine 3 cm contacts distinct. Never rewrite stored frequencies as part of comparison.

### 3. Medium · Exactly 5 kHz can fall outside the duplicate window

Repeat finding 2 with both bands set to 20m and frequencies `14.030` and `14.035`. Both the [ordinary matcher](../lib/qso-match.js#L95) and [recovery fallback](../lib/logbook-review.js) subtracted floating-point MHz at the reviewed revision. The computed difference is `0.005000000000000782`. Select all included the contact and the local transaction appended it. The `14.034` control went to review.

**Acceptance check.** Compare at a defined precision with an inclusive 5 kHz boundary. Test 4,999, 5,000 and 5,001 Hz in both directions and across different bands. Preserve existing reference and portable-call distinctions. Scope any change to shared import and sync behavior separately.

### 4. Medium · Expired recovery copies can prevent resuming automatic backups

Start with a nonempty log, automatic backups disabled and no automatic history. Stage and finish an ordinary pre-import recovery copy. Advance eight days, restart the manager and save the enabled default seven-day policy through the desktop handler. Confirm the cleanup prompt.

The handler returned “No automatic backup to retain” and the saved policy remained disabled. At the reviewed revision, the [settings handler](../main/logbook-backups.js#L292) waited for [rotation](../lib/logbook-backup.js) before persisting the setting that would allow the manager to create its first automatic copy.

**Acceptance check.** Allow protection to resume without deleting anything until a verified automatic survivor exists. Recheck the cleanup plan before deleting any copies. Test cancellation, an empty log, an unavailable drive and failed first capture.

## Risks to exercise in Phase 5B

- **Dense histories.** In identical backup and active logs with distinct UUIDs, the same call, date, band and mode, and no start times, each row matched every active row. For 125, 250 and 500 records per side the local comparisons took approximately 57, 194 and 753 ms. The [index](../lib/logbook-review.js#L46) and [candidate lists](../lib/logbook-compare.js#L118) can produce quadratic work and memory use. Measure memory and cancellation under constrained conditions. Any limit must leave unresolved contacts ineligible. The earlier 100,000-contact test with mostly distinct calls did not exercise this case.
- **Bulk checkpoint durability.** [Pre-change staging](../lib/logbook-backup.js#L174) copies and renames before the bulk rewrite, with no explicit synchronization of the copied file or parent directory. Process-exit tests cannot establish power-loss durability. Exercise interrupted publication, removable media and full disks independently of the protected recovery transaction.
- **Single writer and local scope.** The final active-file check and rename cannot exclude another program writing between them. Upload holds follow the absolute log path on one machine. Check external writers, renamed logs, existing upload queues and reconnect behavior with isolated fixtures. Connected recovery needs a separate server-side decision.

## Safeguards checked

The worker validates contact indices and field choices from the comparison. The manager rechecks operator, path, activity and session state. The transaction verifies the source and protected copy, records intent, checks staged content, publishes upload holds and uses a single rename. Interruption handling does not automatically replay a change. Completed receipts are bounded. Review decisions stay in the renderer and cannot make a contact eligible.

All 16 focused test files passed with the following command.

```sh
node scripts/run-tests.js logbook-backup logbook-retention logbook-compare logbook-review logbook-recovery logbook-receipts logbook-upload-holds cloud-log-sync lotw-flags cloud-pull-refresh qso-log adif-writer qso-match-refs
```

The additional reproductions used the store, comparison planner, local transaction with a synthetic idle guard and no external sink, and the settings handler with a simulated confirmation. They were review observations outside the original passing suite. No station data, live radio, external uploads, physical power cuts or cross-platform devices were involved.
