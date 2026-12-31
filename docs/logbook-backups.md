# Local logbook backups, Phase 1

This is a library only. No timers, startup hooks, settings, Cloud reconciliation or restore operations are connected yet.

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

Run `node scripts/run-tests.js logbook-backup logbook-retention` for the isolated tests.
