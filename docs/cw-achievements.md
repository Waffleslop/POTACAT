# CW achievements desktop pilot

Launch this checkout with Node 22 and `POTACAT_CW_ACHIEVEMENTS=1 npm start` (macOS/Linux).
In PowerShell, use `$env:POTACAT_CW_ACHIEVEMENTS='1'; npm start`. If the shell sets
`ELECTRON_RUN_AS_NODE`, unset it first. Start normally without the pilot flag to disable
tracking. No existing log records are modified.

Open Settings → Summary → Operator → Achievements. Explore explains both goals;
pinning is optional. History shows the qualifying contacts and private notes.
Silent notices are off by default. Hide achievements removes the views and notices;
use Show achievements on the operator card to bring them back.

- Breaking the Code: your earliest eligible CW contact.
- The Telegraphist: the earliest contact with the 25th distinct full callsign.
  Case and surrounding spaces are ignored. Portable suffixes stay separate.
- The active ADIF log supplies the UTC date and time, worked call, mode and operator.
  OPERATOR takes precedence over STATION_CALLSIGN. Unmarked contacts are eligible
  only in a single operator's own profile directory. An incomplete, test-marked
  or listening record cannot earn credit. No confirmation or power is required.
- The app rebuilds progress on startup, on opening Achievements and after log edits,
  imports and Cloud merges. A correction can revise an award; restoring it will
  not repeat the notice. The local profile's `cw-achievements.json` holds the
  history, evidence, notes and preferences. Only the underlying log can sync.

For a pilot check, use a separate test profile with a disposable log. Log one CW
contact, reach 24 distinct stations, repeat one on another band, then work a new
station. Edit that last station into a duplicate and restore it. Confirm 24 → 25 →
24 → 25, one notice per award when enabled, no focus change during logging and
the same results after an offline restart. Run `node test/cw-achievements-test.js`
and `node test/cw-achievements-layout-test.js` for automated coverage.
