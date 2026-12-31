const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // #463: macOS microphone permission (lib/mac-mic-access.js; main decides, off macOS a no-op).
  macMicCaptureStart: (surface) => ipcRenderer.invoke('mac-mic-capture-start', surface),
  macMicSilence: (o) => ipcRenderer.send('mac-mic-silence', o),
  onMacMicNotice: (cb) => ipcRenderer.on('mac-mic-notice', (_e, d) => cb(d)),
  // Waterfall palette (lib/waterfall-palettes.js), one setting for every waterfall window.
  getWaterfallPalette: () => ipcRenderer.invoke('get-waterfall-palette'),
  setWaterfallPalette: (id) => ipcRenderer.invoke('set-waterfall-palette', id),
  onWaterfallPalette: (cb) => ipcRenderer.on('waterfall-palette', (_e, id) => cb(id)),
  // The active rig's bands (lib/rig-bands.js): {bands: string[]|null, all}.
  rigBandsGet: () => ipcRenderer.invoke('rig-bands-get'),
  onRigBands: (cb) => ipcRenderer.on('rig-bands', (_e, d) => cb(d)),
  platform: process.platform,
  // Driving a remote shack: its SSTV waterfall bins, and "not connected".
  onSstvRemoteWfBins: (cb) => ipcRenderer.on('sstv-remote-wf-bins', (_e, bins) => cb(bins)),
  onTuneBlocked: (cb) => ipcRenderer.on('tune-blocked', (_e, msg) => cb(msg)),
  // SSTV control
  sstvEncode: (data) => ipcRenderer.send('sstv-encode', data),
  sstvStop: () => ipcRenderer.send('sstv-stop'),
  // #326: the waiting bar (Send now / Cancel) while a picture waits for a quiet frequency.
  sstvWaitSendNow: () => ipcRenderer.send('sstv-wait-send-now'),
  sstvWaitCancel: () => ipcRenderer.send('sstv-wait-cancel'),
  sstvTxComplete: () => ipcRenderer.send('sstv-tx-complete'),
  sstvAudio: (buf) => ipcRenderer.send('sstv-audio', buf),
  sstvRedecode: (opts) => ipcRenderer.send('sstv-redecode', opts),
  sstvSetSampleRate: (rate) => ipcRenderer.send('sstv-set-sample-rate', rate),
  sstvWfBins: (bins) => ipcRenderer.send('sstv-wf-bins', bins),
  // Live compose sync to ECHOCAT mobile
  sstvComposeState: (state) => ipcRenderer.send('sstv-compose-state', state),
  onSstvSendComposeState: (cb) => ipcRenderer.on('sstv-send-compose-state', () => cb()),
  // Multi-slice
  sstvStartMulti: (slices) => ipcRenderer.send('sstv-start-multi', slices),
  sstvStopMulti: () => ipcRenderer.send('sstv-stop-multi'),
  sstvSliceAudio: (sliceId, buf) => ipcRenderer.send('sstv-slice-audio', sliceId, buf),
  // SSTV events
  onSstvTxAudio: (cb) => ipcRenderer.on('sstv-tx-audio', (_e, d) => cb(d)),
  onSstvTxStatus: (cb) => ipcRenderer.on('sstv-tx-status', (_e, d) => cb(d)),
  onSstvTxImage: (cb) => ipcRenderer.on('sstv-tx-image', (_e, d) => cb(d)),
  onSstvAbortTx: (cb) => ipcRenderer.on('sstv-abort-tx', () => cb()),
  onSstvRxImage: (cb) => ipcRenderer.on('sstv-rx-image', (_e, d) => cb(d)),
  onSstvRxLine: (cb) => ipcRenderer.on('sstv-rx-line', (_e, d) => cb(d)),
  onSstvRxVis: (cb) => ipcRenderer.on('sstv-rx-vis', (_e, d) => cb(d)),
  // The callsign a station sent as FSK ID after its picture: { call, at }.
  onSstvRxFskid: (cb) => ipcRenderer.on('sstv-rx-fskid', (_e, d) => cb(d)),
  // The stored template list after main stamped identities, or after the
  // cloud merged in another machine's templates.
  onSstvTemplatesUpdate: (cb) => ipcRenderer.on('sstv-templates-update', (_e, d) => cb(d)),
  onSstvRxLockLost: (cb) => ipcRenderer.on('sstv-rx-lock-lost', (_e, d) => cb(d)),
  onSstvStatus: (cb) => ipcRenderer.on('sstv-status', (_e, d) => cb(d)),
  onSstvRxDebug: (cb) => ipcRenderer.on('sstv-rx-debug', (_e, d) => cb(d)),
  // SmartSDR Direct: VITA-49 audio frames forwarded from main so the SSTV
  // waterfall can render without depending on a Windows DAX RX device
  // (which is silent on the SmartSDR Direct path). K3SBP 2026-05-15.
  onSstvVita49Audio: (cb) => {
    // Batch-ack so main can bound the IPC backlog. See main.js audioBus.
    let _ackCount = 0;
    ipcRenderer.on('sstv-vita49-audio', (_e, frame) => {
      cb(frame);
      if (++_ackCount >= 20) {
        ipcRenderer.send('audio-ack', { channel: 'sstv-vita49-audio', count: _ackCount });
        _ackCount = 0;
      }
    });
  },
  // Gallery
  sstvGetGallery: () => ipcRenderer.invoke('sstv-get-gallery'),
  sstvOpenGalleryFolder: () => ipcRenderer.invoke('sstv-open-gallery-folder'),
  sstvKeepImage: (d) => ipcRenderer.invoke('sstv-keep-image', d),
  sstvDeleteImage: (filename) => ipcRenderer.invoke('sstv-delete-image', filename),
  sstvLoadFile: () => ipcRenderer.invoke('sstv-load-file'),
  // Redesign (2026-09-29): tuner, trip banner, meters, template context,
  // reply calls, log, template export/import.
  sstvAtuTune: () => ipcRenderer.invoke('sstv-atu-tune'),
  sstvRigStateGet: () => ipcRenderer.send('sstv-rig-state-get'),
  onSstvRigState: (cb) => ipcRenderer.on('sstv-rig-state', (_e, d) => cb(d)),
  swrGuardOverride: () => ipcRenderer.send('swr-guard-override'),
  onCatSwr: (cb) => ipcRenderer.on('cat-swr', (_e, v) => cb(v)),
  onCatSwrRatio: (cb) => ipcRenderer.on('cat-swr-ratio', (_e, v) => cb(v)),
  onCatAlc: (cb) => ipcRenderer.on('cat-alc', (_e, v) => cb(v)),
  onCatFwdPower: (cb) => ipcRenderer.on('cat-fwd-power', (_e, v) => cb(v)),
  sstvContext: () => ipcRenderer.invoke('sstv-context'),
  // The sideband for each band: { forNow, saved, note } (lib/sstv-freq.js resolveSideband).
  sstvSidebandGet: () => ipcRenderer.invoke('sstv-sideband-get'),
  sstvSidebandSet: (d) => ipcRenderer.invoke('sstv-sideband-set', d),
  onSstvSideband: (cb) => ipcRenderer.on('sstv-sideband', (_e, st) => cb(st)),
  sstvGallerySetCall: (filename, call) => ipcRenderer.invoke('sstv-gallery-set-call', { filename, call }),
  sstvLogContact: (d) => ipcRenderer.send('sstv-log-contact', d),
  sstvTemplatesExport: () => ipcRenderer.invoke('sstv-templates-export'),
  sstvTemplatesImport: () => ipcRenderer.invoke('sstv-templates-import'),
  sstvTemplatesSyncState: () => ipcRenderer.invoke('sstv-templates-sync-state'),
  sstvTemplatesSyncNow: () => ipcRenderer.invoke('sstv-templates-sync-now'),
  onSstvTemplatesSyncState: (cb) => ipcRenderer.on('sstv-templates-sync-state', (_e, d) => cb(d)),
  // SSTV style packs (lib/sstv-packs.js). list() entries: { id, name, version,
  // season, by, minApp, inSeason, bundled, installed, available,
  // updateAvailable, compatible, size, claimed, active }. get() returns
  // { pack, fonts: [{ family, file, bytes: Uint8Array }] } or null.
  sstvPacksList: () => ipcRenderer.invoke('sstv-packs-list'),
  sstvPackGet: (id) => ipcRenderer.invoke('sstv-pack-get', id),
  sstvPackClaim: (id) => ipcRenderer.invoke('sstv-pack-claim', id),
  sstvPackUnclaim: (id) => ipcRenderer.invoke('sstv-pack-unclaim', id),
  sstvPackSetActive: (id) => ipcRenderer.invoke('sstv-pack-set-active', id),
  onSstvPacksChanged: (cb) => ipcRenderer.on('sstv-packs-changed', (_e, list) => cb(list)),
  // Audio devices
  enumerateAudioDevices: () => navigator.mediaDevices.enumerateDevices()
    .then(d => d.filter(x => x.kind === 'audioinput' || x.kind === 'audiooutput')
    .map(x => ({ deviceId: x.deviceId, label: x.label, kind: x.kind }))),
  // Tuning
  tune: (frequency, mode, bearing, slicePort) => ipcRenderer.send('tune', { frequency, mode, bearing, slicePort }),
  // Settings
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  // Radio frequency updates
  onCatFrequency: (cb) => ipcRenderer.on('cat-frequency', (_e, hz) => cb(hz)),
  onCatMode: (cb) => ipcRenderer.on('cat-mode', (_e, mode) => cb(mode)),
  // Re-QSY when the SSTV popout is reopened/refocused (main re-requests the tune)
  onRefocusQsy: (cb) => ipcRenderer.on('sstv-refocus-qsy', (_e, target) => cb(target || null)),
  // Theme
  onPopoutTheme: (cb) => ipcRenderer.on('sstv-popout-theme', (_e, theme) => cb(theme)),
  // Window controls
  minimize: () => ipcRenderer.send('sstv-popout-minimize'),
  maximize: () => ipcRenderer.send('sstv-popout-maximize'),
  close: () => ipcRenderer.send('sstv-popout-close'),
  // Zoom
  setZoom: (factor) => webFrame.setZoomFactor(factor),
  getZoom: () => webFrame.getZoomFactor(),
});
