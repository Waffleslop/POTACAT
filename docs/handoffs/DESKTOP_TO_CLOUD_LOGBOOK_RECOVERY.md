# Logbook recovery and POTACAT Cloud

**For Casey and the Cloud maintainer** — design review requested before Cloud-connected recovery.

The desktop recovers missing contacts, fills selected blank descriptive fields and can explicitly replace one populated NAME, QTH, COMMENT or NOTES value from a verified local ADIF snapshot. Field recovery preserves the UUID and increments the local version once. All three operations require an idle local desktop, block connected recovery, make no Cloud requests and queue no creates or updates. The desktop excludes recovered IDs and aliases from automatic startup and sign-in catch-up for that log path. Manual uploads, later edits, existing queues, incoming sync and copies on other devices remain outside this protection.

## Why a server decision is needed

The desktop sign-in and startup reconciliation in `lib/cloud-ipc.js` asks `/v1/sync/missing` about each UUID and its merged aliases. A deletion tombstone counts as held. The response cannot tell the desktop whether a held contact is live or deleted. Moving the ADIF file to a new path or device leaves local upload holds behind. Signing out does not guarantee lasting isolation.

A user may intentionally delete a contact on one shack and later find it in an older backup on another. Recovery must preserve the original UUID and respect that deletion until the operator explicitly resolves it. Minting a replacement UUID would bypass the existing duplicate and deletion protections.

## Decisions needed

1. Can Cloud return account- and profile-scoped status for a batch of contact IDs and aliases, distinguishing absent, live, deleted, merged and inaccessible records? Which revision should the desktop retain for a conflict check?
2. What explicit permission and confirmation should allow an operator to reverse a deletion? How should a later edit or deletion on another device invalidate an earlier preview?
3. How should retries after connection loss avoid duplicate creates or resurrecting a stale version? What result should a second shack receive on its next pull?
4. Which cases must remain export-only? Include shared ADIF files, different operator profiles on one account and contacts with overlapping merge history.

Before enabling any connected recovery, test two shacks through deletion, offline local recovery, sign-in catch-up, a conflicting remote edit, an interrupted retry and a subsequent pull. Confirm the intended record exists at most once, deletion decisions survive retries and another operator's contacts stay private.
