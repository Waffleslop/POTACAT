'use strict';
/**
 * A contact edited in N3FJP updates the one this log holds instead of arriving
 * as a second contact (#1370: W1AW/7OR shortened to W1AW/7 in ACLog came back
 * as a new contact beside the first).
 *
 * N3FJP's list has no edit mark, and one list alone cannot say WHICH side was
 * edited: a call corrected in POTACAT looks the same. So the previous list is
 * kept and compared with the new one. An edit is one record gone and one record
 * new with the same start (to the second), differing in one thing only: the
 * call, the band/frequency, or the mode. Anything less certain is imported as
 * before. A changed start time is not recognised.
 *
 * The same memory keeps a contact corrected in POTACAT from being brought in
 * again under the call N3FJP still has.
 */
const { ContactIndex, modeKey } = require('./qso-match');

const MAX_SEEN = 5000;
const KEEP = ['CALL', 'QSO_DATE', 'TIME_ON', 'BAND', 'FREQ', 'MODE', 'SUBMODE'];
const PLACE = ['STATE', 'CNTY', 'COUNTRY', 'DXCC', 'GRIDSQUARE', 'NAME', 'QTH', 'CQZ', 'ITUZ', 'CONT'];

const up = (v) => String(v == null ? '' : v).trim().toUpperCase();
const secondOf = (r) => up(r.QSO_DATE) + (up(r.TIME_ON) + '000000').slice(0, 6);
const freqOf = (r) => { const f = parseFloat(r.FREQ); return Number.isFinite(f) ? f.toFixed(4) : ''; };
const placeOnBand = (r) => `${up(r.BAND)}|${freqOf(r)}`;
const keyOf = (r) => [up(r.CALL), secondOf(r), placeOnBand(r), modeKey(r)].join('|');
const slim = (r) => { const o = {}; for (const k of KEEP) if (r[k] != null && r[k] !== '') o[k] = r[k]; return o; };

function differences(a, b) {
  return (up(a.CALL) !== up(b.CALL)) + (placeOnBand(a) !== placeOnBand(b)) + (modeKey(a) !== modeKey(b));
}

/**
 * Compare N3FJP's list with the one before it.
 * @param {object[]|null} seen the memory from the last pull, null when there is none
 * @param {object[]} now the records just read
 * @param {boolean} whole `now` is the whole N3FJP log, not the latest few
 * @returns {{ edits: {from: object, to: object}[], next: object[] }}
 */
function compare(seen, now, whole) {
  const old = Array.isArray(seen) ? seen : [];
  const nowKeys = new Set(now.map(keyOf));
  const oldKeys = new Set(old.map(keyOf));
  const bySecond = (list) => {
    const m = new Map();
    for (const r of list) { const s = secondOf(r); if (!m.has(s)) m.set(s, []); m.get(s).push(r); }
    return m;
  };
  const gone = bySecond(old.filter((r) => !nowKeys.has(keyOf(r))));
  const fresh = bySecond(now.filter((r) => !oldKeys.has(keyOf(r))));
  const edits = [];
  for (const [second, to] of fresh) {
    const from = gone.get(second);
    if (from && from.length === 1 && to.length === 1 && differences(from[0], to[0]) === 1) edits.push({ from: from[0], to: to[0] });
  }
  const replaced = new Set(edits.map((e) => keyOf(e.from)));
  const kept = whole ? [] : old.filter((r) => !nowKeys.has(keyOf(r)) && !replaced.has(keyOf(r)));
  const next = kept.concat(now.map(slim));
  next.sort((a, b) => (secondOf(a) < secondOf(b) ? -1 : secondOf(a) > secondOf(b) ? 1 : 0));
  return { edits, next: next.slice(-MAX_SEEN) };
}

/** Change the log's own contacts to match. Returns one { from, to } line per contact changed. */
function applyEdits(qsos, edits) {
  const index = new ContactIndex(qsos);
  const done = [];
  for (const { from, to } of edits || []) {
    if (index.findMatch(to)) continue;       // the log has it that way already
    const rec = index.findMatch(from);
    if (!rec) continue;                      // not in this log: the import decides
    const was = up(rec.CALL);
    if (up(from.CALL) !== up(to.CALL)) {
      rec.CALL = up(to.CALL);
      // W1AW/7 and W1AW/7OR are one station: only what N3FJP names is changed.
      // Another station altogether does not keep the first one's name and grid.
      const sameStation = rec.CALL.startsWith(was) || was.startsWith(rec.CALL);
      for (const f of PLACE) {
        if (to[f] != null && to[f] !== '') { if (!sameStation || !rec[f] || f === 'STATE') rec[f] = to[f]; }
        else if (!sameStation) delete rec[f];
      }
    }
    if (placeOnBand(from) !== placeOnBand(to)) {
      for (const f of ['BAND', 'FREQ']) { if (to[f]) rec[f] = to[f]; else delete rec[f]; }
    }
    if (modeKey(from) !== modeKey(to)) {
      for (const f of ['MODE', 'SUBMODE']) { if (to[f]) rec[f] = to[f]; else delete rec[f]; }
    }
    index.add(rec);
    done.push({ from: `${up(from.CALL)} ${from.BAND || ''} ${from.MODE || ''}`.trim(), to: `${up(to.CALL)} ${to.BAND || ''} ${to.MODE || ''}`.trim() });
  }
  return done;
}

/**
 * Of the records about to be added, the ones to leave out: N3FJP had them
 * unchanged at the last pull and the log holds a contact that differs in one
 * thing at the same second, so it was corrected here.
 */
function withoutCorrectedHere(fresh, existing, seen) {
  if (!fresh.length || !Array.isArray(seen) || !seen.length) return fresh;
  const had = new Set(seen.map(keyOf));
  const suspects = fresh.filter((r) => had.has(keyOf(r)));
  if (!suspects.length) return fresh;
  const seconds = new Set(suspects.map(secondOf));
  const here = existing.filter((q) => seconds.has(secondOf(q)));
  const drop = new Set(suspects.filter((r) => here.some((q) => secondOf(q) === secondOf(r) && differences(q, r) === 1)));
  return drop.size ? fresh.filter((r) => !drop.has(r)) : fresh;
}

module.exports = { compare, applyEdits, withoutCorrectedHere, MAX_SEEN };
