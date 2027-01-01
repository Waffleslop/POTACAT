'use strict';
/**
 * JTCAT Drive remembered per radio and band (#1203: "it differs by band").
 *
 * Only a level the operator set on that radio and band is kept. A band merely
 * passed through keeps nothing and goes on with the level in force, so a scan
 * or a new radio can never bring back a level nobody chose.
 *
 * Drive is the audio level into the radio, not RF watts: the rig's amplifier
 * limit and a Guest Pass cap are applied to the watts, elsewhere.
 *
 * map: { [rigId]: { [band]: gain } }, gain 0-1 (main.js jtcatTxGain's scale).
 * createDrive() below holds the rules for the live level; main.js applies them.
 */
const NO_RIG = 'none';

function clampGain(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.max(0, Math.min(1, v));
}
function own(o, k) { return !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k); }

/** The level kept for this radio and band, 0-1, or null. */
function stored(map, rigId, band) {
  const rig = String(rigId || NO_RIG);
  if (!band || !own(map, rig) || !own(map[rig], band)) return null;
  return clampGain(map[rig][band]);
}

/** A copy of the map with this level kept. A bad level or no band: unchanged. */
function keep(map, rigId, band, gain) {
  const g = clampGain(gain);
  const base = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  if (!band || g == null) return base;
  const rig = String(rigId || NO_RIG);
  return { ...base, [rig]: { ...(own(base, rig) ? base[rig] : {}), [band]: g } };
}

// At or below this slider percent the square curve gives a gain under
// 0.0025 (-52 dB): no radio's MOD level makes RF out of that. Not a refusal:
// an operator may want a keyed carrier with no tone. It is flagged in the log.
const SILENT_PCT = 5;
const WHO = { remote: 'ECHOCAT client', guest: 'Guest Pass guest', popout: 'JTCAT window', main: 'main window' };

/**
 * The live Drive level, whose it is, and what is kept.
 *
 * settings.jtcatTxGain is always the OWNER's level, also while a Guest Pass
 * guest has set another one: every save of the settings, for any reason, and a
 * POTACAT closed during a pass then keep the owner's. During a pass only the
 * owner's own change writes it: a guest's level, and a level loaded because the
 * band changed, are live only. So at the end of the pass the owner has the level
 * kept for the band the radio is on, or, with none kept, the one from before it.
 * The first change a pass makes files that level under the band the owner was on,
 * if none is kept there: going back to that band later brings it back.
 *
 * shack (all asked at the time, nothing is copied):
 *   settings()     the settings object
 *   level()        the live level, 0-1
 *   apply(v, 'band')  put this level in force (main.js applyJtcatTxGain)
 *   bandOf(hz)     '20m', or null
 *   remote()       true while this window drives another shack, which keeps its own levels
 *   sending()      true during a JTCAT over
 *   passState()    lib/pass-enforcement.js getState()
 */
function createDrive(shack, clock = { setTimeout, clearTimeout }) {
  let at = null;          // { rigId, band } whose level is loaded
  let waiting = null;     // the same, for a dial that moved during an over
  let borrowed = false;   // the live level came with the pass; the owner's is in the settings
  let guestSet = false;   // the live level is the guest's own choice
  let home = null;        // the band the owner was on with their level
  let settled = false;    // the owner had the radio again during the pass: the level in force is theirs
  let followTimer = null, ownerTimer = null;
  const rig = () => shack.settings().activeRigId || '';
  const guestOperating = () => ['active', 'expiring'].includes(shack.passState());
  const inPass = () => guestOperating() || shack.passState() === 'paused';
  const keptHere = () => (at && at.rigId === rig() ? stored(shack.settings().jtcatTxGainByBand, at.rigId, at.band) : null);
  const ownersHere = () => { const k = keptHere(); return k == null ? shack.settings().jtcatTxGain : k; };

  /** The band the radio is on is the one in hand, also if its level was still waiting to load. */
  function arrive() {
    clock.clearTimeout(followTimer);
    if (waiting && !shack.remote()) at = waiting; // another radio by now: keptHere() and set() look at the rig
    waiting = null;
    if (!guestOperating()) home = at;
  }

  /**
   * A level arrives. origin: 'main', 'popout', 'remote' (the owner's),
   * 'guest', or 'band' (a level put back). Returns the level to put in force, or null.
   */
  function set(value, origin) {
    const v = clampGain(Number(value));
    if (v == null) return null;
    const s = shack.settings();
    if (origin === 'guest' && !guestOperating()) return null; // the owner has the radio
    if (origin !== 'band') arrive(); // chosen for the band the radio is on now: a level waiting to load must not undo it
    if (origin === 'guest' || (origin === 'band' && inPass())) {
      const chosen = typeof s.jtcatTxGain === 'number';
      if (!chosen) s.jtcatTxGain = shack.level(); // never set: what the owner had, and no band's own
      if (chosen && !borrowed && home && !shack.remote() && stored(s.jtcatTxGainByBand, home.rigId, home.band) == null) {
        s.jtcatTxGainByBand = keep(s.jtcatTxGainByBand, home.rigId, home.band, s.jtcatTxGain);
      }
      if (guestOperating()) settled = false;
      else if (!borrowed) settled = true;
      borrowed = true;
      guestSet = origin === 'guest';
      return v;
    }
    borrowed = guestSet = settled = false;
    s.jtcatTxGain = v;
    // Another radio is active but has not reported a frequency: its band is not
    // known, and the level is not the last radio's.
    if (at && at.rigId !== rig()) at = null;
    home = shack.remote() ? null : at; // another shack's level is no band's here
    if (origin !== 'band' && at && !shack.remote()) s.jtcatTxGainByBand = keep(s.jtcatTxGainByBand, at.rigId, at.band, v);
    return v;
  }

  /**
   * The dial moved. On a new band or radio the level kept there is loaded; with
   * none kept the level in force stays. During a pass, unless the guest chose that
   * level, it is the lower of it and the owner's from before the pass: never louder.
   * Waits for an over to end (a Flex reports a new frequency only once).
   */
  function followBand(hz) {
    clock.clearTimeout(followTimer);
    waiting = null;
    if (!shack.settings() || shack.remote()) return;
    const band = (hz > 0 && shack.bandOf(hz)) || '';
    const rigId = rig();
    if (!band || (at && at.band === band && at.rigId === rigId)) return;
    if (shack.sending()) {
      waiting = { rigId, band };
      followTimer = clock.setTimeout(() => { if (rig() === rigId) followBand(hz); }, 500);
      return;
    }
    at = { rigId, band };
    let g = keptHere();
    if (g == null && borrowed && !(guestSet && guestOperating())) g = Math.min(shack.level(), shack.settings().jtcatTxGain);
    if (g != null && (borrowed || Math.abs(g - shack.level()) >= 0.0005)) shack.apply(g, 'band');
    if (!guestOperating()) home = at; // after the load: it files the level of the band that was left
  }

  /**
   * The pass changed state. Once the owner has the radio again (took it back, or
   * the pass ended): the owner's own level, if the pass changed it. Never during
   * an over: Drive could jump up.
   */
  function afterGuest() {
    clock.clearTimeout(ownerTimer);
    // Handed back to the guest while waiting: the next take-back or end does it.
    if (guestOperating()) return;
    if (!borrowed) { if (home) home = at; return; } // nothing changed: the band it is on now is the owner's
    if (shack.sending()) { ownerTimer = clock.setTimeout(afterGuest, 500); return; }
    arrive();
    // Already theirs, and nothing kept here: the end of the pass does not raise it.
    shack.apply(settled && keptHere() == null ? shack.level() : ownersHere(), 'band');
    settled = true;
  }

  /** What a window is shown: the settings, with the level in force while a pass has
   *  changed it. For show only: save-settings drops what a window sends back (dropCopies). */
  function shown() { return borrowed ? { jtcatTxGain: shack.level() } : {}; }

  /** The log line for a settled level. During a pass it says the RF power stays at
   *  the pass's cap: "100 % power" was read as watts while a 25 W pass ran. */
  function line(v, origin, passCapW) {
    const pct = Math.round(Math.sqrt(Math.max(0, v)) * 100);
    const who = origin === 'band' ? `level kept for ${at ? at.band : 'this band'}` : WHO[origin] || String(origin || 'unknown');
    return `[JTCAT] TX power set to ${pct}% by the ${who}`
      + (pct <= SILENT_PCT ? ' \u2014 WARNING: effectively silent, the radio will key with no audio (0 W)' : '')
      + (passCapW > 0 ? ` (the FT8 audio level; the radio's RF power stays capped at the pass's ${passCapW} W)` : '');
  }

  return { set, followBand, afterGuest, shown, line };
}

/** A window saves back the whole settings it read earlier. The level has one
 *  writer, jtcat-set-tx-gain: the copy may be a guest's, or an old one. */
function dropCopies(fromWindow) {
  if (fromWindow) { delete fromWindow.jtcatTxGain; delete fromWindow.jtcatTxGainByBand; }
}

module.exports = { stored, keep, createDrive, dropCopies };
