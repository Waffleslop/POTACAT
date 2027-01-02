// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Desktop-to-desktop, Phase B (docs/remote-desktop-parity-spec.md): the JTCAT
// pop-out drives the SHACK's FT8 engine. The engine, its audio and its
// transmitter never move to the laptop: the pop-out's IPC is mapped onto the
// ECHOCAT wire the phone and web client already use, and the shack's frames
// are mapped back onto the pop-out's channels. This file is that mapping and
// nothing else (pure, no Electron); main.js applies it in one place
// (bridgeIpc / bridgeInbound), so a feature never needs a remote twin.
//
// OUT[channel](args, state) returns one of:
//   { send: [wireMsg, ...], after? }  — send to the shack instead of running locally
//   { drop: true }                    — meaningless for a remote shack (local audio etc.)
//   { refuse: 'text' }                — say why, run nothing
// IN[wireType](msg, state) returns [[channel, payload], ...] for the pop-out windows.
//
// Shapes are from the channel-by-channel survey of 2026-10-21: the QSO state,
// decode, cycle, tx-status, auto-CQ, spot/chase target, WSPR, PSK, JTTY and
// tune payloads are the same objects on both sides; the differences are named
// where they are handled.
'use strict';

const s = (v, d = '') => (v == null ? d : String(v));
const AprsRemoteShack = require('./aprs-remote-shack');
const WinlinkRemoteShack = require('./winlink-remote-shack');
const WsprHopBand = require('./wspr-hop-band');

// Per-profile JTCAT preferences the pop-out saves with save-settings. The
// shack's state machine reads them, so a remote pop-out sends each change as
// jtcat-set-pref (the shack validates against the same table).
const JTCAT_PREFS = {
  jtcatFdMode: 'boolean',
  jtcatFdExch: 'string',
  jtcatMaxQsoAttempts: 'number',
  jtcatCallingTimeMin: 'number',   // lib/jtcat-calling-time.js: TX watchdog minutes, 1-30, default 6 (#161)
  jtcatReworkDays: 'number',
  jtcatHuntMinDb: 'string',        // lib/jtcat-snr-floor.js: '' = off, '-20'
  jtcatHuntMinDbByBand: 'string',  // '20m -18, 6m -12'
  jtcatRelogCooldownMin: 'number',
  jtcatRunPauseAfter: 'number',
  jtcatHuntCqFallback: 'boolean',
  jtcatHuntSpotted: 'boolean',
  jtcatNferParks: 'boolean',       // log every park of an n-fer named in the activator's own spot (#353), default on
  jtcatHuntTargets: 'string',      // Hunt: Custom, 'pota,wanted-country,watchlist'
  jtcatIgnoreCalls: 'string',      // Never answer, 'K1ABC,VE3*'
  jtcatAutoSkipMin: 'number',      // skip a call after a failed QSO; 0 = off
  jtcatHuntPriority: 'string',     // strongest | farthest | needed
  jtcatHideBelowDb: 'string',      // '' = off, '-15'
  jtcatAnswerCallers: 'boolean',
  jtcatSkipTx1: 'boolean',
  jtcatHoundMode: 'boolean',
  jtcatFakeIt: 'boolean',          // split operation "Fake It": the shack moves its own dial
  jtcatAutoRespot: 'boolean',      // re-spot a hunted activator after the contact (#351); a public spot
  jtcatResendRr73: 'boolean',      // send RR73 again when they repeat their report (#1243), default off
  wsprTxPct: 'number',
  wsprDbm: 'number',
  wsprUpload: 'boolean',
  pskAudioCenter: 'number',
  jttyAudioFreq: 'number',
  jttySerial: 'number',
  jttyMacroStyle: 'string',
};

// Pop-out IPC the shack runs through its OWN handler of the same name
// (jtcat-relay): no wire message of its own, and the handler needs nothing
// from the event.
const RELAY_CHANNELS = ['jtcat-set-tx-msg', 'jtcat-wspr-hop', 'jtcat-mode-hop'];

const drop = () => ({ drop: true });
// The shack's hello lists 'jtcat-run-tx-on' (#1085): it takes TX on with a Run
// start and leaves it off when it refuses the start.
const RUN_TX_ON_CAP = 'jtcat-run-tx-on';
const shackTakesRunTxOn = (st) => !!(st && Array.isArray(st.serverCaps) && st.serverCaps.includes(RUN_TX_ON_CAP));
const one = (msg) => ({ send: [msg] });

const OUT = {
  // engine
  'jtcat-start': ([mode]) => ({ send: [{ type: 'jtcat-start', mode: s(mode, 'FT8') }], after: 'spectrum' }),
  'jtcat-stop': () => one({ type: 'jtcat-stop' }),
  'jtcat-set-mode': ([mode]) => ({ send: [{ type: 'jtcat-set-mode', mode: s(mode) }], after: 'spectrum' }),
  // MSK144 options (#685): only the known keys, the shack validates the values
  'jtcat-msk144-options': ([o]) => {
    const src = o && typeof o === 'object' ? o : {};
    const msg = { type: 'jtcat-msk144-options' };
    for (const k of ['trSec', 'region', 'sh', 'txUntil73', 'depth', 'ntol']) if (src[k] !== undefined) msg[k] = src[k];
    return one(msg);
  },
  'jtcat-start-multi': () => ({ refuse: 'Multi-band FT8 runs on the shack PC. Start it there.' }),
  // frequency: a WSPR band pick is the shack's set-band (it derives the dial)
  'jtcat-set-wspr-dial': ([band]) => one({ type: 'jtcat-set-band', band: s(band) }),
  // The wire treats every tx-freq as the operator's (it overrides Hold), so
  // an automatic follow is dropped while Hold TX is on.
  'jtcat-set-tx-freq': ([hz, operator], st) => ((!operator && st && st.holdTx) ? { drop: true }
    : one({ type: 'jtcat-set-tx-freq', hz: Math.round(Number(hz) || 1500) })),
  // FT8 never reads the RX frequency; PSK31/JTTY's is an alias of the TX one.
  'jtcat-set-rx-freq': drop,
  'jtcat-set-tx-slot': ([slot]) => one({ type: 'jtcat-set-tx-slot', slot: s(slot, 'auto') }),
  // the shack's own audio feeds its engine, its waterfall and its quiet-frequency search
  'jtcat-audio': drop,
  'jtcat-slice-audio': drop,
  'jtcat-ip-audio-ready': drop,
  'jtcat-spectrum': drop,
  'jtcat-quiet-freq': drop,
  'jtcat-tx-complete': drop,
  // TX
  'jtcat-enable-tx': ([on]) => one({ type: 'jtcat-enable-tx', enabled: !!on }),
  // The wire's halt is narrower than the pop-out's (it leaves Full Auto CQ
  // and a tune running): send those stops too when they are on.
  'jtcat-halt-tx': (_a, st) => ({ send: [{ type: 'jtcat-halt-tx' }]
    .concat(st && st.fullAuto ? [{ type: 'jtcat-full-auto-cq', on: false }] : [])
    .concat(st && st.tune ? [{ type: 'jtcat-tune-toggle' }] : []) }),
  'jtcat-tune-toggle': () => one({ type: 'jtcat-tune-toggle' }),
  'jtcat-wspr-beacon': ([o]) => {
    o = o || {};
    const m = { type: 'jtcat-wspr-beacon' };
    if (o.enabled !== undefined) m.enabled = !!o.enabled;
    if (o.txPct !== undefined) m.txPct = Number(o.txPct);
    if (o.dBm !== undefined) m.dBm = Number(o.dBm);
    if (o.dBmAuto !== undefined) m.dBmAuto = !!o.dBmAuto; // Auto: report the beacon's RF power (#268)
    return one(m);
  },
  // PSK31 / JTTY
  'jtcat-psk-send': ([text]) => one({ type: 'jtcat-psk-send', text: s(text) }),
  'jtcat-psk-set-sql': ([v]) => one({ type: 'jtcat-psk-set-sql', value: Number(v) || 50 }),
  'jtcat-jtty-send': ([o]) => {
    o = (o && typeof o === 'object') ? o : { text: o };
    const m = { type: 'jtcat-jtty-send', text: s(o.text) };
    if (o.profile) m.profile = s(o.profile);
    return one(m);
  },
  'jtcat-jtty-set-profile': ([p]) => one({ type: 'jtcat-jtty-set-profile', profile: s(p) }),
  // QSO actions: this window becomes the shack's REMOTE QSO owner
  'jtcat-popout-reply': ([p]) => {
    p = p || {};
    if (!p.call) return { drop: true };
    const m = { type: 'jtcat-reply', call: s(p.call) };
    for (const k of ['grid', 'df', 'sliceId', 'text', 'nextStep', 'snr', 'slot', 'theirGrid', 'theirReport', 'rr73', 'report']) {
      if (p[k] !== undefined && p[k] !== null) m[k] = p[k];
    }
    return one(m);
  },
  'jtcat-popout-call-cq': ([modifier]) => one({ type: 'jtcat-call-cq', modifier: s(modifier) }),
  'jtcat-popout-cancel-qso': () => one({ type: 'jtcat-cancel-qso' }),
  'jtcat-popout-skip-phase': ([o]) => one(o && o.unconfirmed ? { type: 'jtcat-skip-phase', unconfirmed: true } : { type: 'jtcat-skip-phase' }),
  'jtcat-follow-radio': () => one({ type: 'jtcat-follow-radio' }),
  'jtcat-popout-auto-cq-mode': ([mode]) => one({ type: 'jtcat-auto-cq-mode', mode: s(mode, 'off') }),
  'jtcat-popout-set-chase-target': ([tag]) => one({ type: 'jtcat-set-chase-target', tag: s(tag) }),
  // Run (#1085): the click's TX on rides with the start (txOn), so a shack
  // that refuses the start leaves TX off. A shack without the capability
  // gets the separate TX on it always had.
  'jtcat-popout-full-auto-cq': ([o], st) => {
    const m = { type: 'jtcat-full-auto-cq', on: !!(o && o.on), modifier: s(o && o.modifier) };
    if (!m.on || !(o && o.txOn)) return one(m);
    if (shackTakesRunTxOn(st)) return one({ ...m, txOn: true });
    return { send: [m, { type: 'jtcat-enable-tx', enabled: true }] };
  },
  'jtcat-spot-target-clear': () => one({ type: 'jtcat-spot-target-clear' }),
  'jtcat-spot-target-call-now': () => one({ type: 'jtcat-spot-target-call-now' }),
  'jtcat-set-hold-tx-freq': ([on]) => one({ type: 'jtcat-set-hold-tx-freq', enabled: !!on }),
  // gains: the same domains on both sides (RX linear 0..1, TX gain 0..1)
  'jtcat-set-tx-gain': ([v]) => one({ type: 'jtcat-tx-gain', value: Math.max(0, Math.min(1, Number(v) || 0)) }),
  'jtcat-set-rx-gain': ([v]) => one({ type: 'jtcat-rx-gain', value: Math.max(0, Math.min(1, Number(v) || 0)) }),
};
for (const ch of RELAY_CHANNELS) OUT[ch] = (args) => one({ type: 'jtcat-relay', channel: ch, args: Array.isArray(args) ? args : [] });

// ── JS8 (the JS8 window) ────────────────────────────────────────────────────
// JS8 runs natively on the shack (lib/js8-engine.js, the same engine slot as
// FT8). Sends map like JTCAT's; the window's INVOKES need a return value, so
// main answers them (bridgeInvokeToShack): from a cache of the shack's JS8
// frames, or by awaiting the shack's reply by reqId.
const JS8_OUT = {
  'js8-set-hback': ([on]) => one({ type: 'js8-set-hback', enabled: !!on }),
  'js8-set-aprs-gate': ([on]) => one({ type: 'js8-set-aprs-gate', enabled: !!on }),
  'js8-set-groups': ([raw]) => one({ type: 'js8-set-groups', groups: s(raw) }),
  'js8-mail-read': ([id]) => one({ type: 'js8-mail-read', id: s(id) }),
  'js8call-thread-closed': () => one({ type: 'js8-thread-closed' }),
  'js8-set-swr-autotune': ([on]) => one({ type: 'js8-set-swr-autotune', enabled: !!on }),
  'js8-set-mail-opts': ([o]) => {
    o = o || {};
    const m = { type: 'js8-set-mail-opts' };
    if (o.hold !== undefined) m.hold = !!o.hold;
    if (o.unattended !== undefined) m.unattended = !!o.unattended;
    return one(m);
  },
};
Object.assign(OUT, JS8_OUT);
// ── SSTV (the SSTV window) ──────────────────────────────────────────────────
// The shack's SSTV window hears its radio and decodes; this window composes
// and shows. A picture to send goes as sstv-photo (main turns the composed
// RGBA into a PNG data URL: {photo:true}); a received one comes back as a
// finished image (no line-by-line paint on the wire), with progress between.
const SSTV_OUT = {
  'sstv-encode': () => ({ photo: true }),
  'sstv-tx-complete': () => one({ type: 'sstv-halt-tx' }), // remotely only HALT produces it
  'sstv-stop': () => one({ type: 'sstv-stop', reason: 'user' }),
  // #326: the waiting bar's buttons, for a picture the shack holds until its frequency is quiet.
  'sstv-wait-send-now': () => one({ type: 'sstv-send-now' }),
  'sstv-wait-cancel': () => one({ type: 'sstv-halt-tx' }),
  'sstv-audio': drop, 'sstv-set-sample-rate': drop, 'sstv-wf-bins': drop,
  'sstv-compose-state': drop, 'sstv-stop-multi': drop, 'sstv-slice-audio': drop,
  'sstv-redecode': () => ({ refuse: 'Redecode replays the decoder\'s own audio, which is on the shack. Use it on the shack PC.' }),
  'sstv-start-multi': () => ({ refuse: 'Multi-slice SSTV runs on the shack PC. Start it there.' }),
  'swr-guard-override': () => ({ refuse: 'The SWR guard is the shack\'s. Reset it on the shack PC.' }),
};
Object.assign(OUT, SSTV_OUT);
// ── APRS (the APRS window, #868) ────────────────────────────────────────────
// "Listen on my radio" runs at the shack, where the radio is: the switch and
// the band picker send the ECHOCAT wire's aprs-listen, the message ECHOCAT web
// sends, and the shack keeps every rule (its radio, its restore, its
// refusals, its Guest Pass handling). The window follows the shack's
// aprs-state; the stations its radio heard arrive as aprs-stations
// (lib/aprs-remote-shack.js). A shack with no APRS on the wire never sends
// aprs-state, and is refused here in one sentence.
const APRS_OUT = {
  'aprs-listen-set': ([on], st) => (st && st.aprs ? one(AprsRemoteShack.listenMessage(on)) : { refuse: AprsRemoteShack.SHACK_TOO_OLD }),
  'aprs-listen-band': ([band], st) => {
    if (!st || !st.aprs) return { refuse: AprsRemoteShack.SHACK_TOO_OLD };
    const m = AprsRemoteShack.bandMessage(s(band), st.aprsListenOn);
    return m ? one(m) : { drop: true };
  },
};
Object.assign(OUT, APRS_OUT);
// ── Winlink (the Winlink Mail window, #299) ─────────────────────────────────
// Pat, the modems, the mailbox and the radio are the shack's. The window's
// sends map onto the wire's winlink-* messages, the ones ECHOCAT sends; its
// invokes are answered by the shack (WINLINK_INVOKES, through
// bridgeInvokeToShack and lib/winlink-remote-shack.js). { local: true } = the
// window's own preference on this PC, run here as before.
const WINLINK_OUT = {
  'winlink-cmd-abort': () => one({ type: 'winlink-abort' }),
  'winlink-cmd-prompt': ([o]) => one({ type: 'winlink-prompt', id: s(o && o.id), value: s(o && o.value) }),
  'winlink-cmd-set-mode': ([mode]) => one({ type: 'winlink-set-mode', mode: s(mode) }),
  // The waterfall: the shack's own audio, sent as winlink-spectrum frames.
  'winlink-watch-audio': ([on]) => one({ type: 'winlink-watch', on: !!on }),
  'winlink-spectrum-mags': drop,
  'winlink-cmd-pref': ([o]) => {
    const key = s(o && o.key);
    if (key === 'winlinkWaterfallSpeed' || key === 'winlinkWaterfallShown') return { local: true };
    if (key === 'winlinkTxGain') return { refuse: "The modem's TX level is the shack's. Set it on the shack PC." };
    if (key === 'winlinkDeletedDays') return { refuse: 'How long Deleted keeps a message is set on the shack PC.' };
    return { drop: true };
  },
};
Object.assign(OUT, WINLINK_OUT);
const WINLINK_INVOKES = WinlinkRemoteShack.WINLINK_INVOKES;
const WINLINK_LOCAL_ONLY = {
  'get-waterfall-palette': 'this PC waterfall colours', 'set-waterfall-palette': 'this PC waterfall colours',
  'rig-bands-get': 'answered here: in remote mode activeRigBands() reads the shack capabilities',
  'winlink-pick-attachments': 'files on this PC (sent to the shack inside winlink-compose)',
  'winlink-open-settings': "this PC's Settings", 'audio-ack': 'local flow control',
  'rig-control': 'bridged by the rig path',
  'winlink-popout-minimize': 'window', 'winlink-popout-maximize': 'window', 'winlink-popout-close': 'window',
};
const SSTV_INVOKES = ['sstv-atu-tune'];
const SSTV_LOCAL_ONLY = {
  'get-waterfall-palette': 'this PC waterfall colours', 'set-waterfall-palette': 'this PC waterfall colours',
  'audio-ack': 'local VITA flow control', 'tune': 'bridged by the rig path', 'save-settings': 'this PC',
  'get-settings': 'this PC', 'sstv-get-gallery': 'this PC\'s gallery (a remote picture is saved here too)',
  'sstv-delete-image': 'this PC\'s gallery', 'sstv-load-file': 'this PC', 'sstv-gallery-set-call': 'this PC\'s gallery',
  'sstv-open-gallery-folder': 'this PC', 'sstv-keep-image': 'this PC (the picture shown here is saved to Received on this PC)', 'sstv-rig-state-get': 'mirrored rig state', 'sstv-context': 'this PC (call, grid, park)', 'sstv-sideband-get': 'this PC\'s choice', 'sstv-sideband-set': 'this PC\'s choice (main sends the mode to the shack)',
  'sstv-log-contact': 'this PC\'s log', 'sstv-templates-export': 'this PC', 'sstv-templates-import': 'this PC',
  'sstv-templates-sync-state': 'this PC', 'sstv-templates-sync-now': 'this PC', 'sstv-packs-list': 'this PC',
  'sstv-pack-get': 'this PC', 'sstv-pack-claim': 'this PC', 'sstv-pack-unclaim': 'this PC', 'sstv-pack-set-active': 'this PC',
  'sstv-popout-minimize': 'window', 'sstv-popout-maximize': 'window', 'sstv-popout-close': 'window',
  'mac-mic-capture-start': 'this PC microphone permission (#463)', 'mac-mic-silence': 'this PC capture (#463)',
  'rig-bands-get': 'answered here: in remote mode activeRigBands() reads the shack capabilities',
};

const JS8_INVOKES = ['js8-start', 'js8-stop', 'js8-heartbeat', 'js8-send-hb', 'js8call-send', 'js8-send-sms',
  'js8-log-prefill', 'js8call-threads', 'js8call-thread', 'js8-set-band', 'js8-set-offset'];
const JS8_LOCAL_ONLY = {
  'js8call-popout-minimize': 'window', 'js8call-popout-maximize': 'window', 'js8call-popout-close': 'window',
  'js8-map-popout': 'this PC (fed from the shack\'s heard lists)',
  'jtcat-halt-tx': 'bridged by the JTCAT table', 'jtcat-set-rx-gain': 'bridged by the JTCAT table',
  'jtcat-get-clock': 'this PC\'s clock', 'jtcat-check-clock': 'this PC\'s clock', 'jtcat-sync-clock': 'this PC\'s clock',
  'jtcat-open-time-settings': 'this PC', 'rig-control': 'bridged by the rig path', 'open-external': 'this PC',
  'rig-bands-get': 'answered here: in remote mode activeRigBands() reads the shack capabilities',
};

// Pop-out IPC that stays on this desktop by design (pure, local UI, or this
// PC's clock). Listed so the parity test can tell "decided" from "forgotten".
const LOCAL_ONLY = {
  'mac-mic-capture-start': 'this PC microphone permission (#463)', 'mac-mic-silence': 'this PC capture (#463)',
  // Waterfall colours (lib/waterfall-palettes.js): a display setting of this PC.
  'get-waterfall-palette': 'this PC waterfall colours', 'set-waterfall-palette': 'this PC waterfall colours',
  // Worked-states / countries map tints: this PC's log and its own map switches
  // (the laptop's log is the one it fills from the shack's attributed QSOs).
  'worked-roster-get': 'this PC\'s log', 'worked-overlay-get': 'this PC\'s map switches',
  'worked-overlay-set': 'this PC\'s map switches', 'worked-overlay-geo': 'bundled map shapes',
  'worked-sync': 'this PC\'s log (LoTW / QRZ fill)',
  'prior-contacts': 'this PC\'s log (the Prior contacts card, #154)',
  'jtcat-validate-tx-msg': 'pure validation, same codec here',
  'jtcat-jtty-validate': 'pure validation',
  'jtcat-get-clock': 'this PC\'s clock', 'jtcat-check-clock': 'this PC\'s clock',
  'jtcat-sync-clock': 'this PC\'s clock', 'jtcat-open-time-settings': 'this PC\'s settings',
  'jtcat-fd-window': 'local',
  'jtcat-set-rx-source': 'this PC\'s receive audio (#243: the WebSDR this PC is listening to)',
  'jtcat-dxpeditions-get': 'this PC\'s copy of the DXpedition feed (tuning goes through tune, which is bridged)',
  'rig-bands-get': 'answered here: in remote mode activeRigBands() reads the shack capabilities',
  'jtcat-tx-slot-get': 'first paint only; the shack\'s lock follows as jtcat-tx-slot-state',
  'jtcat-log': 'this PC\'s log', 'audio-ack': 'local VITA flow control',
  'jtcat-chime-test': 'this PC\'s speakers (Options > Sounds, Test)',
  'jtcat-scope-watch': 'bridged by the scope path (scope-subscribe)',
  'scope-enable-on-radio': 'bridged by the scope path',
  'rig-control': 'bridged by the rig path', 'tune': 'bridged by the rig path',
  'get-settings': 'this PC', 'save-settings': 'this PC (JTCAT_PREFS also go to the shack)',
  'qrz-lookup': 'this PC', 'open-external': 'this PC', 'log-popout-open': 'this PC',
  'qso-popout-open': 'this PC', 'jtcat-map-popout': 'this PC', 'actmap-popout-open': 'this PC',
  'qsos-today-summary': 'this PC\'s log, as the main window\'s TODAY panel (#1421)', 'qso-popout-open-dates': 'this PC\'s Logbook',
  'jtcat-open-watchlist-settings': 'this PC', 'jtcat-popout-close': 'window',
  'jtcat-popout-minimize': 'window', 'jtcat-popout-maximize': 'window', 'jtcat-popout-focus-main': 'window',
};

const same = (ch) => (m) => [[ch, strip(m)]];
function strip(m) { const { type, ...rest } = m || {}; return rest; }

const IN = {
  'jtcat-decode': same('jtcat-decode'),
  'jtcat-worked-update': same('jtcat-worked-update'),
  'jtcat-band-follow': same('jtcat-band-follow'),
  // the shack replays its last decodes at connect
  'jtcat-decode-batch': (m) => (Array.isArray(m.entries) ? m.entries.map(e => ['jtcat-decode', e]) : []),
  'jtcat-cycle': same('jtcat-cycle'),
  // MSK144 (#685): live pings and the settings in force
  'jtcat-msk144-ping': same('jtcat-msk144-ping'),
  'jtcat-msk144-state': same('jtcat-msk144-state'),
  // three shack paths send {running:false}; the pop-out reacts to state:'stopped'
  'jtcat-status': (m) => [['jtcat-status', m.running === false && !m.state ? { state: 'stopped' } : strip(m)]],
  // A shack that does not say whether its TX is on (txOn, below): the TX button goes by the QSO.
  'jtcat-qso-state': (m, st) => [...(st && typeof st.txOn === 'boolean' ? [] : [['jtcat-tx-on', { on: null }]]), ['jtcat-qso-state', strip(m)]],
  // the shack logged it: this window shows the same QSO logged card
  'jtcat-qso-logged': same('jtcat-qso-logged'),
  'jtcat-tx-status': same('jtcat-tx-status'),
  'jtcat-auto-cq-state': same('jtcat-auto-cq-state'),
  'jtcat-hunt-status': same('jtcat-hunt-status'),
  // This window IS the shack's remote owner: 'remote' reads as its own run.
  // The shack's ultracat flag is NOT this window's (#1085): ULTRACAT is
  // unlocked per computer, and the window's own unlock shows Run. A shack
  // that has not unlocked it refuses the start, and code + reason say so.
  'jtcat-ultracat-state': (m) => [
    ['jtcat-full-auto-cq-state', { active: !!m.fullAutoCq, ...(m.txOff ? { txOff: true } : {}), owner: m.owner === 'remote' ? 'popout' : (m.owner || null), reason: m.reason || '', code: s(m.code) }],
    ...(typeof m.txOn === 'boolean' ? [['jtcat-tx-on', { on: m.txOn }]] : []),
  ],
  'jtcat-spot-target': same('jtcat-spot-target'),
  'jtcat-chase-target': same('jtcat-chase-target'),
  'jtcat-wspr-spots': same('jtcat-wspr-spots'),
  'jtcat-wspr-beacon-state': same('jtcat-wspr-beacon-state'),
  // A WSPR band hop at the shack (#1566): the window marks the band, never tunes.
  'activity-state': (m) => {
    const band = WsprHopBand.hopBandOf(m);
    return band ? [['jtcat-wspr-hop-band', { band, remote: true }]] : [];
  },
  'jtcat-psk-rx': same('jtcat-psk-rx'),
  'jtcat-jtty-rx': same('jtcat-jtty-rx'),
  'jtcat-jtty-refused': same('jtcat-jtty-refused'),
  'jtcat-tune-state': same('jtcat-tune-state'),
  // the shack's TX slot lock, and its refusal of a reply into the locked slot
  'jtcat-tx-slot-state': same('jtcat-tx-slot-state'),
  'jtcat-slot-refused': same('jtcat-slot-refused'),
  'jtcat-rx-gain-state': (m) => [['jtcat-set-rx-gain', Number(m.value)]],
  'jtcat-tx-gain-state': (m) => [['jtcat-set-tx-gain', Number(m.value)]],
  'jtcat-hold-tx-state': (m) => [['jtcat-flag-state', { key: 'jtcatHoldTxFreq', enabled: !!m.enabled }]],
  // one spectrum feeds whichever window is open (FT8 family or JS8)
  'jtcat-spectrum': (m) => (Array.isArray(m.bins) ? [['jtcat-remote-spectrum', m.bins], ['js8-spectrum', m.bins]] : []),
  // JS8: the JS8 window's own channels. js8-state lacks `connected`, which
  // the window reads as "the engine is up".
  'js8-state': (m) => [['js8call-status', { ...strip(m), connected: !!m.running }]],
  'js8-threads': same('js8call-threads'),
  'js8-heard': (m) => [['js8call-heard', Array.isArray(m.list) ? m.list : []]],
  'js8-activity': same('js8call-activity'),
  // SSTV (sstv-rx-image is converted and saved in main: remoteSstvInbound)
  'sstv-rx-progress': (m) => [['sstv-rx-line', { line: Number(m.line) || 0, totalLines: Number(m.totalLines) || 0, rgba: [] }]],
  'sstv-rx-fskid': same('sstv-rx-fskid'),
  // The shack plays the audio; this window shows a progress bar for it.
  'sstv-tx-status': (m) => (m.state === 'tx'
    ? [['sstv-tx-audio', { samples: [], durationSec: Number(m.durationSec) || 0, daxTx: true, directTxLabel: 'the shack' }]]
    : m.state === 'waiting' // #326: the shack holds the picture until its frequency is quiet
      ? [['sstv-tx-status', { state: 'waiting', waitedSec: Number(m.waitedSec) || 0, maxWaitSec: Number(m.maxWaitSec) || 0, quietSec: Number(m.quietSec) || 0, quietNeedSec: Number(m.quietNeedSec) || 0, heard: String(m.heard || 'busy') }]]
      : [['sstv-tx-status', { state: 'rx', error: m.error || undefined }]]),
  'sstv-decoder-state': (m) => [['sstv-status', { state: m.running ? 'running' : 'stopped' }]],
  'sstv-wf-bins': (m) => (Array.isArray(m.bins) ? [['sstv-remote-wf-bins', m.bins]] : []),
  // APRS (#868): the shack's listening state and the stations its radio heard.
  'aprs-state': (m) => [['aprs-listen', AprsRemoteShack.listenFromState(m)]],
  'aprs-stations': (m, st) => {
    const p = AprsRemoteShack.packetsFromStations(m, st && st.aprsRfSeen);
    return p.length ? [['aprs-packets', p]] : [];
  },
  // Winlink (#299): the shack's state, folders and session, and its waterfall.
  // st.serverCaps: the shack's hello capabilities (an older shack lacks winlink-mine, #585).
  'winlink-state': (m, st) => [['winlink-state', WinlinkRemoteShack.windowState(m, st && st.serverCaps)]],
  'winlink-mailbox': (m) => [['winlink-mailbox', { box: s(m.box), messages: Array.isArray(m.messages) ? m.messages : [], total: m.total }]],
  'winlink-session': (m) => [['winlink-session', (m.session && typeof m.session === 'object') ? m.session : {}]],
  'winlink-spectrum': (m) => (Array.isArray(m.bins) ? [['winlink-remote-spectrum', { mags: WinlinkRemoteShack.magsFromWireBins(m.bins), busy: !!m.busy }]] : []),
  'jtcat-mode-hopped': same('jtcat-mode-hopped'),
  // A hand-over between this window and the shack's own JTCAT window.
  'jtcat-owner': (m) => (m.owner === 'shack'
    ? [['jtcat-qso-state', { phase: 'error', error: String(m.message || 'The shack took over FT8.') }], ['jtcat-status', { state: 'stopped' }]]
    : [['jtcat-qso-notice', { message: String(m.message || 'You took over FT8 from the shack.') }]]),
};

/** What the bridge tracks from the shack's frames to make OUT decisions. */
function trackState(st, m) {
  if (!m || !m.type) return st;
  if (m.type === 'jtcat-hold-tx-state') st.holdTx = !!m.enabled;
  else if (m.type === 'jtcat-ultracat-state') { st.fullAuto = !!m.fullAutoCq; st.txOn = typeof m.txOn === 'boolean' ? m.txOn : null; }
  else if (m.type === 'jtcat-tune-state') st.tune = !!m.active;
  else if (m.type === 'jtcat-status') st.running = m.state === 'running' || m.running === true;
  else if (m.type === 'aprs-state') { st.aprs = true; st.aprsListenOn = AprsRemoteShack.shackListening(m); }
  return st;
}

/** The per-profile prefs in a save-settings patch, as jtcat-set-pref messages. */
function prefMessages(patch) {
  const out = [];
  if (!patch || typeof patch !== 'object') return out;
  for (const [key, type] of Object.entries(JTCAT_PREFS)) {
    if (!(key in patch)) continue;
    const v = patch[key];
    if (typeof v !== type) continue;
    out.push({ type: 'jtcat-set-pref', key, value: v });
  }
  return out;
}

/** The shack's check of an incoming jtcat-set-pref: the value to store, or undefined. */
function acceptPref(key, value) {
  const type = JTCAT_PREFS[key];
  if (!type || typeof value !== type) return undefined;
  if (type === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Math.max(-1000000, Math.min(1000000, value));
  }
  if (type === 'string') return value.slice(0, 64);
  return value;
}

module.exports = { OUT, IN, RUN_TX_ON_CAP, LOCAL_ONLY, APRS_OUT, WINLINK_OUT, WINLINK_INVOKES, WINLINK_LOCAL_ONLY, RELAY_CHANNELS, JTCAT_PREFS, JS8_OUT, JS8_INVOKES, JS8_LOCAL_ONLY, SSTV_OUT, SSTV_INVOKES, SSTV_LOCAL_ONLY, trackState, prefMessages, acceptPref };
