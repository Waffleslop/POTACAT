'use strict';

// CAT adapters normalize ALC to 0–255. Zero is a valid reading, including
// when the radio returns to receive. The initial dash means no sample yet.
function draw(bar, readout, value) {
  if (!Number.isFinite(value)) return;
  const level = Math.max(0, Math.min(1, value / 255));
  const color = level === 0 ? '#666' : level < 0.4 ? '#4ecca3' : level < 0.7 ? '#ffd740' : level < 0.9 ? '#f0a500' : '#e94560';
  const percent = level * 100;
  bar.style.width = percent + '%';
  bar.style.background = color;
  readout.textContent = Math.round(percent) + '%';
  return color;
}

// Main says which meters the radio reports, the rule the VFO window follows.
// Without ALC there is no meter, and another radio starts from the dash again.
function show(group, bar, readout, on, rigId) {
  group.classList.toggle('hidden', !on);
  const same = group.dataset.rig === String(rigId || '');
  group.dataset.rig = String(rigId || '');
  if (on && same) return;
  bar.style.width = '0%';
  readout.textContent = '\u2014';
}

if (typeof module === 'object' && module.exports) module.exports = { draw, show };
if (typeof window !== 'undefined') window.AlcMeter = { draw, show };
