'use strict';
// The Logbook's Send menu (#155): the Send button and a row's right-click.
// It acts on the selected rows, or the filtered rows when none are selected:
//   Resend to your logger, Upload to LoTW (unsent only), Download LoTW
//   confirmations, Upload to Club Log, Upload to QRZ Logbook, Upload to Wavelog.
// A service the operator has not set up is shown, greyed, with where to set
// it up; it is never hidden.
//
// The senders are the existing ones in main.js (forwardToLogbook, the TQSL
// upload, the confirmation download, Club Log's putlogs, sendToQrzLogbook,
// sendWavelogHttp). This file only decides what is offered and which log
// records a request names, and runs a per-QSO send with its senders injected.

const QsoIdentity = require('./qso-identity');

const ITEMS = [
  { id: 'resend', label: 'Resend to your logger' },
  { id: 'lotw-upload', label: 'Upload to LoTW (unsent only)' },
  { id: 'lotw-download', label: 'Download LoTW confirmations' },
  { id: 'clublog', label: 'Upload to Club Log' },
  { id: 'qrz', label: 'Upload to QRZ Logbook' },
  { id: 'wavelog', label: 'Upload to Wavelog' },
];

const has = (v) => typeof v === 'string' ? v.trim() !== '' : !!v;

/** Why a service cannot be used yet ('' = ready). Settings labels as in renderer/index.html. */
function notReadyReason(id, s, env = {}) {
  s = s || {};
  switch (id) {
    case 'resend':
      return has(s.logbookType) ? '' : 'Set up your logger in Settings > Logging (Send Data to Logbook).';
    case 'lotw-upload':
      if (s.lotwEnable !== true) return 'Set up LoTW in Settings > Logging.';
      if (env.tqslFound === false) return 'TQSL was not found. Set it up in Settings > Logging.';
      if (!has(s.lotwStationLocation)) return 'Pick your TQSL Station Location in Settings > Logging.';
      return '';
    case 'lotw-download':
      return has(s.lotwLogin) && has(s.lotwPassword) ? '' : 'Add your LoTW username and password in Settings > Logging.';
    case 'clublog':
      if (!has(s.clublogEmail) || !has(s.clublogPassword)) return 'Set up Club Log in Settings > Logging.';
      if (!has(s.clublogCallsign) && !has(s.myCallsign)) return 'Add your callsign for Club Log in Settings > Logging.';
      return '';
    case 'qrz':
      return has(s.qrzApiKey) ? '' : 'Add your QRZ Logbook API key in Settings > Station.';
    case 'wavelog':
      return has(s.wavelogUrl) && has(s.wavelogApiKey) ? '' : 'Set up Wavelog in Settings > Logging (Logbook: Wavelog).';
    default:
      return 'Unknown service.';
  }
}

/**
 * The menu, in order: [{ id, label, enabled, reason }].
 * @param {object} s - the full settings (main process; secrets never leave it)
 * @param {object} [env] - { tqslFound: boolean }
 */
function menuItems(s, env = {}) {
  return ITEMS.map((it) => {
    const reason = notReadyReason(it.id, s, env);
    return { id: it.id, label: it.label, enabled: !reason, reason };
  });
}

function labelOf(id) {
  const it = ITEMS.find((x) => x.id === id);
  return it ? it.label : '';
}

const dayKey = (call, date) => `${String(call || '').trim().toUpperCase()}|${String(date || '').trim()}`;

/**
 * The log records `identities` name (lib/qso-identity.js), in log order,
 * each once. An identity that names nothing in the log is left out.
 * @param {object[]} log - parseAllRawQsos records
 * @param {object[]} identities - QsoIdentity.of(row) for each chosen row
 */
function pickRecords(log, identities) {
  const list = Array.isArray(log) ? log : [];
  const ids = (Array.isArray(identities) ? identities : []).filter((x) => QsoIdentity.isIdentity(x));
  if (!ids.length) return [];
  // Index the log by CALL|QSO_DATE so a whole filtered log is not n x m.
  const byDay = new Map();
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    if (!q) continue;
    const k = dayKey(q.CALL, q.QSO_DATE);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(i);
  }
  const picked = new Set();
  for (const id of ids) {
    const cand = id.CALL && id.QSO_DATE ? (byDay.get(dayKey(id.CALL, id.QSO_DATE)) || []) : list.map((_, i) => i);
    for (const i of cand) if (QsoIdentity.matches(list[i], id)) picked.add(i);
  }
  return [...picked].sort((a, b) => a - b).map((i) => list[i]);
}

/**
 * Send each record with `sendOne` (one QSO per call, a short pause between).
 * sendOne may resolve { duplicate: true } (QRZ: already there = success).
 * @param {object[]} records
 * @param {(q: object) => any} sendOne
 * @param {{ delayMs?: number, sleep?: (ms: number) => Promise<any>, onEach?: (r: { index: number, total: number, call: string, error?: string }) => void }} [opts]
 * @returns {Promise<{ total: number, sent: number, duplicates: number, failed: {call: string, error: string}[] }>}
 */
async function sendEach(records, sendOne, { delayMs = 150, sleep, onEach } = {}) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const out = { total: (records || []).length, sent: 0, duplicates: 0, failed: [] };
  let i = 0;
  for (const q of records || []) {
    i++;
    const call = String((q && q.CALL) || '').toUpperCase();
    try {
      const r = await sendOne(q);
      if (r && r.duplicate) out.duplicates++;
      else out.sent++;
      if (onEach) onEach({ index: i, total: out.total, call });
    } catch (e) {
      const error = String((e && e.message) || e || 'failed');
      out.failed.push({ call, error });
      if (onEach) onEach({ index: i, total: out.total, call, error });
    }
    if (out.total > 1 && i < out.total) await wait(delayMs);
  }
  return out;
}

/** One plain sentence for the Logbook's toast. */
function sendEachMessage(target, res) {
  const n = (x) => `${x} QSO${x === 1 ? '' : 's'}`;
  let msg = `Sent ${n(res.sent)} to ${target}`;
  if (res.duplicates) msg += `; ${res.duplicates} ${res.duplicates === 1 ? 'was' : 'were'} already there`;
  msg += '.';
  if (res.failed.length) {
    const first = res.failed[0];
    msg += ` ${res.failed.length} failed (${first.call}: ${first.error}${res.failed.length > 1 ? ', and more in the session log' : ''}).`;
  }
  return msg;
}

module.exports = { ITEMS, menuItems, notReadyReason, labelOf, pickRecords, sendEach, sendEachMessage };
