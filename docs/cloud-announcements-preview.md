# Cloud announcements and their preview (POTACAT_ANNOUNCEMENTS_URL)

Date: 2026-12-15. Applies from the release after v1.14.9.

Every desktop, signed in to POTACAT Cloud or not, reads
`GET https://api.potacat.com/v1/announcements` 30 seconds after launch and then every hour. Each
announcement is shown once per profile, in the same dialog as the events feed's `announce` block
(docs/events-feed-preview.md), with the same "Not now" and main button. Code:
lib/cloud-announcements.js.

## The contract

Request: a plain GET with `User-Agent: POTACAT/<version>`, `If-None-Match` with the last ETag
(kept in memory only, so the first poll after a launch is a full read), and, only when the
desktop is signed in to Cloud and the URL is exactly the built-in one,
`Authorization: Bearer <the Cloud access token sync uses>`. A signed-out desktop sends no
Authorization header. A preview URL or file is never sent the token.

A 200 answer:

```json
{ "announcements": [ { "id": "cloud-12", "from": "...", "until": "...", "title": "...",
  "body": "...", "link": { "label": "...", "url": "https://..." }, "cta": null,
  "audience": "desktop", "eventId": null, "test": false } ] }
```

- Each item is checked by the feed's validator (lib/event-announce.js): the same field limits,
  https-only links, plain text. An item that does not validate is dropped.
- `audience: "phone"` is skipped; `"desktop"` and `"both"` are shown.
- Shown only between `from` and `until`. One dialog at a time: the next one waits until the
  first is answered (it follows within 5 minutes).
- The seen-once key is `cloud:<id>` in `announceSeen` in settings.json. A feed id cannot contain
  a colon, so the two never collide.
- `cta` null: the button says "OK", or "Track this event" when `eventId` names an event this
  desktop has; that button then tracks the event, as on a feed announcement.
- `test: true` adds a small "Test" label above the title. A test item keeps its id when it goes
  live, so it is not shown twice.
- Unknown fields are ignored.

A 304 changes nothing. Anything else (another status, bad JSON, no answer within 10 seconds,
offline) is ignored, with one log line per run of failures, and tried again the next hour.

Not polled while this desktop is driving another shack (ECHOCAT remote-client mode). Not relayed
to ECHOCAT: the phone reads Cloud itself.

## The setting

Settings > Logging > Events & Awards: "Show announcements from POTACAT", on by default. Off
stops the poll and the dialog. Only this desktop can change it; a phone's settings save cannot.

## Preview

`POTACAT_ANNOUNCEMENTS_URL` replaces the URL. It accepts an `https://` URL, a `file://` URL or a
plain file path (absolute, or relative to the folder POTACAT was started from); anything else is
refused and Cloud is used, with a log line saying so. With a preview in use the log says
`[announce] PREVIEW announcements in use (POTACAT_ANNOUNCEMENTS_URL): <source>` at the first poll.

From the desktop checkout, in PowerShell:

```powershell
$env:POTACAT_ANNOUNCEMENTS_URL = "$PWD\docs\samples\cloud-announcements-preview.json"
npm start -- --user-data-dir="$env:TEMP\potacat-announce-preview"
Remove-Item Env:POTACAT_ANNOUNCEMENTS_URL
```

In Git Bash, macOS or Linux:

```sh
POTACAT_ANNOUNCEMENTS_URL="$PWD/docs/samples/cloud-announcements-preview.json" npm start -- --user-data-dir=/tmp/potacat-announce-preview
```

Wait about 35 seconds after the main window opens. The sample (docs/samples/cloud-announcements-preview.json)
holds a test item (with the "Test" label), a second desktop item that follows after the first is
answered, and a phone-only item that never shows. Its window runs to 2027-01-31; change `from`
and `until` in a copy to preview another day. To see them again, delete the preview profile, or
remove the `cloud:` ids from `announceSeen` in that profile's settings.json.
