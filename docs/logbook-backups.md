# Local logbook backups

POTACAT backs up local ADIF logbooks automatically on desktop and in headless mode. No Cloud account is required. By default, versions live under `backups/logbooks` in the application data directory. This protects against accidental changes. A failure of the drive containing both the log and the backups can still destroy both. Choosing an external drive gives you a separate copy.

## Quick start for operators

Open **Settings → Logging → Backup & Recovery**. Check the active file path and operator before you start.

| What you need | What to do |
| --- | --- |
| Protect a log before a change | Choose **Back Up Now**, then **Verify** on the new manual copy. For protection against drive failure, also export to a separate drive. |
| Find missing contacts | Choose **Compare** on a known good copy. Open **Missing from active log**. Check whether each contact was intentionally deleted. The initial checkboxes select records for export. |
| Inspect a missing, damaged or Cloud-connected log | Use **Export ADIF** on a saved copy and choose a new filename. Inspect it separately before importing anything. Signing out alone does not make a synced log eligible for local recovery. |
| Recover locally | Stop logging and automatic transmissions. Close other programs that write to this file, including other POTACAT sessions. If you cannot do that, cancel and export instead. [Recover missing contacts](#recover-missing-contacts-locally) or review one contact under **Changed**. |
| Check the result | Open **Local recovery receipts → Check active log** before logging again. A later edit changes the result. If interrupted, [review the protected copy](#if-potacat-reports-an-interrupted-recovery) before retrying. |

**Default cleanup.** POTACAT checks for changes hourly and keeps seven days of automatic history. After 24 hours it keeps one automatic copy per UTC day. The 500 MB target can shorten that history. The newest automatic copy survives even if it exceeds the target. Ordinary pre-change copies expire by age. Manual and protected copies require separate deletion and can keep using space indefinitely.

**Before you move the log or reconnect.** Automatic LoTW and Cloud catch-up holds belong to this computer and log path. Renaming or copying the file leaves those holds behind. Review existing queues, manual uploads and later edits before reconnecting.

## Settings → Logging → Backup & Recovery

Open the dialog for the active ADIF logbook. If you have just changed the ADIF path, save the main Settings dialog first. Each logbook has its own preferences on this computer. The desktop and headless application read the same preferences.

- **Back Up Now** creates a manual copy even if nothing has changed. Manual copies stay until you select **Delete** and confirm.
- **Backup settings and folder** lets you check for changes every 15 or 30 minutes, hourly, every six hours or daily. Enter a retention period in days and an automatic storage limit in decimal MB. Daily thinning is optional. **Save backup settings** applies these changes immediately, independently of the main Settings dialog.
- Turning off **Automatic backups and cleanup** pauses scheduled, startup and shutdown snapshots and automatic pruning. Manual backups and pre-change recovery copies still work. Use **Review cleanup** to remove eligible versions while paused.
- When you turn backups back on, POTACAT shows any proposed removals. After confirmation it verifies a copy of the current logbook, reusing the latest automatic copy if it matches. If this fails, the schedule stays paused and all existing copies remain. Check the logbook and drive, then save again.
- A new backup may make older copies eligible for cleanup. POTACAT asks you to review the revised counts and size before deleting anything. Cancel keeps the new backup and leaves your previous settings in place.
- If an older copy needed for cleanup fails verification, choose **Enable without cleanup** to resume backups and keep all copies. Scheduled cleanup will retry later. Use **Export ADIF** to inspect an intact archive with a malformed record.
- An empty or missing log can resume its schedule. A log containing only an ADIF header and whitespace counts as empty at any size. An incomplete contact still requires attention. Automatic cleanup waits for a populated log and a verified backup, even if an older automatic copy exists. **Review cleanup** cannot remove the last recovery copies by itself when there is no automatic backup.
- **Change folder** creates a POTACAT Backups folder inside the selected directory. Each logbook uses its own subfolder. **Open folder** opens that subfolder. Changes apply immediately after confirmation. Old versions stay at their previous location, outside the current cleanup policy. Select the original parent or **Use default folder** to see them again.
- **Backup history** shows the newest copy first, its contact count, POTACAT version and compressed size. The storage total covers readable gzip versions in the current folder. It excludes metadata, pending files and unreadable versions.
- **Verify** checks archive integrity and parses each contact using the same rules as **Compare**. If a record fails, the message identifies its position. **Export ADIF** checks archive integrity and decompresses the original bytes to a new file, even when a field needs manual repair. Choose an unused filename. This does not replace the active log, import records or change Cloud sync.
- **Review cleanup** previews eligible automatic and recovery copies and their size. Saving a policy that would remove copies also prompts for confirmation. Cancel keeps the existing policy. A changed candidate set or a failed check of a required automatic copy stops cleanup before any deletion. Export a separate copy for inspection if the notice identifies a malformed record.

## Compare a backup with the active log

Choose **Compare** beside a backup. POTACAT verifies that copy and reads the active file in a background worker. You can cancel while it runs. The comparison stops if the active file changes while it is being read or compared. If a log is missing or contains incomplete records, you can still use **Export ADIF** on a verified backup.

The preview shows a snapshot as of the displayed time. Return to history and compare again to include later edits. Choose a group under **Show** and expand a contact to inspect its fields. A dash indicates an absent field. The preview shows up to 25 contacts per page.

| Group | Meaning |
| --- | --- |
| Missing from active log | A backup contact has a valid unique ID and no matching ID, merge alias or likely duplicate in the active log. This does not establish why the contact is absent. |
| Changed | The same UUID has different field values. Expand the contact to see the backup and active values side by side. |
| Needs review | An ID is missing, invalid or repeated, station or operator information differs, or the comparison found a possible duplicate or competing matches. These contacts are export only. |
| Merged | The records share a merge alias. Exporting and reimporting these could duplicate a contact. |
| Active only | No backup contact matched this active contact, even as a possible duplicate. These rows cannot be selected for backup export. |
| Unchanged | The same UUID and normalized ADIF values appear in both files. UUID capitalization, field order and POTACAT version numbers alone do not count as changes. |

Each backup contact appears once. A possible match can involve several active contacts, so group counts need not add up to the active log total. A likely duplicate uses POTACAT's existing callsign, mode, time, frequency or band, and award reference rules. A likely match alone never establishes identity.

Nothing is selected automatically. Check the backup contacts you want across pages and groups, then choose **Export selected ADIF** and an unused filename. This writes a new ADIF header and the selected original backup records in backup order, including custom fields. Use **Clear selection** to uncheck everything. Leaving the preview clears the selection and releases the in-memory snapshot. Comparison and export do not restore, upload, journal or change any contacts.

### Inspect possible duplicates

Expand a contact under **Needs review** or **Merged**. The preview explains the ID link, missing details and differences in time or frequency when known. Compare both records side by side. Fields marked **differs** have different values. Backup and active numbers refer to positions in the two files at comparison time.

- Use **Previous match** and **Next match** when one backup contact has several possible active matches. A shared UUID can appear alongside another plausible contact.
- Use **Show related backup** when several backup contacts point to one active contact. This opens the next backup record at the same active match, even across pages.
- The checkbox selects the original backup contact for export. It stays selected as you navigate. Opening a candidate never resolves a conflict or authorizes a write.

Recovery checks the full callsign including portable suffixes. It uses the usual three-minute window. When both frequencies are available, recovery rounds each reading to the nearest hertz before checking the gap. A difference of exactly 5,000 Hz is inside the review window. A difference of 5,001 Hz is outside it. Conflicting award references keep otherwise similar contacts distinct in proximity checks. A missing reference can leave several plausible matches.

Incomplete records can block recovery. For example, a matching callsign on the same date with compatible band and mode can warrant review even when the start time is missing. The comparison also checks for older frequencies that appear to use kHz in a MHz field.

For example, a 30 m contact recorded as `10125` may match one at `10.125` MHz. The review shows the possible kHz interpretation alongside the original values. With a 3 cm band or no recorded band, `10125` remains a valid microwave frequency in MHz. A matching callsign and time alone do not link it to the 30 m contact.

These checks only restrict local recovery. They leave the stored values, ordinary logging, imports, sync and Find Duplicates unchanged. Possible duplicates within the backup can appear under **Missing from active log** with an export-only reason.

### Record decisions during a comparison

In **Needs review**, expand a contact and compare the two records. Choose **Same QSO** or **Different QSO** for the displayed backup and active numbers. If there is no active candidate, choose **Reviewed** after inspecting the backup. Leave uncertain pairs **Undecided**.

A backup contact counts as reviewed once every candidate has a decision. You can check the count above the list and see progress on collapsed rows. Each pair keeps its own choice as you move between matches, pages and groups. **Undo decision** restores the last choice for the displayed pair. Choosing **Undecided** clears it.

The decisions are private to this comparison. They do not change export selections, recovery eligibility, contact data or Cloud sync. Even a contact marked **Different QSO** remains export only. **Back to history** or closing the dialog discards all decisions. Comparing the same backup again starts fresh.

### Review an existing contact and fill blank fields

1. Choose **Changed** and expand a contact. The preview compares records with the same unique UUID. The checkbox beside the callsign selects the whole backup contact for ADIF export.
2. Inside the contact, check only the blanks you want to fill from the backup. The available fields are **NAME**, **QTH**, **COMMENT** and **NOTES**. Missing, empty and whitespace-only values count as blank. An operator may have cleared a value intentionally.
3. Choose **Review selected fields…** for that contact. Review the callsign, UTC time, active file and proposed values. **Cancel** is the default. **Fill blanks locally** applies the selected fields to this contact only.
4. Check the receipt for the number of fields filled and the unchanged contact count. Compare again to work on another contact. The change preserves the UUID and increments the active version once, independent of how many fields you select.

| What the preview shows | What to check |
| --- | --- |
| Fill blank field from backup | The backup has a name, QTH, comment or notes value. Check whether the operator intentionally cleared it. |
| Conflicting values | Both values are populated. The backup date and version alone cannot tell which is correct. |
| Blank in backup | Keep the current value. |
| Protected | Keep the current value. This covers confirmations, sent flags, station and contact details, award references, custom tags and international text variants. |

### Replace one populated field locally

1. Under **Changed**, expand a contact and open **Conflicting values** for **NAME**, **QTH**, **COMMENT** or **NOTES**. Read the full current and backup values. A shared UUID establishes identity, but it cannot establish which version is correct.
2. To keep the active value, close the review. To replace it, choose the field-specific button (for example, **Replace COMMENT…**). The confirmation shows both values, the operator, contact, UTC time, backup date and active file. **Cancel** is the default.
3. Confirm **Replace COMMENT locally** only if the backup value is the one you want. POTACAT verifies a protected copy first. It replaces exactly one populated field on one contact and increments the active version once. Any checked blank fields stay blank. The receipt records the operation and unchanged contact count without storing either value.
4. Compare again for any further changes. To recover the previous value, compare the **Protected · Before recovery** copy and review that field again. Later edits may have changed the contact, so check both values each time.

A replacement cannot clear a field, change a callsign, alter a confirmation or replace a whole contact. Bulk replacements are unavailable. A change to the active file after preview invalidates the operation even when the file size stays the same.

### Shared field safeguards

A changed call, start time, band, frequency, mode or listed award reference blocks suggestions for the whole contact. So do uncertain ownership, incomplete details, Guest Pass records, merge history and a UUID used as an alias elsewhere in the backup. A dash indicates an absent field. **(blank)** indicates an existing empty or whitespace-only field.

The desktop resolves field names against the verified comparison. It refuses mixed or invalid selections as a whole. The same local operator, idle radio, snapshot verification, protected copy, interruption handling and upload holds apply to field recovery and missing contacts. A field edit places the entire contact on automatic upload hold. A later manual upload or edit while signed in can still sync the contact.

The edit goes through `mutateLog`. The writer updates only the selected tags and contact version in the original ADIF. It checks the staged contact against the intended result and all other parsed records against the comparison before replacing the file. Only the separate replacement action may overwrite a populated field. The writer checks the selected field name and the exact current value again before making the change.

### Hands-on validation still needed

**Phase 4D needs operator testing.** Automated checks used synthetic data. A station operator has yet to exercise selection, cancellation, recovery, receipt verification and restart with a representative local logbook. Phase 4E needs operator testing of field selection, replacement, cancellation and recovery of the previous value from a protected copy.

For a disposable example, run `node scripts/demo-logbook-recovery.js` from the desktop checkout. The script prints a launch command for a fresh temporary profile. Keep this profile offline and separate from real station data. Use the printed command and confirm the temporary log path before testing. Do not upload synthetic contacts.

1. In **Settings → Logging → Backup & Recovery**, compare the **Manual** copy. The automatic copy may already match the active log.
2. Under **Changed**, W2ABC has blank name and QTH fields, a conflicting comment and a newer LoTW confirmation. W3ABC has a changed start time. Verify its missing notes receive no suggestion. On W2ABC select only NAME, cancel once, then confirm. Check that NAME is Pat, QTH stays blank, the newer comment and confirmation survive and the contact count stays at four. Compare the manual copy again.
3. For W2ABC open **Conflicting values · Review COMMENT**. Check that the current value is “Updated note” and the backup value is “First note”. Cancel and confirm separately. Verify the four contacts and LoTW confirmation remain. Compare the newest protected copy to recover “Updated note”, then compare the manual copy again.
4. Under **Missing from active log**, select W1ABC for local recovery. Cancel once and verify four contacts remain. Confirm once and check that the receipt reports five contacts and matches the active log. W4ABC and the newer W5ABC should remain intact.
5. Reopen with the same launch command and verify the receipt is still available. Retire the disposable profile after testing.

**Phase 4F.3 needs operator testing.** Run `node scripts/demo-logbook-recovery.js --review` for a separate nine-contact profile. Open the printed command and compare the **Manual** copy. Under **Needs review**, check the missing start time on W6ABC. Select W7ABC for export and switch between its UUID match and the contact one minute later. Follow the related W8ABC records and compare the two park references. Verify the export selection stays at one and no recovery or field editing controls appear. Check W9ABC under **Merged**. Only W1ABC should qualify for local recovery.

On W7ABC mark the first candidate **Same QSO** and the second **Different QSO**. Check that the count advances only after both decisions. Undo the second choice and verify the first remains. Change groups and come back to check that the remaining choice and the export selection survive. Return to history, compare again and check that both have cleared.

### Recover missing contacts locally

1. Choose **Missing from active log**. Expand each candidate to review its details. A missing contact might have been deleted intentionally. Excluded contacts show the reason and remain available for export.
2. Choose **Choose contacts to recover…**. Recovery starts with an empty selection separate from export. Check individual candidates across pages or use **Select all eligible across pages**. **Back to export** clears the recovery selection.
3. Choose **Recover locally** and review the operator, backup time, active path and proposed contact count. **Cancel** is the default and preserves your selection. Confirm only when POTACAT is the sole writer and the radio is idle.
4. POTACAT verifies a protected copy, appends the selected contacts in backup order and returns to history with the new count. If either file changed, return to history and compare again. Check any interruption notice before retrying.

The local planner applies these checks to the verified snapshot.

- If comparison and the logbook reader interpret an active contact differently, POTACAT identifies the first affected contact by number. Check that record in the active ADIF file. Additions, blank fills and replacements stay unavailable for the whole comparison because each operation must preserve every existing contact. You can still inspect and export backup contacts.
- The active profile and configured operator callsigns must agree. The record must name that operator in `OPERATOR`. A station call or owner by itself cannot identify the person who logged the contact.
- `STATION_CALLSIGN` may be the operator, the configured activation callsign (including a club or special-event call), or the operator with a /P, /M, /MM, /AM, /QRP or single-digit district suffix. If present, `OWNER_CALLSIGN` must match the configured owner, falling back to the operator when no owner is configured. Guest Pass contacts and unrecognized historical station configurations stay export-only. No callsigns are rewritten.
- A candidate needs a unique POTACAT UUID, no merge history, a valid date and UTC start time, a mode, and a band or positive frequency. Even a merge history field containing only spaces leaves that contact export-only. The comparison already screens for live UUIDs, aliases and likely duplicates.
- Before offering a missing contact, POTACAT writes and reads its ADIF fields in memory. If any field would disappear or change, the contact stays **Export only**. For example, the writer drops an explicit empty `<NAME:0>` field and the reader can interpret `<NAME:3>Sam` inside a comment as another field. Export the original record to inspect it. **Select all eligible across pages** still selects other eligible contacts.
- Every candidate is checked against the entire backup, including unselected contacts, contacts in other groups and IDs absorbed by merges. All members of a likely duplicate pair are excluded. The shared contact matcher keeps distinct portable callsigns and different park references separate.
- Changing operator settings expires the comparison. Compare again after a change. A plan describes the displayed snapshot. It cannot authorize a write or establish Cloud eligibility.

The worker can calculate a proposed total for distinct selected candidate indices or all candidates in backup order across pages. A mixed or invalid selection fails as a whole. The recovery command revalidates the selection, operator, live log, radio and upload safeguards. See the [Cloud recovery handoff](handoffs/DESKTOP_TO_CLOUD_LOGBOOK_RECOVERY.md).

### Local recovery receipts

After a successful recovery, **Local recovery receipts** opens in Backup & Recovery. Each entry shows the completion time and the times of the source backup and protected copy. It shows contact counts for additions, or the number of blank fields filled or populated fields replaced and the unchanged contact count. **Outside current history** means the version is absent from the current folder listing. This can happen after cleanup, deletion or a drive change.

Choose **Check active log** to compare the current ADIF file byte for byte using the SHA-256 digest saved at completion. The check reads the log without changing it. Even one new contact, an edit or a change in line endings produces a different result. Use **Compare** in backup history to investigate differences. If the file changes during the check, wait for logging to finish and check again.

POTACAT retains the newest 100 receipts per logbook for up to 30 days. It checks expiry on opening history, saving a receipt, startup and daily maintenance for monitored logs, even when automatic backups are paused. Receipt expiry leaves the active log, protected copies, upload holds and backup retention settings alone.

The local application data folder holds a checksummed `.receipts.json` file under `backups/logbooks` for each log path. It contains version IDs, time, counts and a file digest. It omits contact fields, contact UUIDs and the log path. It stays on this computer when you change the backup drive. The checksum detects accidental damage. Anyone with write access to the file can change it and recalculate the checksum.

Only completed recoveries produce receipts. Canceled or interrupted operations, exports and comparisons produce none. A failure or shutdown after the verified recovery finishes can leave a successful recovery without a receipt. If saving fails, POTACAT reports that separately. Check the active log and protected copy before taking further action.

## Recovery safeguards

A **Protected · Before recovery** copy preserves the exact active file before a recovery write, even if automatic backups are off. It has its own lifetime. Rotation never removes it. After review, **Delete protected copy** requires separate confirmation. Export a copy first if you want to keep it elsewhere.

### Local protections

Comparison and export remain available while the radio is in use.

- The desktop checks the active operator against the original comparison and refuses recovery in remote or headless operation, during shutdown, or when Cloud credentials, a cached Cloud account or recorded sync timestamps are present. It makes no Cloud request. A signed-out profile alone cannot establish that a log has never been synchronized. Connected recovery still requires [Cloud review](handoffs/DESKTOP_TO_CLOUD_LOGBOOK_RECOVERY.md).
- Known transmit activity, keying, tuning, an occupied radio, armed or queued digital transmissions on any slice, automatic calling and beacon activity block recovery. The checks read the station state without stopping a transmission or changing the radio. The desktop also checks for active file imports, LoTW uploads or confirmation downloads and Club Log bulk uploads. It rechecks during preparation and immediately before replacement. Software can only see activity already reported to POTACAT.
- Missing-contact recovery can only append new contacts with distinct, valid UUIDs. A UUID that matches a live record or merge alias is refused. The writer copies the original ADIF bytes into the stage, preserving custom headers, field types, empty fields, whitespace and line endings. It reads back the staged file and checks the original contacts and every added field before publication. If a field cannot round-trip, the active file stays unchanged.
- A recovered contact keeps its real confirmation and sent flags. Automatic LoTW uploads skip held IDs and their merged aliases, including when a later contact starts the quiet timer. The Logbook's manual **Send** and the whole-log Settings upload remain deliberate ways to submit contacts. Sent flags use the uploaded UUID as well as callsign, date and minute so a different contact in the same minute cannot mark a held contact sent.

The local hold list lives under the default backup root in a per-logbook `.upload-holds.json` file. It stores UUIDs, a schema version and a checksum. It is independent of backup rotation and external backup drive changes. It is published before replacing the log. A failed replacement can leave a conservative hold on an absent ID or the original contact after an attempted field edit. An unreadable or invalid list stops the automatic LoTW batch and reports the problem in the CAT log. Holds remain in force across restarts on this machine for the same absolute log path. They do not travel in exported ADIF files or follow a renamed logbook. Desktop skips held IDs during automatic Cloud catch-up at sign-in and startup. Recovery queues no Cloud creates or updates. A later manual full upload, edits made while connected, previously queued changes and incoming sync remain subject to normal Cloud rules.

### If POTACAT reports an interrupted recovery

1. Open **Settings → Logging → Backup & Recovery**. The notice reports whether the live file matches the protected copy, matches the intended result, differs from both, or is unavailable. A matching result alone cannot prove that all later steps completed.
2. Reconnect the backup drive if needed. Find **Protected · Interrupted recovery** in history. Verify the copy, compare it with the active log and export a separate ADIF file if needed. A log that differs from both may contain new contacts worth keeping.
3. After reviewing, choose **Dismiss after review** and confirm. This requires an available active file and verification of the protected copy. Dismissing the notice clears the interruption record and any matching completed staging file. The active log and protected copy stay intact. A damaged record or incomplete staging file needs manual inspection.

POTACAT never retries or reverses the interrupted change automatically. An unresolved interruption blocks another recovery, folder changes and protected-copy deletion for that logbook. Normal contact logging and ordinary backup rotation continue to limit disk usage. Headless installations report the interruption in the logs.

### Internal transaction contract

- A comparison worker keeps hashes of both files and the parsed active records in the main process. The renderer receives no write authority. The main process accepts only contact indices and optional field names from the current session. The worker revalidates them and supplies contact fields directly from the verified snapshot.
- The backup manager serializes recovery with backup actions and rechecks the active path, folder, session, eligibility and shutdown state. It verifies the chosen version and creates and verifies a fresh protected copy. An empty or header-only active file is permitted for this copy only. A missing live file, symlink or multiply linked file cannot be replaced.
- All contact mutations go through `mutateLog`. Before writing, the transaction flushes a local `.recovery.json` intent under the default backup root. It holds hashes, a protected version ID, a staging suffix and a transaction ID. No contact fields are stored there.
- The writer flushes a private file beside the active log and checks both files before a single rename. A locked destination stops recovery. The existing in-place fallback remains available for ordinary edits. The transaction verifies the replacement and requires the synchronous change sink to finish before removing the intent. An exception after intent creation leaves a notice for review.
- The log and change sink are separate operations. This mechanism cannot guarantee an atomic Cloud update or prevent a different program writing between the last check and rename. Use one writer. File flushes and directory sync where supported reduce crash exposure. The interruption checks cover process exits and cannot guarantee survival of storage failure.

## Automatic operation

- At startup, after the active settings load, check the selected ADIF log or the default `potacat_qso_log.adi`. Check again at the configured interval, hourly by default. Empty or missing files and SQLite inputs are skipped.
- Changing the log path requests a final snapshot of the previous file and a baseline of the new one. Other operators' logbooks written through Log as are included in scheduled and shutdown checks for that session.
- Check for expired copies on startup and every 24 hours for the logbooks being monitored. Only managed automatic and ordinary recovery versions are eligible. Unselected logbooks retain their history until monitored again.
- On normal quit, restart, SIGINT or SIGTERM, allow up to three seconds for queued work and a final snapshot after transmit release. A forced termination or a timeout can leave recent changes without a new automatic version. Startup checks again.
- Failures go to the CAT and session logs. On desktop, an operator who enables popup notifications also gets a silent warning at most once an hour. A failed periodic backup never blocks ordinary contact logging.

## Before a bulk change

Imports, bulk deletions, log repairs and Cloud batches that replace or delete existing contacts request recovery copies. Append-only Cloud pulls and ordinary contact saves skip this step. Existing repair-specific .bak files stay in place.

The ADIF writer reads, modifies and writes synchronously. To keep that transaction intact, the manager takes a synchronous filesystem copy before the write, requesting copy-on-write cloning where supported. A slow drive may delay the operation. If this copy fails, the protected operation stops before rewriting the log or journaling the change. A failed Cloud merge can retry with the same cursor.

The manager queues gzip compression and verification separately from the writer. A complete staged `recovery-*.adi` stays in the private logbook directory until its verified version is published. If compression fails or the process stops, the next startup or daily check for that logbook retries it. These uncompressed files can take additional space. Incomplete temporary files and damaged manifests are left for review.

## Library

`logbookBackups(root, logPath)` in `lib/logbook-backup.js` returns a store for one absolute source path. Supply a private, application-owned root outside the live log directory. Moving a log or addressing it via a different path starts a separate history. Only one process should manage a root. The in-process guard rejects overlapping create and rotate calls for the same store.

- `await store.create()` returns `{ created, version }`. An unchanged automatic copy is skipped only after a matching latest copy at or before the current system time passes archive integrity checks. This avoids repeatedly capturing the same malformed input. Manual and recovery requests always create a new version. Pass `{ kind: 'manual' }` or `{ kind: 'recovery', reason: 'pre-import' }`.
- `await store.list()` returns readable manifests newest first. It checks file sizes and metadata, without decompressing every file. Damaged metadata, missing files and interrupted staging directories are left on disk for review.
- `await store.verify(id)` decompresses a version, checks its SHA-256 digest, byte length and contact count, and returns the manifest on success. It also parses each ADIF record for comparison. `await store.verifyArchive(id)` checks archive integrity and basic record boundaries for raw export without requiring every field to parse.
- `await store.preview(policy)` returns the planned keep and remove lists plus retained automatic gzip bytes. `await store.rotate(policy)` recalculates the plan and verifies the required retained automatic copies before removing any files. Cleanup is explicit and independent of snapshot creation.

Each version directory contains `logbook.adi.gz` and `version.json`. The gzip expands to the exact original file, including custom fields and line endings. The manifest records the format version, source path, app version, creation time in Unix milliseconds, reason, sizes, contact count and checksum. Both files contain private station information. Compression does not encrypt them.

Ordinary backup creation requires nonempty ADIF with complete EOR-delimited contacts and a recognizable call in each record. An interrupted append, a changed source during capture or a failed verification prevents publication. Retry after the writer finishes. The caller should report failures without blocking normal logging. Capture checks byte preservation and basic record structure. Even a successful comparison cannot establish whether earlier edits were correct.

## Rotation policy

The defaults in `lib/logbook-retention.js` apply separately to each logbook.

| Option | Default | Meaning |
| --- | --- | --- |
| days | 7 | Expire automatic and recovery versions at this age in elapsed 24-hour days |
| intervalMinutes | 60 | Keep the newest automatic copy per fixed UTC interval |
| thin | true | After 24 hours keep one automatic copy per UTC calendar day |
| maxBytes | 500000000 | Soft limit on retained automatic gzip bytes, newest first |

If the system clock moves backward, the next timer check resets backup deadlines. A future-dated automatic copy cannot displace a current one. Cleanup pauses if the newest automatic timestamp is in the future or belongs to different versions with conflicting contents. Check the clock and let the next backup run. A fresh snapshot can resolve a tie once time advances. Startup and daily cleanup also verify that the retained copy still matches the active log before removing history.

Partial UTC days can add a version. Manual backups never expire. Recovery points are exempt from thinning and the storage budget. The last automatic copy survives even when over age or budget. Before deleting anything, cleanup verifies the newest retained automatic copy and each copy that displaces another in the same interval or day. When the storage limit causes a removal, cleanup checks all retained automatic copies that count toward the limit. This can take longer for large histories. If any required copy fails verification or no automatic copy is available, deletion stops. Existing repair files and live logs are outside this store.

Run `node scripts/run-tests.js logbook-backup logbook-retention logbook-compare logbook-review logbook-recovery logbook-receipts logbook-upload-holds cloud-log-sync lotw-flags cloud-pull-refresh` for the isolated tests.
