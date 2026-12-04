'use strict';
// One JS8 activity-tail entry from an interpreted rx frame (js8-engine 'js8-rx').
// The entry goes to the JS8 pop-out and, as `js8-activity`, to ECHOCAT, whose
// contract (lib/echocat-protocol.js) declares `submode` an optional string.

const { SUBMODES } = require('./js8-engine');

function submodeName(id) {
  if (typeof id === 'string') return id;
  for (const [name, s] of Object.entries(SUBMODES)) if (s.id === id) return name;
  return undefined;
}

/**
 * @param {object} d  rx frame: { directed, compound, message, snr, freq, mode }
 * @param {object} o  { forMe: boolean, dialHz: number, now: number }
 */
function buildJs8ActivityEntry(d, o = {}) {
  const entry = {
    kind: d.directed ? (o.forMe ? 'to-me' : 'directed') : 'activity',
    text: d.message,
    from: (d.directed && d.directed[0]) || d.compound || '',
    to: (d.directed && d.directed[1]) || '',
    snr: d.snr, offset: Math.round(d.freq), dial: o.dialHz || 0,
    utc: o.now != null ? o.now : Date.now(),
  };
  const submode = submodeName(d.mode);
  if (submode) entry.submode = submode;
  return entry;
}

module.exports = { buildJs8ActivityEntry, submodeName };
