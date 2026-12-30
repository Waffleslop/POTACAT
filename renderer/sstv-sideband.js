'use strict';
// The Sideband choice in the SSTV window's settings, for the band in use. The
// rules are lib/sstv-freq.js; main keeps the choices (main/sstv-sideband.js)
// and moves the radio. Loaded after sstv-popout.js, which owns sstvSidebands
// and calls showSideband with each frequency it shows.
const sbSelect = document.getElementById('sb-select');
const sbRemember = document.getElementById('sb-remember');
const sbHead = document.getElementById('sb-head');
const sbNote = document.getElementById('sb-note');
let sbKhz = 0;

function showSideband(khz) {
  sbKhz = Number(khz) || sbKhz;
  if (!sbKhz) return;
  const r = window.SstvFreq.resolveSideband(sbKhz, sstvSidebands);
  const saved = window.SstvFreq.cleanSidebands(sstvSidebands.saved)[r.band];
  const bandText = r.band.replace(/(c?m)$/, ' $1');
  sbHead.textContent = r.band ? 'Sideband on ' + bandText : 'Sideband';
  sbSelect.options[0].textContent = 'Automatic (' + r.auto + ')';
  sbSelect.value = r.choice;
  sbSelect.disabled = !r.band;
  sbRemember.checked = r.remembered;
  // Automatic is what a band without a saved choice does anyway: nothing to remember.
  sbRemember.disabled = !r.band || (r.choice === 'auto' && !saved);
  sbNote.textContent = r.auto === 'FM' ? 'SSTV is FM from 2 m up, so there is no sideband to choose here.'
    : !r.band ? 'This frequency is outside the amateur bands, so there is no choice to keep for it.'
    : r.remembered ? 'SSTV uses ' + r.choice + ' on ' + bandText + ' every time.'
    : r.choice === 'auto' ? 'Automatic is what most stations use: LSB on 40 m and below, USB above and on 60 m.'
    : 'Used until you close this window. Tick the box to use ' + r.choice + ' on ' + bandText + ' every time.';
}

function takeSidebands(st) {
  if (!st) return;
  sstvSidebands = { forNow: st.forNow || {}, saved: st.saved || {} };
  showFreq(sbKhz);
  if (typeof showReplyQrg === 'function') showReplyQrg();
  if (st.note) statusBar.textContent = st.note;
}

async function chooseSideband() {
  const band = window.SstvFreq.sidebandBand(sbKhz);
  if (!band) return;
  takeSidebands(await window.api.sstvSidebandSet({ band, choice: sbSelect.value, remember: sbRemember.checked }));
}
sbSelect.addEventListener('change', chooseSideband);
sbRemember.addEventListener('change', chooseSideband);
window.api.onSstvSideband(takeSidebands);
showSideband(freqSelect.value);
