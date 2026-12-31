const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // The active rig's bands (lib/rig-bands.js): {bands: string[]|null, all}.
  rigBandsGet: () => ipcRenderer.invoke('rig-bands-get'),
  onRigBands: (cb) => ipcRenderer.on('rig-bands', (_e, d) => cb(d)),
  platform: process.platform,
  // The tuning step, synced with the Band Scope and every ECHOCAT device.
  tuneStepGet: () => ipcRenderer.invoke('tune-step-get'),
  setTuneStep: (hz) => ipcRenderer.send('tune-step-set', Number(hz)),
  onTuneStep: (cb) => ipcRenderer.on('tune-step', (_e, hz) => cb(hz)),
  // Step tuning lands on multiples of the step (#1290).
  tuneSnapGet: () => ipcRenderer.invoke('tune-snap-get'),
  setTuneSnap: (on) => ipcRenderer.send('tune-snap-set', on === true),
  onTuneSnap: (cb) => ipcRenderer.on('tune-snap', (_e, on) => cb(on)),
  tune: (frequency, mode, bearing) => ipcRenderer.send('tune', { frequency, mode, bearing }),
  // A band button or typed frequency: in voice SSB main picks the band's sideband (#445).
  tuneByBand: (frequency) => ipcRenderer.send('tune', { frequency, pickSideband: true }),
  // A band button's destination: the radio's last frequency on that band, or the preset (#680).
  bandJumpTarget: (frequency) => ipcRenderer.invoke('band-jump-target', frequency),
  // Favourites (#329): starred Landmarks and Channels, as one tune list.
  favoritesGet: () => ipcRenderer.invoke('favorites-get'),
  onFavorites: (cb) => ipcRenderer.on('favorites', (_e, st) => cb(st)),
  setVfoLock: (locked) => ipcRenderer.send('vfo-set-lock', locked),
  onVfoLockState: (cb) => ipcRenderer.on('vfo-lock-state', (_e, locked) => cb(locked)),
  onTuneBlocked: (cb) => ipcRenderer.on('tune-blocked', (_e, msg) => cb(msg)),
  onSwrGuardState: (cb) => ipcRenderer.on('vfo-swr-guard-state', (_e, st) => cb(st)),
  swrGuardOverride: () => ipcRenderer.send('swr-guard-override'),
  setMode: (mode) => ipcRenderer.send('vfo-set-mode', mode),
  // The picked mode went to the radio as another one (a setting): { mode, message }.
  onModeChanged: (cb) => ipcRenderer.on('vfo-mode-changed', (_e, d) => cb(d)),
  setFilterWidth: (hz, mode) => ipcRenderer.send('vfo-set-filter-width', hz, mode),
  // rig-control is registered with ipcMain.handle (main.js), so it must be
  // invoked, not sent — a bare .send has no listener and is silently dropped,
  // which is why the popout's ATU / NB / custom-CAT buttons did nothing. Match
  // the main-window preload (preload.js). Fire-and-forget: callers don't await.
  rigControl: (data) => ipcRenderer.invoke('rig-control', data),
  sendCustomCat: (cmd) => ipcRenderer.invoke('rig-control', { action: 'send-custom-cat', command: cmd }),
  sendCwText: (text) => ipcRenderer.send('send-cw-text', text),
  // A macro's variables for this call, from the main window (#1483). null = no answer.
  cwMacroVars: (call) => ipcRenderer.invoke('cw-macro-vars', call),
  cwCancel: () => ipcRenderer.send('cw-cancel'),
  cwSetWpm: (wpm) => ipcRenderer.send('cw-set-wpm', wpm),
  // Synced CW speed pushed by main.js applyCwWpm when WPM changes elsewhere
  // (phone or the main window). Display-only: do NOT re-send from here.
  onLogPopoutCallsign: (cb) => ipcRenderer.on('log-popout-callsign', (_e, call) => cb(call)),
  onCwWpmChanged: (cb) => ipcRenderer.on('cw-wpm-changed', (_e, wpm) => cb(wpm)),
  voiceMacroPtt: (state) => ipcRenderer.send('voice-macro-ptt', state),
  // SCU-LAN10 (#227): the macro, decoded here at 16 kHz, goes over the LAN;
  // main keys the radio and says 'stop-voice-macro' when it is out.
  voiceMacroLan: (payload) => ipcRenderer.send('voice-macro-lan', payload),
  onStopVoiceMacro: (cb) => ipcRenderer.on('stop-voice-macro', () => cb()),
  // Naked PTT (manual PTT button, no audio bridge). Distinct from
  // voiceMacroPtt so SSB-over-DATA doesn't disable the rig's hand mic
  // when the user is just keying TX from the popout button.
  nakedPtt: (state) => ipcRenderer.send('naked-ptt', state),
  // #770: a logger keyed over Logger CAT on the Yaesu LAN — press this window's PTT.
  onExternalPtt: (cb) => ipcRenderer.on('external-ptt', (_e, d) => cb(d)),
  // ...and the window would not press it (its PTT is held, or the SWR guard).
  externalPttRefused: (why) => ipcRenderer.send('external-ptt-refused', why),
  // #170: what the PC mic did on a PTT press (device, output, level) → one log line.
  vfoPttMicReport: (r) => ipcRenderer.send('vfo-ptt-mic-report', r),
  // #247: POTACAT switched the radio on — reopen the radio audio once its
  // USB CODEC is back; and the one log line when it was reopened.
  onRadioPowerOn: (cb) => ipcRenderer.on('vfo-radio-power-on', () => cb()),
  vfoAudioReattached: (r) => ipcRenderer.send('vfo-audio-reattached', r),
  // Driving a remote shack: the shack released PTT (or a key-down was refused
  // with the link down) — the button must let go.
  onRemotePttReleased: (cb) => ipcRenderer.on('remote-client-ptt-released', (_e, info) => cb(info || {})),
  openLogForm: () => ipcRenderer.send('vfo-open-log'),
  openWebSdrSettings: () => ipcRenderer.send('vfo-open-websdr-settings'),
  setAlwaysOnTop: (on) => ipcRenderer.send('vfo-set-always-on-top', on),
  // Mini VFO: shrink to a strip of `height` px, or grow back (main remembers the full size).
  setVfoCompact: (on, height, save, width, fit) => ipcRenderer.send('vfo-set-compact', { on: !!on, height: Number(height) || 0, save: save !== false, width: Number(width) || 0, fit: !!fit }),
  // Small VFO Scan: start or stop the main window's spot scan (or the phone's).
  scanToggle: () => ipcRenderer.send('vfo-scan-toggle'),
  onScanState: (cb) => ipcRenderer.on('vfo-scan-state', (_e, d) => cb(d)),
  voiceMacroList: () => ipcRenderer.invoke('voice-macro-list'),
  voiceMacroLoad: (idx) => ipcRenderer.invoke('voice-macro-load', idx),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  onRadioState: (cb) => ipcRenderer.on('vfo-radio-state', (_e, data) => cb(data)),
  onSmeter: (cb) => ipcRenderer.on('cat-smeter', (_e, val) => cb(val)),
  onSwr: (cb) => ipcRenderer.on('cat-swr', (_e, val) => cb(val)),
  onSwrRatio: (cb) => ipcRenderer.on('cat-swr-ratio', (_e, val) => cb(val)),
  onFwdPower: (cb) => ipcRenderer.on('cat-fwd-power', (_e, val) => cb(val)),
  // Other-VFO frequency while split is on (0 = hide the TX line).
  onCatFreqOther: (cb) => ipcRenderer.on('cat-freq-other', (_e, v) => cb(v)),
  onAlc: (cb) => ipcRenderer.on('cat-alc', (_e, val) => cb(val)),
  // PC-side TX peak forwarded from the hidden remote-audio bridge — lets the
  // VFO popout's TX meter cover ECHOCAT phone audio in addition to the local
  // voice-macro / PTT-Mic paths it already meters directly.
  onTxMeter: (cb) => ipcRenderer.on('vfo-popout-tx-meter', (_e, peak) => cb(peak)),
  onTxState: (cb) => ipcRenderer.on('remote-tx-state', (_e, state) => cb(state)),
  onSolarData: (cb) => ipcRenderer.on('solar-data', (_e, data) => cb(data)),
  onTunedSpot: (cb) => ipcRenderer.on('vfo-tuned-spot', (_e, spot) => cb(spot)),
  kiwiConnect: (opts) => ipcRenderer.send('kiwi-connect', opts),
  kiwiDisconnect: () => ipcRenderer.send('kiwi-disconnect'),
  onKiwiStatus: (cb) => ipcRenderer.on('kiwi-status', (_e, s) => cb(s)),
  onKiwiAudio: (cb) => ipcRenderer.on('kiwi-audio', (_e, d) => cb(d)),
  onSmartSdrAudio: (cb) => {
    // Batch-ack so main can bound the IPC backlog. See main.js audioBus.
    // Ack receipt, decoupled from cb, with a periodic flush so a slow/
    // throwing handler can't freeze the credit and wedge main into
    // dropping every frame (see preload-remote-audio.js, 2026-06-14).
    let _ackCount = 0;
    const flush = () => {
      if (_ackCount > 0) {
        ipcRenderer.send('audio-ack', { channel: 'smartsdr-audio-frame', count: _ackCount });
        _ackCount = 0;
      }
    };
    ipcRenderer.on('smartsdr-audio-frame', (_e, d) => {
      if (++_ackCount >= 8) flush();
      try { cb(d); } catch (e) { /* one bad frame must not stop acking */ }
    });
    setInterval(flush, 250);
  },
  onTheme: (cb) => ipcRenderer.on('vfo-popout-theme', (_e, theme) => cb(theme)),
  // Voice macro labels or recordings changed (Settings, a recording, the phone).
  onVoiceMacrosChanged: (cb) => ipcRenderer.on('voice-macros-changed', () => cb()),
  // Live profile-list updates pushed by main when ECHOCAT phone (or another
  // window) edits settings.vfoProfiles. Fires after a save() or delete on
  // the phone-side widget; lets the popout re-render without a manual reload.
  onVfoProfilesChanged: (cb) => ipcRenderer.on('vfo-profiles-changed', (_e, list) => cb(list)),
  // Rig presets (TX power / RF gain / AF gain sets, lib/rig-presets.js)
  rigPresetsGet: () => ipcRenderer.invoke('rig-presets-get'),
  rigPresetsSave: (data) => ipcRenderer.invoke('rig-presets-save', data),
  rigPresetsApply: (id) => ipcRenderer.invoke('rig-presets-apply', id),
  onRigPresetsChanged: (cb) => ipcRenderer.on('rig-presets-changed', (_e, payload) => cb(payload)),
  minimize: () => ipcRenderer.send('vfo-popout-minimize'),
  maximize: () => ipcRenderer.send('vfo-popout-maximize'),
  close: () => ipcRenderer.send('vfo-popout-close'),
  // PC-mic PTT path: the VFO popout captures from a local mic and needs
  // to feed the same VITA-49 dax_tx / K4 Opus pipeline the ECHOCAT
  // bridge uses for the iOS mic stream. Reusing the dax-tx-chunk IPC
  // means main doesn't care which window sent the chunks.
  daxTxChunk: (samples) => ipcRenderer.send('dax-tx-chunk', samples),
  // TX EQ + compressor — shared state with the bridge + Settings dialog.
  // setTxEq persists + broadcasts to bridge + VFO; onTxEqUpdate hydrates
  // the VFO's UI when state changes from any source (Settings dropdown,
  // iOS WS, this popout's own controls).
  setTxEq: (eqConfig) => ipcRenderer.send('tx-eq-set', eqConfig),
  onTxEqUpdate: (cb) => ipcRenderer.on('tx-eq-update', (_e, eqConfig) => cb(eqConfig)),
  // Persist the current EQ state as the per-rig default for whichever
  // rig profile is active right now. Main looks at settings.activeRigId
  // and stamps the EQ fields onto that rig entry in settings.rigs.
  saveTxEqRigDefault: (eqConfig) => ipcRenderer.invoke('tx-eq-save-rig-default', eqConfig),
});
