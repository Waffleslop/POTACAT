'use strict';
/**
 * Contacts already in the log with the wrong place for W1AW/4AL-style calls
 * (#1366). Until late December 2026 W1AW/9WI was logged as West Malaysia, and
 * W1AW/1VT or W1AW/4 took W1AW's own Connecticut from QRZ. New contacts are
 * right (lib/cty.js, lib/qso-expand.js); this repairs the old ones, by the same
 * reading of the call. The operator sees every change and picks which to make.
 *
 * Read: W1AW signed with a US call area or an area and its state, and any other
 * US call signed with an area and its state (K4A/4AL). W1AW/KP4 is not read. K1ABC/4 is not: that is one person travelling,
 * and the log may say where better than the call does.
 *
 * What a repair writes:
 *   country  the call's, when the log has another one, with its DXCC number and
 *            continent
 *   state    the one the call names. W1AW/4 names only a call area: a state
 *            outside it is cleared, never guessed
 *   zones    with either of those: the ones the place settles, else cleared.
 *            Only zones the record already has
 *   address  W1AW's own town, grid and county, when the state changes
 * A contact logged at a park is never changed: the park says where it was. When
 * the park and the call disagree, or the country is wrong, it is listed, since
 * the park may be the wrong part (#1391).
 *
 * Pure: main.js supplies the lookups. test/slash-call-repair-test.js.
 */

const { usAreaState, stateInArea } = require('./us-state-zones');

const up = (v) => String(v == null ? '' : v).trim().toUpperCase();

/** A cheap first test on the call alone: could this contact need the repair? */
function isCandidateCall(call) {
  const parts = up(call).split('/').filter(Boolean);
  if (parts.length < 2) return false;
  return parts.includes('W1AW') || parts.some((p) => usAreaState(p));
}

// Every field a park, summit or site is logged in (lib/qso-expand.js, lib/adif-writer.js).
const REF_FIELDS = ['SIG_INFO', 'POTA_REF', 'WWFF_REF', 'SOTA_REF', 'LLOTA_REF', 'WWBOTA_REF'];
function parkRef(rec) {
  return REF_FIELDS.map((f) => up(rec[f])).find((v) => /[A-Z0-9]/.test(v)) || ''; // a lone dash is no park
}

/**
 * One record. null when there is nothing to say, else
 *   { set: {FIELD: value|null}, left: '' }  the changes (null clears the field)
 *   { set: null, left: 'why' }              a park contact the operator should look at
 * ctx:
 *   placeOf(call)     -> lib/cty.js resolveOperatingCall
 *   zonesOf(call)     -> lib/cty.js resolveZones
 *   dxccOf(name)      -> ADIF DXCC number of a country name, or null
 */
function decide(rec, ctx) {
  if (!rec || !isCandidateCall(rec.CALL)) return null;
  const op = ctx.placeOf(rec.CALL);
  if (!op || !op.entity || !(op.state || op.usArea)) return null;
  const st = up(rec.STATE);
  const stateWrong = op.state ? st !== op.state : !!st && !stateInArea(st, op.usArea);

  const code = ctx.dxccOf(op.entity.name);
  const logged = Number(rec.DXCC) || ctx.dxccOf(rec.COUNTRY) || 0; // "USA" has no number: not judged
  const named = ctx.dxccOf(rec.COUNTRY);
  const countryWrong = !!code && ((!!logged && logged !== code) || (!!named && named !== code));
  if (parkRef(rec)) {
    const why = [];
    if (st && stateWrong) why.push(op.state ? `logged at a park in ${st}, but the call says ${op.state}` : `logged at a park in ${st}, but ${st} is not in call area ${op.usArea}`);
    if (countryWrong) why.push(`the country is ${String(rec.COUNTRY || '').trim() || 'DXCC ' + rec.DXCC}, but the call is in ${op.entity.name}`);
    return why.length ? { set: null, left: why.join('; ') } : null;
  }

  const set = {};
  const put = (f, v) => {
    const next = v == null || v === '' ? null : String(v);
    if (next === null ? up(rec[f]) !== '' : up(rec[f]) !== up(next)) set[f] = next;
  };

  if (countryWrong) {
    put('COUNTRY', op.entity.name);
    if (up(rec.DXCC)) put('DXCC', code);
    if (up(rec.CONT)) put('CONT', op.entity.continent);
  }
  if (stateWrong) put('STATE', op.state || null);
  if (!countryWrong && !stateWrong) return null;

  const z = ctx.zonesOf(rec.CALL) || {};
  if (up(rec.CQZ)) put('CQZ', z.cqZone);
  if (up(rec.ITUZ)) put('ITUZ', z.ituZone);

  // W1AW's own address, which QRZ gave for every W1AW/ call.
  if (stateWrong && up(rec.CALL).split('/').includes('W1AW')) {
    if (up(rec.QTH) === 'NEWINGTON') put('QTH', null);
    if (up(rec.GRIDSQUARE).startsWith('FN31')) put('GRIDSQUARE', null);
    if (up(rec.CNTY).startsWith('CT,')) put('CNTY', null);
  }
  return Object.keys(set).length ? { set, left: '' } : null;
}

/** Make the changes on the record. */
function apply(rec, set) {
  for (const [f, v] of Object.entries(set)) {
    if (v === null) delete rec[f];
    else rec[f] = v;
  }
}

const LABEL = { COUNTRY: 'Country', STATE: 'State', CQZ: 'CQ zone', ITUZ: 'ITU zone', QTH: 'Town', GRIDSQUARE: 'Grid', CNTY: 'County' };

/** The changes in words, a line each: "State: CT to VT", "Town: NEWINGTON, cleared". DXCC and continent go with the country. */
function changeLines(rec, set) {
  const lines = [];
  for (const f of Object.keys(LABEL)) {
    if (!(f in set)) continue;
    const was = String(rec[f] == null ? '' : rec[f]).trim() || 'blank';
    lines.push(set[f] === null ? `${LABEL[f]}: ${was}, cleared` : `${LABEL[f]}: ${was} to ${set[f]}`);
  }
  if (!('COUNTRY' in set) && ('DXCC' in set)) lines.unshift(`DXCC number: ${rec.DXCC} to ${set.DXCC}`);
  return lines;
}

/** "2026-12-25 15:23, 20m" */
function when(rec) {
  const d = String(rec.QSO_DATE || '');
  const t = String(rec.TIME_ON || '');
  const day = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d;
  const time = /^\d{4}/.test(t) ? ` ${t.slice(0, 2)}:${t.slice(2, 4)}` : '';
  return [day + time, String(rec.BAND || '').toLowerCase()].filter(Boolean).join(', ');
}

/**
 * A name for each record: its fingerprint, and which one of its identical twins
 * it is (a log imported twice). Unticking one of two twins keeps that one.
 */
function namer(idOf) {
  const seen = new Map();
  return (rec) => {
    const f = idOf(rec);
    const n = seen.get(f) || 0;
    seen.set(f, n + 1);
    return f + '#' + n;
  };
}

/**
 * The whole log. idOf(rec) is the record's fingerprint as read now: a change
 * is only ever made to a record that still reads as it did in the preview.
 * @returns {{ rows: Array<{id, call, when, lines}>, left: Array<{call, when, ref, why}> }}
 */
function preview(records, ctx, idOf) {
  const rows = [];
  const left = [];
  const nameOf = namer(idOf);
  for (const rec of records) {
    if (!isCandidateCall(rec.CALL)) continue;
    const id = nameOf(rec);
    const d = decide(rec, ctx);
    if (!d) continue;
    const call = up(rec.CALL);
    if (d.set) rows.push({ id, call, when: when(rec), lines: changeLines(rec, d.set) });
    else left.push({ call, when: when(rec), ref: parkRef(rec), why: d.left });
  }
  return { rows, left };
}

/** Change the records picked in the preview. Returns how many were changed. */
function applyPicked(records, ids, ctx, idOf) {
  const want = new Set(ids);
  const nameOf = namer(idOf);
  let changed = 0;
  for (const rec of records) {
    if (!isCandidateCall(rec.CALL) || !want.has(nameOf(rec))) continue;
    const d = decide(rec, ctx);
    if (!d || !d.set) continue;
    apply(rec, d.set);
    changed++;
  }
  return changed;
}

module.exports = { isCandidateCall, decide, apply, changeLines, preview, applyPicked };
