'use strict';
/**
 * A contact edited in N3FJP updates the one this log holds instead of arriving
 * as a second contact (#1370: W1AW/7OR shortened to W1AW/7 in ACLog came back
 * as a new contact beside the first).
 *
 * N3FJP's list has no edit mark, and one list alone cannot say WHICH side was
 * edited: a call corrected in POTACAT looks the same. So the previous list is
 * kept and compared with the new one. An edit is one record gone and one record
 * new with the same start, reports and comment, differing in one thing only:
 * the call (by a letter or two, or its /ending), the band/frequency, or the
 * mode. Logs often have no seconds, so contest contacts share a start time;
 * anything less certain is imported as before. "Gone" is only proven by the
 * whole N3FJP log: main.js reads it again before acting on a short list.
 * A changed start time is not recognised.
 *
 * The same memory keeps a contact corrected in POTACAT from being brought in
 * again under the call N3FJP still has.
 */
const { sameContact, qsoUtcMillis, modeKey } = require('./qso-match');

const MAX_SEEN = 5000;
const MAX_MISSING = 10; // more than this gone at once: the reply was cut short, or another log is open
const KEEP = ['CALL', 'QSO_DATE', 'TIME_ON', 'BAND', 'FREQ', 'MODE', 'SUBMODE', 'RST_SENT', 'RST_RCVD', 'COMMENT'];
const PLACE = ['STATE', 'CNTY', 'COUNTRY', 'DXCC', 'GRIDSQUARE', 'NAME', 'QTH', 'CQZ', 'ITUZ', 'CONT'];
// What was confirmed, uploaded or stamped for one station says nothing about another.
const ABOUT_STATION = /QSL|_QSO_(UPLOAD|DOWNLOAD)_(DATE|STATUS)$|^CREDIT_|^APP_POTACAT_EVENT/;

const up = (v) => String(v == null ? '' : v).trim().toUpperCase();
const secondOf = (r) => up(r.QSO_DATE) + (up(r.TIME_ON) + '000000').slice(0, 6);
const freqOf = (r) => { const f = parseFloat(r.FREQ); return Number.isFinite(f) ? f.toFixed(4) : ''; };
const placeOnBand = (r) => `${up(r.BAND)}|${freqOf(r)}`;
const keyOf = (r) => [up(r.CALL), secondOf(r), placeOnBand(r), modeKey(r)].join('|');
const slim = (r) => { const o = {}; for (const k of KEEP) if (r[k] != null && r[k] !== '') o[k] = r[k]; return o; };

/** The home call: the longest part of KH6/K1ABC/P. */
const homeCall = (call) => up(call).split('/').reduce((a, b) => (b.length > a.length ? b : a), '');
function sameStation(a, b) { return homeCall(a) === homeCall(b); }

/** Letters to change, add or drop to make one call the other. */
function lettersApart(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** The same place on the band, as the import sees it: within 5 kHz, or the band when a frequency is missing. */
function nearOnBand(a, b) {
  const fa = parseFloat(a.FREQ), fb = parseFloat(b.FREQ);
  return Number.isFinite(fa) && Number.isFinite(fb) ? Math.abs(fa - fb) <= 0.005 : up(a.BAND) === up(b.BAND);
}

/**
 * Do these two differ in exactly one thing, the way one corrected contact
 * would? `lists`: both come from N3FJP, where a value missing on one side is a
 * cut-short reply; one of ours may simply hold more, or a finer frequency.
 */
function oneCorrection(a, b, lists) {
  if (lists && (!a.MODE !== !b.MODE || !a.BAND !== !b.BAND || !a.FREQ !== !b.FREQ)) return false;
  const call = up(a.CALL) !== up(b.CALL);
  if (call && !sameStation(a.CALL, b.CALL) && lettersApart(up(a.CALL), up(b.CALL)) > 2) return false;
  const moved = lists ? placeOnBand(a) !== placeOnBand(b) : !nearOnBand(a, b);
  return call + moved + (modeKey(a) !== modeKey(b)) === 1;
}
const sameRest = (a, b) => ['RST_SENT', 'RST_RCVD', 'COMMENT'].every((f) => up(a[f]) === up(b[f]));

/**
 * Compare N3FJP's list with the one before it.
 * @param {object[]|null} seen the memory from the last pull, null when there is none
 * @param {object[]} now the records just read
 * @param {boolean} whole `now` is the whole N3FJP log, not the latest few
 *   (edits found in a short list are only a reason to read the whole one)
 * @param {boolean} [sure] read twice with the same length: a big drop is real, not a reply cut short
 * @returns {{ edits: {from: object, to: object}[], next: object[], cut?: boolean, held?: {from: object, to: object}[] }}
 *   held: likely edits in a reply that looks cut short
 */
function compare(seen, now, whole, sure) {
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
    if (from && from.length === 1 && to.length === 1 && oneCorrection(from[0], to[0], true) && sameRest(from[0], to[0])) edits.push({ from: from[0], to: to[0] });
  }
  const replaced = new Set(edits.map((e) => keyOf(e.from)));
  const missing = old.filter((r) => !nowKeys.has(keyOf(r)) && !replaced.has(keyOf(r)));
  const byTime = (a, b) => (secondOf(a) < secondOf(b) ? -1 : secondOf(a) > secondOf(b) ? 1 : 0);
  const remember = (list) => list.sort(byTime).slice(-MAX_SEEN);
  // `sure`: a second read gave the same list, so it is not a cut-short reply.
  if (whole && missing.length > MAX_MISSING && !sure) return { edits: [], held: edits, next: old, cut: true };
  if (whole && missing.length > MAX_MISSING) return { edits: [], next: remember(now.map(slim)) };
  return { edits, next: remember((whole ? [] : missing).concat(now.map(slim))) };
}

const parksOf = (r) => ['SIG_INFO', 'POTA_REF', 'MY_SIG_INFO', 'MY_POTA_REF'].map((f) => up(r[f])).join('|');

/** Change the log's own contacts to match. Returns one { from, to } line per contact changed. */
function applyEdits(qsos, edits) {
  // One contact with several parks is several records here: all of them change.
  const copiesOf = (r) => {
    const same = qsos.filter((q) => up(q.CALL) === up(r.CALL) && sameContact(q, r));
    const off = (q) => Math.abs(qsoUtcMillis(q) - qsoUtcMillis(r));
    const nearest = Math.min(...same.map(off));
    const first = same.find((q) => off(q) === nearest);
    // The Logbook's split into parks puts each park's record a second later.
    return same.filter((q) => off(q) === nearest || (Math.abs(qsoUtcMillis(q) - qsoUtcMillis(first)) < 60000 && parksOf(q) !== parksOf(first)));
  };
  const done = [];
  for (const { from, to } of edits || []) {
    if (copiesOf(to).length) continue;       // the log has it that way already
    const copies = copiesOf(from);           // none: not in this log, the import decides
    for (const rec of copies) change(rec, from, to);
    if (copies.length) done.push({ from: `${up(from.CALL)} ${from.BAND || ''} ${from.MODE || ''}`.trim(), to: `${up(to.CALL)} ${to.BAND || ''} ${to.MODE || ''}`.trim() });
  }
  return done;
}

function change(rec, from, to) {
  if (up(from.CALL) !== up(to.CALL)) {
    rec.CALL = up(to.CALL);
    if (sameStation(from.CALL, to.CALL)) {
      // W1AW/7 and W1AW/7OR: only the state moves with the ending.
      for (const f of PLACE) if (to[f] && (!rec[f] || f === 'STATE')) rec[f] = to[f];
    } else {
      for (const f of Object.keys(rec)) if (ABOUT_STATION.test(f)) delete rec[f];
      for (const f of PLACE) { if (to[f]) rec[f] = to[f]; else delete rec[f]; }
    }
  }
  if (placeOnBand(from) !== placeOnBand(to)) for (const f of ['BAND', 'FREQ']) { if (to[f]) rec[f] = to[f]; else delete rec[f]; }
  if (modeKey(from) !== modeKey(to)) for (const f of ['MODE', 'SUBMODE']) { if (to[f]) rec[f] = to[f]; else delete rec[f]; }
}

/**
 * Of the records about to be added, the ones to leave out: N3FJP had them
 * unchanged at the last pull, and the log holds one corrected contact in the
 * same minute that N3FJP does not have itself.
 */
function withoutCorrectedHere(fresh, existing, seen, now) {
  if (!fresh.length || !Array.isArray(seen) || !seen.length) return fresh;
  const had = new Set(seen.map(keyOf));
  const suspects = fresh.filter((r) => had.has(keyOf(r)));
  if (!suspects.length) return fresh;
  const minute = (r) => secondOf(r).slice(0, 12);
  const minutes = new Set(suspects.map(minute));
  const theirs = (now || []).filter((r) => minutes.has(minute(r)));
  const here = existing.filter((q) => minutes.has(minute(q)) && !theirs.some((t) => sameContact(q, t)));
  const drop = new Set(suspects.filter((r) => here.some((q) => minute(q) === minute(r) && oneCorrection(q, r))));
  return drop.size ? fresh.filter((r) => !drop.has(r)) : fresh;
}

module.exports = { compare, applyEdits, withoutCorrectedHere, MAX_SEEN };
