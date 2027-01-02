# JTCAT — FT8 / FT4 / FT2 / JTTY / PSK31 in POTACAT

Read before touching lib/ft8-engine.js, lib/jtcat-*.js, lib/jtty*, lib/psk-engine.js,
lib/ft8_native, renderer/jtcat-popout.* or the ECHOCAT jtcat-* messages.

## Shape
- One engine contract (Ft8Engine): `startSlice({mode})`, decode events, `requestTx()`, `tx-start`.
  PSK31 (lib/psk-engine.js) and JTTY (lib/jtty-engine.js) are contract siblings hosted by
  jtcat-manager. `Ft8Engine.setMode` coerces unknown modes to FT8, so a family switch (FT, PSK, JTTY)
  REBUILDS the slice in both jtcat-set-mode handlers. `familyOf` decides the family.
- The FT8/FT4 decoder is native (lib/ft8_native) with a WASM fallback (`POTACAT_NO_NATIVE_FT8=1`).
  The JTTY receiver runs in a worker (lib/jtty/decoder-worker.js).
- Every decode carries `slot`, stamped per decode job at post time, never from the current slot at
  arrival. Consumers fall back to `ft8Engine._lastRxSlot`, never to a literal parity.
- Whole-dB SNR everywhere: `wholeDb()` in lib/ft8-worker.js plus the row formatters.
- QSO flow is lib/jtcat-state-machine.js (pure). Logging is `jtcatAutoLog` then `logContact`; the
  phone's jtcat-log-qso uses the same path. TIME_ON/OFF from lib/jtcat-qso-clock.js.
- The Stations view (#557) is lib/jtcat-stations.js (one entry per call, folded from the decodes) drawn by
  DecodeRow.stationRowInner. A row double-click is onDecodeRowClick on that station's latest decode. A
  state shows only when QRZ knows it, never from a grid. Band, mode, Clear and Stop empty it.
  Part 2: the Need marks (D new country, state code, G new grid, C new call) are JtcatStations.marksOf:
  countries and states from the worked roster under the map overlay's scope (workedOverlayScope, F8),
  so list and map agree; grid and call are the decode's newGrid / newCall. Worked / confirmed colour the
  Country and State cells (--accent-blue / --accent-green). Wanted keeps stations with a needed mark.
  The Park column is d.spotRef (main's jtcatSpotRefEnrichDecode: the spot list Hunt reads, same call,
  same band) or a reference written in a CQ ("CQ POTA US-1234").
- A decode's grid and G (newGrid) come from lib/heard-grids.js `enrichDecodeGrid`: the grid in the
  message, or, for a reply, report, RR73 or 73, the grid that station sent in the last 30 minutes
  (`gridFromMemory` = minutes ago; the badge title says so). A newly decoded grid replaces it at once.
  A CQ with no grid never borrows one. The log fill uses the same 30-minute memory (Casey 2026-11-30).
- The pop-out to shack bridge is lib/remote-bridge.js (a row per channel; the test fails otherwise).

## Operating rules that are settings (names only; semantics in each module's header)
Per profile: jtcatMaxQsoAttempts, jtcatCallingTimeMin, jtcatSessionLimitOn/Min, jtcatReworkDays, jtcatHuntSpotted, jtcatNferParks, jtcatLogPrompt,
jtcatRelogCooldownMin, jtcatRunPauseAfter, jtcatModeHop*, jtcatFdMode/jtcatFdExch, jtcatHoundMode,
jtcatSkipTx1, jtcatApDecode, jtcatLateStartTx, jtcatResendRr73, jttyMacroStyle, jttyMacros, pskMacros.
Machine-wide (GLOBAL_KEY): ultracat, jtcatRxGain, jtcatTxGain (desktop-authoritative, one writer
`applyJtcatTxGain`), jtcatWaterfallSpeed, jtcatWaterfallFloor, jtcatShowBandScope, jtcatShowWaterfall, jtcatStationsExpiryMin,
jtcatChimeCall, jtcatChimeStop.
Rule: a setting that is operating policy is per profile; a setting about this machine or its display is GLOBAL.

### Split "Fake It" (jtcatFakeIt, per profile)
- lib/jtcat-fake-it.js: for each FT8/FT4/FT2 transmission the tone goes out at 1500-1999 Hz and the dial
  moves by the difference (WSJT-X's rule), then comes back after the key-up. Glue: main.js fakeItSyncEngine,
  fakeItShiftForTx, fakeItRestoreDial, fakeItIsEcho.
- Default (Casey 2026-11-23, after N4RLW's IC-7300/IC-7100 report): ON for a new install. A settings file
  that existed before 2026-11-23 and never had the key is written `jtcatFakeIt: false` once at startup
  (seedSetting), so nobody's existing setup changes. A saved true or false is never touched. A new operator
  profile on an existing station has no key and reads off. A missing key always reads off.
- Where it shifts (engineCanShift): a CAT radio on this PC (serial CI-V, Kenwood, Yaesu, Hamlib, flrig,
  DXLab Commander, Flex, RS-BA1, SCU-LAN10), one band, radio not in split, not driving a remote shack.
  Anywhere else (no radio picked, CAT None, a no-CAT radio, TCI, the radio in split, multi-band, a remote
  laptop) the tone goes out at the plain audio offset, exactly as with Fake It off. A CAT link that is down
  at the moment of transmit still skips that one transmission (the audio was rendered for the shifted dial).

### RR73 again on a repeat (jtcatResendRr73, per profile, off by default; #1243)
- Options > Contacts: "Send RR73 again when the other station repeats its report". It transmits by itself, so it
  is off unless the operator turns it on; a missing key reads off. ECHOCAT can set it with jtcat-set-pref.
- lib/jtcat-rr73-resend.js (pure). The state machine records the message we closed on (q._closeOn: their R-report
  or report when we answered RR73, their RR73/RRR when we answered 73; a plain 73 never counts). If the same station
  sends that exact message again, our RR73/73 goes out again: in the courtesy leg itself (resendInLeg) when the repeat
  lands in the cycle the leg would close, else from main's watch (jtcatRr73Watch*), armed when the done QSO is
  cleared and kept for 4 decode cycles (their next 2 transmissions). At most 2 resends per QSO. Same QSO object, so
  q._logged stops a second log; the re-log guard is the backstop. Same slot the RR73 went out in.
- Never for Field Day, hound mode, Skip's 73, or a courtesy message that never went out.
- Ends on: TX off, Halt, cancel, a reply to any station, a new QSO on either surface, a band or mode change, auto-
  sequence off, the setting off, stopping JTCAT. A new station calling us wins over a resend when something would
  answer it (Answer stations that call me with Hunt on, or Run serving its callers, including callers waiting from
  the QSO). A repeat heard in the same cycle as a CQ Hunt would answer goes first; once Hunt has started a new QSO
  the watch ends. Run's fresh CQ is interrupted by a resend; an operator's own CQ ends the watch.

### TX off holds everything until the operator turns TX on (#2220; lib/jtcat-tx-hold.js)
- After TX off on any surface (the JTCAT window, the main window, ECHOCAT Web) nothing in JTCAT transmits by itself: Run
  (its CQ, its answers, going on after a contact or a pause), Hunt and its fallback Run, an armed spot target, the RR73
  resend, a contact's next message, the WSPR beacon, JS8 heartbeats, heartbeat replies, mail and waiting messages.
  What is switched on stays on and waits. Session only: never saved, off at each start of POTACAT.
- One gate: `guard(engine)`, set on every engine in JtcatManager.startSlice, refuses `_txEnabled = true` while the hold is
  on. The WSPR beacon does not use `_txEnabled`, so wsprBeaconTransmit asks `holdsBack` itself. A new automatic path
  also asks first (`txHeld`, `waits`, `holdsBack`), or it composes a message that goes out later.
- Lifted only by the operator: TX on, or a press that asks to transmit now: Run, CQ, a reply, Hunt (a mode other than the
  one already on), Call now, Send 73, PSK31 / JTTY / JS8 Send, HB, auto-heartbeat or heartbeat reply switched on, Beacon
  TX switched on. A new one calls `jtcatTxHold.operatorStarts(...)` BEFORE its first await, or TX off pressed meanwhile
  is undone. Not lifted by arming a spot target, a mode or band change, a new engine, a reconnect, or a device that sends
  the same Hunt again. fireSpotTarget from the watcher marks its reply `auto`: that reply is not the operator's.
- Nothing old goes out when it is lifted. A contact goes on only if that station called us, or TX went off, within the
  callers' window (60 s FT8); otherwise it is left, not logged, and the operator is told. Run then answers somebody
  calling now or calls a fresh CQ; the operator's own CQ is built again. Run's listening CQ is dropped at the next decode
  cycle after TX off, so it takes no caller meanwhile; who calls is still remembered for the window.
- A message already on the air goes out to its end, as before. Halt is not TX off: it ends Run and Hunt and sets no hold.
- Run that was on while the operator, with TX off, called a station or sent a CQ is owed its CQ: it goes on when that
  contact is over (createRunOwed). A CQ being built (freshCq, runWanted) is dropped if a station is picked, the contact
  cancelled or TX turned off meanwhile. A Cancel, or a Skip that gives up, ends what Run was owed (`cancelled`).
- Call now on an armed spot with TX off replaces a contact or a Run that only waits.
- A Guest Pass: the owner's choice is kept when it starts and comes back when it ends (lend, giveBack), so the guest's
  own TX on or off lasts as long as the pass. With TX off, the owner's Run, Hunt and contact are put down at the start;
  they are not restarted after. An armed spot is cleared at both ends.
- The TX switch is beside HALT in the JTCAT window's controls bar (FT8, FT4, MSK144). PSK31, JTTY and WSPR have their
  own bar and none there: PSK31 and JTTY send only what is typed, and WSPR has Beacon TX.
- Shown: the TX button (lib/jtcat-tx-state.js) is on when an engine's TX is on, or when something will turn it on by
  itself: Run, Hunt, an armed spot, the JS8 heartbeat, the WSPR beacon, a watched RR73. It is never guessed from a QSO,
  except while the window drives an older shack that does not say. While held: "TX is off" in the Hunt line (also on
  devices, each cycle), "Run: TX off" on the Run button, and one notice for each thing held.
- On the wire: `jtcat-ultracat-state` carries `txOff` (held) and `txOn` (what the TX button shows), sent when either
  changes, when a device connects, and replayed. jtcatTxStatePush sends it with `devices`, which never pushes again, and
  txNews counts as told once asked: a push cannot cause itself, with ECHOCAT off too. ECHOCAT Web's TX button shows and toggles `txOn`. An armed spot that waits is said in
  the `notice` of `jtcat-spot-target`, JS8 in `js8-send-result`.

### Chimes (jtcatChimeCall, jtcatChimeStop; machine-wide; Casey 2026-11-24)
- Options > Sounds: "Chime when a station calls me" and "Chime when transmitting stops by itself". Each is a
  select of sounds with Off first and a Test button. Both are off by default; a missing key reads off.
- lib/jtcat-chimes.js decides (pure); main.js is glue (jtcatChimeCallers once per decode event in both decode
  paths, before the QSO machines; jtcatChimeTxStopped at the automatic stops); the main window plays through
  lib/chime-sounds.js, the engine "QSO logged chime" uses. Sound only: no chime path stops, starts or changes TX.
- A station calls me: a decode addressed to my call (JtcatParser.isAddressedTo, the red My Activity row) whose
  transmitter (r.call) is not me and not the station of a QSO in progress. An answer to my CQ counts. At most one
  chime per decode period; a caller who keeps calling does not chime again until 10 minutes pass without a call
  from them; the station of a QSO in progress is remembered the same way, so their last 73 is not a new caller.
- Transmitting stops by itself: the Tx watchdog (jtcatCallingTimeMin), the 30-minute attended limit ending Hunt
  or Run, the session limit running out (jtcatSessionLimitMin, reason time-limit), and Run pausing on a worked-out band (JtcatChimes.AUTO_STOP_REASONS). An operator stop (Halt, a Hunt,
  Run or mode change, the phone) is silent: jtcatHaltTxNow, stopFullAutoCq and setJtcatHuntMode carry no chime.
  Not included: the SWR guard, the per-QSO try cap, a tune link, APRS or SSTV taking the audio.
- Where it sounds: the main window's default-output AudioContext, never given a sink, so never the transmit
  audio device (jtcatTxAudioCtx is separate). A station whose radio codec is the Windows default output hears
  every PC sound on that codec, so no chime starts while JTCAT is transmitting and the stop chime waits 800 ms
  for the key-up. Each chime has its own list of sounds; no sound is in two lists.
- Not built: the ECHOCAT app and ECHOCAT Web do not chime (handoff 2026-11-24), and a laptop driving a remote
  shack does not either (its decodes arrive over the bridge, not through this PC's decode path).

### Run answers the stations waiting on it (W5XY 2026-11-25)
- lib/jtcat-run-callers.js remembers every station calling us ("MYCALL THEIRCALL" + grid, report, R+report or
  nothing) for 4 periods (60 s FT8, 30 s FT4) while Run is on. A decode recovered only with AP is never remembered.
  A station heard calling CQ, working someone else or signing off is dropped. main.js jtcatRunCallersTick feeds it
  in both decode paths before the done blocks.
- When a QSO ends or is given up (rearmCq), Run answers the best waiting caller with a report (the CQ-side state
  machine, handed that caller's message) and calls CQ only when nobody is waiting. Only a caller heard twice in the
  window, or in the last T/R cycle, is answered, so a one-off false decode is not called a minute later. While the
  CQ is listening the queue picks the best caller; with nobody to pick the state machine answers as before.
  Ranking is "Who goes first"; the TX slot lock and the worked-before policy apply; Hunt's signal floor does not
  (Run never applied it). The station just worked is never answered again. A station Run gave up on may be answered
  once more while it keeps calling. An R+report caller gets a fresh report. TIME_ON starts when Run answers.
- A check that ends Run (a session deadline) goes at the top of rearmCq, above the answer: past it, Run neither
  answers a waiting caller nor calls CQ.
- Part of "Answer stations that call me" (jtcatAnswerCallers, default on); off, Run behaves as before. Not in Field
  Day, Hound mode or with auto-sequence off. After TX off by the operator Run
  answers nobody and calls no CQ until TX is on ("TX off holds everything"). CAT log: "[JTCAT] Run: answering N8PFK (-12 dB), who called during the
  last QSO"; a skipped caller is named once per Run.

### MSK144 auto-sequence (#685 phase 3; spec docs/specs/MSK144_JTCAT_SPEC_2026-12-09.md in the workspace)
- A profile in lib/jtcat-state-machine.js (advanceMsk144Qso), switched on by `q.msk144`, which main sets from
  `msk144Profile({ mode, band, sh, txUntil73 })` (null for every other mode). FT8/FT4/FT2 never reach it.
- One decode batch per receive cycle holds every ping (late ones included). Any single decode advances; when a batch
  holds several legs from the partner, the furthest wins.
- WSJT-X model QSO: `CQ K1ABC FN42` / `K1ABC W9XYZ EN37` / `W9XYZ K1ABC +02` / `K1ABC W9XYZ R+03` /
  `W9XYZ K1ABC RRR` / `K1ABC W9XYZ 73`. The roger is RRR, never RR73. Received: the NA VHF contest `R FN42` in place of
  the R-report (answered with RRR), and RR73 or 73 in place of RRR. Reports are dB strings; the decode SNR we report is
  clamped to -8..+24.
- Our RRR repeats each TX cycle until their 73 (or RRR/RR73) is heard, at most the try cap; then one courtesy 73.
  Phases keep the FT8 names: CQ side 'cq-rr73', reply side '73' for both the RRR and the 73 (q._mskLeg says which).
- Try cap: 20 transmissions per phase (`tryCaps(q, ...)`, MSK144_MAX_TRIES), counted per transmission as FT8
  (`shouldCountRetry`). The RRR leg counts its own transmissions against the same cap. The Tx watchdog
  (jtcatCallingTimeMin, 6 min) is unchanged.
- Sh messages: an option, off by default, offered only on 2 m and up (lib/msk144-dials.js shOffered). On, the R-report,
  RRR and 73 we send go out as `<HISCALL MYCALL> R+03`, `<HISCALL MYCALL> RRR`, `<HISCALL MYCALL> 73` ("to from"), the
  report snapped to -03 +00 +03 +06 +10 +13 +16. A received Sh decode reads `<MYCALL HISCALL> ...`; brackets are
  stripped, so it is that leg from the partner.
- "Tx until 73 is received": its own option, off by default (it transmits by itself). On, after our 73 the 73 repeats
  each TX cycle until their 73 is heard, at most ten transmissions. TX off ends it at once; nothing transmits with TX off.
- Logging: the rule below, unchanged. Sending RRR or 73 (Sh forms included), or receiving RRR, RR73 or 73, logs once.
  The contest form exchanges grids only and logs the same way.
- Hunt, Run, ULTRACAT and mode hop do not run in MSK144.
- Test: test/jtcat-msk144-qso-test.js.

## When a QSO is logged (#807, Casey 2026-11-20)
A QSO is logged when WE start transmitting a 73-family message (RR73, RRR or 73) to that station,
or when THEIR RR73, RRR or 73 for the QSO is received, whichever comes first, once. Not a setting.
A QSO that breaks before any 73 is not logged. The tx-start dispatch asks `txLogsQso`
(lib/jtcat-state-machine.js) in `jtcatNoteTxSent`; receipt logs in `advanceJtcatQso`. Every path
(window, ECHOCAT, Hunt, Auto CQ, Run, spot target, a click on a decode, Skip) reaches one of
those two points; none logs on its own. "Open the Log QSO window before saving" (jtcatLogPrompt)
opens at that same moment. The operator's Log button (ECHOCAT jtcat-log-qso) is a manual log.
A click on their RR73 while the window or ECHOCAT is busy with another station or a CQ (#1060)
builds a fresh 73 QSO with no reports of its own; `jtcatRecoverExchange` fills them from
lib/jtcat-exchange-history.js (their report from decodes addressed to us, ours from the tx-start
dispatch; same call, band and mode; 15 min), so it logs like any other. A QSO with no reports of
its own logs from there only if a report of OURS went out to them; heard alone is not enough. Every
log through jtcatAutoLog uses that station's exchange up, so the same reports never log it twice,
whatever the re-log cool-down. Otherwise it is not logged, as before, and the window says
"<call> not logged" (check the Logbook first) instead of staying silent.
WSJT-X raises its Log QSO prompt when it sends a message containing 73 (User Guide 2.7.0,
11.2 Button Row, "Log QSO"; 4.5 Reporting, "Prompt me to log QSO").

Departures from WSJT-X (do not "fix"):
1. POTACAT logs when our RR73 / 73 STARTS going out, not after it, so a missed courtesy cycle does
   not lose the log; and it also logs on receiving their RR73 / RRR / 73. (Until #807 it logged
   at "reports exchanged": the CQ side on their R+report, before our RR73 went out.)
2. A hard per-phase TX cap (`jtcatMaxQsoAttempts`, a try = a transmission). WSJT-X has only its Tx
   watchdog. At the cap with reports exchanged both ways and no RR73 from them, the QSO ends
   unlogged and no 73 is sent, the same as every other abort; the window (and ECHOCAT through
   `jtcat-qso-state` `phase: 'error'`, `send73: true`) shows "Not logged: W1ABC never sent RR73.
   Press Send 73 to log it." Send 73 (or Skip) sends the 73, which logs it. In Run the QSO is
   dropped and CQ resumes. (Until #807 the cap logged and sent a 73 by itself.)
   The Tx watchdog exists too: `jtcatCallingTimeMin` (#161, lib/jtcat-calling-time.js), minutes of
   FT8/FT4/FT2 transmitting with no QSO progress and no operator action before TX stops, default 6
   (WSJT-X's figure), 1-30. The ceiling is the 30-minute attended limit on Run and Hunt, which stays.
   A session timer exists too (W5XY 2026-11-25): jtcatSessionLimitOn / jtcatSessionLimitMin (lib/jtcat-session-limit.js),
   "Stop Run and Hunt after N minutes", off by default, 5-240, counted from the start of Run or Hunt whatever happens.
   At the deadline a contact in progress finishes, then Run or Hunt stops; no new CQ or call after it (rearmCq, the fallback
   start, the Hunt picker, and both tx-start dispatches for a Run CQ that repeats between decodes). Enforced in main.
3. Field Day, CQ side: the ARRL FD sequence ends on their RR73 and we send no 73; it still logs at
   our R+exchange. The S&P side follows the rule (logs when our RR73 goes out).

## Hard rules
- JTTY dials: 20 m 14090, 40 m 7090. Never 14080 (that is FT4). JTTY refuses more than 80 chars,
  16 frames or 120 s; it never trims. Frequency reported = lowest tone.
- A courtesy 73/RR73 leg ends when the message has been TRANSMITTED, never after a decode-cycle count.
- A TX try counts per TRANSMISSION (`shouldCountRetry`), never per decode period.
- Hunt answers a plain CQ from a spotted park station; a straddling grid only when every candidate
  state is wanted.
- Hunt "Same as Call" with Call set to a US state answers a station only when its grid puts it in that
  state (decode.state from lib/grid-state.js, as "States I need"; a straddle only when QRZ settles it).
  Never a QRZ-only state, an unsettled straddle or a CQ with no grid (renderer/cq-target.js; 2026-11-26,
  until then a state target matched nobody). The gold highlight follows the same rule.
- A click on a spot calls that station only (#1430, lib/jtcat-spot-target.js openingFor, the rule of lib/same-station.js):
  K1ABC and K1ABC/P are one station, W1AW/2NJ and W1AW/8OH are two, and a bare W1AW is neither.
- Mode hop never changes band.
- A WSPR band hop reaches remote surfaces in `activity-state` (`detail.band`, #1566): the laptop's JTCAT window (when it is
  in WSPR) and ECHOCAT Web mark the band and do nothing else. The web page keeps the operator's own pick apart
  (lib/wspr-hop-band.js), because it tunes to its band list by itself on a reconnect and when the FT8 tab opens.
- An OPERATOR mode change (pop-out, main window, ECHOCAT) stops TX, including Run, Hunt, the WSPR
  beacon and any QSO in progress, and clears the decode history and the calling list on every surface
  and in the server's replay buffer (#517; main.js jtcatOperatorModeChange, lib/jtcat-mode-change.js).
  The Spot Target a spot click just armed survives. An automatic mode hop is not an operator change:
  it calls the engine directly and Run keeps going. Never put the halt in the engine's setMode.
- A potacat://tune link (web pages carry them) stops every automatic transmission BEFORE it tunes:
  Run, Hunt, the WSPR beacon, the Spot Target, a QSO in progress, TX left enabled, Tune
  (main.js tuneLinkStopAutoTx: jtcatHaltTxNow + clearSpotTarget; lib/tune-link-guard.js). Receive
  keeps going. Spot clicks and every other tune are unchanged (test/tune-link-guard-test.js).
  A link never starts the band-change ATU tune ("Auto-tune ATU on band change" keys a carrier):
  bandChangeAtuTune asks tuneLinkAutoAtu, logs the skip to the CAT log, and the link's notice adds
  one clause when it is shown anyway.
- A mode that needs the radio's audio takes it from JTCAT by one tear-down (main.js releaseJtcatFor:
  windows closed, engine stopped whoever started it, the main window's capture released, ECHOCAT told
  running:false). Opening SSTV does it; so does the operator's APRS Start (2026-11-22), which halts
  JTCAT TX first (jtcatHaltTxNow) and says "Stopped FT8 so APRS can listen." (lib/aprs-listen.js
  startPlan). Automatic starts and Guest Pass guests never take it. Nothing restarts FT8 afterwards.
- Wrong-band and out-of-privilege TX guards trust only a LIVE dial reading.
- Every over and every Tune gets a fresh transmit output (#1196, lib/tx-audio-context.js): when it ends,
  the AudioContext is closed and the next one is built and given its sink while idle. An AudioContext
  error, a statechange away from running, or a devicechange rebuilds it while idle; never during an over.
  Only the first over after start-up builds one on the start path (about 360 ms before audio). The
  start path's own setSinkId stays and still owns the refusal. Reusing one context let a stream the
  Linux/PipeWire mixer moved or broke silence every later over (test/jtcat-tx-fresh-output-test.js).
- The automatic CQ tone (quiet-frequency pick, lib/jtcat-quiet-freq.js) is 500-2400 Hz (#1032): the
  signal stays inside 500-2500 Hz, within every common radio's DATA-mode TX filter (sources in the
  module header). Every path (window open, minimised, phone, Run) reads the one tracker, which bounds
  each report. A tone the operator chose (waterfall, TX box, phone) is never bounded; Fake It is unchanged.
- ULTRACAT (hidden, `settings.ultracat`): Run mode and unattended Hunt are the operator's
  responsibility; without it Hunt stops after 30 min idle (test/jtcat-hunt-off-test.js).
- The pop-out captures no audio while driving a remote shack; the shack's engines run, the laptop displays.
- Never copy GridTracker or WSJT-X copy or colours; parity with WSJT-X behaviour is fine and often the goal.
- The window's layout (#857, lib/jtcat-layout.js): Options > The picture > Layout, Automatic (default),
  Full or Compact, saved as jtcatLayout (GLOBAL_KEY, display). Automatic decides by the screen, not the
  window (2026-11-23): Full when the work area of the display the window is on is at least 840 CSS px,
  Compact below that (one edge, no hysteresis). The 840 is measured: Full needs about 790 px of window
  for four Band Activity lines, plus the title bar. So 1366x768 is Compact, 1920x1080 at 100% is Full
  even in the default 700 px window, 1920x1080 at 125% (824 px) is Compact. CSS px = work area / zoom,
  so Ctrl and minus can bring Full back. main.js sends the work area when the window moves to another
  display or a display changes ('jtcat-work-area'); a resize alone never switches. An explicit Full or
  Compact always wins and only that choice is saved. Compact is body.jp-compact: shorter chrome, same text sizes. The layout
  never moves or resizes the window (test/jtcat-auto-compact-test.js).
- The zoom (Ctrl and plus / minus / 0, 50 to 200 %) is remembered in this computer's localStorage (#684,
  lib/jtcat-zoom.js). A window that opens smaller than it was gets less of it, so the page keeps the room it had or
  760 x 480, whichever is less; the saved zoom is kept (test/jtcat-zoom-test.js).

## Tests
lib/ft8-engine-test.js, lib/psk-engine-test.js, test/jtty-*.js, test/jtcat-*.js,
test/jtcat-chimes-test.js (the chimes: triggers, non-triggers, rate limit, wiring),
test/jtcat-session-limit-test.js (Stop Run and Hunt after N minutes),
test/jtcat-post-tx-diag-test.js (#133: the CAT log line for the receive cycles after our own TX),
test/hunt-chase-state-test.js (Same as Call with a US state; the other Call targets unchanged),
test/decode-contract-test.js (real worker, native and WASM), test/layout-alignment-test.js (rows at
phone and desktop widths, CI only), test/remote-bridge-test.js, test/k9cyt-requests-test.js.

## History
The long-form reasoning behind each rule (who reported it, what broke, the fix) is in docs/decisions/
(one file per decision, index in docs/decisions/README.md), docs/settings-reference-dev.md (every JTCAT
setting with its full note) and docs/modules.md (the engine and codec notes).
