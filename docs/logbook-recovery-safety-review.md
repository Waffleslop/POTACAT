# Phase 5A · Local logbook recovery safety review

## Phase 5A.11 · Local verification of `e01f781c`

**Recommendation — proceed to Phase 5B testing.** All eleven reported cases passed their local checks. Release approval remains open. Connected recovery stays disabled pending the [Cloud handoff](handoffs/DESKTOP_TO_CLOUD_LOGBOOK_RECOVERY.md). The decisions and failures below this section describe earlier revisions.

### Phase 5A.9 · Clock corrections

Finding 9 was addressed in `4e79e84f`. Startup and daily rotation now require the retained snapshot to match the current capture and active source. Future timestamps and conflicting newest timestamps defer deletion with a clock warning. The scheduler rebases deadlines when it detects backward time movement.

- In the ten-minute rollback, all three copies survived startup, inspection before shutdown and normal quit. The daily test and the 1 MB budget case also kept the current copy and the expired recovery point. Explicit resume stopped before saving the policy or deleting any copies.
- Startup and six hourly checks of an unchanged log stored one current copy, down from seven. A contact appended between capture and cleanup stopped deletion.
- An additional 80 disposable histories combined five intervals, two storage limits and eight timestamp offsets, including equal timestamps. All 60 tied or future cases deferred cleanup. The 20 normal controls expired the recovery point. After advancing three days, all 80 retained a verified current copy, the manual copy and the protected copy. The active files stayed byte-identical. The small synthetic limit forced budget pressure independently of the desktop minimum.
- [Manager regression tests](../test/logbook-backup-manager-test.js) cover startup, daily rotation, unchanged retries, a running clock correction, catch-up and a late append.

### Phase 5A.10 · Recovery eligibility

Findings 10 and 11 were addressed in `e01f781c`. Comparison checks the active record against the transaction reader. The planner and writer share a conservative merge-history test.

- Two attempts with a tag inside an active comment identified the affected record and left the active file unchanged. No confirmation, protected copy, interruption or receipt resulted. [Desktop tests](../test/logbook-backup-settings-test.js) also rejected a fill and replacement on a different row while keeping export usable.
- A whitespace-only merge field remained export-only. Direct and mixed selections failed before confirmation. Select all recovered the unaffected contact with one receipt. Removing the ambiguous field allowed both contacts.
- All eight earlier reproductions were checked again, including the 24 frequency comparisons, simulated disk exhaustion, malformed history, the original selection examples and both header sizes. The separate 5,000-history retention check passed.

### Scale, desktop and remaining work

All 27 focused test files passed. The full runner reported all 1,097 files passing. Some environment-dependent checks skipped, including native FT8 and JS8 checks. The clock matrix and scale probes ran separately from the suite.

A 100,000-contact worker comparison with distinct calls sent two frequency conflicts to review, excluded three incompatible records and selected 99,995 contacts. This tested selection only. With the same callsign and missing start times, 500 records per side produced 500 candidates per row. This remains a priority for [Phase 5B](#risks-to-exercise-in-phase-5b). Measure peak memory and cancellation latency before increasing the dense workload.

Electron showed the clock warning, named the active record and left export available. An unsigned Apple Silicon build passed startup and showed the clock warning and both export-only reasons. Select all chose the single eligible contact. Both checks preserved the original ADIF and history.

The review used synthetic profiles, simulated time and local file failures. Physical power loss, removable media on real hardware, other operating systems, live radio use and connected behavior remain unverified. Retain the single-writer assumption and test checkpoint durability, renamed logs and upload queues in isolation.

## Phase 5A.8 · Prior local safety review of `32730f56`

**Decision — hold release approval for local recovery.** The original eight reproductions passed. Three additional cases need attention. Fix finding 9 first because it silently removes a current backup. Findings 10 and 11 stop before changing the active log, but repeated attempts consume protected storage. Keep connected recovery disabled pending the [Cloud handoff](handoffs/DESKTOP_TO_CLOUD_LOGBOOK_RECOVERY.md).

| Original finding | Result on the reviewed revision |
| --- | --- |
| 1. Malformed survivor | Verification refused the short COMMENT. Rotation kept both archives. Raw export matched the malformed bytes. |
| 2–3. Units and boundaries | 24 comparisons covered both record orders, across files and within a backup. The 30 m unit conflict and gaps through 5,000 Hz blocked selection. The 5,001 Hz controls remained eligible. |
| 4–6. Resume, ordering and malformed history | Resume succeeded with only expired recovery history and with a malformed prior automatic copy. A failed manifest write and incomplete or malformed active records kept the earlier copies and schedule paused. A successful capture wrote its manifest before any removal. |
| 7. Incompatible backup fields | Both original examples recovered only the unaffected contact, each with one receipt and no interruption. The two-contact control recovered both. |
| 8. Header-only logs | Both 4,096 and 4,097 bytes resumed with cleanup deferred and retained the recovery point. A header spanning a read boundary also worked with two eligible contacts and both export-only examples. |

### 9. High · A backward clock correction can remove the backup just created

**Reproduction.** Use default hourly slots and seven-day retention. Finish a two-contact recovery point dated eight days earlier. Create a one-contact automatic copy at 12:25 UTC. Put three contacts in the active file, set the simulated time to 12:15 UTC on the same day and start the [manager](../lib/logbook-backup-manager.js#L127). Inspect history immediately after startup becomes idle, before shutdown.

Startup created a three-contact copy. Cleanup silently removed that copy and the expired recovery point. Only the one-contact copy remained. The live file was unchanged. An orderly shutdown created a replacement, so inspecting only after shutdown hides the gap.

- At 12:15, future offsets of 1, 10 and 44 minutes reproduced the loss. Offsets of 46 and 61 minutes put the older snapshot in another hourly slot and retained both automatic copies. The normal control with a 12:05 predecessor kept the three-contact copy.
- Daily cleanup reproduced the ten-minute rollback. With a 1 MB limit and a current gzip of about 1.06 MB, a predecessor 61 minutes ahead displaced the current copy even across slots. A predecessor 61 minutes behind correctly left the current copy as the sole survivor. Neither run warned.
- The [planner](../lib/logbook-retention.js#L25) gives the future-dated copy the first slot. Startup and daily rotation discard the capture result and omit the [current-copy check](../lib/logbook-backup.js#L326) used on resume. Explicit resume with the same ten-minute rollback stopped before deletion and kept all three copies.
- With a predecessor dated one day ahead, startup and six hourly ticks stored seven identical copies of unchanged data. The control stored one. [Reuse](../lib/logbook-backup.js#L168) checks only the highest timestamp.

**Acceptance check.** Require unattended cleanup to retain a verified copy matching the capture that triggered it. If timestamp order prevents that, keep the history and explain the clock problem. Check startup and daily rotation, equal timestamps, slot and budget pressure, retries with unchanged data, and recovery after time catches up. Inspect history before shutdown. Preserve explicit confirmation checks.

### 10. Medium · An active comment can make every recovery attempt appear stale

Put a properly length-delimited COMMENT containing `Received <NAME:3>Sam` in the active contact. Use a manual backup with one unrelated eligible contact. Compare, select all, confirm local recovery, then repeat from a fresh comparison.

Both attempts offered one contact and reported “The logbook or backup changed. Compare again.” Neither input changed. [Comparison](../lib/logbook-compare.js#L59) respects field lengths. The [transaction](../lib/logbook-recovery.js#L184) reads an extra NAME from the comment and rejects the parsed baseline after creating a protected copy. Two attempts left two protected copies, no receipt and no interruption notice. Replacing the comment with `Received Sam` allowed recovery. An explicit empty NAME in the active record also succeeded.

**Acceptance check.** Detect active reader disagreement before offering additions or field edits. Explain which active record needs inspection and keep export available. Repeat attempts must leave protected storage unchanged. Retain the transaction's independent baseline and staged checks.

### 11. Medium · Whitespace in merge history can block an entire selection

Use one unrelated active contact and two distinct missing contacts in a backup. Give one backup contact an `APP_POTACAT_MERGED_UUIDS` value consisting of one space. Both have valid, unique UUIDs and local ownership. Select all and confirm.

The [planner](../lib/logbook-recovery-plan.js#L51) trims the value. The [writer](../lib/logbook-recovery.js#L204) rejects any nonempty string. Both attempts offered both contacts, then failed the unmerged-ID check. The active log stayed identical, with two protected copies, no receipt and no interruption notice. Omitting the field recovered both contacts.

**Acceptance check.** Use the same conservative merge-history rule before selection and at commit. Keep the ambiguous contact export-only with its original bytes. Select all must recover the unaffected contact. Reject explicit and mixed invalid selections before prompting or creating a protected copy.

### Review coverage and limits

- All 27 focused files passed. The full runner reported all 1,097 test files passing. Some environment-dependent checks skipped, including native FT8 and JS8 checks. The additional probes were run separately from the suite. This review changes documentation only.
- 5,000 deterministic retention histories checked survivor coverage for thinning and storage limits. Those histories used timestamps at or before the simulated present. The separate rollback probes above exposed the gap.
- A worker comparison with 100,000 distinct calls and a large active header sent two frequency conflicts to review and excluded both incompatible backup fields. It selected 99,996 contacts, including the whitespace merge case. This exercised selection only. The two-contact desktop reproduction confirmed the write failure.
- Tests used disposable local files, simulated time and disk exhaustion, an idle radio guard and simulated desktop confirmation. No production logbook, external upload, live radio, physical power cut or other platform was exercised. The [Phase 5B risks](#risks-to-exercise-in-phase-5b) still apply.

## Earlier reviews

The initial review covered desktop revision `a001a70e` and the follow-up covered `f07bbcca`. Both used disposable ADIF files and the [backup and recovery contract](logbook-backups.md).

## Remediation status

Phase 5A.1 addresses finding 1. Verify, Compare and cleanup now share [ADIF parsing](../lib/logbook-adif.js). Cleanup verifies the newest automatic copy and the copies that cause removals through thinning or the storage limit. A failed check stops the entire batch before policy persistence or deletion. Raw export remains available for intact archives containing malformed ADIF.

Regression cases cover startup, daily maintenance, operator confirmation and policy changes, including the case where a valid new day would otherwise mask a damaged previous day.

Phase 5A.2 addresses findings 2 and 3 in [local recovery](../lib/logbook-review.js). When a legacy value fits both 3 cm in MHz and 30 m in kHz, the recorded 30 m band supports checking the kHz interpretation. The comparison uses whole hertz and includes the 5,000 Hz boundary. Tests cover both directions, competing records within the backup, desktop selection and unchanged ADIF export. Shared import, sync and Find Duplicates behavior remains unchanged.

Phase 5A.3 addresses finding 4. When enabling backups without automatic history, the [backup manager](../lib/logbook-backup-manager.js) checks the first snapshot before publication. After confirmation, rotation checks the removal list again and verifies the retained copy before saving settings or removing anything. An empty log can resume scheduling with cleanup deferred. Regression cases cover cancellation, changed history, an empty log, drive disconnection, a full disk during manifest creation, an incomplete or malformed first capture, and a successful retry.

All four original reproductions passed at `f07bbcca`. The follow-up review uncovered additional cases when an automatic copy already exists and when a selected record cannot survive serialization. Keep the recovery feature on hold for the findings below.

Phase 5A.5 addresses findings 5 and 6. [Resuming backups](../lib/logbook-backup-settings.js) verifies the current log even with prior automatic history. A new removal list requires fresh confirmation. [Rotation](../lib/logbook-backup.js) checks the approved IDs, the retained automatic copies and the active file before saving and deleting. An invalid older copy needed for cleanup allows an explicit choice to resume without deleting anything. Automatic cleanup waits while the log is empty or missing.

[Regression tests](../test/logbook-backup-settings-test.js) cover a full disk, malformed input, disconnected storage, an empty log across a daily check, new removals after capture, changes during confirmation, cancellation, reuse on retry and resumed scheduling with cleanup deferred.

Phase 5A.6 addresses finding 7. The [planner](../lib/logbook-recovery-plan.js) checks each otherwise eligible missing contact with the ADIF writer and active log reader in memory. Contacts that would lose or change fields remain available for exact export and still count in duplicate checks. The staged readback and interruption guard remain in place.

[Desktop regression coverage](../test/logbook-backup-settings-test.js) checks both examples below, the displayed reasons, direct and mixed selection rejection before confirmation, export of both original records and successful recovery of the remaining contact with one receipt and no interruption notice.

Phase 5A.7 addresses finding 8. The [backup manager](../lib/logbook-backup-manager.js) checks for content after the ADIF header in bounded chunks, including when the header ends across a read boundary. Whitespace alone can resume scheduling with cleanup deferred. An incomplete contact still goes through verification and blocks cleanup.

[Resume tests](../test/logbook-backup-settings-test.js) cover 4,096, 4,097 and 65,539 bytes, a later first contact, and a partial record followed by a successful retry. [Scheduler tests](../test/logbook-backup-manager-test.js) cover startup and shutdown with a large UTF-8 header, trailing whitespace and headerless input. Phase 5A.8 verified the eight original reproductions and identified three additional cases.

## Phase 5A.4 · Follow-up safety review at `f07bbcca`

**Recommendation.** Address finding 5 first, together with finding 6. Both concern the order of operations when resuming backups with existing history. Preserve the Phase 5A.1 checks on every copy that would justify a deletion. Require a fresh preview if a new capture changes which copies would be removed.

### 5. High · Resuming can remove newer history before a current backup succeeds

The settings handler at the reviewed revision takes a first snapshot before cleanup only when the retention plan has no automatic survivor. With an older survivor, rotation precedes reconfiguration. The old automatic copy passes verification even if it predates the recovery copy and the current log has changed substantially.

1. Create an automatic backup with one contact. Pause automatic backups.
2. A day later, stage and finish a pre-import recovery copy with two contacts. Advance eight days. Use a healthy active log with three contacts.
3. Enable the default seven-day policy and approve the proposed removal. Simulate a full disk by failing the new snapshot's manifest write with `ENOSPC`.

The desktop removed the two-contact archive and its manifest before attempting the new manifest write. It returned “Backup settings saved.” with a disk warning. The only remaining backup had one contact. All three contacts remained in the active log. The removal was confirmed, but the newer recovery point was lost before replacement protection existed. A successful control followed the same order and retained the new three-contact snapshot. An incomplete active file also reproduced the loss of the newer backup.

**Acceptance check.** Resume with a changed log and an older automatic survivor. Require a verified snapshot of the current source before removing history. Reuse a matching verified snapshot when possible. Test a failed manifest write, a malformed source, a disconnected drive, cancellation and a changed removal list. On failure preserve the approved candidates, report the actual schedule state and allow a retry. Verify that empty logs cannot cause loss of the last newer recovery point.

### 6. Medium · A malformed automatic copy can still prevent reactivation

Repeat the paused scenario with a structurally invalid but intact automatic archive, for example `<CALL:5>W3ABC <COMMENT:80>partial<EOR>`. Restore the active file to valid ADIF before enabling backups. With an expired recovery point, the existing automatic archive suppresses the first capture. Both save attempts stopped on its verification failure, retained both copies and left the schedule paused.

**Acceptance check.** Permit a valid replacement capture without depending on the malformed archive. Never use an unreadable version to authorize a deletion. If cleanup remains unsafe, offer to resume scheduled protection with cleanup deferred. Test that repeating the operation cannot remove anything outside the confirmed list.

### 7. Medium · Select all can offer a batch that cannot round-trip

Use a two-contact backup with distinct calls and UUIDs, valid ownership, dates, times, bands and modes. Use a header-only active log. Add an explicit `<NAME:0>` field to the first record. Repeat separately with a properly length-delimited COMMENT containing the literal text `Received <NAME:3>Sam`.

Verify and Compare accepted each backup. The [planner](../lib/logbook-recovery-plan.js) offered both contacts. The [serializer](../lib/adif-writer.js#L135) omits empty values, and the [reader](../lib/adif.js#L36) recognizes tag-like text inside values. In both cases the [staged readback](../lib/logbook-recovery.js#L169) correctly rejected the batch before rename. The active file stayed byte-identical, no receipt was written and the interruption state was `before`. Another recovery was blocked until the notice was reviewed and dismissed. Recovering the unaffected contact alone then succeeded. The two-contact control without either special field also succeeded.

**Acceptance check.** Check round-trip compatibility before offering a contact for recovery. Preserve exact field values or leave incompatible records export-only with an explanation. Select all should include the unaffected contact. Keep the final staged readback and the interruption guard intact. An existing writer test covers rejection after staging. Add coverage from comparison through selection.

### 8. Low · Header-only log behavior changes at 4,097 bytes

With no automatic history and one expired recovery point, use an ASCII header ending in `<EOH>` and a newline. At 4,096 total bytes the schedule resumed with cleanup deferred. At 4,097 bytes the size shortcut in the reviewed revision treated the header as data. The first capture failed and scheduling remained paused. Both runs preserved the recovery point.

**Acceptance check.** Give header-only logs the same scheduling behavior regardless of header length. Include a large header followed by a valid contact and an incomplete record as separate controls.

### Verification scope

- All 23 focused test files passed. The full runner reported all 1,097 files passing, with some environment-dependent checks skipped. The additional reproductions above ran separately on disposable logs using the desktop settings handler with simulated confirmation, the comparison planner and the local writer with an idle guard and no external sink.
- 5,000 deterministic synthetic histories exercised age, interval, thinning and storage limits. The retention planner included the expected copies for verification and excluded manual and protected copies from removal.
- 552 frequency checks at band edges covered 4,999, 5,000 and 5,001 Hz, both record orders and both MHz and kHz input. Matching and displayed distances agreed with the expected values. Bands too narrow to contain a 5,001 Hz gap were excluded.
- The 100,000-contact worker check found both planted ambiguities and offered only the one genuinely missing contact. It took about 2.3 seconds on this host. This does not cover the dense histories described below.
- No live station, Cloud server, physical drive failure, power cut or cross-platform hardware was used. Disk exhaustion was simulated at the file write. The review changed documentation only.

## Original findings reproduced with synthetic records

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
