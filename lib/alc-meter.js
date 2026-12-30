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

if (typeof module === 'object' && module.exports) module.exports = { draw };
if (typeof window !== 'undefined') window.AlcMeter = { draw };
