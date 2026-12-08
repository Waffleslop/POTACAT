// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Answer Winlink calls when idle (the P2P listener, phase 1): when it starts,
// when it stops, the operator's limits, and the transmit guards. Pure: main.js
// feeds it events and carries out what it returns. The legal check is
// lib/winlink-auto-control.js; this module never decides a frequency.
//
// Casey, 2026-12-08: "build listener first. allow listen. limits ok but let
// user be able to edit." The plan: the workspace's
// docs/winlink-idle-gateway-plan-2026-12-07.md, sections 4 and 6.
//
//  Starting: Idle Mode's countdown, held off by everything that holds Idle
//    Mode off (JTCAT decoding, APRS listening, a watching ECHOCAT device) and
//    by a Winlink session of the operator's own. With the setting on, it IS
//    the idle mode on that rig: it replaces SSTV / WSPR / PSK31 / JTTY / JS8 /
//    APRS on idle, it never runs beside one.
//  Stopping: anything the operator does. A plain return (a click in POTACAT)
//    lets a call in progress finish for up to the finish limit, then cuts it;
//    an action that takes the radio (a spot click, PTT, the knob or SmartSDR
//    moving the slice, a Winlink Connect, a JTCAT start, an ECHOCAT device
//    taking control, the off switch) cuts it at once.
//  Guards while it transmits: a power limit apart from the usual power, at most
//    so many minutes of transmit in any hour, and PTT dropped when Pat or the
//    modem stops answering.

'use strict';

/** The operator's limits: default, and the sane range each may be set to. */
const LIMITS = Object.freeze({
  finishCapMin: Object.freeze({ def: 3, min: 0, max: 10, label: 'Minutes a call may finish after you come back' }),
  dutyMinPerHour: Object.freeze({ def: 15, min: 1, max: 30, label: 'Most minutes of transmit in any hour' }),
  powerW: Object.freeze({ def: 25, min: 1, max: 200, label: 'Transmit power while answering (watts)' }),
});

const DEFAULTS = Object.freeze({
  on: false,
  dialKhz: 0,
  bwHz: 500,
  finishCapMin: LIMITS.finishCapMin.def,
  dutyMinPerHour: LIMITS.dutyMinPerHour.def,
  powerW: LIMITS.powerW.def,
});

/** PTT is dropped when Pat or the modem has said nothing for this long while keyed. */
const PTT_SILENCE_MS = 10000;
/** Listening ends when Pat has not answered for this long (not keyed). */
const PAT_SILENCE_MS = 60000;
/** After the hour's transmit is used up, listening starts again once this much is free. */
const DUTY_RESUME_MS = 2 * 60000;
const HOUR_MS = 3600000;

/**
 * One limit, checked. Returns {ok, value, why}. A blank or missing value is
 * the default; anything else must be a number inside the range.
 */
function checkLimit(name, raw) {
  const L = LIMITS[name];
  if (!L) return { ok: false, value: null, why: 'Unknown setting' };
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: L.def, why: '' };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { ok: false, value: L.def, why: `${L.label}: type a number from ${L.min} to ${L.max}.` };
  const v = Math.round(n);
  if (v < L.min || v > L.max) return { ok: false, value: Math.min(L.max, Math.max(L.min, v)), why: `${L.label}: ${L.min} to ${L.max}.` };
  return { ok: true, value: v, why: '' };
}

/**
 * The per-rig setting as stored (rig.winlinkListen), every field held to its
 * range. Never throws; a bad value becomes the nearest good one.
 */
function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const dial = Number(r.dialKhz);
  const bw = [200, 500, 1000, 2000].includes(Number(r.bwHz)) ? Number(r.bwHz) : DEFAULTS.bwHz;
  return {
    on: r.on === true,
    dialKhz: Number.isFinite(dial) && dial > 0 ? Math.round(dial * 10) / 10 : 0,
    bwHz: bw,
    finishCapMin: checkLimit('finishCapMin', r.finishCapMin).value,
    dutyMinPerHour: checkLimit('dutyMinPerHour', r.dutyMinPerHour).value,
    powerW: checkLimit('powerW', r.powerW).value,
  };
}

/**
 * '' when the listener may start now, else why not:
 *  'off' | 'legal' | 'remote-mode' | 'jtcat' | 'aprs' | 'remote' | 'winlink' | 'radio' | 'swr' | 'notice' | 'no-ardop' | 'power' | 'duty'
 * powerKnown: POTACAT can set this radio's power and knows what it is now
 * (the power limit is set at the start and the old power put back at the end).
 * Idle Mode's own countdown has already run out when this is asked.
 */
function startBlocker({
  on = false, legalOk = false, remoteMode = false, jtcatDecoding = false, aprsListening = false,
  remoteWatching = false, winlinkSession = false, radioBusy = false, swrTripped = false,
  noticeAccepted = true, ardopAvailable = true, powerKnown = true, dutyRoomMs = Infinity,
} = {}) {
  if (!on) return 'off';
  if (!legalOk) return 'legal';
  if (remoteMode) return 'remote-mode';
  if (jtcatDecoding) return 'jtcat';
  if (aprsListening) return 'aprs';
  if (remoteWatching) return 'remote';
  if (winlinkSession) return 'winlink';
  if (radioBusy) return 'radio';
  if (swrTripped) return 'swr';
  if (!noticeAccepted) return 'notice';
  if (!ardopAvailable) return 'no-ardop';
  if (!powerKnown) return 'power';
  if (dutyRoomMs < DUTY_RESUME_MS) return 'duty';
  return '';
}

/** The one log line when a start is held off. */
function blockerText(why, detail = '') {
  switch (why) {
    case 'legal': return `Winlink listening: not started — ${detail || 'the channel did not pass the legal check'}`;
    case 'remote-mode': return 'Winlink listening: not started — this POTACAT is driving another station';
    case 'jtcat': return 'Winlink listening: not started — JTCAT is decoding';
    case 'aprs': return 'Winlink listening: not started — APRS is listening on the radio';
    case 'remote': return 'Winlink listening: not started — an ECHOCAT device is connected';
    case 'winlink': return 'Winlink listening: not started — a Winlink session of yours is running';
    case 'radio': return `Winlink listening: not started — the radio is in use${detail ? ' by ' + detail : ''}`;
    case 'swr': return 'Winlink listening: not started — the SWR guard has tripped';
    case 'notice': return 'Winlink listening: not started — open Winlink once and accept its notice first';
    case 'no-ardop': return `Winlink listening: not started — ${detail || 'ARDOP is not available on this radio'}`;
    case 'power': return 'Winlink listening: not started — POTACAT cannot set this radio\'s power, or the radio has not reported it yet, so the power limit could not be kept';
    case 'duty': return 'Winlink listening: not started — this hour\'s transmit time is used up';
    default: return '';
  }
}

/** Operator actions that cut a call at once (no finish time). */
const CUT_NOW = Object.freeze(['ptt', 'spot', 'knob', 'winlink-connect', 'jtcat', 'echocat', 'off', 'operator-took', 'rig-switch', 'quit']);
/** Of those, the ones that take the radio somewhere: it stays where the operator put it. */
const TAKES_RADIO = Object.freeze(['ptt', 'spot', 'knob', 'winlink-connect', 'jtcat', 'echocat', 'operator-took', 'rig-switch']);

/**
 * Transmit time in a rolling hour. keyDown/keyUp with times; usedMs(now) is
 * the transmit inside the last hour, a carrier still on counted to now.
 */
function createDutyMeter({ windowMs = HOUR_MS } = {}) {
  let spans = []; // [start, end]
  let keyedAt = null;
  const prune = (now) => { spans = spans.filter((s) => s[1] > now - windowMs); };
  return {
    keyDown(now) { if (keyedAt === null) keyedAt = now; },
    keyUp(now) { if (keyedAt !== null) { spans.push([keyedAt, Math.max(keyedAt, now)]); keyedAt = null; } prune(now); },
    keyed: () => keyedAt !== null,
    usedMs(now) {
      prune(now);
      const from = now - windowMs;
      let t = 0;
      for (const [a, b] of spans) t += Math.max(0, Math.min(b, now) - Math.max(a, from));
      if (keyedAt !== null) t += Math.max(0, now - Math.max(keyedAt, from));
      return t;
    },
    roomMs(now, limitMs) { return Math.max(0, limitMs - this.usedMs(now)); },
    reset() { spans = []; keyedAt = null; },
  };
}

/**
 * The listener's states and what each event does. Every method returns
 * {state, do: [...actions], log: [...lines], why?} and never throws.
 * Actions main carries out:
 *   'start-listening'  Pat listens (restarted with --listen ardop on the channel)
 *   'stop-listening'   Pat stops taking new calls (a call in progress goes on)
 *   'cut-call'         end the call in progress now (Pat disconnects)
 *   'drop-ptt'         PTT off now
 *   'end'              the mode ends: Pat back to a client, the radio, power and DAX handed back
 *   'return-radio'     with 'end': put the radio back (absent = the operator took it)
 * States: 'off' | 'listening' | 'call' | 'finishing' | 'resting'
 */
function createListenMachine({ limits = {}, now = Date.now } = {}) {
  const lim = normalizeSettings(limits);
  const duty = createDutyMeter();
  let state = 'off';
  let caller = '';
  let finishBy = 0;
  let lastPatAt = 0;
  let lastModemAt = 0;
  let mailSaid = new Set();
  const dutyLimitMs = () => lim.dutyMinPerHour * 60000;
  const out = (doList = [], log = [], why = '') => ({ state, do: doList, log, why });

  function end(why, { returnRadio = true, line = '' } = {}) {
    const was = state;
    const doList = [];
    if (duty.keyed()) { duty.keyUp(now()); doList.push('drop-ptt'); }
    if (was === 'call' || was === 'finishing') doList.push('cut-call');
    doList.push('end');
    if (returnRadio) doList.push('return-radio');
    state = 'off';
    caller = '';
    finishBy = 0;
    return out(doList, [line || `Winlink listening: ended — ${why}`], why);
  }

  return {
    get state() { return state; },
    get caller() { return caller; },
    get limits() { return { ...lim }; },
    get finishBy() { return finishBy; },
    active: () => state !== 'off',
    transmitting: () => duty.keyed(),
    dutyUsedMs: () => duty.usedMs(now()),
    dutyRoomMs: () => duty.roomMs(now(), dutyLimitMs()),

    /** Idle Mode's countdown ran out and startBlocker said ''. */
    start({ dialKhz, bwHz } = {}) {
      if (state !== 'off') return out();
      state = 'listening';
      lastPatAt = now();
      lastModemAt = now();
      return out(['start-listening'], [`Winlink listening: started on ${Number(dialKhz).toFixed(1)} kHz dial, ARDOP ${Number(bwHz) || lim.bwHz} Hz, up to ${lim.powerW} W`]);
    },

    /** Pat or the modem said something (a status frame, a log line, the API answered). */
    patAlive() { lastPatAt = now(); },
    modemAlive() { lastModemAt = now(); },

    /** Pat reports a connected call from `call`. */
    callStarted(call) {
      if (state === 'off' || state === 'resting') return out();
      if (state === 'call' || state === 'finishing') { caller = caller || String(call || '').toUpperCase(); return out(); }
      state = 'call';
      caller = String(call || '').toUpperCase();
      mailSaid = new Set();
      return out([], [`Winlink listening: call from ${caller || 'a station'}`]);
    },

    /** A message moved during the call. */
    mail(direction, subject = '', mid = '') {
      if (state !== 'call' && state !== 'finishing') return out();
      if (mid) { if (mailSaid.has(mid)) return out(); mailSaid.add(mid); }
      const dir = direction === 'receiving' || direction === 'in' ? 'in' : 'out';
      return out([], [`Winlink listening: mail ${dir}${subject ? ' — ' + String(subject).slice(0, 80) : ''}${caller ? ' (' + caller + ')' : ''}`]);
    },

    /** Pat reports the call is over. */
    callEnded() {
      if (state === 'finishing') return end('the call finished after you came back');
      if (state !== 'call') return out();
      const who = caller;
      state = 'listening';
      caller = '';
      return out([], [`Winlink listening: call ${who ? 'from ' + who + ' ' : ''}ended, listening again`]);
    },

    /** PTT went on or off (the shim). */
    ptt(on) {
      if (on) { duty.keyDown(now()); lastPatAt = now(); lastModemAt = now(); }
      else duty.keyUp(now());
      return out();
    },

    /**
     * The operator did something. kind in CUT_NOW cuts at once; anything else
     * ('activity') lets a call finish for up to the finish limit.
     * `took` = the operator took the radio: it is not put back.
     */
    operator(kind = 'activity', { took = false } = {}) {
      if (state === 'off') return out();
      const cutNow = CUT_NOW.includes(kind);
      if (!cutNow && (state === 'call' || state === 'finishing') && lim.finishCapMin > 0) {
        if (state === 'finishing') return out();
        state = 'finishing';
        finishBy = now() + lim.finishCapMin * 60000;
        return out(['stop-listening'], [`Winlink listening: you are back — the call from ${caller || 'the station'} may finish, for up to ${lim.finishCapMin} min`]);
      }
      const label = { ptt: 'you pressed PTT', spot: 'you clicked a spot', knob: 'the radio was tuned', 'winlink-connect': 'you started a Winlink Connect', jtcat: 'you started JTCAT', echocat: 'an ECHOCAT device took control', off: 'you turned it off', 'operator-took': 'you took the radio', 'rig-switch': 'another radio was chosen', quit: 'POTACAT is closing', activity: 'you are back' }[kind] || 'you are back';
      // An action that takes the radio wins: it is not put back under it (lib/idle-radio-return.js).
      return end(label, { returnRadio: !took && !TAKES_RADIO.includes(kind) });
    },

    /** Every few seconds. */
    tick() {
      const t = now();
      // Watchdog: keyed, and Pat or the modem has gone quiet.
      if (duty.keyed() && (t - lastPatAt > PTT_SILENCE_MS && t - lastModemAt > PTT_SILENCE_MS)) {
        return end('Pat and the modem stopped answering while the radio was keyed — PTT dropped');
      }
      if (state !== 'off' && !duty.keyed() && t - lastPatAt > PAT_SILENCE_MS) return end('Pat stopped answering');
      if (state === 'finishing' && t >= finishBy) return end(`the call ran past the ${lim.finishCapMin}-minute finish limit`);
      // The hour's transmit.
      if ((state === 'listening' || state === 'call') && duty.usedMs(t) >= dutyLimitMs()) {
        const wasCall = state === 'call';
        const doList = [];
        if (duty.keyed()) { duty.keyUp(t); doList.push('drop-ptt'); }
        if (wasCall) doList.push('cut-call');
        doList.push('stop-listening');
        state = 'resting';
        caller = '';
        return out(doList, [`Winlink listening: ${lim.dutyMinPerHour} minutes of transmit in the last hour — not answering until there is room again`], 'duty');
      }
      if (state === 'resting' && duty.roomMs(t, dutyLimitMs()) >= Math.min(DUTY_RESUME_MS, dutyLimitMs())) {
        state = 'listening';
        lastPatAt = t;
          return out(['start-listening'], ['Winlink listening: transmit time is free again — listening again']);
      }
      return out();
    },

    /** The SWR guard tripped, the transmit limit fired, or the radio refused to key. */
    txFault(why) {
      if (state === 'off') return out();
      return end(why || 'a transmit guard stopped it');
    },
  };
}

/**
 * The caller's call sign from Pat's status remote_addr ("W1AW", "ardop://W1AW",
 * "W1AW-10@..."), upper case, or '' when it does not look like one.
 */
function callerFromRemoteAddr(addr) {
  const s = String(addr || '').trim().replace(/^[a-z0-9+.-]+:\/\//i, '').split(/[/:@\s]/)[0].toUpperCase();
  return /^[A-Z0-9]{1,3}[0-9][A-Z0-9]{0,4}(-\d{1,2})?$/.test(s) ? s : '';
}

/**
 * A call sign from a Pat log line that says an inbound connect arrived. Pat
 * logs "Got connect (ardop): W1AW" for a listener (app/listen.go, as read for
 * this plan; not seen on air yet). '' for any other line.
 */
function callFromPatLine(line) {
  const m = /got connect\s*\(([^)]*)\)\s*:\s*(\S+)/i.exec(String(line || ''));
  return m ? callerFromRemoteAddr(m[2]) : '';
}

module.exports = {
  callerFromRemoteAddr, callFromPatLine,
  LIMITS, DEFAULTS, CUT_NOW, TAKES_RADIO, PTT_SILENCE_MS, PAT_SILENCE_MS, DUTY_RESUME_MS, HOUR_MS,
  checkLimit, normalizeSettings, startBlocker, blockerText, createDutyMeter, createListenMachine,
};
