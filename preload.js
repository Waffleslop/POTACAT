const { contextBridge, ipcRenderer, shell, webFrame } = require('electron');

// Note: preload runs sandboxed (Electron default with contextIsolation +
// nodeIntegration:false). Only the `electron` module is requireable —
// Node built-ins like `path`, `fs`, `http` are NOT available here. Anything
// that needs those has to live in main and reach the renderer via IPC.

contextBridge.exposeInMainWorld('api', {
  cwAchievements: request => ipcRenderer.invoke('cw-achievements', request),
  onCwAchievements: callback => ipcRenderer.on('cw-achievements-update', (_event, state) => callback(state)),
  // Waterfall palette (lib/waterfall-palettes.js), one setting for every waterfall window.
  getWaterfallPalette: () => ipcRenderer.invoke('get-waterfall-palette'),
  setWaterfallPalette: (id) => ipcRenderer.invoke('set-waterfall-palette', id),
  onWaterfallPalette: (cb) => ipcRenderer.on('waterfall-palette', (_e, id) => cb(id)),
  // The active rig's bands (lib/rig-bands.js): {bands: string[]|null, all}.
  rigBandsGet: () => ipcRenderer.invoke('rig-bands-get'),
  onRigBands: (cb) => ipcRenderer.on('rig-bands', (_e, d) => cb(d)),
  // A Tuner Memories run changed a rig's no-match bands (rig.atuBands)
  onRigAtuBands: (cb) => ipcRenderer.on('rig-atu-bands', (_e, d) => cb(d)),
  // The listening SDR: connected (you hear it), kind, and reach (what it can
  // receive) — the Landmarks tab shows stations the SDR can hear (lib/listen-source.js).
  onKiwiStatus: (cb) => ipcRenderer.on('kiwi-status', (_e, s) => cb(s)),
  rigBandsNative: (model) => ipcRenderer.invoke('rig-bands-native', model),
  rotorBandChoices: () => ipcRenderer.invoke('rotor-band-choices'),
  platform: process.platform,
  openExternal: (url) => ipcRenderer.send('open-external', url),
  pairRedeemUrl: (url) => ipcRenderer.invoke('pair-redeem-url', url),
  guestPassRedeem: (input) => ipcRenderer.invoke('guest-pass-redeem', input),
  onGuestPassRedeemed: (cb) => ipcRenderer.on('guest-pass-redeemed', (_e, r) => cb(r)),
  copyToClipboard: (text) => ipcRenderer.invoke('copy-to-clipboard', text),
  onSpots: (cb) => ipcRenderer.on('spots', (_e, data) => cb(data)),
  onSpotsError: (cb) => ipcRenderer.on('spots-error', (_e, msg) => cb(msg)),
  onCatStatus: (cb) => ipcRenderer.on('cat-status', (_e, s) => cb(s)),
  // `origin` captures the renderer-side call stack so a stray QSY (e.g. the
  // 33 MHz jump) can be traced to its exact caller in the main-process log.
  tune: (frequency, mode, bearing, slicePort) => ipcRenderer.send('tune', { frequency, mode, bearing, slicePort, origin: (new Error()).stack }),
  // A band button: in voice SSB main picks the band's sideband (#445).
  tuneByBand: (frequency) => ipcRenderer.send('tune', { frequency, pickSideband: true, origin: (new Error()).stack }),
  // A band button's destination: the radio's last frequency on that band, or the preset (#680).
  bandJumpTarget: (frequency) => ipcRenderer.invoke('band-jump-target', frequency),
  onTuneBlocked: (cb) => ipcRenderer.on('tune-blocked', (_e, msg) => cb(msg)),
  // Generic main→renderer toast ({message, warn?, duration?}) — radio-link
  // transitions etc. Rendered via showLogToast in app.js.
  onAppNotice: (cb) => ipcRenderer.on('app-notice', (_e, data) => cb(data)),
  onTxAudioInputAsk: (cb) => ipcRenderer.on('tx-audio-input-ask', (_e, data) => cb(data)),
  setTxAudioInput: (data) => ipcRenderer.invoke('set-tx-audio-input', data),
  // A QSO reached the log, whatever path logged it (saveQsoRecord is the one
  // choke point). Drives the QSO-logged chime.
  onQsoLogged: (cb) => ipcRenderer.on('qso-logged', (_e, q) => cb(q)),
  // A JTCAT chime to play ({ sound }): a station calls me, or TX stopped by itself.
  onJtcatChime: (cb) => ipcRenderer.on('jtcat-chime', (_e, d) => cb(d)),
  // Prior contacts card (#154): the log index and the worked grid for one call, no QRZ.
  priorContacts: (call) => ipcRenderer.invoke('prior-contacts', call),
  // SWR-guard latch override ("TX anyway") — clears the tripped state.
  swrGuardOverride: () => ipcRenderer.send('swr-guard-override'),
  onSmartSdrUnreachable: (cb) => ipcRenderer.on('smartsdr-unreachable', (_e, data) => cb(data)),
  onSmartSdrReachable: (cb) => ipcRenderer.on('smartsdr-reachable', () => cb()),
  onExternalAtuStart: (cb) => ipcRenderer.on('external-atu-start', (_e, d) => cb(d)),
  onExternalAtuComplete: (cb) => ipcRenderer.on('external-atu-complete', () => cb()),
  externalAtuCancel: () => ipcRenderer.send('external-atu-cancel'),
  // Rig editor: can POTACAT set this rig's power for the RF-sense tune, and was the own-power question answered
  extAtuOwnPowerState: (q) => ipcRenderer.invoke('ext-atu-own-power-state', q),
  extAtuOwnPowerForget: (rigId) => ipcRenderer.invoke('ext-atu-own-power-forget', rigId),
  rotateTo: (azimuth) => ipcRenderer.send('rotate-to', azimuth),
  // Scan on/off sync with ECHOCAT mobile (scan-state-sync-desktop)
  scanStateChanged: (scanning) => ipcRenderer.send('scan-state-changed', scanning),
  scanControlSend: (action) => ipcRenderer.send('scan-control-send', action),
  onRemoteScanControl: (cb) => ipcRenderer.on('remote-scan-control', (_e, d) => cb(d)),
  onRemotePeerScanState: (cb) => ipcRenderer.on('remote-peer-scan-state', (_e, d) => cb(d)),
  refresh: () => ipcRenderer.send('refresh'),
  getSdrDirectory: () => ipcRenderer.invoke('get-sdr-directory'),
  getContests: () => ipcRenderer.invoke('get-contests'),
  onContestsUpdated: (cb) => ipcRenderer.on('contests-updated', () => cb()),
  openContestUrl: (url) => ipcRenderer.send('open-contest-url', url),
  // ECHOCAT mobile-app pairing
  echocatCreatePairingQr: (opts) => ipcRenderer.invoke('echocat-create-pairing-qr', opts || {}),
  echocatListPairedDevices: () => ipcRenderer.invoke('echocat-list-paired-devices'),
  echocatRevokeDevice: (deviceId) => ipcRenderer.invoke('echocat-revoke-device', deviceId),
  echocatRenameDevice: (deviceId, name) => ipcRenderer.invoke('echocat-rename-device', deviceId, name),
  echocatSetDeviceTrusted: (deviceId, trusted) => ipcRenderer.invoke('echocat-set-device-trusted', deviceId, trusted),
  // Persistent share-link API (Settings → Remote Access → Share Access).
  // Distinct from echocatCreatePairingQr — these tokens survive a restart
  // and support 1h / 24h / 7d / 30d TTLs for emailed pair links.
  pairLinkCreate: (opts) => ipcRenderer.invoke('pair-link-create', opts || {}),
  pairLinkList: () => ipcRenderer.invoke('pair-link-list'),
  pairLinkRevoke: (token) => ipcRenderer.invoke('pair-link-revoke', token),
  // Simpler pairing: the Pair my device screen (main.js pairing-screen-open).
  pairingScreenOpen: () => ipcRenderer.invoke('pairing-screen-open'),
  pairingScreenClose: () => ipcRenderer.send('pairing-screen-close'),
  // The first run's Cloud step: an anonymous onboarding event (main decides whether it is sent).
  onboardingEvent: (event) => ipcRenderer.send('onboarding-event', event),
  onPairingScreenUpdate: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('pairing-screen-update', handler);
    return () => ipcRenderer.removeListener('pairing-screen-update', handler);
  },
  onPairingScreenDone: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('pairing-screen-done', handler);
    return () => ipcRenderer.removeListener('pairing-screen-done', handler);
  },
  onPairLinksUpdated: (cb) => {
    const handler = (_e, list) => cb(list);
    ipcRenderer.on('pair-links-updated', handler);
    return () => ipcRenderer.removeListener('pair-links-updated', handler);
  },
  // ─── Laptop side: paired shacks (connection targets) ──────────────
  // These are populated when the user opens an emailed pair link or
  // scans a QR; the redemption stores a deviceToken locally so this
  // desktop can dial the shack later. Token is never returned to the
  // renderer — only display fields.
  connectionTargetsList: () => ipcRenderer.invoke('connection-targets-list'),
  connectionTargetsRename: (id, name) => ipcRenderer.invoke('connection-targets-rename', id, name),
  connectionTargetsRemove: (id) => ipcRenderer.invoke('connection-targets-remove', id),
  // Pass null to switch back to the local rig.
  connectionTargetsActivate: (id) => ipcRenderer.invoke('connection-targets-activate', id),
  connectionTargetsRepair: (id) => ipcRenderer.invoke('connection-targets-repair', id),
  connectionTargetsGetStatus: () => ipcRenderer.invoke('connection-targets-get-status'),
  // Remote-shack audio (desktop-as-client answerer; remote-desktop Phase 2).
  // Start/stop listening to the remote rig's audio (and sending mic for PTT);
  // remoteClientAudioPtt toggles the mic + keys the shack during transmit.
  remoteClientAudioStart: () => ipcRenderer.invoke('remote-client-audio-start'),
  remoteClientAudioStop: () => ipcRenderer.invoke('remote-client-audio-stop'),
  remoteClientAudioPtt: (on) => ipcRenderer.send('remote-client-audio-ptt', on),
  remoteClientAudioReclaim: () => ipcRenderer.invoke('remote-client-audio-reclaim'),
  // mDNS discovery of nearby POTACAT shacks for welcome-screen "we
  // found a shack on your network" and Remote-Radios "+ Add new"
  // same-LAN add. Returns [{name, host, port, fingerprint, rigModel, …}].
  discoverShacks: () => ipcRenderer.invoke('discover-shacks'),
  // Tap-to-pair against a discovered shack — operator clicks Approve
  // on the shack's screen, response carries deviceToken which we
  // persist into settings.connectionTargets[].
  pairRequestDiscovered: (target) => ipcRenderer.invoke('pair-request-discovered', target),
  // Cloud-attested auto-pair (Path 1, v1.9). cloudFindShacks lists
  // shacks registered to the signed-in account; cloudPairShack does
  // a one-click pair against a chosen one. No Approve modal, no QR.
  cloudFindShacks: () => ipcRenderer.invoke('cloud-find-shacks'),
  cloudPairShack: (shackDeviceId) => ipcRenderer.invoke('cloud-pair-shack', shackDeviceId),
  // Live state from the RemoteClient.
  onRemoteClientStatus: (cb) => {
    const handler = (_e, s) => cb(s);
    ipcRenderer.on('remote-client-status', handler);
    return () => ipcRenderer.removeListener('remote-client-status', handler);
  },
  // The shack released PTT (its safety timeout / its radio link dropped) or a
  // key-down was refused with the link down: let go of every PTT button.
  // The shack this desktop is driving: name, leg, round trip, its rigs.
  remoteShackInfo: () => ipcRenderer.invoke('remote-shack-info'),
  remoteShackSwitchRig: (rigId) => ipcRenderer.invoke('remote-shack-switch-rig', rigId),
  remoteShackAudioGet: () => ipcRenderer.invoke('remote-shack-audio-get'),
  remoteVoiceMacros: () => ipcRenderer.invoke('remote-voice-macros'),
  remoteVoiceMacroPlay: (idx) => ipcRenderer.invoke('remote-voice-macro-play', idx),
  onRemoteVoiceMacros: (cb) => {
    const handler = (_e, v) => cb(v || null);
    ipcRenderer.on('remote-voice-macros', handler);
    return () => ipcRenderer.removeListener('remote-voice-macros', handler);
  },
  remoteShackAudioSet: (patch) => ipcRenderer.invoke('remote-shack-audio-set', patch),
  onRemoteShackInfo: (cb) => {
    const handler = (_e, info) => cb(info || {});
    ipcRenderer.on('remote-shack-info', handler);
    return () => ipcRenderer.removeListener('remote-shack-info', handler);
  },
  onRemoteClientPttReleased: (cb) => {
    const handler = (_e, info) => cb(info || {});
    ipcRenderer.on('remote-client-ptt-released', handler);
    return () => ipcRenderer.removeListener('remote-client-ptt-released', handler);
  },
  // Guest Pass: the owner took the radio back ({paused:true}) or handed it
  // back ({paused:false}). #541
  // Guest Pass state from the station ({state, reason, endsAt, takeAt?,
  // message?, device?, owner, targetId}) and "Use it here instead". #541 step 2
  onRemotePassState: (cb) => {
    const handler = (_e, info) => cb(info || {});
    ipcRenderer.on('remote-pass-state', handler);
    return () => ipcRenderer.removeListener('remote-pass-state', handler);
  },
  remotePassClaim: () => ipcRenderer.invoke('remote-pass-claim'),
  remotePassTakeBack: () => ipcRenderer.invoke('remote-pass-take-back'),
  onRemotePassHold: (cb) => {
    const handler = (_e, info) => cb(info || {});
    ipcRenderer.on('remote-pass-hold', handler);
    return () => ipcRenderer.removeListener('remote-pass-hold', handler);
  },
  onRemoteClientDisplaced: (cb) => {
    const handler = (_e, info) => cb(info);
    ipcRenderer.on('remote-client-displaced', handler);
    return () => ipcRenderer.removeListener('remote-client-displaced', handler);
  },
  // Architecture B (v1.9): the host couldn't deliver a forwarded QSO
  // (no capability, ws dropped, etc). Renderer must show a loud,
  // dismiss-by-user modal with the full QSO details so the operator
  // can write the contact down by hand. Casey's hard rule (2026-06-05):
  // a guest's QSO never falls back to the owner's logbook.
  onLogError: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('log-error', handler);
    return () => ipcRenderer.removeListener('log-error', handler);
  },
  onConnectionTargetsUpdated: (cb) => {
    const handler = (_e, list) => cb(list);
    ipcRenderer.on('connection-targets-updated', handler);
    return () => ipcRenderer.removeListener('connection-targets-updated', handler);
  },
  onPairLinkRedeemed: (cb) => {
    const handler = (_e, result) => cb(result);
    ipcRenderer.on('pair-link-redeemed', handler);
    return () => ipcRenderer.removeListener('pair-link-redeemed', handler);
  },
  echocatTailscaleStatus: () => ipcRenderer.invoke('echocat-tailscale-status'),
  echocatIssueTailscaleCert: () => ipcRenderer.invoke('echocat-issue-tailscale-cert'),
  echocatPickFile: (opts) => ipcRenderer.invoke('echocat-pick-file', opts || {}),
  echocatRestartAudio: () => ipcRenderer.invoke('echocat-restart-audio'),
  // Remote Launcher install / uninstall / status — exposes the install
  // dance previously buried in scripts/launcher-install.js as a UI button.
  launcherInstall: () => ipcRenderer.invoke('launcher-install'),
  launcherUninstall: () => ipcRenderer.invoke('launcher-uninstall'),
  launcherSetViaCloud: (on) => ipcRenderer.invoke('launcher-set-via-cloud', on),
  launcherDiag: () => ipcRenderer.invoke('launcher-diag'),
  launcherStatus: () => ipcRenderer.invoke('launcher-status'),
  launcherStart: () => ipcRenderer.invoke('launcher-start'),
  // --- ALSA bridge (Linux-only; resolves false / [] on Win+Mac) ----------
  // Exposed for Linux SDR users who need to pick raw hw:/plughw: subdevices
  // that Chromium's enumerateDevices hides. The capture flow is opt-in: the
  // renderer's audio-device dropdown merges these entries in alongside the
  // browser's list, and the consumer (FT8/SSTV/ECHOCAT mic) starts a session
  // when the user actually picks one.
  alsaAvailable: () => ipcRenderer.invoke('alsa-available'),
  alsaListDevices: () => ipcRenderer.invoke('alsa-list-devices'),
  alsaLoadError: () => ipcRenderer.invoke('alsa-load-error'),
  alsaStartCapture: (opts) => ipcRenderer.invoke('alsa-start-capture', opts || {}),
  alsaStopCapture: (sessionId) => ipcRenderer.invoke('alsa-stop-capture', sessionId),
  onAlsaAudioChunk: (channel, cb) => {
    // Multi-session: caller passes the channel name returned from
    // alsaStartCapture so concurrent streams demux cleanly. Returns a
    // function the caller invokes to unsubscribe (no leaks across stops).
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  onEchocatPairedDevices: (cb) => ipcRenderer.on('echocat-paired-devices', (_e, list) => cb(list)),
  pairPopoutOpen: () => ipcRenderer.send('pair-popout-open'),
  // --- POTACAT Cloud (one-tap remote tunnel) ---
  cloudTunnelGetState: () => ipcRenderer.invoke('cloud-tunnel-get-state'),
  cloudTunnelEnable: (opts) => ipcRenderer.invoke('cloud-tunnel-enable', opts || {}),
  cloudTunnelShacks: () => ipcRenderer.invoke('cloud-tunnel-shacks'),
  cloudTunnelRemoveShack: (deviceId) => ipcRenderer.invoke('cloud-tunnel-remove-shack', deviceId),
  cloudTunnelDisable: () => ipcRenderer.invoke('cloud-tunnel-disable'),
  cloudTunnelRemoveAddress: () => ipcRenderer.invoke('cloud-tunnel-remove-address'),
  cloudTunnelDiagnostics: () => ipcRenderer.invoke('cloud-tunnel-diagnostics'),
  // ECHOCAT listener state (bind / TLS outcome) — the tunnel origin.
  echocatServerStateGet: () => ipcRenderer.invoke('echocat-server-state-get'),
  onEchocatServerState: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('echocat-server-state', handler);
    return () => ipcRenderer.removeListener('echocat-server-state', handler);
  },
  onCloudTunnelState: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('cloud-tunnel-state', handler);
    return () => ipcRenderer.removeListener('cloud-tunnel-state', handler);
  },
  // --- POTACAT Guest Pass enforcement (#43) ---
  passEnforcementGetState: () => ipcRenderer.invoke('pass-enforcement-get-state'),
  passEnforcementLoad: (code) => ipcRenderer.invoke('pass-enforcement-load', code),
  passEnforcementEnd: (reason) => ipcRenderer.invoke('pass-enforcement-end', reason),
  passTakeOver: () => ipcRenderer.invoke('pass-take-over'),
  passGiveBack: () => ipcRenderer.invoke('pass-give-back'),
  // Share My Rig's owner controls (#200).
  passOwnerGet: () => ipcRenderer.invoke('pass-owner-get'),
  passOwnerTake: (opts) => ipcRenderer.invoke('pass-owner-take', opts),
  passOwnerCancelTake: () => ipcRenderer.invoke('pass-owner-cancel-take'),
  passOwnerGiveBack: () => ipcRenderer.invoke('pass-owner-give-back'),
  onPassOwnerControls: (cb) => ipcRenderer.on('pass-owner-controls', (_e, c) => cb(c)),
  onPassEnforcementState: (cb) => {
    const handler = (_e, status) => cb(status);
    ipcRenderer.on('pass-enforcement-state', handler);
    return () => ipcRenderer.removeListener('pass-enforcement-state', handler);
  },
  onPassEnforcementExpiring: (cb) => {
    const handler = (_e, info) => cb(info);
    ipcRenderer.on('pass-enforcement-expiring', handler);
    return () => ipcRenderer.removeListener('pass-enforcement-expiring', handler);
  },
  onPassEnforcementEnded: (cb) => {
    const handler = (_e, info) => cb(info);
    ipcRenderer.on('pass-enforcement-ended', handler);
    return () => ipcRenderer.removeListener('pass-enforcement-ended', handler);
  },
  onPassCatBlocked: (cb) => {
    const handler = (_e, info) => cb(info);
    ipcRenderer.on('pass-cat-blocked', handler);
    return () => ipcRenderer.removeListener('pass-cat-blocked', handler);
  },
  onCatTuneUnconfirmed: (cb) => {
    const handler = (_e, info) => cb(info);
    ipcRenderer.on('cat-tune-unconfirmed', handler);
    return () => ipcRenderer.removeListener('cat-tune-unconfirmed', handler);
  },
  // --- Guest Pass issue/list/revoke (desktop UI under ECHOCAT) ---
  passesIssue: (body) => ipcRenderer.invoke('passes-issue', body),
  passesList: () => ipcRenderer.invoke('passes-list'),
  passesRevoke: (code) => ipcRenderer.invoke('passes-revoke', code),
  passesQrPng: (text) => ipcRenderer.invoke('passes-qr-png', text),
  apiKeysList: () => ipcRenderer.invoke('api-keys-list'),
  apiKeysCreate: (body) => ipcRenderer.invoke('api-keys-create', body),
  apiKeysRevoke: (id) => ipcRenderer.invoke('api-keys-revoke', id),
  embedSettingsGet: () => ipcRenderer.invoke('embed-settings-get'),
  embedSettingsPut: (isPublic) => ipcRenderer.invoke('embed-settings-put', isPublic),
  cloudForgotPassword: (email) => ipcRenderer.invoke('cloud-forgot-password', email),
  cloudRequestAccountDeletion: () => ipcRenderer.invoke('cloud-request-account-deletion'),
  onOpenSettingsPanel: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('open-settings-panel', handler);
    return () => ipcRenderer.removeListener('open-settings-panel', handler);
  },
  getSettings: () => ipcRenderer.invoke('get-settings'),
  probeTciRig: (target) => ipcRenderer.invoke('probe-tci-rig', target),
  getRigModels: () => ipcRenderer.invoke('get-rig-models'),
  getRigSetupNotes: (q) => ipcRenderer.invoke('get-rig-setup-notes', q),
  getPacketRigMode: (q) => ipcRenderer.invoke('get-packet-rig-mode', q),
  getRigPowerOffInfo: (q) => ipcRenderer.invoke('get-rig-power-off-info', q),
  icomScopeCapture: () => ipcRenderer.invoke('icom-scope-capture'),
  sdrconnectProbe: (host, port) => ipcRenderer.invoke('sdrconnect-probe', { host, port }),
  stationSetupGet: (rigId) => ipcRenderer.invoke('station-setup-get', rigId),
  stationSetupReport: (q) => ipcRenderer.invoke('station-setup-report', q),
  stationSetupAction: (q) => ipcRenderer.invoke('station-setup-action', q),
  stationSetupSharePreview: (q) => ipcRenderer.invoke('station-setup-share-preview', q),
  stationSetupShareSend: (q) => ipcRenderer.invoke('station-setup-share-send', q),
  onEchocatReviewAsk: (cb) => ipcRenderer.on('echocat-review-ask', (_e, d) => cb(d)),
  echocatReviewShown: () => ipcRenderer.send('echocat-review-shown'),
  echocatReviewDeferred: () => ipcRenderer.send('echocat-review-deferred'),
  echocatReviewAction: (q) => ipcRenderer.send('echocat-review-action', q),
  onStationSetupChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('station-setup-changed', handler);
    return () => ipcRenderer.removeListener('station-setup-changed', handler);
  },
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  discoverFlex: () => ipcRenderer.invoke('discover-flex'),
  listPorts: () => ipcRenderer.invoke('list-ports'),
  rotctldListModels: () => ipcRenderer.invoke('rotctld-list-models'),
  listRigs: () => ipcRenderer.invoke('list-rigs'),
  testHamlib: (config) => ipcRenderer.invoke('test-hamlib', config),
  testFlrig: (config) => ipcRenderer.invoke('test-flrig', config),
  testCommander: (config) => ipcRenderer.invoke('test-commander', config),
  testSerialCat: (config) => ipcRenderer.invoke('test-serial-cat', config),
  testIcomCiv: (config) => ipcRenderer.invoke('test-icom-civ', config),
  testCivTcp: (config) => ipcRenderer.invoke('test-civ-tcp', config),
  testIcomNetwork: (config) => ipcRenderer.invoke('test-icom-network', config),
  testYaesuLan: (config) => ipcRenderer.invoke('test-yaesu-lan', config),
  connectCat: (target) => ipcRenderer.send('connect-cat', target),
  onCatFrequency: (cb) => ipcRenderer.on('cat-frequency', (_e, hz) => cb(hz)),
  onCatMode: (cb) => ipcRenderer.on('cat-mode', (_e, mode) => cb(mode)),
  onCatPower: (cb) => ipcRenderer.on('cat-power', (_e, watts) => cb(watts)),
  // Measured forward power while transmitting (Flex TX bridge, rigctld
  // RFPOWER_METER, Kenwood SM during TX) — distinct from the power SETTING.
  onCatFwdPower: (cb) => ipcRenderer.on('cat-fwd-power', (_e, watts) => cb(watts)),
  onCatSmeter: (cb) => ipcRenderer.on('cat-smeter', (_e, val) => cb(val)),
  onCatSwr: (cb) => ipcRenderer.on('cat-swr', (_e, val) => cb(val)),
  onCatSwrRatio: (cb) => ipcRenderer.on('cat-swr-ratio', (_e, val) => cb(val)),
  onCatAlc: (cb) => ipcRenderer.on('cat-alc', (_e, val) => cb(val)),
  onCatSupplyVoltage: (cb) => ipcRenderer.on('cat-supply-voltage', (_e, volts, bound) => cb(volts, bound)),
  qrzLookup: (callsign) => ipcRenderer.invoke('qrz-lookup', callsign),
  resolveCallsignGeo: (callsign) => ipcRenderer.invoke('resolve-callsign-geo', callsign),
  qrzCheckSub: (force, typed) => ipcRenderer.invoke('qrz-check-sub', force, typed),
  qrzVerifyApiKey: (key) => ipcRenderer.invoke('qrz-verify-api-key', key),
  getReleaseNotes: (version) => ipcRenderer.invoke('get-release-notes', version),
  logBackups: (action) => ipcRenderer.invoke('log-backups', action),
  importAdif: () => ipcRenderer.invoke('import-adif'),
  parseAdif: () => ipcRenderer.invoke('parse-adif'),
  onDxccData: (cb) => ipcRenderer.on('dxcc-data', (_e, data) => cb(data)),
  // Worked roster (Worked All States view, map overlays): states + DXCC
  // entities worked/confirmed by band and mode, from lib/worked-roster.js.
  onWorkedRoster: (cb) => ipcRenderer.on('worked-roster', (_e, roster) => cb(roster)),
  getWorkedRoster: () => ipcRenderer.invoke('worked-roster-get'),
  wasBackfillStates: () => ipcRenderer.invoke('was-backfill-states'),
  slashRepairPreview: () => ipcRenderer.invoke('slash-repair-preview'),
  slashRepairApply: (ids) => ipcRenderer.invoke('slash-repair-apply', ids),
  // Map tints (lib/worked-overlay.js): main owns the state (settings) and
  // the dial's band/mode, every map window draws from the same push.
  workedOverlayGet: () => ipcRenderer.invoke('worked-overlay-get'),
  workedOverlaySet: (patch) => ipcRenderer.send('worked-overlay-set', patch),
  workedOverlayGeo: () => ipcRenderer.invoke('worked-overlay-geo'),
  workedSync: (kind) => ipcRenderer.invoke('worked-sync', kind),
  onWorkedOverlayState: (cb) => ipcRenderer.on('worked-overlay-state', (_e, s) => cb(s)),
  onClusterStatus: (cb) => ipcRenderer.on('cluster-status', (_e, s) => cb(s)),
  // Spots Source menu: saved cluster nodes on/off (main is the one writer).
  clusterNodeChoices: () => ipcRenderer.invoke('cluster-node-choices'),
  clusterNodeEnable: (id, enabled) => ipcRenderer.invoke('cluster-node-enable', { id, enabled }),
  onClusterNodeChoices: (cb) => ipcRenderer.on('cluster-node-choices', (_e, list) => cb(list)),
  onCwSpotsStatus: (cb) => ipcRenderer.on('cw-spots-status', (_e, s) => cb(s)),
  onRbnSpots: (cb) => ipcRenderer.on('rbn-spots', (_e, data) => cb(data)),
  onRbnStatus: (cb) => ipcRenderer.on('rbn-status', (_e, s) => cb(s)),
  onPskrStatus: (cb) => ipcRenderer.on('pskr-status', (_e, s) => cb(s)),
  onPskrMapSpots: (cb) => ipcRenderer.on('pskr-map-spots', (_e, data) => cb(data)),
  onPskrMapStatus: (cb) => ipcRenderer.on('pskr-map-status', (_e, s) => cb(s)),
  clearPskrMap: () => ipcRenderer.send('pskr-map-clear'),
  onAgStatus: (cb) => ipcRenderer.on('ag-status', (_e, s) => cb(s)),
  onAgAntennaNames: (cb) => ipcRenderer.on('ag-antenna-names', (_e, names) => cb(names)),
  onAgPortStatus: (cb) => ipcRenderer.on('ag-port-status', (_e, s) => cb(s)),
  clearRbn: () => ipcRenderer.send('rbn-clear'),
  onSolarData: (cb) => ipcRenderer.on('solar-data', (_e, d) => cb(d)),
  getSolar: () => ipcRenderer.invoke('get-solar'),
  refreshSolar: () => ipcRenderer.send('refresh-solar'),
  conditionsPopoutOpen: () => ipcRenderer.send('conditions-popout-open'),
  conditionsPopoutTheme: (theme) => ipcRenderer.send('conditions-popout-theme', theme),
  setTxEq: (eqConfig) => ipcRenderer.send('tx-eq-set', eqConfig),
  onTxEqUpdate: (cb) => ipcRenderer.on('tx-eq-update', (_e, eqConfig) => cb(eqConfig)),
  onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (_e, d) => cb(d)),
  onUpdaterActive: (cb) => ipcRenderer.on('updater-active', (_e, active) => cb(active)),
  onDownloadProgress: (cb) => ipcRenderer.on('update-download-progress', (_e, d) => cb(d)),
  onUpdateError: (cb) => ipcRenderer.on('update-error', (_e, msg, text) => cb(msg, text)),
  onUpdateDownloaded: (cb) => ipcRenderer.on('update-downloaded', () => cb()),
  onUpdateUpToDate: (cb) => ipcRenderer.on('update-up-to-date', () => cb()),
  onUpdateCheckStatus: (cb) => ipcRenderer.on('update-check-status', (_e, s) => cb(s)),
  startDownload: () => ipcRenderer.send('start-download'),
  installUpdate: () => ipcRenderer.send('install-update'),
  checkForUpdates: () => ipcRenderer.send('check-for-updates'),
  onCatLog: (cb) => ipcRenderer.on('cat-log', (_e, msg) => cb(msg)),
  onCm108Ptt: (cb) => ipcRenderer.on('cm108-ptt', (_e, d) => cb(d)),
  cm108PttResult: (r) => ipcRenderer.send('cm108-ptt-result', r),
  onCatLogHistory: (cb) => ipcRenderer.on('cat-log-history', (_e, lines) => cb(lines)),
  markBugReportStart: () => ipcRenderer.invoke('bug-report-mark'),
  getBugReportLog: () => ipcRenderer.invoke('get-bug-report-log'),
  // #463: macOS microphone permission (lib/mac-mic-access.js; main decides, off macOS a no-op).
  macMicCaptureStart: (surface) => ipcRenderer.invoke('mac-mic-capture-start', surface),
  macMicSilence: (o) => ipcRenderer.send('mac-mic-silence', o),
  onMacMicNotice: (cb) => ipcRenderer.on('mac-mic-notice', (_e, d) => cb(d)),
  lotwLocations: (opts) => ipcRenderer.invoke('lotw-locations', opts || {}),
  lotwUpload: (opts) => ipcRenderer.invoke('lotw-upload', opts),
  lotwDownloadConfirmations: (opts) => ipcRenderer.invoke('lotw-download-confirmations', opts),
  clublogUpload: (opts) => ipcRenderer.invoke('clublog-upload', opts),
  onWorkedQsos: (cb) => ipcRenderer.on('worked-qsos', (_e, data) => cb(data)),
  onWorkedParks: (cb) => ipcRenderer.on('worked-parks', (_e, data) => cb(data)),
  onSpotMuteRules: (cb) => ipcRenderer.on('spot-mute-rules', (_e, rules) => cb(rules)),
  // Hidden spots: main owns the list (lib/spot-hides.js), every surface renders it.
  getSpotHides: () => ipcRenderer.invoke('spot-hides-get'),
  migrateSpotHides: (legacy) => ipcRenderer.send('spot-hides-migrate', legacy),
  hideSpot: (call, key, expiresAt) => ipcRenderer.send('spot-hide', { call, key, expiresAt }),
  unhideSpot: (call, key) => ipcRenderer.send('spot-unhide', { call, key }),
  skipSpot: (call, frequency, skipped) => ipcRenderer.send('spot-skip', { call, frequency, skipped }),
  onSpotHides: (cb) => ipcRenderer.on('spot-hides', (_e, state) => cb(state)), // { hides, skips }
  onCreditedParks: (cb) => ipcRenderer.on('credited-parks', (_e, refs) => cb(refs)),
  choosePotaParksFile: () => ipcRenderer.invoke('choose-pota-parks-file'),
  choosePotaActivationsFile: () => ipcRenderer.invoke('choose-pota-activations-file'),
  getActivatedParks: () => ipcRenderer.invoke('get-activated-parks'),
  onActivatedParks: (cb) => ipcRenderer.on('activated-parks', (_e, data) => cb(data)),
  onActivatorOnAirCallsign: (cb) => ipcRenderer.on('activator-onair-callsign', (_e, v) => cb(v)),
  onWsjtxStatus: (cb) => ipcRenderer.on('wsjtx-status', (_e, s) => cb(s)),
  onWsjtxState: (cb) => ipcRenderer.on('wsjtx-state', (_e, s) => cb(s)),
  onWsjtxDecode: (cb) => ipcRenderer.on('wsjtx-decode', (_e, d) => cb(d)),
  onWsjtxClear: (cb) => ipcRenderer.on('wsjtx-clear', () => cb()),
  onWsjtxQsoLogged: (cb) => ipcRenderer.on('wsjtx-qso-logged', (_e, q) => cb(q)),
  onWsjtxActivatorQso: (cb) => ipcRenderer.on('wsjtx-activator-qso', (_e, c) => cb(c)),
  wsjtxReply: (decode) => ipcRenderer.send('wsjtx-reply', decode),
  wsjtxHaltTx: () => ipcRenderer.send('wsjtx-halt-tx'),
  saveQso: (qsoData) => ipcRenderer.invoke('save-qso', qsoData),
  // One contact as logged (comma lists welcome); main builds its records.
  logContact: (entry) => ipcRenderer.invoke('log-contact', entry),
  quickRespot: (data) => ipcRenderer.invoke('quick-respot', data),
  sendClusterCommand: (text, nodeId) => ipcRenderer.invoke('send-cluster-command', text, nodeId),
  getRecentQsos: () => ipcRenderer.invoke('get-recent-qsos'),
  getAllQsos: () => ipcRenderer.invoke('get-all-qsos'),
  qsosTodaySummary: () => ipcRenderer.invoke('qsos-today-summary'), // #1239
  updateQso: (data) => ipcRenderer.invoke('update-qso', data),
  deleteQso: (idx, identity) => ipcRenderer.invoke('delete-qso', idx, identity), // identity: lib/qso-identity.js (#988)
  deleteQsosByMatch: (match) => ipcRenderer.invoke('delete-qsos-by-match', match),
  updateQsosByMatch: (data) => ipcRenderer.invoke('update-qsos-by-match', data),
  getDefaultLogPath: () => ipcRenderer.invoke('get-default-log-path'),
  chooseLogFile: (currentPath) => ipcRenderer.invoke('choose-log-file', currentPath),
  exportAdif: (qsos) => ipcRenderer.invoke('export-adif', qsos),
  onQrzData: (cb) => ipcRenderer.on('qrz-data', (_e, data) => cb(data)),
  onDonorCallsigns: (cb) => ipcRenderer.on('donor-callsigns', (_e, data) => cb(data)),
  // Watchlist groups — main pushes fresh `remoteEntries` here after each
  // Ham2K PoLo URL fetch (boot, save, or manual refresh). Renderer
  // rebuilds the lookup map + re-renders the table.
  onOpenSettingsWatchlist: (cb) => ipcRenderer.on('open-settings-watchlist', () => cb()),
  onOpenSettingsWebSdr: (cb) => ipcRenderer.on('open-settings-websdr', () => cb()),
  onOpenSettingsWinlink: (cb) => ipcRenderer.on('open-settings-winlink', () => cb()),
  onWatchlistGroupsUpdated: (cb) => ipcRenderer.on('watchlist-groups-updated', (_e, data) => cb(data)),
  refreshWatchlistGroup: (idx) => ipcRenderer.invoke('watchlist-group-refresh', idx),
  onExpeditionCallsigns: (cb) => ipcRenderer.on('expedition-callsigns', (_e, data) => cb(data)),
  getDxpeditions: () => ipcRenderer.invoke('get-dxpeditions'),
  onDxeSettings: (cb) => ipcRenderer.on('dxe-settings', (_e, data) => cb(data)),
  onWatchlistUpdated: (cb) => ipcRenderer.on('watchlist-updated', (_e, raw) => cb(raw)),
  // Directory (HF Nets & SWL Broadcasts)
  onDirectoryData: (cb) => ipcRenderer.on('directory-data', (_e, data) => cb(data)),
  // Channels: the saved frequency chart (lib/channels.js). Edits go through main so ECHOCAT follows.
  channelsGet: () => ipcRenderer.invoke('channels-get'),
  channelsSave: (saved) => ipcRenderer.invoke('channels-save', saved),
  channelsImportCsv: () => ipcRenderer.invoke('channels-import-csv'),
  channelGo: (id) => ipcRenderer.invoke('channel-go', { id }),
  channelsExportCsv: () => ipcRenderer.invoke('channels-export-csv'),
  // Favourites (#329, lib/favorites.js): starred Landmarks and Channels, owned by main.
  favoritesGet: () => ipcRenderer.invoke('favorites-get'),
  favoriteSet: (kind, id, on) => ipcRenderer.invoke('favorite-set', { kind, id, on }),
  onFavorites: (cb) => ipcRenderer.on('favorites', (_e, st) => cb(st)),
  fetchDirectory: () => ipcRenderer.send('fetch-directory'),
  getDirectory: () => ipcRenderer.invoke('get-directory'),
  // Events system
  onActiveEvents: (cb) => ipcRenderer.on('active-events', (_e, data) => cb(data)),
  onActiveEventsMeta: (cb) => ipcRenderer.on('active-events-meta', (_e, data) => cb(data)),
  getActiveEvents: () => ipcRenderer.invoke('get-active-events'),
  setEventOptIn: (data) => ipcRenderer.invoke('set-event-optin', data),
  setEventWatchlist: (data) => ipcRenderer.invoke('set-event-watchlist', data),
  setEventSnooze: (data) => ipcRenderer.invoke('set-event-snooze', data),
  setEventBanner: (data) => ipcRenderer.invoke('set-event-banner', data), // { eventId, shown }
  // The wolf meter (lib/event-meter.js): "Not now" / show again, and the target's celebration.
  setEventMeter: (data) => ipcRenderer.invoke('set-event-meter', data), // { eventId, shown }
  onEventMeterCelebrate: (cb) => ipcRenderer.on('event-meter-celebrate', (_e, data) => cb(data)),
  // The feed's announcement (lib/event-announce.js): one at a time, or null.
  onEventAnnounce: (cb) => ipcRenderer.on('event-announce', (_e, data) => cb(data)),
  answerEventAnnounce: (data) => ipcRenderer.invoke('event-announce-answer', data), // { id, answer: 'cta'|'later' }
  getEventProgress: (eventId) => ipcRenderer.invoke('get-event-progress', eventId),
  markEventRegion: (data) => ipcRenderer.invoke('mark-event-region', data),
  setEventItem: (data) => ipcRenderer.invoke('set-event-item', data),
  resetEventProgress: (eventId) => ipcRenderer.invoke('reset-event-progress', eventId),
  exportEventAdif: (data) => ipcRenderer.invoke('export-event-adif', data),
  eventRetroStamp: (data) => ipcRenderer.invoke('event-retro-stamp', data),
  minimize: () => ipcRenderer.send('win-minimize'),
  maximize: () => ipcRenderer.send('win-maximize'),
  close: () => ipcRenderer.send('win-close'),
  // Pop-out map
  popoutMapOpen: () => ipcRenderer.send('popout-map-open'),
  // Pop-out propagation map
  propPopoutOpen: () => ipcRenderer.send('prop-popout-open'),
  onPropPopoutStatus: (cb) => ipcRenderer.on('prop-popout-status', (_e, open) => cb(open)),
  popoutMapClose: () => ipcRenderer.send('popout-map-close'),
  sendPopoutSpots: (data) => ipcRenderer.send('popout-map-spots', data),
  sendPopoutTuneArc: (data) => ipcRenderer.send('popout-map-tune-arc', data),
  sendPopoutHome: (data) => ipcRenderer.send('popout-map-home', data),
  sendPopoutTheme: (theme) => ipcRenderer.send('popout-map-theme', theme),
  sendColorblindMode: (enabled) => ipcRenderer.send('colorblind-mode', enabled),
  sendWcagMode: (enabled) => ipcRenderer.send('wcag-mode', enabled),
  onPopoutMapStatus: (cb) => ipcRenderer.on('popout-map-status', (_e, open) => cb(open)),
  onPopoutOpenLog: (cb) => ipcRenderer.on('popout-open-log', (_e, spot) => cb(spot)),
  // Pop-out QSO log
  qsoPopoutOpen: () => ipcRenderer.send('qso-popout-open'),
  qsoPopoutOpenDates: (from, to) => ipcRenderer.send('qso-popout-open-dates', { from, to }), // #1239
  openLogPopout: (prefill) => ipcRenderer.send('log-popout-open', prefill),
  onLogPopoutStatus: (cb) => ipcRenderer.on('log-popout-status', (_e, open) => cb(open)),
  onLogPopoutCallsign: (cb) => ipcRenderer.on('log-popout-callsign', (_e, call) => cb(call)),
  // The in-window log dialog reports on the SAME channel, so every surface
  // that expands {call} — including the VFO pop-out, which is its own window —
  // sees a hand-typed callsign wherever it was typed.
  reportLogCallsign: (call, source) => ipcRenderer.send('log-popout-callsign', call, source),
  logPopoutTheme: (theme) => ipcRenderer.send('log-popout-theme', theme),
  pairPopoutTheme: (theme) => ipcRenderer.send('pair-popout-theme', theme),
  qsoPopoutClose: () => ipcRenderer.send('qso-popout-close'),
  sendQsoPopoutTheme: (theme) => ipcRenderer.send('qso-popout-theme', theme),
  onQsoPopoutStatus: (cb) => ipcRenderer.on('qso-popout-status', (_e, open) => cb(open)),
  // Pop-out spots window
  spotsPopoutOpen: () => ipcRenderer.send('spots-popout-open'),
  spotsPopoutClose: () => ipcRenderer.send('spots-popout-close'),
  sendSpotsPopoutTheme: (theme) => ipcRenderer.send('spots-popout-theme', theme),
  onSpotsPopoutStatus: (cb) => ipcRenderer.on('spots-popout-status', (_e, open) => cb(open)),
  // DX Cluster terminal pop-out
  clusterPopoutOpen: () => ipcRenderer.send('cluster-popout-open'),
  clusterPopoutClose: () => ipcRenderer.send('cluster-popout-close'),
  sendClusterPopoutTheme: (theme) => ipcRenderer.send('cluster-popout-theme', theme),
  onClusterPopoutStatus: (cb) => ipcRenderer.on('cluster-popout-status', (_e, open) => cb(open)),
  // Activation map pop-out
  actmapPopoutOpen: () => ipcRenderer.send('actmap-popout-open'),
  actmapPopoutData: (data) => ipcRenderer.send('actmap-popout-data', data),
  actmapPopoutContact: (data) => ipcRenderer.send('actmap-popout-contact', data),
  actmapPopoutTheme: (theme) => ipcRenderer.send('actmap-popout-theme', theme),
  onActmapPopoutStatus: (cb) => ipcRenderer.on('actmap-popout-status', (_e, open) => cb(open)),
  // VFO pop-out
  vfoPopoutOpen: () => ipcRenderer.send('vfo-popout-open'),
  vfoPopoutTheme: (theme) => ipcRenderer.send('vfo-popout-theme', theme),
  vfoTunedSpot: (spot) => ipcRenderer.send('vfo-tuned-spot', spot),
  // A station the operator picked: its call to N3FJP's entry window (#712; main decides if and when).
  n3fjpCallInProgress: (call) => ipcRenderer.send('n3fjp-call-in-progress', call),
  onVfoPopoutStatus: (cb) => ipcRenderer.on('vfo-popout-status', (_e, open) => cb(open)),
  // JTCAT pop-out
  // Optional mode ('PSK31' | 'JTTY' | ...): an already-open window switches to it.
  jtcatPopoutOpen: (mode) => ipcRenderer.send('jtcat-popout-open', mode),
  // Spot Target: arm JTCAT to auto-call a clicked FT8/FT4 spot's activator
  // once they're heard (slot parity comes from the decode, never guessed).
  jtcatSpotTargetSet: (t) => ipcRenderer.send('jtcat-spot-target-set', t),
  mercuryPopoutOpen: () => ipcRenderer.send('mercury-popout-open'),
  // JS8Call bridge — open the message view, and read JS8Call's own config so
  // Settings can report exactly what needs changing in it.
  js8PopoutOpen: () => ipcRenderer.send('js8call-popout-open'),
  onJs8Status: (cb) => ipcRenderer.on('js8call-status', (_e, s) => cb(s)),
  mercuryListDevices: () => ipcRenderer.invoke('mercury-list-devices'),
  // Winlink (Pat) — the mail window, Settings helpers, the bug-report line.
  winlinkPopoutOpen: () => ipcRenderer.send('winlink-popout-open'),
  aprsPopoutOpen: () => ipcRenderer.send('aprs-popout-open'),
  // APRS phase 4: the iGate's marks { on, active, call, sentence, link, gated, lastAt, lastFrom }
  aprsIgateStatus: () => ipcRenderer.invoke('aprs-igate-status'),
  onAprsIgateStatus: (cb) => ipcRenderer.on('aprs-igate-status', (_e, s) => cb(s)),
  // The radio's GPS, read only (lib/flex-gps.js): Settings offers its grid, never sets it.
  getFlexGps: () => ipcRenderer.invoke('flex-gps-get'),
  onFlexGps: (cb) => ipcRenderer.on('flex-gps', (_e, s) => cb(s)),
  winlinkPotaSpotOpen: (o) => ipcRenderer.send('winlink-pota-spot-open', o || {}),
  winlinkDiag: () => ipcRenderer.invoke('winlink-diag'),
  settingsSaveStatus: () => ipcRenderer.invoke('settings-save-status'),
  winlinkListArdopDevices: () => ipcRenderer.invoke('winlink-list-ardop-devices'),
  winlinkAccountCheck: (call) => ipcRenderer.invoke('winlink-account-check', call),
  winlinkVaraFind: (kind, o) => ipcRenderer.invoke('winlink-vara-find', { kind, host: o && o.host, port: o && o.port }),
  winlinkVaraSetup: (kind, devices, labels) => ipcRenderer.invoke('winlink-vara-setup', { kind, devices, ...(labels || {}) }),
  winlinkAudioRig: () => ipcRenderer.invoke('winlink-audio-rig'),
  winlinkRegister: (o) => ipcRenderer.invoke('winlink-register', o),
  winlinkRecoveryEmailGet: () => ipcRenderer.invoke('winlink-recovery-email-get'),
  countyList: () => ipcRenderer.invoke('county-list'),
  spotParkState: (ref, call) => ipcRenderer.invoke('spot-park-state', ref, call),
  parkCountyGet: (ref) => ipcRenderer.invoke('park-county-get', ref),
  parkCountySet: (o) => ipcRenderer.invoke('park-county-set', o),
  homeCountyFromQrz: () => ipcRenderer.invoke('home-county-from-qrz'),
  onEchocatAppConnected: (cb) => ipcRenderer.on('echocat-app-connected', () => cb()),
  onParkCountyChanged: (cb) => ipcRenderer.on('park-county-changed', (_e, d) => cb(d)),
  winlinkRecoveryEmailSet: (email) => ipcRenderer.invoke('winlink-recovery-email-set', email),
  onWinlinkState: (cb) => ipcRenderer.on('winlink-state', (_e, s) => cb(s)),
  // Answering Winlink calls when idle: the status-bar chip (main.js winlinkListenPush) and its off switch.
  onWinlinkListenState: (cb) => ipcRenderer.on('winlink-listen-state', (_e, s) => cb(s)),
  winlinkListenState: () => ipcRenderer.invoke('winlink-listen-state'),
  winlinkListenOff: () => ipcRenderer.send('winlink-listen-off'),
  jtcatSetUltracat: (on) => ipcRenderer.send('jtcat-set-ultracat', on),
  jtcatPopoutTheme: (theme) => ipcRenderer.send('jtcat-popout-theme', theme),
  onJtcatPopoutStatus: (cb) => ipcRenderer.on('jtcat-popout-status', (_e, open) => cb(open)),
  onJtcatPopoutReply: (cb) => ipcRenderer.on('jtcat-popout-reply', (_e, data) => cb(data)),
  onJtcatPopoutCallCq: (cb) => ipcRenderer.on('jtcat-popout-call-cq', () => cb()),
  onJtcatPopoutCancelQso: (cb) => ipcRenderer.on('jtcat-popout-cancel-qso', () => cb()),
  sendJtcatQsoState: (state) => ipcRenderer.send('jtcat-qso-state-update', state),
  // SSTV pop-out
  sstvPopoutOpen: () => ipcRenderer.send('sstv-popout-open'),
  sstvPopoutTheme: (theme) => ipcRenderer.send('sstv-popout-theme', theme),
  // Band Scope pop-out (the radio's own spectrum — FT-710 over USB)
  scopePopoutOpen: () => ipcRenderer.send('scope-popout-open'),
  scopePopoutTheme: (theme) => ipcRenderer.send('scope-popout-theme', theme),
  // ATU Calibration Wizard window (a Flex with an internal ATU; lib/atu-wizard.js)
  atuWizardOpen: () => ipcRenderer.send('atu-wizard-popout-open'),
  // Bandspread pop-out
  bandspreadPopoutOpen: () => ipcRenderer.send('bandspread-popout-open'),
  bandspreadPopoutClose: () => ipcRenderer.send('bandspread-popout-close'),
  sendBandspreadPopoutTheme: (theme) => ipcRenderer.send('bandspread-popout-theme', theme),
  onBandspreadPopoutStatus: (cb) => ipcRenderer.on('bandspread-popout-status', (_e, open) => cb(open)),
  // Push the main window's filtered spot list + a band hint to the bandspread
  // popout so it mirrors what Table View is showing.
  bandspreadPopoutPush: (payload) => ipcRenderer.send('bandspread-popout-push', payload),
  onBandspreadTunedSpot: (cb) => ipcRenderer.on('bandspread-tuned-spot', (_e, payload) => cb(payload)),
  // A spot picked on ECHOCAT (frequency + mode): the table's outline follows it (#1273).
  onRemoteTunedSpot: (cb) => ipcRenderer.on('remote-tuned-spot', (_e, payload) => cb(payload)),
  // CW Keyer
  cwPaddleDit: (pressed) => ipcRenderer.send('cw-paddle-dit', pressed),
  cwPaddleDah: (pressed) => ipcRenderer.send('cw-paddle-dah', pressed),
  cwSetWpm: (wpm) => ipcRenderer.send('cw-set-wpm', wpm),
  cwStop: () => ipcRenderer.send('cw-stop'),
  sendCwText: (text, opts) => ipcRenderer.send('send-cw-text', text, opts),
  // What this window's macro variables mean for a call, asked by the VFO
  // window and for ECHOCAT text (#1483).
  onCwMacroVarsAsk: (fn) => ipcRenderer.on('cw-macro-vars-ask', (_e, id, call) => ipcRenderer.send('cw-macro-vars-answer', id, fn(call))),
  voiceMacroPtt: (state) => ipcRenderer.send('voice-macro-ptt', state),
  // SCU-LAN10 (#227): the decoded recording, 16 kHz mono, for main to send over the LAN.
  voiceMacroLan: (payload) => ipcRenderer.send('voice-macro-lan', payload),
  exportSettings: () => ipcRenderer.invoke('export-settings'),
  importSettings: () => ipcRenderer.invoke('import-settings'),
  relaunch: () => ipcRenderer.send('app-relaunch'),
  voiceMacroSave: (idx, base64) => ipcRenderer.invoke('voice-macro-save', idx, base64),
  voiceMacroLoad: (idx) => ipcRenderer.invoke('voice-macro-load', idx),
  voiceMacroDelete: (idx) => ipcRenderer.invoke('voice-macro-delete', idx),
  voiceMacroList: () => ipcRenderer.invoke('voice-macro-list'),
  voiceMacroLabelsSave: (labels) => ipcRenderer.invoke('voice-macro-labels-save', labels),
  onVoiceMacrosUpdated: (cb) => ipcRenderer.on('voice-macros-updated', () => cb()),
  onCwMacrosUpdated: (cb) => ipcRenderer.on('cw-macros-updated', () => cb()),
  // Phone-tapped macro slot — main relays here so the renderer's playback
  // chain (which owns the audio path) handles it the same as a local click.
  onPlayVoiceMacro: (cb) => ipcRenderer.on('play-voice-macro', (_e, idx) => cb(idx)),
  onPlayVoiceMacroAudio: (cb) => ipcRenderer.on('play-voice-macro-audio', (_e, info) => cb(info)),
  onStopVoiceMacro: (cb) => ipcRenderer.on('stop-voice-macro', () => cb()),
  voiceMacroPlaying: (info) => ipcRenderer.send('voice-macro-playing', info),
  cwCancel: () => ipcRenderer.send('cw-cancel'),
  onCwEcho: (cb) => ipcRenderer.on('cw-echo', (_e, data) => cb(data)),
  onWinkeyerBusy: (cb) => ipcRenderer.on('winkeyer-busy', (_e, busy) => cb(busy)),
  // Activator mode — parks DB
  fetchParksDb: (prefix) => ipcRenderer.invoke('fetch-parks-db', prefix),
  searchParks: (query) => ipcRenderer.invoke('search-parks', query),
  getPark: (ref) => ipcRenderer.invoke('get-park', ref),
  parksDbStatus: () => ipcRenderer.invoke('parks-db-status'),
  exportActivationAdif: (data) => ipcRenderer.invoke('export-activation-adif', data),
  exportActivationAdifPerPark: (data) => ipcRenderer.invoke('export-activation-adif-perpark', data),
  uploadActivationToPota: (data) => ipcRenderer.invoke('upload-activation-to-pota', data),
  getPastActivations: () => ipcRenderer.invoke('get-past-activations'),
  deleteActivation: (parkRef, date) => ipcRenderer.invoke('delete-activation', parkRef, date),
  resolveCallsignLocations: (callsigns) => ipcRenderer.invoke('resolve-callsign-locations', callsigns),
  captureActmapPopout: () => ipcRenderer.invoke('capture-actmap-popout'),
  captureMainWindowRect: (rect) => ipcRenderer.invoke('capture-main-window-rect', rect),
  saveShareImage: (data) => ipcRenderer.invoke('save-share-image', data),
  // JTCAT (FT8/FT4)
  jtcatStart: (mode) => ipcRenderer.send('jtcat-start', mode),
  // JTCAT receive audio: 'radio' or 'websdr' (#243)
  jtcatSetRxSource: (v) => ipcRenderer.send('jtcat-set-rx-source', v),
  onJtcatRxSource: (cb) => ipcRenderer.on('jtcat-rx-source', (_e, v) => cb(v)),
  jtcatStop: () => ipcRenderer.send('jtcat-stop'),
  jtcatSetMode: (mode) => ipcRenderer.send('jtcat-set-mode', mode),
  jtcatModeHop: (opts) => ipcRenderer.send('jtcat-mode-hop', opts),
  jtcatSetWsprDial: (bandOrMHz) => ipcRenderer.send('jtcat-set-wspr-dial', bandOrMHz),
  jtcatSetTxFreq: (hz) => ipcRenderer.send('jtcat-set-tx-freq', hz),
  jtcatSetRxFreq: (hz) => ipcRenderer.send('jtcat-set-rx-freq', hz),
  jtcatSetAudioLatencyMs: (payload) => ipcRenderer.send('jtcat-set-audio-latency-ms', payload),
  onJtcatAudioLatency: (cb) => ipcRenderer.on('jtcat-audio-latency', (_e, data) => cb(data)),
  jtcatSetHoldTxFreq: (enabled) => ipcRenderer.send('jtcat-set-hold-tx-freq', !!enabled),
  jtcatSetLateStartTx: (enabled) => ipcRenderer.send('jtcat-set-late-start-tx', !!enabled),
  jtcatSetApDecode: (enabled) => ipcRenderer.send('jtcat-set-ap-decode', !!enabled),
  jtcatSetTxGain: (level) => ipcRenderer.send('jtcat-set-tx-gain', level),
  jtcatSetRxGain: (level) => ipcRenderer.send('jtcat-set-rx-gain', level),
  jtcatEnableTx: (enabled) => ipcRenderer.send('jtcat-enable-tx', enabled),
  jtcatHaltTx: () => ipcRenderer.send('jtcat-halt-tx'),
  jtcatTuneToggle: () => ipcRenderer.send('jtcat-tune-toggle'),
  jtcatTuneAudioFailed: (info) => ipcRenderer.send('jtcat-tune-audio-failed', info),
  jtcatSetTxMsg: (text) => ipcRenderer.send('jtcat-set-tx-msg', text),
  jtcatSetTxSlot: (slot) => ipcRenderer.send('jtcat-set-tx-slot', slot),
  jtcatTxComplete: () => ipcRenderer.send('jtcat-tx-complete'),
  // The renderer TX route refused to play because the configured output
  // device could not be opened (stale id after a USB re-enumeration, device
  // unplugged). Main logs it and puts the reason on every JTCAT surface.
  jtcatTxAudioFault: (fault) => ipcRenderer.send('jtcat-tx-audio-fault', fault),
  jtcatAudio: (buf) => ipcRenderer.send('jtcat-audio', buf),
  jtcatLog: (msg) => ipcRenderer.send('jtcat-log', msg),
  jtcatQuietFreq: (hz) => ipcRenderer.send('jtcat-quiet-freq', hz),
  jtcatSpectrum: (bins) => ipcRenderer.send('jtcat-spectrum', bins),
  onJtcatDecode: (cb) => ipcRenderer.on('jtcat-decode', (_e, data) => cb(data)),
  onJtcatWsprSpots: (cb) => ipcRenderer.on('jtcat-wspr-spots', (_e, data) => cb(data)),
  onJtcatCycle: (cb) => ipcRenderer.on('jtcat-cycle', (_e, data) => cb(data)),
  onJtcatSpectrum: (cb) => ipcRenderer.on('jtcat-spectrum', (_e, data) => cb(data)),
  onJtcatStatus: (cb) => ipcRenderer.on('jtcat-status', (_e, data) => cb(data)),
  onJtcatClock: (cb) => ipcRenderer.on('jtcat-clock', (_e, data) => cb(data)),
  jtcatGetClock: () => ipcRenderer.invoke('jtcat-get-clock'),
  jtcatCheckClock: () => ipcRenderer.invoke('jtcat-check-clock'),
  jtcatSyncClock: () => ipcRenderer.invoke('jtcat-sync-clock'),
  jtcatOpenTimeSettings: () => ipcRenderer.invoke('jtcat-open-time-settings'),
  onJtcatTxAudio: (cb) => ipcRenderer.on('jtcat-tx-audio', (_e, data) => cb(data)),
  onJtcatTxAbort: (cb) => ipcRenderer.on('jtcat-tx-abort', (_e, reason) => cb(reason)),
  onJtcatSetTxGain: (cb) => ipcRenderer.on('jtcat-set-tx-gain', (_e, level) => cb(level)),
  onJtcatModeHopped: (cb) => ipcRenderer.on('jtcat-mode-hopped', (_e, d) => cb(d)),
  onJtcatSetRxGain: (cb) => ipcRenderer.on('jtcat-set-rx-gain', (_e, level) => cb(level)),
  onJtcatTxStatus: (cb) => ipcRenderer.on('jtcat-tx-status', (_e, data) => cb(data)),
  onJtcatTuneState: (cb) => ipcRenderer.on('jtcat-tune-state', (_e, data) => cb(data)),
  onJtcatTuneAudioStart: (cb) => ipcRenderer.on('jtcat-tune-audio-start', () => cb()),
  onJtcatTuneAudioStop: (cb) => ipcRenderer.on('jtcat-tune-audio-stop', () => cb()),
  onJtcatStartForRemote: (cb) => ipcRenderer.on('jtcat-start-for-remote', () => cb()),
  onJtcatStopForRemote: (cb) => ipcRenderer.on('jtcat-stop-for-remote', () => cb()),
  // ECHOCAT FT8 takeover closed the JTCAT popout — surface a toast in the
  // main window so the desktop operator isn't left with a silent vanish.
  onJtcatTakeoverNotice: (cb) => ipcRenderer.on('jtcat-takeover-notice', (_e, data) => cb(data)),
  // FreeDV Digital Voice
  freedvStart: (mode) => ipcRenderer.send('freedv-start', mode),
  freedvStop: () => ipcRenderer.send('freedv-stop'),
  freedvSetMode: (mode) => ipcRenderer.send('freedv-set-mode', mode),
  freedvRxAudio: (buf) => ipcRenderer.send('freedv-rx-audio', buf),
  freedvTxAudio: (buf) => ipcRenderer.send('freedv-tx-audio', buf),
  freedvSetTx: (enabled) => ipcRenderer.send('freedv-set-tx', enabled),
  freedvSetSquelch: (enabled, threshold) => ipcRenderer.send('freedv-set-squelch', enabled, threshold),
  onFreedvRxSpeech: (cb) => ipcRenderer.on('freedv-rx-speech', (_e, data) => cb(data)),
  onFreedvTxModem: (cb) => ipcRenderer.on('freedv-tx-modem', (_e, data) => cb(data)),
  onFreedvSync: (cb) => ipcRenderer.on('freedv-sync', (_e, data) => cb(data)),
  onFreedvStatus: (cb) => ipcRenderer.on('freedv-status', (_e, data) => cb(data)),
  onOpenLogForm: (cb) => ipcRenderer.on('open-log-form', () => cb()),
  onFreedvAutoStart: (cb) => ipcRenderer.on('freedv-auto-start', (_e, mode) => cb(mode)),
  onFreedvAutoStop: (cb) => ipcRenderer.on('freedv-auto-stop', () => cb()),
  // Zoom
  setZoom: (factor) => webFrame.setZoomFactor(factor),
  getZoom: () => webFrame.getZoomFactor(),
  onCwKey: (cb) => ipcRenderer.on('cw-key', (_e, data) => cb(data)),
  onCwKeyerStatus: (cb) => ipcRenderer.on('cw-keyer-status', (_e, s) => cb(s)),
  onCwText: (cb) => ipcRenderer.on('cw-text', (_e, data) => cb(data)),
  // Synced CW speed — fired by main.js applyCwWpm when WPM changes on another
  // surface (phone or the VFO popout). Display-only: do NOT re-send from here.
  onCwWpmChanged: (cb) => ipcRenderer.on('cw-wpm-changed', (_e, wpm) => cb(wpm)),
  // Remote Access
  getLocalIPs: () => ipcRenderer.invoke('get-local-ips'),
  // Rig Control Panel
  rigControl: (data) => ipcRenderer.invoke('rig-control', data),
  // Rig presets (TX power / RF gain / AF gain sets, lib/rig-presets.js)
  rigPresetsGet: () => ipcRenderer.invoke('rig-presets-get'),
  rigPresetsSave: (data) => ipcRenderer.invoke('rig-presets-save', data),
  rigPresetsApply: (id) => ipcRenderer.invoke('rig-presets-apply', id),
  onRigPresetsChanged: (cb) => ipcRenderer.on('rig-presets-changed', (_e, payload) => cb(payload)),
  getRigCommands: () => ipcRenderer.invoke('get-rig-commands'),
  saveRigCommandOverride: (key, value) => ipcRenderer.invoke('save-rig-command-override', { key, value }),
  resetAllRigCommands: () => ipcRenderer.invoke('reset-all-rig-commands'),
  onRigState: (cb) => ipcRenderer.on('rig-state', (_e, state) => cb(state)),
  onRemoteTxState: (cb) => ipcRenderer.on('remote-tx-state', (_e, state) => cb(state)),
  // #1041, the transmit guard: { tx, txDevices }, asked before every operator sound.
  soundTxState: () => ipcRenderer.invoke('sound-tx-state'),
  // #1041: a contact was not saved (logContact's result). Drives the save-failed sound.
  onQsoLogFailed: (cb) => ipcRenderer.on('qso-log-failed', (_e, d) => cb(d)),
  onRemoteStatus: (cb) => ipcRenderer.on('remote-status', (_e, s) => cb(s)),
  onReloadPrefs: (cb) => ipcRenderer.on('reload-prefs', () => cb()),
  onActivationAutoEnded: (cb) => ipcRenderer.on('activation-auto-ended', (_e, d) => cb(d)), // #147
  tgxlSelectAntenna: (port) => ipcRenderer.invoke('tgxl-select-antenna', port),
  tgxlGetStatus: () => ipcRenderer.invoke('tgxl-get-status'),
  onTgxlStatus: (cb) => ipcRenderer.on('tgxl-status', (_e, s) => cb(s)),
  onRestartJtcatAudio: (cb) => ipcRenderer.on('restart-jtcat-audio', (_e, why) => cb(why)),
  // VITA-49 dax_rx audio frames forwarded from main when the user is on
  // "SmartSDR Direct" — the renderer builds a synthetic MediaStream from
  // these to drive the JTCAT waterfall, since the Windows DAX device it
  // would normally capture is bypassed in that mode. K3SBP 2026-05-14.
  onJtcatVita49Audio: (cb) => {
    // Batch-ack so main can bound the IPC backlog. See main.js audioBus.
    //
    // Both the main window and the JTCAT popout are wired to this channel
    // (main forwards to both — only the one with an active AudioContext
    // actually plays). The cb returns true when it consumed the frame and
    // false (or undefined) when it didn't. For a no-op consumer we ack
    // EAGERLY — otherwise the dead window's backlog grows to
    // AUDIO_MAX_BACKLOG in <1 s and main starts dropping frames for the
    // live consumer too. K3SBP 2026-05-30, observed as "[Audio]
    // Backpressure: 200+ frames dropped" every 10 s while JTCAT view was
    // active.
    let _ackCount = 0;
    let _lastAckMs = 0;
    ipcRenderer.on('jtcat-vita49-audio', (_e, frame) => {
      let consumed = false;
      // A throwing callback must not swallow the ack (see the popout preload).
      try { consumed = cb(frame); } catch (err) { consumed = false; }
      _ackCount++;
      // Flush on idle too, so a partial batch can't sit un-acked while main
      // is rationing frames during backpressure recovery.
      const now = Date.now();
      if (!consumed || _ackCount >= 20 || now - _lastAckMs >= 200) {
        ipcRenderer.send('audio-ack', { channel: 'jtcat-vita49-audio', count: _ackCount });
        _ackCount = 0;
        _lastAckMs = now;
      }
    });
  },
  setJtcatIpAudioReady: (ready) => ipcRenderer.send('jtcat-ip-audio-ready', { ready: !!ready }),
  // Cloud Sync
  qrzDownloadLogbook: () => ipcRenderer.invoke('qrz-download-logbook'),
  qrzDebugDump: () => ipcRenderer.invoke('qrz-debug-dump'),
  cloudGoogleSignIn: () => ipcRenderer.invoke('cloud-google-signin'),
  cloudLogin: (email, password) => ipcRenderer.invoke('cloud-login', email, password),
  cloudRegister: (email, password, callsign, opts) => ipcRenderer.invoke('cloud-register', email, password, callsign, opts || {}),
  cloudSetCallsign: (callsign) => ipcRenderer.invoke('cloud-set-callsign', callsign),
  cloudLogout: () => ipcRenderer.invoke('cloud-logout'),
  cloudGetStatus: () => ipcRenderer.invoke('cloud-get-status'),
  // Signed in or not (no network), and the reason when Cloud signed this
  // computer out (removed from the account, lib/cloud-revoked.js).
  cloudSessionGet: () => ipcRenderer.invoke('cloud-session-get'),
  onCloudSignedOut: (cb) => ipcRenderer.on('cloud-signed-out', (_e, data) => cb(data)),
  cloudSyncNow: () => ipcRenderer.invoke('cloud-sync-now'),
  // Deletes POTACAT Cloud is holding for review (lib/cloud-held.js): the
  // list, the member's answer ('delete' | 'keep'), and the notice count.
  cloudHeldList: () => ipcRenderer.invoke('cloud-held-list'),
  cloudHeldResolve: (action, sel) => ipcRenderer.invoke('cloud-held-resolve', action, sel),
  onCloudHeldNotice: (cb) => ipcRenderer.on('cloud-held-notice', (_e, data) => cb(data)),
  cloudBulkPrepare: () => ipcRenderer.invoke('cloud-bulk-prepare'),
  cloudBulkUpload: () => ipcRenderer.invoke('cloud-bulk-upload'),
  cloudDownloadAdif: () => ipcRenderer.invoke('cloud-download-adif'),
  cloudVerifySubscription: () => ipcRenderer.invoke('cloud-verify-subscription'),
  cloudSaveBmacEmail: (email) => ipcRenderer.invoke('cloud-save-bmac-email', email),
  // Billing (lib/cloud-billing-ui.js decides what shows; lib/cloud-ipc.js
  // opens every Stripe URL from main). cloudOpenSubscribe('monthly'|'yearly')
  // = Stripe checkout; cloudOpenSubscribe() or ({bmac:true}) = Buy Me a Coffee.
  cloudOpenSubscribe: (arg) => ipcRenderer.invoke('cloud-open-subscribe', arg),
  cloudOpenManage: () => ipcRenderer.invoke('cloud-open-manage'),
  cloudOpenBillingAction: (billing) => ipcRenderer.invoke('cloud-open-billing-action', billing),
  cloudOpenJoinPage: (arg) => ipcRenderer.invoke('cloud-open-join-page', arg),
  cloudCheckoutState: () => ipcRenderer.invoke('cloud-checkout-state'),
  cloudRefreshSubscription: () => ipcRenderer.invoke('cloud-refresh-subscription'),
  onCloudBillingState: (cb) => ipcRenderer.on('cloud-billing-state', (_e, data) => cb(data)),
  onCloudCheckoutState: (cb) => ipcRenderer.on('cloud-checkout-state', (_e, data) => cb(data)),
  // The in-app Cloud prompt (50+ local QSOs, no account): main supplies the
  // inputs, the renderer decides and draws, main persists the snooze.
  cloudPromptGet: () => ipcRenderer.invoke('cloud-prompt-get'),
  cloudPromptSnooze: () => ipcRenderer.invoke('cloud-prompt-snooze'),
  cloudPromptNever: () => ipcRenderer.invoke('cloud-prompt-never'),
  cloudUploadCardGet: () => ipcRenderer.invoke('cloud-upload-card-get'),
  cloudUploadCardSnooze: () => ipcRenderer.invoke('cloud-upload-card-snooze'),
  onCloudSyncStatus: (cb) => ipcRenderer.on('cloud-sync-status', (_e, data) => cb(data)),
  // Main -> JTCAT popout: push currently-visible spot calls for decode-row
  // highlighting (Tyler K0OTC feature request, 2026-04-22).
  jtcatSpotsHighlight: (data) => ipcRenderer.send('jtcat-spots-highlight', data),
  // POTA.app Sync (parks-worked CSV auto-import)
  // Per-spot history lookup (POTA/WWFF via POTA.app, DXC/RBN via local buffers)
  potaSpotHistory: (data) => ipcRenderer.invoke('pota-spot-history', data),
  potaSyncStatus: () => ipcRenderer.invoke('pota-sync-status'),
  potaSyncConnect: () => ipcRenderer.invoke('pota-sync-connect'),
  potaSyncDisconnect: () => ipcRenderer.invoke('pota-sync-disconnect'),
  potaSyncNow: () => ipcRenderer.invoke('pota-sync-now'),
  potaSyncSetEnabled: (v) => ipcRenderer.invoke('pota-sync-set-enabled', v),
  potaSyncSetInterval: (v) => ipcRenderer.invoke('pota-sync-set-interval', v),
  onPotaSyncStatus: (cb) => ipcRenderer.on('pota-sync-status', (_e, data) => cb(data)),
  onCloudUploadProgress: (cb) => ipcRenderer.on('cloud-upload-progress', (_e, data) => cb(data)),
  // Settings → Summary card data
  getQsoCounts: () => ipcRenderer.invoke('get-qso-counts'),
  // Multi-operator profiles
  profilesList: () => ipcRenderer.invoke('profiles-list'),
  profilesAdd: (callsign) => ipcRenderer.invoke('profiles-add', callsign),
  profilesSwitch: (callsign) => ipcRenderer.invoke('profiles-switch', callsign),
  profilesArchive: (callsign) => ipcRenderer.invoke('profiles-archive', callsign),
});
