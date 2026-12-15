# Preview an events feed (POTACAT_EVENTS_URL)

Date: 2026-12-15. Applies from the release after v1.14.9.

POTACAT reads its events (contests, awards, special events, announcements) from
https://potacat.com/events/active.json at launch and every 4 hours. Every install sees a
change to that file. To try a feed before it is published, point POTACAT at another copy with
the `POTACAT_EVENTS_URL` environment variable and run it in a profile of its own.

## What the variable accepts

- an `https://` URL;
- a `file://` URL;
- a plain file path, absolute or relative to the folder POTACAT was started from.

Anything else (`http://`, another scheme) is refused: POTACAT uses the real feed and says so in
the log. With a preview feed in use, the log (Help > Log, or session.log) says
`[events] PREVIEW feed in use (POTACAT_EVENTS_URL): <source>` at launch and
`[events] PREVIEW feed loaded: <n> event(s)` after each read.

A preview feed never reads or writes the events cache (`events-cache.json`), so a profile goes
back to the real feed as soon as the variable is gone. Everything else it changes (an
announcement marked seen, an event tracked, a meter hidden, a celebration played) is saved in
the profile it runs in, which is why the preview gets a profile of its own.

## Run a preview next to your own POTACAT

From the desktop checkout, in PowerShell:

```powershell
$env:POTACAT_EVENTS_URL = "$PWD\docs\samples\solstice-2026-preview.json"
npm start -- --user-data-dir="$env:TEMP\potacat-preview"
Remove-Item Env:POTACAT_EVENTS_URL
```

In Git Bash, macOS or Linux:

```sh
POTACAT_EVENTS_URL="$PWD/docs/samples/solstice-2026-preview.json" npm start -- --user-data-dir=/tmp/potacat-preview
```

`--user-data-dir` gives the second POTACAT its own settings, log and cache, so your everyday
profile, its log and its events are not touched. The first launch of a new profile shows the
welcome steps; close them and the announcement follows a few seconds later.

To see the announcement again, delete the preview profile folder, or remove its id from
`announceSeen` in that profile's settings.json.

## The sample files

- `docs/samples/solstice-2026-active.json`: the Solstice event as it would be published, with
  the real dates (2026-12-21 0000Z to 2359Z) and the announcement from 2026-12-16. The words
  are placeholders to edit.
- `docs/samples/solstice-2026-preview.json`: the same event under its own ids
  (`solstice-2026-preview`), live from 2026-12-15 to 2026-12-20 so the announcement and the
  meter show now. Never publish it.

To preview on another day, change the `schedule` start and end and the announcement's `from`
in a copy of the preview file so that today falls inside them. Check a feed file with:

```sh
node scripts/validate-events.js docs/samples/solstice-2026-active.json
```

## The announce block

On an event, or at the top level of the feed (one object or a list):

| Field | | |
|---|---|---|
| `id` | required | letters, digits, `.`, `_`, `-`; shown once per install per id |
| `from` | required | ISO instant; not shown before it |
| `until` | optional on an event, required at the top level | ISO instant; on an event it defaults to the event's last schedule end |
| `title` | required | plain text, up to 120 characters |
| `body` | optional | plain text, `\n` for a new line, up to 2000 characters |
| `link` | optional | `{ "label", "url" }`, https only |
| `cta` | optional | the main button's word, up to 40 characters; default "Track this event" on an event, "OK" at the top level |

The dialog's other button is "Not now". Both buttons, and Esc, mark the announcement seen. The
main button on an event's announcement also tracks that event. Every word is shown as plain
text; markup in the feed is shown as typed, never run.

## A counter with a target (the wolf meter)

A counter event may also carry these fields (lib/event-meter.js):

| Field | |
|---|---|
| `tracking.target` | the goal, an integer, e.g. 10 |
| `tracking.unique` | `"station-band-mode-day"`: one contact per station, band, mode and UTC day (an n-fer and a dupe count once); absent = every logged record counts |
| `autoJoin` | `true`: counts for everyone, no opt-in; absent = only for operators who track it |
| `meter` | words: `label`, `progress`, `done`, `celebration`, `badgeLine`; `{count}` `{target}` `{left}` `{badge}` `{name}` are filled in |
| `profileBadge` | `{ "name": "..." }`, the potacat.com badge's name (words only; Cloud awards it) |

While the event is live, a slim strip under the event banner shows the label, the wolf being
pushed back from the sun, and the progress words. "Not now" hides it for that event; the event's
board has "Show the meter again". The JTCAT window's status strip shows the progress words on one
line. At the target the celebration plays once per event per install, following Settings > Sounds.
In the preview profile, log a few contacts (any band and mode) to watch it move; ten different
stations reach the target.
