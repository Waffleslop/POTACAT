# Transmit paths: every way POTACAT keys the radio, and every way it lets go

Written 2026-12-30 for phase E of the main.js refactoring plan ("transmit safety net").
Read from the code at master commit 180476d5 by following every call of every key-down
function, not from memory. Function and event names are given instead of line numbers,
because the lines move.

Why this exists: the next phases move transmit code out of main.js. A move must not change
what the radio is sent. The trace tests listed here record, for a scenario, the exact
commands the radio is sent and in what order. They must be identical before and after a
move. This document says which paths have such a trace and which do not.

## 1. The words

- **Key-down**: anything that makes the radio transmit. **Key-up** / **release**: what ends it.
- **The dispatcher**: `handleRemotePtt(state, opts)` in main.js. Most PTT goes through it.
- **The link gates**: `gatedSetTransmit` (CAT radios) and `gatedSmartSdrTransmit` (Flex),
  called by the dispatcher. They hold the Guest Pass check for a PTT.
- **The CW gate**: `passTxAllowed(mode)`.
- **The limit**: the stuck-transmit time limit, `txLimitNote` / `txLimitTrip` with lib/tx-limit.js.

## 2. The last function before the radio, by rig family

Every key-down in section 3 ends in one of these. Each has a trace
(test/tx-trace-key-unkey-test.js) that fails when its key-up is removed.

| Rig family | Key-down and key-up are sent by | On the wire |
|---|---|---|
| Kenwood, Elecraft, QRP Labs, modern Yaesu (serial or TCP CAT) | `RigController.setTransmit` then `KenwoodCodec.setTransmit` (lib/codecs/kenwood-codec.js) | the model's `TX;` / `TX1;` / `TX0;` and `RX;` / `TX0;` |
| Yaesu five-byte CAT (FT-817/818 family) | `RigController.setTransmit` then `YaesuLegacyCodec.setTransmit` | `00 00 00 00 08` and `00 00 00 00 88` |
| Icom CI-V (serial or network) | `RigController.setTransmit` then `CivCodec.setTransmit` | `1C 00 01` and `1C 00 00` |
| rigctld / Hamlib | `RigController.setTransmit` then `RigctldCodec.setTransmit` | `T 1` (or `T 3` for a Kenwood data PTT) and `T 0` |
| flrig | `RigController.setTransmit` then `FlrigCodec.setTransmit` | `rig.set_ptt 1` and `rig.set_ptt 0` |
| DXLab Commander | `RigController.setTransmit` then `CommanderCodec.setTransmit` | `CmdTX` and `CmdRX` |
| RTS or DTR on the CAT port | `RigController.setTransmitLine` | the pin up, the pin down |
| Flex, SmartSDR API | `SmartSdrClient.setTransmit` (lib/smartsdr.js) | `xmit 1` and `xmit 0` |
| Flex or Elecraft K4 over the legacy TCP client | `CatClient.setTransmit` (lib/cat.js) | covered by test/cat-client-transmit-test.js, not by a trace |
| TCI (Thetis, Zeus) | `keyDown` and `finish` in lib/tci-tx.js | `trx:0,true,tci;` and `trx:0,false;` |
| No CAT, sound-card PTT pin (CM108) | `cm108Ptt` in main/tx-at-quit.js; the main window drives the pin | a `cm108-ptt` message to the window |
| No CAT, RTS/DTR on a PTT port | `nocatSerialPtt` in main.js | the pin on the PTT port |
| No CAT, the radio's VOX | nothing is sent; audio keys the radio | nothing |
| CW text | `RigController.sendCwText` / `stopCwText`; `SmartSdrClient.sendCwText` / `cwStop`; WinKeyer; the CW key port | per radio; see test/tx-trace-cw-text-test.js |
| CW on a key port the serial driver cannot set (Linux USB-CDC radios) | a long-running Python (pyserial) helper that main.js starts; it sets DTR/RTS for text and paddle. `abortCwPersistentText` and `dropCwKeyLine` stop it | the pin on the key port; not traced (a child process) |
| Paddle | `SmartSdrClient.cwPttOn` / `cwKey`; `RigController.setCwKeyDtr` / `setCwKeyTa` / `setCwKeyTxRx`; the CW key port | per radio |
| Radio's own tuner | `RigController.startTune`; `SmartSdrClient.setAtu(true)` | per radio |

## 3. Every key-down path

"Checks" says what a key-down must pass before the radio is sent anything.
The dispatcher's own checks, in order: POTACAT is closing; the SWR guard has tripped;
a FreeDV mode is running; (a TCI radio hands over here); the tuner calibration is running;
the operator's licence class (`ownTxPrivilegeRefused`); the SDR is the receiver on this
frequency; the transmit audio input; the Yaesu LAN unit. Then the link gate checks a live
Guest Pass. The limit is armed on every dispatcher key-down.

### 3a. Through the dispatcher (handleRemotePtt)

| # | Path | Starts at | Trace |
|---|---|---|---|
| K1 | PTT from the windows on this computer (button, key, mic) | ipc `naked-ptt` | yes: the real `naked-ptt` handler, plain route. Its Icom network, Yaesu LAN and logger branches: no |
| K2 | Voice macro on this computer | ipc `voice-macro-ptt` | yes: the real handler, and that a refused macro is stopped in its window. The audio in the window: no |
| K3 | Voice macro over the Yaesu LAN unit | ipc `voice-macro-lan` | no (needs the LAN audio transport) |
| K4 | PTT from an ECHOCAT phone or browser, and `GET /api/ptt/on` | lib/remote-server.js `_handlePtt`, then `remoteServer.on('ptt')` in main.js | yes: the "phone" scenarios run the real server object and the real handler |
| K5 | Voice over the Icom network link or the Yaesu LAN unit | `icomNetworkVoiceTx`, `yaesuLanVoicePtt`, then the dispatcher | no (needs those transports) |
| K6 | FT8, FT4 and every other JTCAT mode, JS8, WSPR beacon frames, JTTY, PSK | `ft8Engine.on('tx-start')`. The WSPR beacon reaches it through `wsprBeaconTransmit`; `js8Transmit` only queues text for the same engine | the dispatcher with `txKind: 'ft8'`, yes; the engine handler itself, no |
| K7 | JTCAT on more than one Flex slice | each slice engine's `engine.on('tx-start')` | no |
| K8 | JTCAT Tune, and the station setup transmit test | `startJtcatTune` | no |
| K9 | SSTV send | the SSTV send handler (it calls the dispatcher with `txKind: 'sstv'`) | no |
| K10 | Winlink through Pat, ARDOP or VARA | the rigctld shim's `setPtt` hook (`createRigctldServer`) | no |
| K11 | Mercury modem | `keyPtt` in the Mercury wiring | no |
| K12 | APRS beacon on RF | `aprsRfKey`, asked by the beacon's own rigctld shim (`aprsRfStartShim`) | no |
| K13 | A logging program keying through POTACAT's logger CAT port | `loggerCatAction` (`a.ptt`) | no |

All of K1 to K13 share one key-down and key-up route from the dispatcher down. That route
is traced for each rig family. What is not traced for K3 and K5 to K13 is the part above
the dispatcher: what each feature does before it asks for PTT, and that it asks for the
release.

Two things about the dispatcher that the traces show and a reader may not expect:

- One PTT route needs a check added; tracked privately by the maintainers.
- When the link gate **refuses** a key-down for a Guest Pass, nothing is sent to the radio,
  but the dispatcher still records "transmitting" and arms the limit (traces "key-down
  refused: a Guest Pass does not allow it"). The radio is not keyed. The state says it is.

### 3b. Through a link gate only (not the dispatcher)

| # | Path | Starts at | Checks | Trace |
|---|---|---|---|---|
| K14 | Tune carrier for an external RF-sensing tuner | `extAtuTuneRequest`, then `gatedSetTransmit(true)` | closing, Yaesu LAN (waived for this carrier), Guest Pass. No licence check, no SWR check (a tune is how the SWR latch is cleared), limit not armed; it has its own timer | no |
| K15 | FreeDV transmit from a phone | `remoteServer.on('freedv-set-tx')` | refused always at this commit ("FreeDV cannot transmit yet"); the key-down below the refusal cannot be reached | no |

### 3c. Through the CW gate (passTxAllowed)

`passTxAllowed` asks the operator's licence class, then a live Guest Pass. It does not ask
the SWR latch or "closing", and the limit is not armed.

| # | Path | Starts at | Trace |
|---|---|---|---|
| K16 | CW text and macros from an ECHOCAT device | `remoteServer.on('cw-text')`, main/cw-macro-vars.js, `sendCwTextToRadio` | the gate: yes (three `passTxAllowed` scenarios). The radio commands: yes (test/tx-trace-cw-text-test.js). The handler between them: no |
| K17 | Paddle: the local keyer, a MIDI paddle, a phone's paddle | `buildPaddleKeyRig` | Flex paddle commands: yes. The other key lines: no |
| K18 | A voice recording sent from a device | `remoteServer.on('voice-macro-play-audio')`; the window then asks for PTT as K2 | no |

### 3d. Licence check only

| # | Path | Starts at | Checks | Trace |
|---|---|---|---|---|
| K19 | CW text and macros typed on this computer | ipc `send-cw-text`, `sendCwTextToRadio` | `ownTxPrivilegeRefused('CW')` only | radio commands yes; the ipc handler no |
| K20 | CW text from a logging program | `loggerCatAction` (`a.cw`) | as K19 | no |

### 3e. Its own gate

| # | Path | Starts at | Checks | Trace |
|---|---|---|---|---|
| K21 | TCI radio, digital modes | `tciRigJtcatTx`, lib/tci-tx.js `startTx` | licence in the `tx-start` handler; then `tciTxGate`: SWR latch, a guest never transmits through TCI, CW lockout, SDR, and lib/tci-tx.js `txRefusal` | lib/tci-tx.js: yes. `tciTxGate`: no |
| K22 | TCI radio, voice | `tciRigVoicePtt`, `startVoiceTx` | `tciTxGate('voice')`, which adds the licence check | lib/tci-tx.js: yes. `tciTxGate`: no |

### 3f. No transmit check in main.js

| # | Path | Starts at | What it passes | Trace |
|---|---|---|---|---|
| K23 | The radio's own tuner: the ATU button here and on a phone | rig control `atu-tune`: `cat.startTune()` or `smartSdr.setAtu(true)` | No licence, SWR or closing check, and no limit. A guest's request is refused earlier, in the server's guest message table (lib/pass-wording.js). The SWR latch is left out on purpose: a tune is how it clears | no |
| K24 | Tune on band change | `bandChangeAtuTune` from `tuneRadio` | only the setting "tune on band change" and its own rules (not on a receive-only hop) | no |
| K25 | Tuner toggle from a phone on a radio with no tuner on/off command | `remoteServer.on('set-atu')` falls back to `cat.startTune()` | none | no |
| K26 | Tuner calibration, and the optional SWR self-heal tune | the ATU wizard's `startTune`; `tripSwrGuard` | their own rules (lib/swr-guard.js for the self-heal) | no |
| K27 | A custom CAT button whose text keys the radio (`TX1;`) | rig control `send-custom-cat`: `cat.sendRaw` or `smartSdr._send` | refused for a guest and for a Yaesu LAN silent carrier. No licence check, no SWR check, limit not armed. The operator typed the command | no |
| K28 | A WinKeyer's paddle, relayed to a network Flex | `winKeyer.on('echo')`, `smartSdr.sendCwText(char)` | none. The WinKeyer keys a wired radio by itself, outside POTACAT | no |
| K29 | Driving another shack (remote mode) | `keyRemoteShack`, `sendRemoteCwText`, `remotePaddleEdge` | nothing here; the shack's POTACAT applies K4, K16 and K17 | yes for PTT (it is handed over and nothing local is sent) |
| K30 | Tuner calibration's own carrier on a Flex | the ATU wizard's `keyTune`: `smartSdr.setTxTune(true)` (`transmit tune 1`) | the wizard's own rules. It is unkeyed by the wizard, by its abort, and at quit | no |
| K31 | Turning the radio's VOX on from POTACAT (audio then keys the radio by itself) | rig control `set-vox`: `smartSdr.setVox` or `cat.setVox` | none. After this, anything that plays audio into the radio transmits with no PTT asked | no |

That is 31 key-down paths.

## 4. Is passTxAllowed "the one gate every transmit path uses"?

No. A comment in the phone's CW text handler says so ("the one privilege gate every
transmit path uses"). The function's own comment is the accurate one: "Every transmit path
that is not a PTT asks this (CW text, the paddle)".

`passTxAllowed` is called in four places: the paddle (K17), CW text from a device (K16),
a voice recording from a device (K18), and Idle Mode's check of a key press. So:

- **3 of 31** key-down paths ask `passTxAllowed`: K16, K17, K18.
- **13** (K1 to K13) ask the same two questions another way: the licence class in the
  dispatcher and the Guest Pass in the link gate.
- **15** ask neither function as written: K14 and K15 (link gate only: Guest Pass, no
  licence check), K19 and K20 (licence only), K21 and K22
  (their own gate), K23 to K28, K30 and K31 (no check in main.js), K29 (checked at the far end).

Whether each of those 15 is right is a product decision, not a refactoring one. They are
listed so that a move does not change them by accident, and so the maintainer can decide.

## 5. Every way the radio is unkeyed or refused

| # | Route | Where | Trace |
|---|---|---|---|
| U1 | Normal release | the same path as the key-down, with `false` | yes, each rig family |
| U2 | Stuck-transmit limit | `txLimitTrip`: stops JTCAT, SSTV, FreeDV, voice macro, APRS and Winlink, then releases every route | yes: CAT, CI-V, rigctld, RTS, Flex, sound-card pin, serial PTT; voice and FT8 time limits |
| U3 | The phone lets go, disconnects, or the server stops | lib/remote-server.js `_handlePtt(false)`, `_onClientDisconnected`, `stop` | yes |
| U4 | The phone holds PTT past the server's safety time (180 s by default) | `_pttSafetyTimer` in `_handlePtt` | yes |
| U5 | Emergency stop from a phone (any device may send it) | the server's `estop` message: PTT off, then `remoteServer.on('estop')` cancels CW | yes for the PTT release and the main.js handler. The server's message parser needs a socket, so the scenario calls the two things it does |
| U6 | A rig switch while keyed | `releaseTxBeforeRigSwitch` with lib/rig-switch-tx-release.js | yes |
| U7 | Closing POTACAT while keyed | `txAtQuit.hold` in main/tx-at-quit.js with lib/tx-at-quit.js; key-downs are refused from then on | yes, with the real main/tx-at-quit.js: confirmed, never confirmed (the warning), and not keyed |
| U8 | A Guest Pass ends, or its lease is lost | `passLeaseStopTransmitters` | yes: CAT and Flex |
| U9 | The SWR guard trips | `tripSwrGuard`; later key-downs are refused by the dispatcher | yes: CAT and Flex, and the refusal after it |
| U10 | Key-down refused: closing, SWR, FreeDV, tuner calibration, licence, SDR listen, Guest Pass | the dispatcher and the link gates | yes, each refusal sends nothing |
| U11 | The radio link drops while keyed and comes back | `RigController` sends receive on every connect; main.js remembers a release it could not send (`_pttReleasePending`) and sends it on link-up | the controller: yes. `_pttReleasePending`: no |
| U12 | CW text stop | `cancelAllCwSends`, `RigController.stopCwText`, `SmartSdrClient.cwStop` | the radio commands: yes, each family. `cancelAllCwSends` runs inside the rig-switch, closing, Guest Pass and emergency-stop traces |
| U13 | JTCAT halt | `jtcatHaltTxNow` | no: recorded as one line where another route calls it |
| U14 | SSTV halt | `sstvHaltTxNow` | runs for real inside U2, U6, U7, U8; its window message is not traced |
| U15 | TCI: deadline, the server stops pacing, the socket closes, a release is never confirmed | lib/tci-tx.js | yes |
| U16 | The phone was gone for 60 s, and profile switch | the grace teardown in the client-disconnect handler; the profile switch | no |
| U17 | A logging program disconnects, or its CAT port is stopped, while it holds PTT | the logger CAT server's socket `close` handler; `stopLoggerCat` | no |
| U18 | A modem session ends or fails while keyed | `winlinkUnkeyNow`, the Winlink transmit failsafe (30 s), the APRS beacon's unkey, `disconnectMercury`, the Mercury failsafe | no |
| U19 | JTCAT's own failsafe: a transmission that outlives its waveform | `armJtcatTxFailsafe` | no |

Behind these 19 routes there are 48 places in main.js that call `handleRemotePtt(false)`. The
table groups them by what causes the release; it does not list each call. Every one of the 48
ends in the same release route, which is traced for each rig family. What is traced per route
is whether the cause reaches that call.

## 6. What the trace tests are

- **test/_tx-trace.js**: the fake radio link, the fake clock, and the trace format. It
  builds the real `RigController` with the real codec for a model, or the real
  `SmartSdrClient`, on a link that records what is written. Nothing opens a port, a socket
  or a sound device.
- **test/_tx-main.js**: runs the main process's own transmit code. Anything the code
  reaches for that is not a real lib module or the fake radio is a named stand-in listed
  in that file. A name that is not listed fails the scenario, also when the app's own
  try/catch swallows the error.
- **test/fixtures/tx-traces/*.json**: the committed traces. One line per command, with the
  time on the fake clock.
- **The tests**: tx-trace-key-unkey-test.js (24 scenarios), tx-trace-cw-text-test.js (21),
  tx-trace-main-test.js (57), and tx-trace-harness-test.js, which tests the harness itself.

When a trace differs, the test prints the first line that differs and the whole new trace.
If the change is intended, record again with `POTACAT_TX_TRACE_WRITE=1 node test/<file>`
and read the diff of the .json file in review: that diff is the change in what the radio
is sent. `node test/<file> <words>` runs only the scenarios whose name holds the words.

### What a move must do to stay covered

The harness treats code in main.js and code under main/ differently, on purpose.

- **A function still in main.js** is found by name and run from its text. All such
  functions share one scope, as they do in main.js. This says nothing about how the
  function would behave in another file.
- **A function that has moved to main/** is never run from text. The harness runs
  main.js's own top-level line that starts the piece and loads the real file, so the
  piece gets exactly what main.js hands it. The main process is built as it starts:
  no radio, no settings, no windows yet. The scenario's radio is put in afterwards.

So a move stays covered when:

1. the function keeps its name;
2. main.js starts the piece with a top-level line of the form
   `const { name } = require('./main/<file>')({ ... })` (one more
   `const { name } = thatResult` is followed);
3. the traces pass unchanged, including "rig switch: the next key-down and key-up go
   to the new radio".

The fault a move is most likely to make is to hand the piece `cat` (or `smartSdr`,
`settings`, a window) by value. The piece then holds what that name was at start
(nothing), or the old radio after a rig switch, and its key-up goes nowhere.
test/tx-trace-harness-test.js makes exactly that move with `gatedSetTransmit` in a copy
of main.js and requires the traces to fail; it makes the same move with the radio handed
as a getter and requires them to pass. A traced function that is neither in main.js nor
handed out by such a line stops the test with a message that says the above.

The first version of this harness ran moved functions from text in the shared scope and
could not see that fault. The second reader of the pull request found it.

### What was broken on purpose, and what was not

On 2026-12-30 a scratch copy of the app (outside the repository) was broken 37 ways, one
at a time, and the tests were run against each. The breaks are below. Each of these now
fails a test, with the missing or moved line named, and the unbroken copy passes.

Three of them did **not** fail in the first version and were found by the second reader:
the paddle CW PTT not let go on a Flex CW stop, the "closing" check removed from the link
gate, and the window's PTT handler no longer calling the dispatcher. A scenario was added
for each.

| Broken on purpose | Scenarios that failed |
|---|---|
| Kenwood/Yaesu CAT: the codec no longer writes the receive command | 6 |
| Icom CI-V: PTT off frame not sent | 5 |
| rigctld: "T 0" not written | 3 |
| flrig: rig.set_ptt 0 not sent | 1 |
| DXLab Commander: CmdRX not sent | 1 |
| Yaesu five-byte (FT-817/818): PTT off not queued | 1 |
| RTS/DTR on the CAT port: the line is never dropped | 2 |
| Flex: xmit 0 not sent | 1 |
| RigController: the safety PTT off on reconnect removed (reorder: nothing before the first poll) | 17 |
| CW text stop: receive not sent after the stop | 12 |
| CW text stop, reordered: receive before the stop command | 3 |
| Flex CW stop: cw key 0 not sent | 2 |
| main: the dispatcher drops the release for a CAT radio | 30 |
| main: the stuck-transmit limit trips but releases nothing | 8 |
| main: a rig switch no longer releases PTT | 9 |
| main: Flex release reordered (xmit 0 before the slice is chosen) | 4 |
| main: the SWR guard trips but does not unkey | 2 |
| main: Guest Pass end no longer sends receive | 1 |
| ECHOCAT server: phone disconnect no longer releases | 2 |
| ECHOCAT server: the 180 s safety time no longer releases | 1 |
| closing: the release is not sent (lib/tx-at-quit.js) | 5 |
| TCI: the release command is not sent | 4 |
| Flex CW stop: the paddle CW PTT is not let go | 1 |
| main: the closing check removed from the link gate | 1 |
| main: the closing check removed from the dispatcher | 1 |
| main: the window PTT (naked-ptt) no longer calls the dispatcher | 1 |
| main: voice macro PTT no longer calls the dispatcher | 1 |
| main: cw-cancel no longer cancels CW | 1 |
| main: emergency stop no longer cancels CW | 1 |
| main: the SWR latch check removed from the dispatcher | 3 |
| main: the licence check removed from the dispatcher | 1 |
| main: the Guest Pass check removed from the CAT link gate | 1 |
| main: the Guest Pass check removed from the Flex link gate | 1 |
| main: Guest Pass end no longer releases a Flex | 1 |
| main: the server PTT handler no longer calls the dispatcher for a plain radio | 6 |
| ECHOCAT server: stop() no longer releases | 1 |
| closing: key-downs are not refused during the close (lib/tx-at-quit.js closing always false) | 2 |

What was **not** tried, so nothing is claimed for it: any break in the paths marked "no"
in sections 3 and 5 (what JTCAT, SSTV, Winlink, Mercury, APRS, the logger port and the
tuner routes do before they ask for PTT, and that they ask for the release); the TCI gate
in main.js; the paddle's key lines other than Flex; the custom CAT button; the grace
teardown after a phone has gone; breaks that change timing only (a release sent later but
in the same order within the same millisecond step is not seen). 37 breaks is a sample,
not a proof that every break is caught.

The same night a fix for stopping CW on an Icom was merged to master while this work was
open. Seven committed traces failed on it, showing the new `17 FF` stop command and the
CW cancel added to the rig switch. They were recorded again.

## 7. What is covered, what is not, and what would make the rest traceable

Covered: the last step to the radio for every rig family; the dispatcher's key and unkey
for each way of keying; every refusal in the dispatcher; the limit; phone release,
disconnect, safety time and emergency stop; rig switch; closing; Guest Pass end; SWR trip;
CW text start and stop for every CW route a codec has.

Not covered, with the reason and the small app change that would fix it. None of these
changes was made.

| Not traced | Why | The change that would make it traceable |
|---|---|---|
| The start of K3, K5 to K13, K18: what each feature does before it asks for PTT | Each lives in an event handler that is an unnamed function inside a large setup function, using dozens of main.js variables | Give each handler a name (`function onJtcatTxStart(data)`, `function sstvSend(...)`, `function winlinkShimSetPtt(on)`), declared at the top level. The harness finds named functions. No behaviour changes |
| ipc handlers other than `naked-ptt`, `voice-macro-ptt` and `cw-cancel` (which are traced) | the harness finds an `ipcMain.on` or `remoteServer.on` handler by its channel, but each one needs its stand-ins listed, and the big ones (`send-cw-text` into `sendCwTextToRadio`) use dozens of main.js variables | Move the body to a named function that takes its state as an argument |
| K14 external tuner carrier, K23 to K26 the radio's tuner | inside the rig control dispatcher (`applyRigControl`), one very long function | Move the `atu-tune` case to a named function `atuTuneRequest(data, source, meta)` |
| K27 custom CAT button | same dispatcher | Move to `sendCustomCat(data, meta)`; a lib function `rawCatKeysRadio(cmd)` already has a pattern to build on (`RAW_CAT_KEYDOWN_RE`) |
| K17 paddle key lines other than Flex | `buildPaddleKeyRig` builds one closure over many timers | Split the per-radio "key line down/up" into a lib module that takes the radio as an argument |
| `tciTxGate`, `jtcatHaltTxNow` | reach for 30 or more main.js variables | Pass them one state object; phase B of the plan (the shared context) does this |
| U16 the 60 s grace teardown, `_pttReleasePending` on link-up | inside the client-disconnect handler and `sendCatStatus` | Name the teardown `releaseAfterClientGone()`; move the link-up release to `sendPendingPttRelease()` |
| The server's `estop` message end to end | the parser is one method that needs a live socket | Move the `estop` case body to a method `_handleEstop(ws)` |
| Sound-card pin and window audio (voice macro, SSTV) | they run in the window, which needs Electron | Covered at the message level only; the layout-tests job in CI is the place for more |
| The legacy `CatClient` | already has its own test (test/cat-client-transmit-test.js) | none needed |

## 8. Things seen while reading that look like faults

Not fixed here. Each needs the maintainer's decision.

1. **A Flex CW message cannot be stopped.** `cancelAllCwSends` in main.js says of the Flex
   step: `"cwx clear" drops everything queued`. It calls `SmartSdrClient.cwStop()`, which
   sends `cw key 0` (and `cw ptt 0` if the paddle PTT is held). Nothing in lib/smartsdr.js
   sends `cwx clear`. The trace "Flex SmartSDR cwx: send, stop" shows only `cw key 0` after
   a `cwx send`. So Stop, the emergency stop, a rig switch, closing and a Guest Pass end
   leave a queued cwx message playing.
2. **The controller still says "transmitting" after the link drops and comes back.** On
   connect `RigController` sends receive, but does not clear `_transmitting` or
   `_pttCommanded`; a release asked for while the link was down returns early. The traces
   "the link drops while keyed, and comes back" end `transmitting=true pttCommanded=true`
   with receive already sent. The radio is in receive; the state is stale until the next
   poll corrects it.
3. **A Guest Pass refusal leaves the dispatcher saying "transmitting".** See 3a. Nothing is
   keyed, but `_remoteTxState` is true and the limit is armed until a release arrives.
4. One PTT route needs a check added; tracked privately by the maintainers.
5. One CW text route needs its check reviewed; tracked privately by the maintainers.
6. **CW text and the paddle do not ask the SWR latch or "closing"**, and an SWR trip does
   not cancel a CW message in progress (`tripSwrGuard` releases PTT; PTT off does not end a
   CW message, as the rig-switch code itself notes).
7. **A custom CAT button that keys the radio** (K27) passes no licence or SWR check and
   does not arm the limit, so the stuck-transmit limit never ends it.
8. **The comment in the phone's CW text handler is wrong** (section 4).
