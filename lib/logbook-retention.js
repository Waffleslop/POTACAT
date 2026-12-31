'use strict';

const DAY = 86400000;
const DEFAULTS = Object.freeze({ days: 7, intervalMinutes: 60, thin: true, maxBytes: 500000000 });

// One logbook per call. Use elapsed time (including across DST changes).
// Keep the newest snapshot in each interval. Recovery points expire by
// age only, so the automatic storage budget is deliberately a soft limit.
function planRetention(versions, options = {}, now = Date.now()) {
  const { days, intervalMinutes, thin, maxBytes } = { ...DEFAULTS, ...options };
  if (![days, intervalMinutes, maxBytes, now].every(n => Number.isSafeInteger(n) && n > 0)
      || intervalMinutes > 1440 || typeof thin !== 'boolean') {
    throw new RangeError('Invalid logbook retention policy or time');
  }
  const remove = [];
  const keep = [];
  let bytes = 0;
  // Fixed UTC slots prevent each hourly cleanup from displacing yesterday's
  // daily copy as the 24-hour boundary moves.
  // The newest automatic copy protects every cleanup. A retained copy
  // can also displace an older one by occupying its slot or using budget.
  const slots = new Map();
  const survivors = new Set();
  let full = false;
  for (const v of [...versions].sort((a, b) => b.created - a.created)) {
    const age = now - v.created;
    if (v.kind === 'recovery' && age >= days * DAY) {
      remove.push(v);
      continue;
    }
    if (v.kind === 'automatic') {
      const daily = thin && age >= DAY;
      const spacing = daily ? DAY : intervalMinutes * 60000;
      const slot = (daily ? 'day-' : 'recent-') + Math.floor(v.created / spacing);
      if (slots.size && age >= 0) {
        if (age >= days * DAY || slots.has(slot)) {
          if (age < days * DAY) survivors.add(slots.get(slot));
          remove.push(v);
          continue;
        }
        if (full || bytes + v.compressedBytes > maxBytes) {
          full = true;
          remove.push(v);
          continue;
        }
      }
      bytes += v.compressedBytes;
      if (!slots.size) survivors.add(v);
      slots.set(slot, v);
    }
    keep.push(v);
  }
  if (full) {
    for (const v of keep) if (v.kind === 'automatic') survivors.add(v);
  }
  return { keep, remove, bytes, survivors: [...survivors] };
}

module.exports = { DEFAULTS, planRetention };
