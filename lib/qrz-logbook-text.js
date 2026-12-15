'use strict';
// The one sentence the map legend's QRZ button shows for the QRZ logbook
// download (#1296), from what qrzDownloadLogbook returned in main.js.

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function downloadText(r) {
  if (!r) return '';
  if (!r.ok) return `QRZ logbook not downloaded: ${r.error || 'unknown error'}.`;
  const imported = Number(r.imported) || 0;
  const updated = Number(r.updated) || 0;
  if (!imported && !updated) return 'QRZ logbook: nothing new.';
  const bits = [];
  if (imported) bits.push(plural(imported, 'new QSO', 'new QSOs'));
  if (updated) bits.push(plural(updated, 'QSO newly confirmed', 'QSOs newly confirmed'));
  return `QRZ logbook: ${bits.join(', ')}.`;
}

module.exports = { downloadText };
