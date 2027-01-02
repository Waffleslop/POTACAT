'use strict';

const { logModeFromRig } = require('./qso-expand');

const catalog = [
  { id: 'cw.breaking-the-code', version: 1, title: 'Breaking the Code', target: 1,
    rule: 'Log your first completed two-way CW contact.' },
  { id: 'cw.telegraphist', version: 1, title: 'The Telegraphist', target: 25,
    rule: 'Work 25 different CW stations, across any bands or dates.' },
];

const normalize = value => String(value || '').trim().toUpperCase();
const affirmative = value => ['Y', 'YES', 'TRUE', '1'].includes(normalize(value));

function evidence(record, operator, allowUnmarked) {
  if (logModeFromRig(record.MODE) !== 'CW') return null;
  const owner = normalize(record.OPERATOR) || normalize(record.STATION_CALLSIGN);
  if (!operator || (owner ? owner !== normalize(operator) : !allowUnmarked)) return null;
  const complete = normalize(record.QSO_COMPLETE);
  if (complete && complete !== 'Y') return null;
  if ([record.SWL, record.APP_POTACAT_TEST, record.APP_POTACAT_PRACTICE, record.APP_POTACAT_DELETED].some(affirmative)) return null;
  const call = normalize(record.CALL);
  if (!call || /\s/.test(call) || ['TEST', 'NOCALL', 'PRACTICE'].includes(call)) return null;
  const date = normalize(record.QSO_DATE);
  const time = normalize(record.TIME_ON);
  if (!/^\d{8}$/.test(date) || !/^\d{4}(\d{2})?$/.test(time)) return null;
  const utc = date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6) + 'T' +
    time.slice(0, 2) + ':' + time.slice(2, 4) + ':' + (time.slice(4) || '00') + 'Z';
  if (!Number.isFinite(Date.parse(utc)) || new Date(utc).toISOString() !== utc.replace('Z', '.000Z')) return null;
  return { call, utc, band: normalize(record.BAND).toLowerCase(), uuid: record.APP_POTACAT_UUID || null };
}

function compare(left, right) {
  return left.utc.localeCompare(right.utc) || left.call.localeCompare(right.call) ||
    String(left.uuid || left.band).localeCompare(String(right.uuid || right.band));
}

class CwIndex {
  constructor(operator, allowUnmarked) {
    this.operator = operator;
    this.allowUnmarked = allowUnmarked;
    this.stations = new Map();
    this.first = [];
  }

  add(records) {
    for (const record of records) {
      const contact = evidence(record, this.operator, this.allowUnmarked);
      if (!contact) continue;
      const previous = this.stations.get(contact.call);
      if (previous && compare(previous, contact) <= 0) continue;
      this.stations.set(contact.call, contact);
      if (this.first.length === 25 && compare(contact, this.first[24]) >= 0) continue;
      this.first = this.first.filter(item => item.call !== contact.call);
      this.first.push(contact);
      this.first.sort(compare);
      if (this.first.length > 25) this.first.pop();
    }
  }

  evaluate(history) {
    const earned = [];
    for (const goal of catalog) {
      const prior = history[goal.id];
      const qualifying = this.first[goal.target - 1];
      if (qualifying) {
        if (!prior) earned.push(goal.title);
        history[goal.id] = { version: goal.version, utc: qualifying.utc, revised: false,
          contacts: this.first.slice(0, goal.target), note: prior?.note || '' };
      } else if (prior) {
        prior.revised = true;
      }
    }
    return { count: this.stations.size, contacts: this.first.slice(), earned };
  }
}

module.exports = { catalog, CwIndex };
