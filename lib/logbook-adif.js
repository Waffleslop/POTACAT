'use strict';

const { normalizeAdifFields } = require('./adif-normalize');

// Verify and Compare must agree on every record before cleanup can rely
// on an archive. Preserve the original ADIF body for selected export.
function fields(body) {
  const tags = /<(\w+):(\d+)(?::[^>]*)?>/gy;
  const record = {};
  let pos = 0;
  while (pos < body.length) {
    if (/\s/.test(body[pos])) { pos++; continue; }
    tags.lastIndex = pos;
    const m = tags.exec(body);
    if (!m) throw new Error('Unexpected text or incomplete ADIF field.');
    const name = m[1].toUpperCase();
    pos = tags.lastIndex + Number(m[2]);
    if (pos > body.length || Object.hasOwn(record, name)) throw new Error('Incomplete or repeated ADIF field ' + name + '.');
    record[name] = body.slice(tags.lastIndex, pos);
  }
  const f = normalizeAdifFields(record);
  if (!f.CALL?.trim()) throw new Error('Missing ADIF call.');
  return f;
}

function bodyOf(raw, i) {
  const parts = raw.split(/<eoh>/i);
  if (raw.includes('\uFFFD')) throw new Error('Check the ADIF file encoding before comparing.');
  if (parts.length > (i ? 1 : 2) || (parts.length === 2 && /<CALL(?:SIGN)?:/i.test(parts[0]))) throw new Error('Unexpected ADIF header.');
  return parts.at(-1).trimStart();
}

module.exports = { bodyOf, fields };
