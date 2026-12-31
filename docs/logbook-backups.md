# Local logbook backups

POTACAT backs up local ADIF logbooks automatically on desktop and in headless mode. No Cloud account is required. By default, versions live under `backups/logbooks` in the application data directory. This protects against accidental changes. A failure of the drive containing both the log and the backups can still destroy both. Choosing an external drive gives you a separate copy.

## Settings → Logging → Backup & Recovery

Open the dialog for the active ADIF logbook. If you have just changed the ADIF path, save the main Settings dialog first. Each logbook has its own preferences on this computer. The desktop and headless application read the same preferences.

- **Back Up Now** creates a manual copy even if nothing has changed. Manual copies stay until you select **Delete** and confirm.
- **Backup settings and folder** lets you check for changes every 15 or 30 minutes, hourly, every six hours or daily. Enter a retention period in days and an automatic storage limit in decimal MB. Daily thinning is optional. **Save backup settings** applies these changes immediately, independently of the main Settings dialog.
- Turning off **Automatic backups and cleanup** pauses scheduled, startup and shutdown snapshots and automatic pruning. Manual backups and pre-change recovery copies still work. Use **Review cleanup** to remove eligible versions while paused.
- **Change folder** creates a POTACAT Backups folder inside the selected directory. Each logbook uses its own subfolder. **Open folder** opens that subfolder. Changes apply immediately after confirmation. Old versions stay at their previous location, outside the current cleanup policy. Select the original parent or **Use default folder** to see them again.
- **Backup history** shows the newest copy first, its contact count, POTACAT version and compressed size. The storage total covers readable gzip versions in the current folder. It excludes metadata, pending files and unreadable versions.
- **Verify** checks a saved copy again. **Export ADIF** verifies and decompresses it to a new file. Choose an unused filename. This does not replace the active log, import records or change Cloud sync. In-app restoration remains a separate phase.
- **Review cleanup** previews eligible automatic and recovery copies and their size. Saving a policy that would remove copies also prompts for confirmation. Cancel keeps the existing policy. A changed candidate set or an unverifiable automatic survivor stops deletion.

## Automatic operation

- At startup, after the active settings load, check the selected ADIF log or the default `potacat_qso_log.adi`. Check again at the configured interval, hourly by default. Empty or missing files and SQLite inputs are skipped.
- Changing the log path requests a final snapshot of the previous file and a baseline of the new one. Other operators' logbooks written through Log as are included in scheduled and shutdown checks for that session.
- Check for expired copies on startup and every 24 hours for the logbooks being monitored. Only managed versions are eligible. Unselected logbooks retain their history until monitored again.
- On normal quit, restart, SIGINT or SIGTERM, allow up to three seconds for queued work and a final snapshot after transmit release. A forced termination or a timeout can leave recent changes without a new automatic version. Startup checks again.
- Failures go to the CAT and session logs. On desktop, an operator who enables popup notifications also gets a silent warning at most once an hour. A failed periodic backup never blocks ordinary contact logging.

## Before a bulk change

Imports, bulk deletions, log repairs and Cloud batches that replace or delete existing contacts request recovery copies. Append-only Cloud pulls and ordinary contact saves skip this step. Existing repair-specific .bak files stay in place.

The ADIF writer reads, modifies and writes synchronously. To keep that transaction intact, the manager takes a synchronous filesystem copy before the write, requesting copy-on-write cloning where supported. A slow drive may delay the operation. If this copy fails, the protected operation stops before rewriting the log or journaling the change. A failed Cloud merge can retry with the same cursor.

The manager queues gzip compression and verification separately from the writer. A complete staged `recovery-*.adi` stays in the private logbook directory until its verified version is published. If compression fails or the process stops, the next startup or daily check for that logbook retries it. These uncompressed files can take additional space. Incomplete temporary files and damaged manifests are left for review.

## Library

`logbookBackups(root, logPath)` in `lib/logbook-backup.js` returns a store for one absolute source path. Supply a private, application-owned root outside the live log directory. Moving a log or addressing it via a different path starts a separate history. Only one process should manage a root. The in-process guard rejects overlapping create and rotate calls for the same store.

- `await store.create()` returns `{ created, version }`. An unchanged automatic copy is skipped only after the last automatic copy passes verification. Manual and recovery requests always create a new version. Pass `{ kind: 'manual' }` or `{ kind: 'recovery', reason: 'pre-import' }`.
- `await store.list()` returns readable manifests newest first. It checks file sizes and metadata, without decompressing every file. Damaged metadata, missing files and interrupted staging directories are left on disk for review.
- `await store.verify(id)` decompresses a version, checks its SHA-256 digest, byte length and contact count, and returns the manifest on success. A readable manifest alone does not establish integrity.
- `await store.preview(policy)` returns the planned keep and remove lists plus retained automatic gzip bytes. `await store.rotate(policy)` recalculates the plan and verifies the newest retained automatic copy before removing any files. Cleanup is explicit and independent of snapshot creation.

Each version directory contains `logbook.adi.gz` and `version.json`. The gzip expands to the exact original file, including custom fields and line endings. The manifest records the format version, source path, app version, creation time in Unix milliseconds, reason, sizes, contact count and checksum. Both files contain private station information. Compression does not encrypt them.

Creation requires nonempty ADIF with complete EOR-delimited contacts and a recognizable call in each record. An interrupted append, a changed source during capture or a failed verification prevents publication. Retry after the writer finishes. The caller should report failures without blocking normal logging. Verification checks byte preservation and basic record structure. It cannot establish whether earlier edits were correct.

## Rotation policy

The defaults in `lib/logbook-retention.js` apply separately to each logbook.

| Option | Default | Meaning |
| --- | --- | --- |
| days | 7 | Expire automatic and recovery versions at this age in elapsed 24-hour days |
| intervalMinutes | 60 | Keep the newest automatic copy per fixed UTC interval |
| thin | true | After 24 hours keep one automatic copy per UTC calendar day |
| maxBytes | 500000000 | Soft limit on retained automatic gzip bytes, newest first |

Partial UTC days can add a version. Manual backups never expire. Recovery points are exempt from thinning and the storage budget. The last automatic copy survives even when over age or budget. If the newest retained automatic copy fails verification, or none is available, deletion stops. Existing repair files and live logs are outside this store.

Run `node scripts/run-tests.js logbook-backup logbook-retention cloud-pull-refresh` for the isolated tests.
