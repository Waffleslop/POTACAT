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

function createTxHold(shack, clock) {
  const now = clock || Date.now;
  let off = false;          // the operator turned TX off (not: a QSO ended, a Halt, the SWR guard)
  let offAt = 0;
  let clearLater = false;   // a dropped QSO's message is still in an engine that was sending
  const heardAt = new Map(); // link (see links) -> when it was last decoded, since TX off
  const said = new Set();   // what this hold has already told the operator

  const txHeld = () => off;
  const engines = () => shack.engines().filter(Boolean);
  const onAir = () => engines().some((e) => e._txActive);

  function once(key, text) {
    if (said.has(key)) return;
    said.add(key);
    shack.log(text);
  }
  const guard = (engine) => guardEngine(engine, txHeld, () => once('gate', '[JTCAT] TX is off: an automatic transmission was held back'));

  /** An automatic path asks before it sends: true = it must not. The operator
   *  is told once for each thing held. */
  function holdsBack(what, text) {
    if (off && !said.has(what)) {
      const line = text || `TX is off: ${what} waits until you turn TX on or send something.`;
      once(what, '[JTCAT] ' + line);
      shack.notice(line);
    }
    return off;
  }
  /** The armed spot target, each cycle; also one armed with TX off already. */
  const spotWaits = (call) => holdsBack('spot ' + call, `TX is off: ${call} is not called until you turn TX on.`);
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
    if (!off) return;
    for (const d of results || []) for (const link of links(String((d && d.text) || ''))) heardAt.set(link, now());
    if (shack.hunting()) shack.huntStatus.txOff();
    if (onAir()) return;
    if (clearLater) clearMessages();
    // Run's CQ is not left standing: it would take a caller who is never
    // answered, and go out as it is later. The callers are remembered meanwhile.
    const owner = shack.runOwner(), q = owner && shack.qso(owner);
    if (q && !q.call && q.phase !== 'done') drop(owner);
  }

  /** Still current: TX went off just now, or they called us since; or call CQ, when we had only called them. */
  function fresh(q) {
    const at = (to) => heardAt.get(`${q.call}>${to}`.toUpperCase()) || 0;
    const heard = q.call ? Math.max(at(q.myCall), q.phase === 'reply' ? at('CQ') : 0) : 0;
    return now() - Math.max(offAt, heard) < shack.windowMs();
  }

  /** The hold ends. starting: the QSO the operator is starting, or true for
   *  something else they start; it is not looked at. Returns what was found. */
  function lift(starting) {
    off = false;
    said.clear();
    shack.huntStatus.txOn();
    const found = { live: null, left: [] };
    // Still sending: TX went off and on within one message. It goes on as it was.
    const sending = onAir();
    for (const surface of SURFACES) {
      const q = shack.qso(surface);
      if (!q || q === starting || q.phase === 'done') continue; // done: the next cycle closes it
      if (sending || fresh(q)) { found.live = found.live || q; continue; }
      found.left.push({ surface, q });
      shack.put(surface, null);
      if (q.call) shack.log(`[JTCAT] TX was off: left the contact with ${q.call}, ${q._logged ? 'already logged' : 'not logged'}`);
    }
    if ((found.left.length || clearLater) && !(starting && starting.txMsg)) clearMessages();
    shack.lifted();
    shack.changed();
    return found;
  }

  /** After the hold: go on with what is still current. */
  function carryOn({ live, left }) {
    if (live) { const e = shack.engineOf(live); if (e) e._txEnabled = true; return; }
    const owner = shack.runOwner();
    if (owner) { shack.resumeRun(owner); return; }
    const cq = left.find((x) => !x.q.call);
    if (cq) { shack.freshCq(cqModifier(cq.q)).then((q) => { if (q) shack.put(cq.surface, q); }); return; }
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
      if (held) carryOn(found);
      return;
    }
    if (!off) { offAt = now(); heardAt.clear(); said.clear(); }
    off = true;
    for (const e of engines()) e._txEnabled = false;
    if (shack.hunting()) shack.huntStatus.txOff();
    if (shack.runOwner()) runWaits();
    shack.changed();
  }

  /** What the TX button shows: TX is on, or Run or Hunt will turn it on by itself. */
  function txShown() {
    return engines().some((e) => e._txEnabled) || (!off && !!(shack.hunting() || shack.runOwner()));
  }

  return { txHeld, guard, holdsBack, spotWaits, waits, tick, operatorStarts, txSwitch, txShown };
}

module.exports = { createTxHold, cqModifier, guardEngine };
