'use strict';
/**
 * The operator's TX off holds everything until the operator turns TX on (#2220).
 *
 * After TX off, nothing in JTCAT transmits by itself: not Run (its CQ, its
 * answers, going on after a contact or a pause), Hunt and its fallback, an armed
 * spot target, an RR73 sent again, a courtesy 73, the WSPR beacon, or a JS8
 * heartbeat, acknowledgement or mail reply. What is switched on stays switched
 * on, and waits.
 *
 * One gate: guard(engine) is put on every engine when it is made
 * (lib/jtcat-manager.js), and refuses _txEnabled = true while the hold is on. So
 * an automatic path nobody thought of is held too, also in an engine rebuilt by
 * a mode or band change. The automatic paths ask first as well (txHeld, waits,
 * holdsBack), so that they wait instead of composing something to go out later.
 *
 * Only the operator lifts it: the TX button, or a press that asks to transmit
 * now (operatorStarts): Run, CQ, Hunt, a reply, Send. Arming a spot target does
 * not: it asks for a later call. Nor does a mode or band change, a reconnect, or
 * a device that sends its stored state again.
 *
 * Nothing old goes out when it is lifted (carryOn). A contact goes on only if the
 * other station called us, or TX went off, within the time a caller is
 * remembered (four periods). Otherwise it is left. Run answers somebody calling
 * now, or calls a fresh CQ.
 *
 * A message already on the air is never touched here. Halt is not TX off: it
 * ends Run and Hunt, and does not set the hold.
 *
 * main.js hands over what this reads and does (`shack`):
 *   engines()            every engine that could transmit, the main one first
 *   engineOf(qso)        the engine that QSO runs on
 *   qso(surface)         the QSO of 'popout' or 'remote', or null
 *   put(surface, qso)    set it (null: drop it) and tell that surface
 *   hunting(), runOwner() Hunt is on (or its fallback Run); whose Run is on ('' = none)
 *   windowMs()           how long a caller is remembered
 *   resumeRun(owner)     Run goes on: a caller heard now, or a fresh CQ
 *   freshCq(modifier)    the operator's own CQ, built again: a promise of its QSO
 *   lifted()             the hold is off (an owed tune of the beacon)
 *   huntStatus, notice(text), log(text), changed()
 */
const SURFACES = ['popout', 'remote'];

/** The word between CQ and the callsign in a CQ of ours ('' for none). */
function cqModifier(qso) {
  const words = String((qso && (qso.cqMsg || qso.txMsg)) || '').toUpperCase().split(/\s+/);
  const at = words.indexOf(String((qso && qso.myCall) || '').toUpperCase());
  return words[0] === 'CQ' && at > 1 ? words.slice(1, at).join(' ') : '';
}

/** Who sent this decode to whom: 'K1ABC>W5XY', or 'K1ABC>CQ'. */
function links(text) {
  const w = String(text || '').toUpperCase().replace(/[<>;]/g, '').split(/\s+/).filter(Boolean);
  if (w[0] === 'CQ') return w.slice(1).map((call) => call + '>CQ');
  return /;/.test(text) ? [`${w[3]}>${w[0]}`, `${w[3]}>${w[2]}`] : [`${w[1]}>${w[0]}`]; // "K1A RR73; K2B <FOX> -04"
}

/** Where _txEnabled lives now: on the engine, or on its class (JS8). */
function accessor(engine) {
  for (let o = engine; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, '_txEnabled');
    if (d) return d;
  }
  return null;
}

/** Refuse _txEnabled = true while held() is true. Off always passes. */
function guardEngine(engine, held, refused) {
  const was = accessor(engine);
  let on = was && !was.get ? was.value : false;
  const get = was && was.get ? () => was.get.call(engine) : () => on;
  const set = was && was.set ? (v) => was.set.call(engine, v) : (v) => { on = v; };
  Object.defineProperty(engine, '_txEnabled', {
    configurable: true, enumerable: true, get,
    set(v) { if (v && held()) { refused(); return; } set(v); },
  });
}

/** Who was decoded since TX off, so a contact can be told to be current or not. */
function createHeard(now) {
  const heardAt = new Map(); // link (see links) -> when it was last decoded
  return {
    clear: () => heardAt.clear(),
    note(results) { for (const d of results || []) for (const link of links(String((d && d.text) || ''))) heardAt.set(link, now()); },
    /** When they last called us; or called CQ, when we had only called them. */
    last(q) {
      const at = (to) => heardAt.get(`${q.call}>${to}`.toUpperCase()) || 0;
      return q.call ? Math.max(at(q.myCall), q.phase === 'reply' ? at('CQ') : 0) : 0;
    },
  };
}

/**
 * Run is on, but the operator started something else while TX was off: Run has
 * no CQ of its own. It is owed one when that contact is over. Checked each cycle.
 */
function createRunOwed(shack) {
  let owed = false, cancels = 0;
  return {
    set(on) { owed = on; },
    /** The operator cancelled: a CQ is not what they asked for. */
    cancel() { owed = false; cancels++; },
    cancels: () => cancels,
    tick() {
      const owner = owed && shack.runOwner();
      if (!owner) { owed = false; return; }
      const own = shack.qso(owner);
      if (own && !own.call) { owed = false; return; } // its CQ is there
      if (SURFACES.some((surface) => shack.qso(surface))) return; // the contact goes on
      owed = false;
      shack.resumeRun(owner);
    },
  };
}

/** What is held back is said once for each thing, until clear(). */
function createNotices(shack, txHeld) {
  const said = new Set();
  function once(key, text) {
    if (said.has(key)) return false;
    said.add(key);
    shack.log(text);
    return true;
  }
  return {
    once,
    clear: () => said.clear(),
    /** An automatic path asks before it sends: true = it must not. */
    holdsBack(what, text) {
      const line = text || `TX is off: ${what} waits until you turn TX on or send something.`;
      if (txHeld() && once(what, '[JTCAT] ' + line)) shack.notice(line);
      return txHeld();
    },
    /** The armed spot target, each cycle; also one armed with TX off already. */
    spotWaits(call) {
      const line = `TX is off: ${call} is not called until you turn TX on.`;
      if (txHeld() && once('spot ' + call, '[JTCAT] ' + line)) shack.spotNotice(line);
      return txHeld();
    },
  };
}

/** The operator's own CQ, built again. Not when they picked a station,
 *  cancelled, or turned TX off while it was being built. */
function freshCq(shack, txHeld, runOwed, { surface, q }) {
  const other = SURFACES.find((x) => x !== surface), cancels = runOwed.cancels();
  const there = () => shack.qso(surface) === q;
  const wanted = () => runOwed.cancels() === cancels && !txHeld() && there() && !shack.qso(other);
  return shack.freshCq(cqModifier(q), wanted).then((cq) => {
    if (there() && !txHeld()) shack.put(surface, cq || null); // null: not wanted, or not built
  });
}

/** Run is about to build a CQ: the function it gets says whether that CQ is
 *  still wanted. If a station was picked, Run is owed one later; after a cancel not. */
function stillRuns(shack, txHeld, runOwed, owner) {
  const was = SURFACES.map((surface) => shack.qso(surface)), cancels = runOwed.cancels();
  return () => {
    if (runOwed.cancels() !== cancels) return false;
    const same = !txHeld() && shack.runOwner() === owner && SURFACES.every((surface, i) => shack.qso(surface) === was[i]);
    if (!same && !txHeld()) runOwed.set(true);
    return same;
  };
}

function createTxHold(shack, clock) {
  const now = clock || Date.now;
  let off = false;          // the operator turned TX off (not: a QSO ended, a Halt, the SWR guard)
  let offAt = 0;
  let clearLater = false;   // a dropped QSO's message is still in an engine that was sending
  let told = null;          // what the devices last heard about TX (txTold)
  let owners = null;        // the owner's choice, kept while the station is lent (lend)
  const heard = createHeard(now);
  const runOwed = createRunOwed(shack);

  const txHeld = () => off;
  const engines = () => shack.engines().filter(Boolean);
  const onAir = () => engines().some((e) => e._txActive);

  const notices = createNotices(shack, txHeld);
  const { holdsBack, spotWaits } = notices;
  const guard = (engine) => guardEngine(engine, txHeld, () => notices.once('gate', '[JTCAT] TX is off: an automatic transmission was held back'));
  /** Run. With Hunt on it is Hunt's own fallback, and the Hunt line says it. */
  const runWaits = () => (shack.hunting() ? off : holdsBack('Run', 'TX is off. Run waits until you turn TX on.'));

  function clearMessages() {
    clearLater = onAir(); // emptying it now would touch the message on the air
    if (!clearLater) for (const e of engines()) e.setTxMessage('');
  }
  function drop(surface) { shack.put(surface, null); clearMessages(); }

  /** Run would call CQ or answer somebody now. True = it waits: its finished or
   *  stalled contact goes, and Run stays on with nothing composed. */
  function waits(owner) {
    if (!runWaits()) return false;
    if (shack.qso(owner)) drop(owner);
    return true;
  }

  /** Each decode cycle, before the QSOs are advanced. */
  function tick(results) {
    shack.txPush(); // what will send by itself may have changed (txShown)
    if (!off) { runOwed.tick(); return; }
    heard.note(results);
    shack.huntStatus.txOff(shack.hunting()); // again each cycle: a device may have joined since
    if (onAir()) return;
    if (clearLater) clearMessages();
    // Run's CQ is not left standing: it would take a caller who is never
    // answered, and go out as it is later. The callers are remembered meanwhile.
    const owner = shack.runOwner(), q = owner && shack.qso(owner);
    if (q && !q.call && q.phase !== 'done') drop(owner);
  }

  /** Still current: TX went off just now, or they were heard since (heard.last). */
  const fresh = (q) => now() - Math.max(offAt, heard.last(q)) < shack.windowMs();

  /** The hold ends. starting: the QSO the operator is starting, or true for
   *  something else they start; it is not looked at. Returns what was found. */
  function lift(starting) {
    off = false;
    notices.clear();
    shack.huntStatus.txOn();
    const found = { live: null, left: [] };
    // Still sending: TX went off and on within one message. It goes on as it was.
    const sending = onAir();
    for (const surface of SURFACES) {
      const q = shack.qso(surface);
      if (!q || q === starting || q.phase === 'done') continue; // done: the next cycle closes it
      if (sending || fresh(q)) { found.live = found.live || q; continue; }
      found.left.push({ surface, q });
      // The operator's own CQ keeps its place until the new one is built (freshCq).
      if (q.call || starting || shack.runOwner()) shack.put(surface, null);
      if (q.call) shack.log(`[JTCAT] TX was off: left the contact with ${q.call}, ${q._logged ? 'already logged' : 'not logged'}`);
    }
    if ((found.left.length || clearLater) && !(starting && starting.txMsg)) clearMessages();
    runOwed.set(!!shack.runOwner());
    shack.lifted();
    shack.changed();
    return found;
  }

  /** After the hold: go on with what is still current. */
  function carryOn({ live, left }) {
    const owner = shack.runOwner(), cqs = left.filter((x) => shack.qso(x.surface) === x.q);
    const cq = !live && !owner && cqs[0];
    for (const x of cqs) if (x !== cq) shack.put(x.surface, null);
    if (live) { const e = shack.engineOf(live); if (e) e._txEnabled = true; return; }
    if (owner) { shack.resumeRun(owner); return; }
    if (cq) { freshCq(shack, txHeld, runOwed, cq); return; }
    if (left.length && !shack.hunting()) {
      shack.notice(`TX is on. The contact with ${left[0].q.call} was left: not heard while TX was off. Double-click a station to call it.`);
    }
  }

  /** The operator asks to transmit now. starting: see lift. Without it, what
   *  was waiting goes on. */
  function operatorStarts(starting) {
    if (!off) return;
    const found = lift(starting);
    if (!starting) carryOn(found);
  }

  /** The operator's TX button, on any surface. Off reaches every slice. */
  function txSwitch(on) {
    if (on) {
      const main = engines()[0], held = off;
      const found = held ? lift() : null;
      if (main && !(found && found.live)) main._txEnabled = true;
      if (held) carryOn(found); else shack.changed();
      return;
    }
    if (!off) { offAt = now(); heard.clear(); notices.clear(); }
    hold();
    if (shack.runOwner()) runWaits();
    shack.changed();
  }
  function hold() {
    off = true;
    runOwed.set(false);
    for (const e of engines()) e._txEnabled = false;
    shack.huntStatus.txOff(shack.hunting());
  }

  const runWanted = (owner) => stillRuns(shack, txHeld, runOwed, owner);

  /** The station is lent (a Guest Pass): the owner's choice is kept. With TX
   *  off, what the owner left waiting is put down. */
  function lend() {
    owners = { off, offAt };
    if (!off) return;
    shack.standDown();
    for (const surface of SURFACES) if (shack.qso(surface)) drop(surface);
  }

  /** The station is the owner's again, and so is the owner's choice. */
  function giveBack() {
    const was = owners;
    owners = null;
    runOwed.set(false);
    if (!was || (!was.off && !off)) return;
    notices.clear();
    heard.clear();
    if (was.off) { offAt = was.offAt; hold(); } else { off = false; shack.huntStatus.txOn(); }
    shack.changed();
  }

  /** What the TX button shows: TX is on, or something will turn it on by itself. */
  const txShown = () => engines().some((e) => e._txEnabled) || (!off && !!(shack.hunting() || shack.runOwner() || shack.willSend()));
  /** The same for the devices: txTold as it is sent. txNews: it changed since. It
   *  counts as told from then on, sent or not, so asking can never repeat itself. */
  const txTold = () => (told = txShown());
  const txNews = () => told !== txTold();

  return { txHeld, guard, holdsBack, spotWaits, waits, tick, operatorStarts, txSwitch, txShown, txTold, txNews, runWanted, cancelled: runOwed.cancel, lend, giveBack };
}

module.exports = { createTxHold, cqModifier, guardEngine };
