'use strict';
/**
 * Stations worked from this shack by the operator's other POTACAT (#1364).
 *
 * A contact run from a paired POTACAT desktop is saved in THAT computer's log,
 * never in this one. The shack still has to know the station is worked: it
 * puts the D / G / C tags on every decode, and Hunt, Run and the worked-before
 * warning ask it. So the shack keeps this short list beside its log. It is not
 * a log: nothing here is counted, uploaded, exported or shown as a contact.
 *
 * One JSON line per contact, appended, kept per station callsign (each
 * operator profile has its own log, so its own list). A Guest Pass guest's
 * contact never comes here (main.js saveQsoRecord).
 */
const fs = require('fs');

const MAX_ENTRIES = 10000;
const up = (v) => String(v == null ? '' : v).trim().toUpperCase();

/** What is kept of a forwarded contact, or null when it names no station. */
function entryOf(qso, station, mode) {
  const q = qso || {};
  const call = up(q.callsign);
  if (!call || !up(station)) return null;
  const grid = up(q.gridsquare || q.grid).slice(0, 4);
  return {
    station: up(station), call, band: up(q.band), mode: up(mode || q.mode),
    date: String(q.qsoDate || '').replace(/\D/g, '').slice(0, 8),
    ref: up(q.sigInfo), grid: /^[A-R]{2}\d{2}$/.test(grid) ? grid : '',
  };
}
const keyOf = (e) => [e.station, e.call, e.band, e.mode, e.date, e.ref].join('|');

class RemoteWorked {
  constructor(file, opts) {
    this.file = file;
    this.log = (opts && opts.log) || (() => {});
    this._list = null;
    this._byCall = new Map(); // station|call -> entries
    this._keys = new Set();
  }

  _index(e) {
    const k = e.station + '|' + e.call;
    if (!this._byCall.has(k)) this._byCall.set(k, []);
    this._byCall.get(k).push(e);
    this._keys.add(keyOf(e));
    this._list.push(e);
  }

  _load() {
    if (this._list) return;
    this._list = [];
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (err) {
      if (err.code !== 'ENOENT') this.log(`could not read the list: ${err.message}`);
      return;
    }
    const all = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o = null;
      try { o = JSON.parse(line); } catch { continue; } // a line cut short by a crash
      if (!o || typeof o !== 'object') continue;
      const e = entryOf({ callsign: o.call, band: o.band, qsoDate: o.date, sigInfo: o.ref, grid: o.grid }, o.station, o.mode);
      if (e) all.push(e);
    }
    for (const e of all.slice(-MAX_ENTRIES)) if (!this._keys.has(keyOf(e))) this._index(e);
    if (all.length > MAX_ENTRIES) {
      try {
        fs.writeFileSync(this.file + '.tmp', this._list.map((e) => JSON.stringify(e) + '\n').join(''));
        fs.renameSync(this.file + '.tmp', this.file);
      } catch (err) { this.log(`could not shorten the list: ${err.message}`); }
    }
  }

  /** Keep a contact forwarded to the operator's other POTACAT. Returns the entry, or null. */
  add(qso, station, mode) {
    const e = entryOf(qso, station, mode);
    if (!e) return null;
    this._load();
    if (this._keys.has(keyOf(e))) return e;
    this._index(e);
    // A leading newline: a last line cut short by a crash never swallows this one.
    try { fs.appendFileSync(this.file, '\n' + JSON.stringify(e) + '\n'); }
    catch (err) { this.log(`could not save ${e.call}; it counts as worked until POTACAT restarts: ${err.message}`); }
    return e;
  }

  /** Entries for one station worked, in the worked list's own shape. */
  entriesFor(call, station) {
    this._load();
    return this._byCall.get(up(station) + '|' + up(call)) || [];
  }

  /** Every entry of one station callsign (for the D / G / C sets). */
  all(station) {
    this._load();
    const s = up(station);
    return this._list.filter((e) => e.station === s);
  }
}

module.exports = { RemoteWorked, entryOf, MAX_ENTRIES };
