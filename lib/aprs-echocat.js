// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// APRS on the phone through the desktop (phase 6): what an ECHOCAT client
// that lists the capability `aprs` gets, and what it may ask for.
//
//  - aprs-stations: a snapshot when the client subscribes (chunked by bytes,
//    like worked-qsos), then deltas batched every 1.5 s: add, update and gone
//    (aged out after an hour, or a killed object). Rows come from the same
//    store the APRS window keeps (lib/aprs-stations.js), cut to the fields a
//    phone draws (slimStation).
//  - aprs-state: the feed's link, "Listen on my radio", the iGate and the
//    internet beacon, the same payloads the APRS window gets, coalesced to
//    at most one message every 500 ms.
//  - aprs-subscribe / aprs-listen / aprs-igate / aprs-beacon-is go to the
//    desktop's own functions (deps), the ones the APRS window and Settings
//    call, so every gate and every refusal sentence is the window's.
//
// The feed runs while the APRS window is open OR a client is subscribed.
// Listening a client turned on stops when that client leaves, unless the APRS
// window is open (then the window's rule applies: closing it stops listening).
// A Guest Pass may watch and listen, never beacon or change the iGate: both
// go out under the owner's callsign. Listening a guest turned on never gates
// (guestListening), so a guest cannot put the owner's iGate to work either.
//
// The radio beacon (ECHOCAT ask 2026-11-21, Casey's go): aprs-beacon-rf asks
// for ONE beacon over the radio, the window's "Beacon now (radio)" run with
// the same gate and caps. Owner devices only; aprs-state.beacon.rf says
// whether it may go and what it would send (band, frequency, power).
//
// Band tag and find a call (ECHOCAT ask 2026-11-21, Casey's go):
//  - rf.band on each row: the band the radio was listening on when it last
//    heard that station ('2m' | '30m', '' = not known); rf.bands: every band
//    it was heard on while held. Feeds the phone's 2 m | 30 m | Both filter.
//  - aprs-find {call}: follow ONE call per subscribed device on APRS-IS
//    beyond rangeKm (a budlist term on the feed, lib/aprs-is-feed.js). A call
//    with no SSID follows every SSID of it. {call: ''} stops; unsubscribing or
//    leaving stops it too. Rows for a followed call come in like any other and
//    stay while the find is on (they are not aged out). At most MAX_FOLLOW
//    calls across every device. A Guest Pass may find, as it may watch:
//    nothing is sent anywhere under the owner's callsign and nothing transmits.
//
// Heard you (ECHOCAT handoff 2026-11-22, Casey's go; lib/aprs-heard-you.js):
// beaconSent(source) after every radio beacon the radio reported sending
// keeps the read-only feed up for 15 minutes (window closed, nobody
// subscribed or not) and budlists the beacon call. The iGates and
// digipeaters that heard it get `heardMe {at, by, beacons, lastBeaconAt}` on
// their row (a row with lat/lon null until their own position arrives),
// go to every subscribed device whatever its range, and stay 60 minutes after
// heardMe.at. aprs-state.beacon.rf.heard {until, count, lastAt} says how the
// watch is going. Owner and guest alike: read only.
//
// Map view (ECHOCAT handoff 2026-11-22, Casey: "build map view"; lib/aprs-view.js):
// aprs-view {n, s, e, w} from a subscribed device asks the feed for that area
// (a/ term, two across the antimeridian, capped to 4000 km a side, centre
// kept). {} stops; unsubscribing or leaving stops it too. Several devices: one
// area per device, at most View.MAX_VIEWS (a fifth is refused 'full'). The
// range term stays beside the areas while the APRS window is open or any
// subscribed device has no view, so the window's range and a phone on miles
// keep working; with every subscriber on Map view and the window closed, the
// areas take its place. aprs-state feed.area {n, s, e, w, capped} | null is
// that device's own area (remote-server fills it per device from areaBy).
// Every row in the store goes to every subscribed device, so stations in the
// box arrive whatever rangeKm is; budlist terms (aprs-find, heard you) stay.
// Owner and guest alike: read only, nothing transmits.
'use strict';

const Stations = require('./aprs-stations');
const Feed = require('./aprs-is-feed');
const HeardYou = require('./aprs-heard-you');
const View = require('./aprs-view');

const FLUSH_MS = 1500;
const STATE_MS = 500;
const PRUNE_IDLE_MS = 60 * 1000;   // the store ages out at least this often with nobody subscribed
const CHUNK_BYTES = 200 * 1024;
const BANDS = ['2m', '30m'];

const PassWording = require('./pass-wording');
// What a Guest Pass may not ask for here: both act under the owner's callsign.
// remote-server refuses them at the wall (lib/guest-pass-authority.js) with
// the sentence from lib/pass-wording.js; handle() refuses them a second time.
const GUEST_REFUSED = new Set(['aprs-beacon-is', 'aprs-igate', 'aprs-beacon-rf']);

/** The fields a phone draws for one station row (lib/aprs-stations.js row). */
function slimStation(r) {
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  return {
    key: r.key,
    call: r.call,
    label: r.label || r.call,
    type: r.type || 'position',
    lat: num(r.lat), lon: num(r.lon),
    symbol: (r.symbolTable || '') + (r.symbol || ''),
    cls: r.cls || 'other',
    course: num(r.course), speed: num(r.speed), altitude: num(r.altitude),
    comment: r.comment || '',
    status: r.status || '',
    lastHeard: r.lastHeard || 0,
    isHeard: r.isHeard || null,
    heardByMe: !!r.rf,
    rf: r.rf ? {
      kind: r.rf.kind === 'digi' ? 'digi' : 'direct', digi: r.rf.digi || '', lastHeard: r.rf.lastHeard || 0, packets: r.rf.packets || 0,
      band: typeof r.rf.band === 'string' ? r.rf.band : '', bands: Array.isArray(r.rf.bands) ? r.rf.bands.slice() : [],
    } : null,
    distanceKm: num(r.distanceKm), bearing: num(r.bearing),
    // Heard you (2026-11-22): this station heard a radio beacon of mine; null otherwise.
    heardMe: r.heardMe ? { at: r.heardMe.at || 0, by: r.heardMe.by === 'digi' ? 'digi' : 'igate', beacons: r.heardMe.beacons || 0, lastBeaconAt: r.heardMe.lastBeaconAt || 0 } : null,
  };
}

function byteLen(o) {
  try { return Buffer.byteLength(JSON.stringify(o)) + 1; } catch { return 1; }
}

/** Rows in slices whose JSON stays under maxBytes (one oversized row gets its own slice). */
function chunkRows(rows, maxBytes) {
  const limit = Math.max(1, maxBytes || CHUNK_BYTES);
  const out = [];
  let cur = [], size = 2;
  for (const r of rows) {
    const n = byteLen(r);
    if (cur.length && size + n > limit) { out.push(cur); cur = []; size = 2; }
    cur.push(r); size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** The C2S messages, cleaned. null = not one of ours. */
function parseRequest(msg) {
  if (!msg || typeof msg !== 'object') return null;
  switch (msg.type) {
    case 'aprs-subscribe': {
      const km = Math.round(Number(msg.rangeKm));
      return { type: msg.type, on: msg.on === true, rangeKm: isFinite(km) && km > 0 ? km : null };
    }
    case 'aprs-listen':
      return { type: msg.type, on: msg.on === true, band: BANDS.indexOf(msg.band) >= 0 ? msg.band : '' };
    case 'aprs-igate':
      return { type: msg.type, on: msg.on === true };
    case 'aprs-beacon-is':
      return { type: msg.type };
    case 'aprs-beacon-rf':
      // band: only used when Listen is off and the desktop sets the radio up for the beacon.
      return { type: msg.type, band: BANDS.indexOf(msg.band) >= 0 ? msg.band : '' };
    case 'aprs-view': {
      // {} stops; a box is checked strictly (lib/aprs-view.js); anything else is bad: true.
      const v = View.parseView(msg);
      if (v.stop) return { type: msg.type, stop: true };
      return v.box ? { type: msg.type, box: v.box } : { type: msg.type, bad: true };
    }
    case 'aprs-find': {
      // call: '' (or missing) stops; anything that is not a plain callsign is bad: true.
      const raw = typeof msg.call === 'string' ? msg.call.trim() : '';
      if (!raw) return { type: msg.type, call: '' };
      const c = Feed.findCall(raw);
      return c ? { type: msg.type, call: c } : { type: msg.type, call: '', bad: true };
    }
    default:
      return null;
  }
}

/** Does this row belong to a followed call? 'K5ABC' follows K5ABC and K5ABC-n; 'K5ABC-9' that station only. */
function followMatch(find, row) {
  const c = String((row && row.call) || '').toUpperCase();
  if (!find || !c) return false;
  if (find.indexOf('-') >= 0) return c === find;
  return c === find || c.startsWith(find + '-');
}

const FIND_TEXT = {
  'bad-call': 'That is not a callsign POTACAT can follow. Use letters, digits and one SSID, like K5ABC or K5ABC-9.',
  'not-subscribed': 'Open the APRS view first, then search for the call.',
  full: 'POTACAT is already following ' + Feed.MAX_FOLLOW + ' calls for other devices. Try again when one stops.',
};

const VIEW_TEXT = {
  'bad-view': 'POTACAT could not read that map area. Move the map a little and it will try again.',
  'not-subscribed': 'Open the APRS view first, then choose Map view.',
  full: 'POTACAT is already following the maps of ' + View.MAX_VIEWS + ' devices. Try again when one stops.',
};

/** A Guest Pass may not do this: the sentence it is told, or '' when it may. */
function guestRefusal(type) { return GUEST_REFUSED.has(type) ? PassWording.refusalText(type) : ''; }

/** A coordinate cut to whole minutes, as the approximate beacon packet sends it (lib/aprs-beacon.js). */
function wholeMinutes(v) {
  const a = Math.abs(v);
  let deg = Math.floor(a);
  let min = Math.floor((a - deg) * 60 + 1e-9);
  if (min >= 60) { deg++; min = 0; }
  return (v < 0 ? -1 : 1) * (deg + min / 60);
}

/**
 * The beacon position for the wire: never more exact than the packet. With
 * "approximate" on (the default) it is cut to whole minutes, as on the air.
 */
function wirePosition(p, approx) {
  if (!p || !isFinite(p.lat) || !isFinite(p.lon)) return null;
  return approx
    ? { lat: wholeMinutes(p.lat), lon: wholeMinutes(p.lon), source: p.source || '', approx: true }
    : { lat: p.lat, lon: p.lon, source: p.source || '', approx: false };
}

/**
 * The radio beacon for the wire (aprs-state.beacon.rf): whether one press may
 * send now, and what it would send, so the phone's confirm shows band,
 * frequency and power before anything transmits. lastResult: 'confirmed' (the
 * radio reported transmit), 'unconfirmed' (keyed, no readback) or 'not-sent'.
 */
function wireRf(rf) {
  if (!rf || typeof rf !== 'object') return null;
  const n = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  return {
    ready: !!rf.ready, setup: !!rf.setup, sentence: rf.sentence || '',
    band: rf.band || '', mhz: rf.mhz || '', modeLabel: rf.modeLabel || '', powerW: n(rf.powerW),
    airSeconds: n(rf.airSeconds), sending: !!rf.sending,
    lastAt: n(rf.lastAt), lastResult: rf.lastResult || '', lastSentence: rf.lastSentence || '',
  };
}

/** One aprs-state from the window's own payloads. */
function buildState({ feed, listen, igate, beacon, subscribers } = {}) {
  const f = feed || {};
  const l = listen || {};
  const i = igate || {};
  const b = beacon || {};
  const out = {
    feed: { state: f.state || 'off', server: f.server || '', km: f.km || null, anonymous: !!f.anonymous, subscribers: subscribers || 0 },
    listen: {
      on: !!l.on, state: l.state || 'off', band: l.band || '', bands: Array.isArray(l.bands) ? l.bands.slice() : [],
      modeLabel: l.modeLabel || '', mhz: l.mhz || '', heard: l.heard || 0, lastAt: l.lastAt || 0,
      sentence: l.sentence || '', note: l.note || '',
    },
    igate: {
      on: !!i.on, active: !!i.active, call: i.call || '', link: i.link || 'stopped',
      gated: i.gated || 0, lastAt: i.lastAt || 0, lastFrom: i.lastFrom || '', sentence: i.sentence || '',
      paused: i.paused || '', // "iGate paused: a guest has the radio" while a Guest Pass runs (Casey 2026-11-19)
    },
    beacon: {
      call: b.call || '', lastAt: b.lastAt || 0, lastPacket: b.lastPacket || '', sending: !!b.sending,
      sentence: b.sentence || '', backAt: b.backAt || 0, timerOn: !!b.timerOn, nextAt: b.nextAt || 0,
      // The position's own approx (main: every precision but exact) when it has one; else the old setting.
      position: wirePosition(b.position, b.position && typeof b.position.approx === 'boolean' ? b.position.approx : !(b.settings && b.settings.approx === false)),
      rf: wireRf(b.rf),
    },
  };
  // The one sentence to show when something could not be done; listening first.
  out.refusal = (l.state === 'refused' || l.state === 'paused' ? out.listen.sentence : '') || out.beacon.sentence || out.igate.sentence || '';
  return out;
}

/**
 * The controller main.js wires to the remote server. deps (all optional in
 * tests): startFeed(), stopFeed(), feedRunning(), setFeedRange(km),
 * feedWanted() (false = the operator turned APRS-IS off; default wanted), windowOpen(), listenSet(on), listenSetBand(band), igateSet(on),
 * beaconNow(), getState() -> {listen, igate, beacon}, sendState(state),
 * sendStations(clientId|null, msg) (null = every subscribed client),
 * sendTo(clientId, msg) (one device, an aprs-find refusal), setFollow(calls),
 * setWatch(calls) (heard you: exact calls), setArea({boxes, keepRange} | null) (Map view), ownLogin() (this shack's APRS-IS
 * login, never counted as hearing us), heardChanged({CALL: heardMe}) (the
 * APRS window's "heard you" marks),
 * markUserActive(), log(s), home() -> {lat, lon} | null,
 * timers {setTimeout, clearTimeout, setInterval, clearInterval}, now().
 */
function createController(deps) {
  const d = deps || {};
  const t = d.timers || { setTimeout, clearTimeout, setInterval, clearInterval };
  const now = d.now || Date.now;
  const flushMs = d.flushMs || FLUSH_MS;
  const stateMs = d.stateMs || STATE_MS;
  const call = (fn, ...a) => (typeof d[fn] === 'function' ? d[fn](...a) : undefined);
  const log = (s) => call('log', '[APRS ECHOCAT] ' + s);

  // Built at main.js load, before settings exist: no dep is called until a device asks.
  const store = Stations.createStore({ now, maxAgeMs: d.maxAgeMs, home: null });
  const subs = new Map();          // clientId -> { guest }
  const sent = new Set();          // keys the subscribed clients know
  const changed = new Set();       // keys changed since the last delta
  const gone = new Set();          // keys gone since the last delta
  let flushTimer = null;
  let stateTimer = null;
  let feed = { state: 'off' };
  let lastPrune = now();           // packets() ages the store out while nobody is subscribed
  let listenOwner = null;          // { clientId, guest }: the client that turned listening on
  const finds = new Map();         // clientId -> call followed beyond the range (aprs-find)
  let followSent = '';             // the follow list main last got (setFollow), joined
  const heardWatch = HeardYou.createWatch({ now, watchMs: d.watchMs, keepMs: d.keepMs });
  const heardKeys = new Set();     // rows carrying heardMe
  let watchSent = '';              // the heard-you list main last got (setWatch), joined
  let watchTimer = null;
  const views = new Map();         // clientId -> { n, s, e, w, capped } (Map view, capped; most recent last)
  let areaSent = 'null';           // the area main last got (setArea), as JSON

  /** What the feed is asked for from every device's view (null: range only). */
  function feedArea() {
    if (!views.size) return null;
    const keepRange = !!call('windowOpen') || [...subs.keys()].some((id) => !views.has(id));
    return View.feedArea([...views.values()], keepRange);
  }
  function pushArea() {
    const area = feedArea();
    const k = JSON.stringify(area);
    if (k === areaSent) return;
    areaSent = k;
    call('setArea', area);
    log(area ? 'map view: ' + area.boxes.length + ' area(s)' + (area.keepRange ? ' beside the range' : ' in place of the range') : 'map view off: range only');
  }

  /** The calls every device follows, for the feed's budlist (deduplicated, capped). */
  function followCalls() { return Feed.followList([...finds.values()]); }
  function followed(r) { for (const c of finds.values()) if (followMatch(c, r)) return true; return false; }
  function pushFollow() {
    const list = followCalls();
    const k = list.join(',');
    if (k === followSent) return;
    followSent = k;
    call('setFollow', list);
    log(list.length ? 'following beyond the range: ' + list.join(', ') : 'no call followed beyond the range');
  }

  /** Rows the store keeps however old: a followed call, or a station that heard me within the hour. */
  function kept(r) { return followed(r) || (!!r.heardMe && !!heardWatch.heardMe(r.call)); }
  function pushWatch() {
    const list = heardWatch.calls();
    const k = list.join(',');
    if (k === watchSent) return;
    watchSent = k;
    call('setWatch', list);
  }
  function heardList() {
    const out = {};
    for (const k of heardKeys) { const r = store.get(k); const h = r && heardWatch.heardMe(r.call); if (h) out[r.call] = h; }
    return out;
  }
  /** heardMe older than the hour comes off its row (the row then follows the normal rules). */
  function expireHeard() {
    heardWatch.prune();
    for (const k of [...heardKeys]) {
      const r = store.get(k);
      if (!r) { heardKeys.delete(k); continue; }
      if (r.heardMe && heardWatch.heardMe(r.call)) continue;
      r.heardMe = null;
      heardKeys.delete(k);
      if (subs.size) changed.add(k);
    }
    pushWatch();
  }
  /** Who heard my beacon, learned from one packet. */
  function learnHeard(p) {
    const learned = heardWatch.offer(p, { ownLogin: call('ownLogin') });
    if (!learned.length) return;
    for (const l of learned) {
      const r = store.get(l.call) || store.ensure(l.call);
      if (!r) continue;
      r.heardMe = l.heardMe;
      heardKeys.add(r.key);
      if (subs.size) changed.add(r.key);
      log(l.call + ' heard my radio beacon (' + l.heardMe.by + ')');
    }
    pushWatch();
    call('heardChanged', heardList());
    stateChanged();
  }

  function flush() {
    expireHeard();
    for (const k of store.prune(kept)) { changed.delete(k); if (sent.has(k)) gone.add(k); }
    if (!subs.size || (!changed.size && !gone.size)) { changed.clear(); gone.clear(); return null; }
    const add = [], update = [];
    for (const k of changed) {
      const r = store.get(k);
      if (!r) { if (sent.has(k)) gone.add(k); continue; }
      if (sent.has(k)) update.push(slimStation(r)); else { sent.add(k); add.push(slimStation(r)); }
    }
    const g = [...gone].filter((k) => sent.has(k));
    for (const k of g) sent.delete(k);
    changed.clear(); gone.clear();
    if (!add.length && !update.length && !g.length) return null;
    const msg = { type: 'aprs-stations', op: 'delta', add, update, gone: g, total: store.size };
    call('sendStations', null, msg);
    return msg;
  }

  function startFlushing() { if (!flushTimer) flushTimer = t.setInterval(flush, flushMs); }
  function stopFlushing() { if (flushTimer) { t.clearInterval(flushTimer); flushTimer = null; } }

  /** Parsed packets, as the APRS window gets them (internet and radio). */
  function packets(list) {
    // Nobody subscribed: flush() is not running, so age the store out here
    // (once a minute), or it keeps every station heard while the window is open.
    if (!subs.size && now() - lastPrune >= PRUNE_IDLE_MS) {
      lastPrune = now();
      expireHeard();
      for (const k of store.prune(kept)) sent.delete(k);
    }
    for (const p of Array.isArray(list) ? list : []) {
      if (!p || !p.from) continue;
      const key = Stations.stationKey(p);
      const had = !!store.get(key);
      const r = store.add(p);
      if (heardWatch.source) learnHeard(p);
      if (!subs.size) continue;
      if (r) changed.add(r.key);
      else if (had && !store.get(key)) { changed.delete(key); gone.add(key); }
    }
  }

  function snapshot(clientId, chunkBytes) {
    expireHeard();
    store.prune(kept);
    const rows = store.list({ sort: 'distance' }).map(slimStation);
    for (const r of rows) sent.add(r.key);
    const chunks = chunkRows(rows, chunkBytes || d.chunkBytes);
    if (!chunks.length) chunks.push([]);
    const msgs = chunks.map((stations, i) => ({ type: 'aprs-stations', op: 'snapshot', stations, chunk: i, totalChunks: chunks.length, total: rows.length }));
    for (const m of msgs) call('sendStations', clientId, m);
    return msgs;
  }

  function currentState() {
    const s = (typeof d.getState === 'function' && d.getState()) || {};
    const out = buildState({ feed, listen: s.listen, igate: s.igate, beacon: s.beacon, subscribers: subs.size });
    if (out.beacon.rf) out.beacon.rf.heard = heardWatch.state(); // heard you: {until, count, lastAt}
    // Map view: each device's own area; remote-server puts it in feed.area per device and drops areaBy.
    out.areaBy = {};
    for (const [id, v] of views) out.areaBy[id] = Object.assign({}, v);
    return out;
  }
  function stateNow() { if (stateTimer) { t.clearTimeout(stateTimer); stateTimer = null; } const s = currentState(); call('sendState', s); return s; }
  /** Something the window shows changed: one aprs-state within 500 ms. */
  function stateChanged() { if (!stateTimer) stateTimer = t.setTimeout(() => { stateTimer = null; stateNow(); }, stateMs); }

  /** The window's channels, seen as they are sent (main.js aprsWinSend / aprsSend). */
  function tap(channel, data) {
    if (channel === 'aprs-packets') { packets(data); return; }
    if (channel === 'aprs-status') { feed = Object.assign({}, data || {}); stateChanged(); return; }
    if (channel === 'aprs-listen') {
      if (data && !data.on) listenOwner = null;
      stateChanged();
      return;
    }
    if (channel === 'aprs-igate' || channel === 'aprs-beacon' || channel === 'aprs-rf') stateChanged();
  }

  function feedOff() {
    if (subs.size || call('windowOpen') || heardWatch.active()) return false;
    call('stopFeed');
    feed = { state: 'off' };
    return true;
  }

  function subscribe(clientId, { on, rangeKm, guest } = {}) {
    if (on) {
      const first = !subs.has(clientId);
      subs.set(clientId, { guest: !!guest });
      const h = call('home');
      if (h) store.setHome(h); // distance and bearing from the shack's grid, as in the window
      if (!call('feedRunning')) { call('startFeed'); log('feed started for device ' + clientId); }
      if (rangeKm && !call('windowOpen')) call('setFeedRange', rangeKm);
      startFlushing();
      if (first) snapshot(clientId);
      pushArea(); // a device with no view keeps the range term
    } else {
      leave(clientId, 'unsubscribed');
    }
    stateNow();
  }

  function leave(clientId, why) {
    const had = subs.delete(clientId);
    if (finds.delete(clientId)) pushFollow(); // its find ends with its watching
    views.delete(clientId); // and its map view
    pushArea();
    if (!subs.size) { stopFlushing(); sent.clear(); changed.clear(); gone.clear(); }
    if (listenOwner && listenOwner.clientId === clientId && !call('windowOpen')) {
      listenOwner = null;
      log('listening stops: the device that turned it on ' + (why === 'gone' ? 'left' : 'stopped watching'));
      call('listenSet', false);
    }
    if (had && feedOff()) log('feed stopped: no device is watching and the APRS window is closed');
    return had;
  }

  /** A client's connection went away. */
  function clientGone(clientId) { const had = leave(clientId, 'gone'); if (had) stateNow(); }

  function listen(clientId, { on, band, guest } = {}) {
    call('markUserActive');
    if (band) call('listenSetBand', band);
    if (on) listenOwner = { clientId, guest: !!guest };
    else listenOwner = null;
    call('listenSet', !!on);
    stateChanged();
  }

  /**
   * Follow one call beyond the range for this device (aprs-find). call '' stops.
   * Returns { ok, reason? }; a refusal goes back to that device only as
   * refused {of: 'aprs-find', reason, text}.
   */
  function find(clientId, req) {
    const r = req || {};
    const refuse = (reason) => {
      call('sendTo', clientId, { type: 'refused', of: 'aprs-find', reason, text: FIND_TEXT[reason] });
      return { ok: false, reason };
    };
    if (r.bad) return refuse('bad-call');
    const c = r.call || '';
    if (!c) {
      if (finds.delete(clientId)) pushFollow();
      return { ok: true };
    }
    if (!subs.has(clientId)) return refuse('not-subscribed');
    const others = new Set([...finds].filter(([id]) => id !== clientId).map(([, v]) => v));
    if (!others.has(c) && others.size >= Feed.MAX_FOLLOW) return refuse('full');
    finds.set(clientId, c);
    pushFollow();
    // What is held already goes out in the next delta, so the phone can centre on it at once.
    for (const row of store.list({})) if (followMatch(c, row)) changed.add(row.key);
    return { ok: true };
  }

  /**
   * Map view for this device (aprs-view). {stop} ends it. Returns { ok, reason?, same? };
   * a refusal goes back to that device only as refused {of: 'aprs-view', reason, text}.
   */
  function view(clientId, req) {
    const r = req || {};
    const refuse = (reason) => {
      call('sendTo', clientId, { type: 'refused', of: 'aprs-view', reason, text: VIEW_TEXT[reason] });
      return { ok: false, reason };
    };
    if (r.bad) return refuse('bad-view');
    if (r.stop || !r.box) {
      if (views.delete(clientId)) { pushArea(); stateChanged(); }
      return { ok: true };
    }
    if (!subs.has(clientId)) return refuse('not-subscribed');
    const had = views.get(clientId);
    if (had && View.sameBox(had.raw, r.box)) return { ok: true, same: true }; // the phone's last box again
    if (!had && views.size >= View.MAX_VIEWS) return refuse('full');
    const c = View.capBox(r.box);
    if (!c) return refuse('bad-view');
    views.delete(clientId); // most recent last
    views.set(clientId, c);
    Object.defineProperty(c, 'raw', { value: r.box, enumerable: false });
    pushArea();
    stateChanged();
    return { ok: true, capped: c.capped };
  }

  /** The APRS window opened or closed: the range term follows it. */
  function windowChanged() { pushArea(); }

  /** Owner devices only (remote-server refuses a guest before this). */
  function igate(on) { call('igateSet', !!on); stateChanged(); }
  function beaconNow() { call('beaconNow'); stateChanged(); }
  /** One radio beacon for this owner device (main judges and sends; refusals go back to it). */
  function beaconRf(clientId, band) { call('markUserActive'); call('beaconRf', { clientId, band: band || '' }); stateChanged(); }

  /**
   * A radio beacon the radio reported sending (any confirmed one: the window,
   * the phone, a timer). The read-only feed stays up for 15 minutes from now.
   */
  function beaconSent(source) {
    if (!heardWatch.beaconSent(source)) return false;
    // The operator's APRS-IS switch wins (#1162): Off keeps the watch but opens no feed. No hook = wanted.
    if (!call('feedRunning') && call('feedWanted') !== false) { call('startFeed'); log('feed started: listening on the internet for who heard the radio beacon'); }
    pushWatch();
    if (watchTimer) t.clearTimeout(watchTimer);
    const ms = Math.max(0, heardWatch.until - now()) + 50;
    watchTimer = t.setTimeout(watchEnd, ms);
    stateChanged();
    return true;
  }
  function watchEnd() {
    watchTimer = null;
    if (heardWatch.active()) { watchTimer = t.setTimeout(watchEnd, Math.max(0, heardWatch.until - now()) + 50); return; }
    pushWatch();
    if (feedOff()) log('feed stopped: the 15 minutes after the radio beacon are over, no device is watching and the APRS window is closed');
    stateChanged();
  }
  /** The operator switched APRS-IS off: the watch ends now. */
  function heardStop() {
    if (watchTimer) { t.clearTimeout(watchTimer); watchTimer = null; }
    heardWatch.stop();
    pushWatch();
    stateChanged();
  }

  /** Closing the APRS window: what keeps running for the phones (and the heard-you watch). */
  function keepsFeed() { return subs.size > 0 || heardWatch.active(); }
  function keepsListen() { return !!listenOwner && subs.has(listenOwner.clientId); }
  /** Listening a Guest Pass turned on never gates under the owner's callsign. */
  function guestListening() { return !!(listenOwner && listenOwner.guest); }

  function handle(clientId, req, meta) {
    const m = meta || {};
    if (!req) return false;
    if (req.type === 'aprs-subscribe') subscribe(clientId, { on: req.on, rangeKm: req.rangeKm, guest: m.guest });
    else if (req.type === 'aprs-listen') listen(clientId, { on: req.on, band: req.band, guest: m.guest });
    else if (req.type === 'aprs-igate') { if (m.guest) return false; igate(req.on); }
    else if (req.type === 'aprs-beacon-is') { if (m.guest) return false; beaconNow(); }
    else if (req.type === 'aprs-beacon-rf') { if (m.guest) return false; beaconRf(clientId, req.band); }
    else if (req.type === 'aprs-find') find(clientId, req); // a Guest Pass may find, as it may watch
    else if (req.type === 'aprs-view') view(clientId, req); // and follow its map: read only
    else return false;
    return true;
  }

  return {
    tap, packets, flush, snapshot, subscribe, clientGone, listen, igate, beaconNow, beaconRf, find, view, handle,
    windowChanged,
    /** The area a feed (re)started now is built with; remembered as sent, so the next change is pushed. */
    feedArea() { const a = feedArea(); areaSent = JSON.stringify(a); return a; }, viewOf: (id) => (views.has(id) ? Object.assign({}, views.get(id)) : null),
    stateChanged, stateNow, currentState, keepsFeed, keepsListen, guestListening, followCalls,
    beaconSent, heardStop, heardList, watchCalls: () => heardWatch.calls(), get watching() { return heardWatch.active(); },
    setHome(h) { store.setHome(h); },
    get subscribers() { return subs.size; },
    get size() { return store.size; },
    stop() { stopFlushing(); if (stateTimer) { t.clearTimeout(stateTimer); stateTimer = null; } if (watchTimer) { t.clearTimeout(watchTimer); watchTimer = null; } },
  };
}

module.exports = { createController, slimStation, chunkRows, parseRequest, guestRefusal, buildState, wireRf, followMatch, GUEST_REFUSED, FIND_TEXT, VIEW_TEXT, FLUSH_MS, STATE_MS, CHUNK_BYTES };
