'use strict';
// CQ and ITU zones of the 48 states and DC, for a US call that says where it
// operates (#1366): W1AW/7OR names Oregon, W1AW/7 only call area 7. The home
// call's zones (W1AW: CQ 5, ITU 8) are wrong for both.
//
// A zone is given only when the call settles it, else null: twelve states lie
// in two ITU zones, and most call areas span several zones. A blank zone can be
// filled in later; a wrong one looks right.
//
// CQ zones: the CQ WW zone list (cqww.com/cq_waz_list.htm). ITU zones: the ITU
// zone map (hamwaves.com/map.us/en).

const { US_CALL_DISTRICT } = require('./event-progress'); // state -> call area, the one table

const list = (s) => s.split(' ');
const CQ_ZONE = {
  3: list('AZ CA ID NV OR UT WA'),
  4: list('AL AR CO IA IL IN KS KY LA MI MN MO MS MT ND NE NM OH OK SD TN TX WI WY'),
  5: list('CT DC DE FL GA MA MD ME NC NH NJ NY PA RI SC VA VT WV'),
};
const ITU_ZONE = {
  6: list('CA ID NV OR WA'),
  7: list('CO IA KS ND NE NM OK SD TX WY'),
  8: list('AL CT DC DE FL GA IN KY MA MD ME NC NH NJ NY OH PA RI SC VA VT WV'),
};
// In two ITU zones, so never guessed.
const ITU_SPLIT = list('AR AZ IL LA MI MN MO MS MT TN UT WI');

const zoneIn = (table, state) => {
  const hit = Object.keys(table).find((z) => table[z].includes(state));
  return hit ? Number(hit) : null;
};

/** { cqZone, ituZone } of a state ("OR"), each a number or null. */
function usStateZones(state) {
  const st = String(state || '').toUpperCase();
  return { cqZone: zoneIn(CQ_ZONE, st), ituZone: zoneIn(ITU_ZONE, st) };
}

/**
 * { cqZone, ituZone } of a call area ("6"): a zone only where every state of
 * the area shares it. Area 6 is California (3 / 6), area 0 is CQ 4 throughout
 * but two ITU zones (4 / null), area 7 is neither (null / null).
 */
function usAreaZones(digit) {
  const states = Object.keys(US_CALL_DISTRICT).filter((st) => US_CALL_DISTRICT[st] === String(digit));
  const all = states.map(usStateZones);
  const shared = (k) => (all.length && all.every((z) => z[k] === all[0][k]) ? all[0][k] : null);
  return { cqZone: shared('cqZone'), ituZone: shared('ituZone') };
}

/**
 * The state a digit with a state names ("7OR" -> "OR"), or ''. This is how
 * ARRL's America250 stations sign. It is a place in the United States, not a
 * prefix, though 7O is Yemen and 9I Zambia. The digit need not be the state's
 * own call area: 5SC (typed for 4SC) is South Carolina, never Madagascar. No
 * cty.dat prefix is a digit with a state (test/us-state-zones-test.js), and
 * something that is no state ("9TL") is not read this way.
 */
function usAreaState(part) {
  const m = /^\d([A-Z]{2})$/.exec(part);
  return m && /^\d$/.test(US_CALL_DISTRICT[m[1]] || '') ? m[1] : '';
}

/**
 * Whether the home state QRZ gives a call can be where it signs from, for a US
 * call that names only a call area: W1AW/4 is not in Connecticut.
 */
function stateInArea(state, digit) {
  return US_CALL_DISTRICT[String(state || '').trim().toUpperCase()] === String(digit);
}

module.exports = { usStateZones, usAreaZones, usAreaState, stateInArea, ITU_SPLIT };
