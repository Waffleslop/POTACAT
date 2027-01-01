const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Waterfall palette (lib/waterfall-palettes.js), one setting for every waterfall window.
  getWaterfallPalette: () => ipcRenderer.invoke('get-waterfall-palette'),
  setWaterfallPalette: (id) => ipcRenderer.invoke('set-waterfall-palette', id),
  onWaterfallPalette: (cb) => ipcRenderer.on('waterfall-palette', (_e, id) => cb(id)),
  // The active rig's bands (lib/rig-bands.js): {bands: string[]|null, all}.
  rigBandsGet: () => ipcRenderer.invoke('rig-bands-get'),
  onRigBands: (cb) => ipcRenderer.on('rig-bands', (_e, d) => cb(d)),
  // Driving a remote shack: its FT8 engine's spectrum (0..3000 Hz, 0..255 bins).
  onJtcatRemoteSpectrum: (cb) => ipcRenderer.on('jtcat-remote-spectrum', (_e, bins) => cb(bins)),
  // Mode hopping (the window called these without the preload having them).
  jtcatModeHop: (opts) => ipcRenderer.send('jtcat-mode-hop', opts),
  onJtcatModeHopped: (cb) => ipcRenderer.on('jtcat-mode-hopped', (_e, d) => cb(d)),
  // #857: the work-area height of the display the window is on (layout pick).
  onJtcatWorkArea: (cb) => ipcRenderer.on('jtcat-work-area', (_e, h) => cb(h)),
  // Options > Sounds, Test: the main window plays it, as it plays the real one.
  jtcatChimeTest: (sound) => ipcRenderer.send('jtcat-chime-test', sound),
  platform: process.platform,
  // Prior contacts card (#154): the log index and the worked grid for one call, no QRZ.
  priorContacts: (call) => ipcRenderer.invoke('prior-contacts', call),
  // JTCAT engine control
  jtcatStart: (mode) => ipcRenderer.send('jtcat-start', mode),
  // JTCAT receive audio: 'radio' or 'websdr' (#243)
  jtcatSetRxSource: (v) => ipcRenderer.send('jtcat-set-rx-source', v),
  onJtcatRxSource: (cb) => ipcRenderer.on('jtcat-rx-source', (_e, v) => cb(v)),
  jtcatStop: () => ipcRenderer.send('jtcat-stop'),
  jtcatSetMode: (mode) => ipcRenderer.send('jtcat-set-mode', mode),
  // MSK144 (#685): the options strip ({ trSec, region, sh, txUntil73, depth, ntol }, any of them),
  // main's state back ({ trSec, trSetting, region, regionSetting, sh, shOffered, txUntil73, depth, ntol, decoder, band }),
  // and each ping the moment it decodes ({ mode, periodStartMs, slot, trSec, ping }).
  jtcatMsk144Options: (opts) => ipcRenderer.send('jtcat-msk144-options', opts),
  onJtcatMsk144State: (cb) => ipcRenderer.on('jtcat-msk144-state', (_e, d) => cb(d)),
  onJtcatMsk144Ping: (cb) => ipcRenderer.on('jtcat-msk144-ping', (_e, d) => cb(d)),
  jtcatSetWsprDial: (bandOrMHz) => ipcRenderer.send('jtcat-set-wspr-dial', bandOrMHz),
  openExternal: (url) => ipcRenderer.send('open-external', url),
  // Rig control through the ONE dispatcher in main (applyRigControl). Same
  // bridge the VFO pop-out uses; registered with ipcMain.handle, so invoke.
  rigControl: (data) => ipcRenderer.invoke('rig-control', data),
  // Radio meters for the S / SWR readouts in the audio bar. Same three
  // channels the VFO pop-out consumes, so the scales can't diverge:
  // cat-smeter and cat-swr are the wire (Flex-style 0-255) values,
  // cat-swr-ratio is the Flex TRUE ratio and wins when it arrives.
  onCatSmeter: (cb) => ipcRenderer.on('cat-smeter', (_e, val) => cb(val)),
  onCatSwr: (cb) => ipcRenderer.on('cat-swr', (_e, val) => cb(val)),
  onCatSwrRatio: (cb) => ipcRenderer.on('cat-swr-ratio', (_e, val) => cb(val)),
  onCatAlc: (cb) => ipcRenderer.on('cat-alc', (_e, val) => cb(val)),
  // Measured forward power (watts) from the Flex TX bridge — frames only flow
  // during TX; main sends 0 shortly after they stop.
  onCatFwdPower: (cb) => ipcRenderer.on('cat-fwd-power', (_e, val) => cb(val)),
  // The radio's RF power SETTING for the TX Pwr slider: {watts, settable,
  // known, minPower, maxPower, powerStep, powerDecimals, powerChoices}.
  // Pushed on every rig-state change and once on load. Sets go back through
  // rigControl({action:'set-tx-power', value}).
  onJtcatRigPower: (cb) => ipcRenderer.on('jtcat-rig-power', (_e, p) => cb(p)),
  jtcatWsprBeacon: (opts) => ipcRenderer.send('jtcat-wspr-beacon', opts),
  jtcatWsprHop: (opts) => ipcRenderer.send('jtcat-wspr-hop', opts),
  // `operator` true = a deliberate move (TX box / waterfall) — honored even
  // while Hold TX Freq is on and becomes the new pinned offset. Omitted /
  // false = auto-follow (decode click), blocked by the hold as before.
  jtcatSetTxFreq: (hz, operator) => ipcRenderer.send('jtcat-set-tx-freq', hz, !!operator),
  jtcatSetRxFreq: (hz) => ipcRenderer.send('jtcat-set-rx-freq', hz),
  jtcatEnableTx: (enabled) => ipcRenderer.send('jtcat-enable-tx', enabled),
  jtcatHaltTx: () => ipcRenderer.send('jtcat-halt-tx'),
  jtcatTuneToggle: () => ipcRenderer.send('jtcat-tune-toggle'),
  jtcatSetTxMsg: (text) => ipcRenderer.send('jtcat-set-tx-msg', text),
  jtcatValidateTxMsg: (text) => ipcRenderer.invoke('jtcat-validate-tx-msg', text),
  // PSK31 — one-shot Send (renders + fires immediately; Send IS the arm
  // action) and the continuous decoded-character stream from the engine.
  jtcatPskSend: (text) => ipcRenderer.send('jtcat-psk-send', text),
  jtcatPskSetSql: (level) => ipcRenderer.send('jtcat-psk-set-sql', level),
  onJtcatPskRx: (cb) => ipcRenderer.on('jtcat-psk-rx', (_e, data) => cb(data)),
  // JTTY (WSJT-X 3.2) — one-shot Send with an optional exchange profile, the
  // profile setter, and the decoder's message updates ({ updates: [...] },
  // each { id, text, complete, freqHz, snrDb, utcMs }; an id repeats as the
  // message grows and closes with complete:true).
  jtcatJttySend: (text, profile) => ipcRenderer.send('jtcat-jtty-send', { text, profile }),
  jtcatJttySetProfile: (profile) => ipcRenderer.send('jtcat-jtty-set-profile', profile),
  jtcatJttyValidate: (text, profile) => ipcRenderer.invoke('jtcat-jtty-validate', { text, profile }),
  // Open the Log QSO window pre-filled (the door the spot Log button and the
  // JS8/SSTV windows use); the JTTY pane's Log button sends His Call this way.
  openLogWith: (prefill) => ipcRenderer.send('log-popout-open', prefill),
  onJtcatJttyRx: (cb) => ipcRenderer.on('jtcat-jtty-rx', (_e, data) => cb(data)),
  onJtcatJttyRefused: (cb) => ipcRenderer.on('jtcat-jtty-refused', (_e, data) => cb(data)),
  // A JTTY QSO was saved, by any route (the chat tabs mark it logged / close).
  onJtcatJttyLogged: (cb) => ipcRenderer.on('jtcat-jtty-logged', (_e, data) => cb(data)),
  // A live target event's one line, { text, done, count, target } or null (lib/event-meter.js).
  onJtcatEventMeter: (cb) => ipcRenderer.on('jtcat-event-meter', (_e, data) => cb(data)),
  // The More menu asked for a mode while this window was already open.
  onJtcatPopoutSelectMode: (cb) => ipcRenderer.on('jtcat-popout-select-mode', (_e, mode) => cb(mode)),
  onJtcatDupeWarning: (cb) => ipcRenderer.on('jtcat-dupe-warning', (_e, data) => cb(data)),
  // Stalled-QSO closeout notice ("logged, sending final 73") — informational,
  // NOT the error channel: phase:'error' force-clears qsoState/txEnabled,
  // which would fight the still-running courtesy-73 leg.
  onJtcatQsoNotice: (cb) => ipcRenderer.on('jtcat-qso-notice', (_e, data) => cb(data)),
  // Spot Target (Table-view FT8/FT4 spot click → auto-call the activator)
  onJtcatSpotTarget: (cb) => ipcRenderer.on('jtcat-spot-target', (_e, data) => cb(data)),
  jtcatSpotTargetClear: () => ipcRenderer.send('jtcat-spot-target-clear'),
  jtcatSpotTargetCallNow: () => ipcRenderer.send('jtcat-spot-target-call-now'),
  onJtcatFlagState: (cb) => ipcRenderer.on('jtcat-flag-state', (_e, data) => cb(data)),
  // Hold TX Freq — dedicated IPC (not saveSettings): main live-applies the
  // engine setter and echoes state to the phone (jtcat-hold-tx-state).
  jtcatSetHoldTxFreq: (enabled) => ipcRenderer.send('jtcat-set-hold-tx-freq', !!enabled),
  jtcatSetTxSlot: (slot) => ipcRenderer.send('jtcat-set-tx-slot', slot),
  jtcatTxSlotGet: () => ipcRenderer.invoke('jtcat-tx-slot-get'),
  onJtcatTxSlotState: (cb) => ipcRenderer.on('jtcat-tx-slot-state', (_e, data) => cb(data)),
  onJtcatSlotRefused: (cb) => ipcRenderer.on('jtcat-slot-refused', (_e, data) => cb(data)),
  // TX power — synced through main (settings.jtcatTxGain) the same way as RX
  // gain below since 2026-09-09: report our slider, receive everyone else's.
  jtcatSetTxGain: (level) => ipcRenderer.send('jtcat-set-tx-gain', level),
  onJtcatSetTxGain: (cb) => ipcRenderer.on('jtcat-set-tx-gain', (_e, level) => cb(level)),
  // RX gain — synced through main (settings.jtcatRxGain): report our slider,
  // receive everyone else's moves (main window, ECHOCAT clients).
  jtcatSetRxGain: (level) => ipcRenderer.send('jtcat-set-rx-gain', level),
  onJtcatSetRxGain: (cb) => ipcRenderer.on('jtcat-set-rx-gain', (_e, level) => cb(level)),
  jtcatTxComplete: () => ipcRenderer.send('jtcat-tx-complete'),
  jtcatAudio: (buf) => ipcRenderer.send('jtcat-audio', buf),
  jtcatSliceAudio: (sliceId, buf) => ipcRenderer.send('jtcat-slice-audio', sliceId, buf),
  jtcatStartMulti: (slices) => ipcRenderer.send('jtcat-start-multi', slices),
  enumerateAudioDevices: () => navigator.mediaDevices.enumerateDevices().then(d => d.filter(x => x.kind === 'audioinput').map(x => ({ deviceId: x.deviceId, label: x.label }))),
  jtcatQuietFreq: (hz) => ipcRenderer.send('jtcat-quiet-freq', hz),
  jtcatSpectrum: (bins) => ipcRenderer.send('jtcat-spectrum', bins),
  // JTCAT events
  onJtcatDecode: (cb) => ipcRenderer.on('jtcat-decode', (_e, data) => cb(data)),
  onJtcatWorkedUpdate: (cb) => ipcRenderer.on('jtcat-worked-update', (_e, data) => cb(data)),
  // GridTracker's double-click (WSJT-X Reply) and stop (Halt Tx), via main.
  onJtcatExternalReply: (cb) => ipcRenderer.on('jtcat-external-reply', (_e, d) => cb(d)),
  onJtcatExternalHalt: (cb) => ipcRenderer.on('jtcat-external-halt', () => cb()),
  onJtcatWsprSpots: (cb) => ipcRenderer.on('jtcat-wspr-spots', (_e, data) => cb(data)),
  onJtcatWsprHeard: (cb) => ipcRenderer.on('jtcat-wspr-heard', (_e, data) => cb(data)),
  onJtcatWsprHopBand: (cb) => ipcRenderer.on('jtcat-wspr-hop-band', (_e, data) => cb(data)),
  onJtcatWsprBeaconState: (cb) => ipcRenderer.on('jtcat-wspr-beacon-state', (_e, data) => cb(data)),
  onJtcatCycle: (cb) => ipcRenderer.on('jtcat-cycle', (_e, data) => cb(data)),
  onJtcatSpectrum: (cb) => ipcRenderer.on('jtcat-spectrum', (_e, data) => cb(data)),
  onJtcatStatus: (cb) => ipcRenderer.on('jtcat-status', (_e, data) => cb(data)),
  onJtcatClock: (cb) => ipcRenderer.on('jtcat-clock', (_e, data) => cb(data)),
  jtcatGetClock: () => ipcRenderer.invoke('jtcat-get-clock'),
  jtcatCheckClock: () => ipcRenderer.invoke('jtcat-check-clock'),
  jtcatSyncClock: () => ipcRenderer.invoke('jtcat-sync-clock'),
  jtcatOpenTimeSettings: () => ipcRenderer.invoke('jtcat-open-time-settings'),
  onJtcatTxAudio: (cb) => ipcRenderer.on('jtcat-tx-audio', (_e, data) => cb(data)),
  onJtcatTxStatus: (cb) => ipcRenderer.on('jtcat-tx-status', (_e, data) => cb(data)),
  onJtcatTxFreqSet: (cb) => ipcRenderer.on('jtcat-tx-freq-set', (_e, data) => cb(data)),
  onJtcatIdleQsy: (cb) => ipcRenderer.on('jtcat-idle-qsy', (_e, data) => cb(data)),
  onJtcatBandFollow: (cb) => ipcRenderer.on('jtcat-band-follow', (_e, data) => cb(data)),
  jtcatFollowRadio: () => ipcRenderer.send('jtcat-follow-radio'),
  // DXpedition FT8/FT4 dials for the band menu (main's copy of the feed)
  jtcatDxpeditionsGet: () => ipcRenderer.invoke('jtcat-dxpeditions-get'),
  onJtcatDxpeditions: (cb) => ipcRenderer.on('jtcat-dxpeditions', (_e, list) => cb(list)),
  onJtcatTuneState: (cb) => ipcRenderer.on('jtcat-tune-state', (_e, data) => cb(data)),
  onRestartPopoutAudio: (cb) => ipcRenderer.on('restart-popout-audio', () => cb()),
  // VITA-49 dax_rx frames forwarded from main when on "SmartSDR Direct" —
  // the pop-out builds a synthetic MediaStream from these to drive its
  // waterfall, same as the main window does. K3SBP 2026-05-14.
  onJtcatVita49Audio: (cb) => {
    // Batch-ack so main can bound the IPC backlog. cb returns true on
    // actual consumption; no-op acks eagerly so this window doesn't
    // build a backlog and starve the live consumer. K3SBP 2026-05-30.
    let _ackCount = 0;
    let _lastAckMs = 0;
    ipcRenderer.on('jtcat-vita49-audio', (_e, frame) => {
      let consumed = false;
      // Never let a throwing callback swallow the ack — an un-acked frame
      // is indistinguishable from a dead renderer and starves this window.
      try { consumed = cb(frame); } catch (err) { consumed = false; }
      _ackCount++;
      // Flush on idle as well as on batch size: while main is rationing
      // frames (backpressure recovery) a partial batch would otherwise sit
      // here un-acked and main would keep us starved. K3SBP 2026-08-05.
      const now = Date.now();
      if (!consumed || _ackCount >= 20 || now - _lastAckMs >= 200) {
        ipcRenderer.send('audio-ack', { channel: 'jtcat-vita49-audio', count: _ackCount });
        _ackCount = 0;
        _lastAckMs = now;
      }
    });
  },
  // Declares this window a live IP-audio sink. Main's Icom-network path picks
  // popout-vs-main by this flag; it was missing here, so the popout was always
  // "not ready" and Icom-network users had no popout waterfall (K3SBP
  // 2026-08-05). Same channel and payload shape as preload.js.
  setJtcatIpAudioReady: (ready) => ipcRenderer.send('jtcat-ip-audio-ready', { ready: !!ready }),
  onJtcatQsoState: (cb) => ipcRenderer.on('jtcat-qso-state', (_e, data) => cb(data)),
  onJtcatQsoLogged: (cb) => ipcRenderer.on('jtcat-qso-logged', (_e, data) => cb(data)),
  onCatStatus: (cb) => ipcRenderer.on('cat-status', (_e, s) => cb(s)),
  onCatFrequency: (cb) => ipcRenderer.on('cat-frequency', (_e, hz) => cb(hz)),
  onCatMode: (cb) => ipcRenderer.on('cat-mode', (_e, mode) => cb(mode)),
  onJtcatEngineStopped: (cb) => ipcRenderer.on('jtcat-engine-stopped', () => cb()),
  // QSO commands (relayed to main renderer)
  // CAT-log sink — the popout had NO jtcatLog until 2026-07-18, so every
  // `if (window.api.jtcatLog)` guard in jtcat-popout.js silently no-opped:
  // audio-start success/failure/stall lines never reached the CAT log and
  // the blank-waterfall hunt ran blind for a whole evening. Same channel
  // the main window uses.
  jtcatLog: (msg) => ipcRenderer.send('jtcat-log', msg),
  // #463: macOS microphone permission (lib/mac-mic-access.js; main decides, off macOS a no-op).
  macMicCaptureStart: (surface) => ipcRenderer.invoke('mac-mic-capture-start', surface),
  macMicSilence: (o) => ipcRenderer.send('mac-mic-silence', o),
  onMacMicNotice: (cb) => ipcRenderer.on('mac-mic-notice', (_e, d) => cb(d)),
  jtcatReply: (data) => ipcRenderer.send('jtcat-popout-reply', data),
  jtcatCallCq: (modifier) => ipcRenderer.send('jtcat-popout-call-cq', modifier || ''),
  jtcatCancelQso: () => ipcRenderer.send('jtcat-popout-cancel-qso'),
  // { unconfirmed: true }: only the 73 for a QSO the retry cap stopped (#807).
  jtcatSkipPhase: (o) => ipcRenderer.send('jtcat-popout-skip-phase', o && o.unconfirmed ? { unconfirmed: true } : undefined),
  openQsoLog: () => ipcRenderer.send('qso-popout-open'),
  // The TODAY counter (#1421): { show, count, day } from main, the panel's totals, and its Logbook link.
  onQsosToday: (cb) => ipcRenderer.on('qsos-today', (_e, d) => cb(d)),
  qsosTodaySummary: () => ipcRenderer.invoke('qsos-today-summary'),
  qsoPopoutOpenDates: (from, to) => ipcRenderer.send('qso-popout-open-dates', { from, to }),
  jtcatSetAutoCqMode: (mode) => ipcRenderer.send('jtcat-popout-auto-cq-mode', mode),
  onJtcatAutoCqState: (cb) => ipcRenderer.on('jtcat-auto-cq-state', (_e, data) => cb(data)),
  onJtcatTxOn: (cb) => ipcRenderer.on('jtcat-tx-on', (_e, data) => cb(data)),
  onJtcatHuntStatus: (cb) => ipcRenderer.on('jtcat-hunt-status', (_e, data) => cb(data)),
  onJtcatSessionLimit: (cb) => ipcRenderer.on('jtcat-session-limit', (_e, data) => cb(data)),
  onJtcatHuntFiltersSaved: (cb) => ipcRenderer.on('jtcat-hunt-filters-saved', (_e, data) => cb(data)),
  // ARRL Field Day window — gates the seasonal "Hunt: Field Day" option +
  // FD bar controls. { active, startsAt, endsAt }.
  jtcatFdWindow: () => ipcRenderer.invoke('jtcat-fd-window'),
  // Chase target — the CQ tag / entity being chased (shared with the phone)
  jtcatSetChaseTarget: (tag) => ipcRenderer.send('jtcat-popout-set-chase-target', tag || ''),
  onJtcatChaseTarget: (cb) => ipcRenderer.on('jtcat-chase-target', (_e, data) => cb(data)),
  // ULTRACAT (tier-2 easter egg) — Full Auto CQ run mode
  onJtcatUltracat: (cb) => ipcRenderer.on('jtcat-ultracat', (_e, on) => cb(on)),
  onJtcatOnAirCall: (cb) => ipcRenderer.on('jtcat-on-air-call', (_e, call) => cb(call)),
  jtcatSetFullAutoCq: (on) => ipcRenderer.send('jtcat-popout-full-auto-cq', on),
  onJtcatFullAutoCqState: (cb) => ipcRenderer.on('jtcat-full-auto-cq-state', (_e, data) => cb(data)),
  // Map popout
  jtcatMapPopout: () => ipcRenderer.send('jtcat-map-popout'),
  // Activation window (log + map) — shown while an activation runs
  openActivationWindow: () => ipcRenderer.send('actmap-popout-open'),
  onActivationState: (cb) => ipcRenderer.on('activation-state', (_e, active) => cb(!!active)),
  // Tuning
  tune: (frequency, mode, bearing, slicePort) => ipcRenderer.send('tune', { frequency, mode, bearing, slicePort }),
  onTuneBlocked: (cb) => ipcRenderer.on('tune-blocked', (_e, msg) => cb(msg)),
  // Settings
  openWatchlistSettings: () => ipcRenderer.send('jtcat-open-watchlist-settings'),
  onWatchlistGroupsUpdated: (cb) => ipcRenderer.on('watchlist-groups-updated', (_e, groups) => cb(groups)),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  // QRZ lookup
  qrzLookup: (callsign) => ipcRenderer.invoke('qrz-lookup', callsign),
  // Theme
  onPopoutTheme: (cb) => ipcRenderer.on('jtcat-popout-theme', (_e, theme) => cb(theme)),
  // Band scope (the radio's own spectrum — FT-710 over USB) shown as a strip
  // above the audio waterfall. main runs the helper while this window watches.
  onScopeFrame: (cb) => ipcRenderer.on('scope-frame', (_e, f) => cb(f)),
  onScopeState: (cb) => ipcRenderer.on('scope-state', (_e, s) => cb(s)),
  scopeWatch: (on) => ipcRenderer.send('jtcat-scope-watch', !!on),
  scopeEnableOnRadio: () => ipcRenderer.send('scope-enable-on-radio'),
  // Spot-list highlight — receives the currently-visible POTA/WWFF callsigns
  // from the main renderer so JTCAT can color-match decode rows that match
  // what's in the filtered spot table.
  onJtcatSpotsHighlight: (cb) => ipcRenderer.on('jtcat-spots-highlight', (_e, data) => cb(data)),
  // Focus main window (for QSO editing)
  focusMain: () => ipcRenderer.send('jtcat-popout-focus-main'),
  // Window controls
  minimize: () => ipcRenderer.send('jtcat-popout-minimize'),
  maximize: () => ipcRenderer.send('jtcat-popout-maximize'),
  close: () => ipcRenderer.send('jtcat-popout-close'),
  // Zoom
  setZoom: (factor) => webFrame.setZoomFactor(factor),
  getZoom: () => webFrame.getZoomFactor(),
  // Worked-states / countries map tints (lib/worked-overlay.js attach()),
  // shared by the JTCAT window's map and the JTCAT map pop-out.
  getWorkedRoster: () => ipcRenderer.invoke('worked-roster-get'),
  onWorkedRoster: (cb) => ipcRenderer.on('worked-roster', (_e, roster) => cb(roster)),
  workedOverlayGet: () => ipcRenderer.invoke('worked-overlay-get'),
  workedOverlaySet: (patch) => ipcRenderer.send('worked-overlay-set', patch),
  workedOverlayGeo: () => ipcRenderer.invoke('worked-overlay-geo'),
  workedSync: (kind) => ipcRenderer.invoke('worked-sync', kind),
  onWorkedOverlayState: (cb) => ipcRenderer.on('worked-overlay-state', (_e, s) => cb(s)),
});
