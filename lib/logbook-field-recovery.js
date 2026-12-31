'use strict';

// The worker resolves names against the verified comparison. The writer
// checks the same narrow field boundary against the freshly parsed log.
const descriptive = new Set(['NAME', 'QTH', 'COMMENT', 'NOTES']);
const invalid = () => new Error('Invalid field selection. Review the changed contact again.');

function selectFields(row, names, index, replace = false) {
  if (!row?.review || row.review.reason || !Array.isArray(names) || !names.length || names.length > descriptive.size ||
      new Set(names).size !== names.length || (replace && names.length !== 1)) throw invalid();
  const values = {};
  for (const name of names) {
    if (!descriptive.has(name) || row.review.fields[row.changes.indexOf(name)] !== (replace ? 'conflict' : 'blank')) throw invalid();
    values[name] = row.backup[name];
  }
  const edit = { index, uuid: row.live.APP_POTACAT_UUID, values };
  // Only this explicit operation may change a populated field. Bind both
  // its name and exact previous value to the independently verified snapshot.
  if (replace) edit.replace = { name: names[0], previous: row.live[names[0]] };
  validate(row.live, edit);
  return edit;
}

function validate(row, edit) {
  if (!row || !edit.uuid || row.APP_POTACAT_UUID !== edit.uuid || !Object.keys(edit.values).length) throw invalid();
  const replacement = edit.replace;
  if (replacement && Object.keys(edit.values).length !== 1) throw invalid();
  for (const [name, value] of Object.entries(edit.values)) {
    if (replacement) {
      if (name !== replacement.name || !row[name]?.trim() || row[name] !== replacement.previous ||
          row[name] === value) throw invalid();
    } else if (row[name]?.trim()) throw invalid();
    if (!descriptive.has(name) || row[name + '_INTL'] != null ||
        typeof value !== 'string' || !value.trim() || /<\w+:\d+|<eo[hr]>|\0/i.test(value)) throw invalid();
  }
  const version = row.APP_POTACAT_VERSION ?? '1';
  if (!/^\d+$/.test(version) || +version < 1 || !Number.isSafeInteger(+version + 1)) {
    throw new Error('Check the active contact version before recovering fields.');
  }
}

// Patch only the selected tag values and the version. Skip length-delimited
// values when looking for tags, preserving types, case, headers and spacing.
function patch(original, edit, updated) {
  const text = original.toString('utf8');
  const end = /<eor>/ig;
  let start = 0, match;
  for (let i = 0; i <= edit.index; i++) {
    start = end.lastIndex;
    match = end.exec(text);
    if (!match) throw invalid();
  }
  const body = text.slice(start, match.index);
  const fields = new Map(Object.entries(edit.values));
  fields.set('APP_POTACAT_VERSION', updated.APP_POTACAT_VERSION);
  const tag = /<(\w+):(\d+)(:[^>]*)?>/gy;
  const header = /<eoh>/i.exec(body);
  let pos = header ? header.index + header[0].length : 0;
  let result = '', last = 0;
  while (pos < body.length) {
    if (/\s/.test(body[pos])) { pos++; continue; }
    tag.lastIndex = pos;
    const m = tag.exec(body);
    if (!m) throw invalid();
    const key = m[1].toUpperCase();
    pos = tag.lastIndex + Number(m[2]);
    if (pos > body.length) throw invalid();
    if (!fields.has(key)) continue;
    const value = fields.get(key);
    result += body.slice(last, m.index) + '<' + m[1] + ':' + value.length + (m[3] || '') + '>' + value;
    last = pos;
    fields.delete(key);
  }
  result += body.slice(last);
  for (const [name, value] of fields) {
    if (!/\s$/.test(result)) result += ' ';
    result += '<' + name + ':' + value.length + '>' + value + ' ';
  }
  return Buffer.from(text.slice(0, start) + result + text.slice(match.index));
}

module.exports = { descriptive, selectFields, validate, patch };
