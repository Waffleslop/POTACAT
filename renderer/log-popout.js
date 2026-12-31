// Theme applier — handles both legacy string payloads ('light'/'dark')
// and the v1.9+ {theme, variant} object form so older + newer senders
// both work. Sets data-theme and (in charcoal dark variant only) the
// data-dark-variant attribute on <html>.
function _applyPopoutTheme(payload) {
  // The shared rule (popout-theme-boot*.js) also sets data-ds (#376).
  if (window.applyPopoutTheme) return window.applyPopoutTheme(payload);
  const theme = typeof payload === 'string'
    ? payload
    : ((payload && payload.theme) || 'dark');
  const variant = (payload && typeof payload === 'object' && payload.variant) || 'navy';
  document.documentElement.setAttribute('data-theme', theme);
  if (theme === 'dark' && variant !== 'navy') {
    document.documentElement.setAttribute('data-dark-variant', variant);
  } else {
    document.documentElement.removeAttribute('data-dark-variant');
  }
}
'use strict';
//
// Ragchew log pop-out renderer (W9TEF feature). Replaces the Ctrl+L modal
// with a persistent always-visible window that adds:
//   * QTH (country / US-state) under the callsign field
//   * QRZ.com link (separate from the callsign input)
//   * Up to 5 most-recent past QSOs with this callsign from the local log,
//     plus a "View all in Logbook →" link that opens the QSO pop-out
//     pre-filtered by callsign.
//
// Submission reuses the main window's `save-qso` IPC, so the resulting
// ADIF record is identical to one made from the modal.
//

(function () {
  // ── DOM refs ────────────────────────────────────────────────────────────
  const callInput = document.getElementById('lp-callsign');
  // Keep CW-macro {call} in step with what this field holds — typed, filled
  // from a spot, or cleared. Only typing used to report, so a value set in
  // code stayed invisible and a stale one kept winning (LZ3AW #13).
  const reportCall = () => { try { if (window.api && window.api.reportCallsign) window.api.reportCallsign(callInput.value || ''); } catch {} };
  if (callInput) callInput.addEventListener('input', reportCall);
  const nameInput = document.getElementById('lp-name');
  const qrzBtn = document.getElementById('lp-qrz-link');
  // + More info: the Contact details window for the call being typed (lib/contact-card.js).
  const contactBtn = document.getElementById('lp-contact-details');
  if (contactBtn) contactBtn.addEventListener('click', () => {
    const raw = callInput.value.trim().toUpperCase();
    if (!raw || raw.length < 3 || !window.api.openContactCard) return;
    window.api.openContactCard({ call: raw });
  });
  const identityEl = document.getElementById('lp-identity');
  const chipsEl = document.querySelectorAll('.lp-chip');
  const refSection = document.getElementById('lp-ref-section');
  const refInput = document.getElementById('lp-ref');
  const refNameEl = document.getElementById('lp-ref-name');
  const freqInput = document.getElementById('lp-frequency');
  const modeSelect = document.getElementById('lp-mode');
  const dateInput = document.getElementById('lp-date');
  const timeInput = document.getElementById('lp-time');
  const powerInput = document.getElementById('lp-power');
  const rstSentInput = document.getElementById('lp-rst-sent');
  const rstRcvdInput = document.getElementById('lp-rst-rcvd');
  const notesInput = document.getElementById('lp-notes');
  const saveBtn = document.getElementById('lp-save');
  const clearBtn = document.getElementById('lp-clear');

  // --- Log as another operator (KD9WI 2026-10-16) ---
  // Operators set up on this machine; with two or more the chooser shows and
  // a pick rides as qsoData.logAs (main writes into THAT operator's logbook,
  // callsign, QRZ and Cloud — lib/log-as.js). The choice stays while this
  // window is open; the Save button names the operator.
  const logAsWrap = document.getElementById('lp-log-as-wrap');
  const logAsSelect = document.getElementById('lp-log-as');
  let logAsOperators = { active: '', profiles: [] };
  // One tick per operator, the active one ticked; tick both and the QSO is
  // logged once for each (KD9WI 2026-10-17). '' = just the active operator,
  // a callsign = one other, an array = several, null = none ticked.
  function logAsShown() { return !!(logAsWrap && !logAsWrap.classList.contains('hidden')); }
  function logAsTicked() {
    if (!logAsShown()) return [];
    return Array.prototype.map.call(logAsSelect.querySelectorAll('input[type=checkbox]:checked'), (i) => String(i.value).toUpperCase());
  }
  function logAsChosen() {
    if (!logAsShown()) return '';
    const t = logAsTicked();
    if (!t.length) return null;
    if (t.length === 1) return t[0] === logAsOperators.active ? '' : t[0];
    return t;
  }
  function logAsTail() {
    const t = logAsTicked();
    return !t.length || (t.length === 1 && t[0] === logAsOperators.active) ? '' : ' for ' + t.join(' and ');
  }
  function updateLogAsSaveLabel() {
    const t = logAsTicked();
    const none = logAsShown() && !t.length;
    saveBtn.disabled = none;
    saveBtn.textContent = none ? 'Tick an operator'
      : (!t.length || (t.length === 1 && t[0] === logAsOperators.active)) ? 'Save QSO'
      : 'Save for ' + t.join(' + ');
  }
  async function loadLogAsOperators() {
    if (!window.api || typeof window.api.profilesList !== 'function' || !logAsWrap) return;
    try {
      const r = await window.api.profilesList();
      logAsOperators = {
        active: String((r && r.active) || '').toUpperCase(),
        profiles: (r && Array.isArray(r.profiles)) ? r.profiles.map(c => String(c).toUpperCase()) : [],
      };
    } catch { logAsOperators = { active: '', profiles: [] }; }
    const others = logAsOperators.profiles.filter(c => c !== logAsOperators.active);
    const show = !!logAsOperators.active && others.length > 0;
    logAsWrap.classList.toggle('hidden', !show);
    logAsSelect.innerHTML = show
      ? [logAsOperators.active, ...others].map(c => '<label><input type="checkbox" value="' + c + '"' + (c === logAsOperators.active ? ' checked' : '') + '>' + c + '</label>').join('')
      : '';
    updateLogAsSaveLabel();
  }
  if (logAsSelect) logAsSelect.addEventListener('change', updateLogAsSaveLabel);
  loadLogAsOperators();
  const minBtn = document.getElementById('lp-min');
  const closeBtn = document.getElementById('lp-close');
  const pastEl = document.getElementById('lp-past');
  const pastTitleEl = document.getElementById('lp-past-title');
  const pastCaretEl = document.getElementById('lp-past-caret');
  const pastCountEl = document.getElementById('lp-past-count');
  const pastBodyEl = document.getElementById('lp-past-body');
  const pastViewAllEl = document.getElementById('lp-past-view-all');
  const toastEl = document.getElementById('lp-toast');
  const respotSectionEl = document.getElementById('lp-respot-section');
  const respotCheckEl = document.getElementById('lp-respot');
  const respotCommentEl = document.getElementById('lp-respot-comment');
  const respotTextEl = document.getElementById('lp-respot-text');

  // Per-type respot endpoint availability — mirrors qso-popout.js's
  // NEW_QSO_TYPE_META so behavior is consistent across all logging paths.
  // SOTA has no public spot-submit path so it never shows the toggle.
  // DX is eligible only when at least one cluster node is connected
  // (sendSpot would silently no-op otherwise) — that's checked separately
  // via spotEligible() rather than baked into this constant.
  const RESPOT_ELIGIBLE = { pota: true, wwff: true, llota: true };

  let selectedType = 'dx';
  let respotDefaultPref = true; // hydrated from settings on init
  let clusterConnected = false; // hydrated via onClusterStatus; gates DX toggle
  // Per-network templates (Chris NR9Q). Empty WWFF/LLOTA fall back to POTA.
  let potaTemplatePref  = '{rst} in {QTH} 73s {mycallsign} via POTACAT';
  let wwffTemplatePref  = '';
  let llotaTemplatePref = '';
  // DX template is a separate setting (settings.dxRespotTemplate) — the
  // wording differs from a park re-spot because we're spotting *this DX*
  // for other hunters, not telling the cluster the activator is still on
  // frequency. Same default as updateRemoteSettings() in main.
  let dxTemplatePref = 'Heard in {QTH} 73s {mycallsign} via POTACAT';
  function templateFor(type) {
    if (type === 'wwff')  return wwffTemplatePref  || potaTemplatePref;
    if (type === 'llota') return llotaTemplatePref || potaTemplatePref;
    if (type === 'dx')    return dxTemplatePref;
    return potaTemplatePref;
  }
  // True if the current chip can show a spot/respot toggle. POTA/WWFF/LLOTA
  // always can; DX only when at least one cluster node is connected.
  function spotEligible(type) {
    if (type === 'dx') return clusterConnected;
    return !!RESPOT_ELIGIBLE[type];
  }
  let myCallsignPref = ''; // for {mycallsign} substitution in respot comment
  let myGridPref = '';     // for {QTH} substitution
  // True while the comment field holds the rendered default for the current
  // type. Flips to false as soon as the user types into the field — at which
  // point the "Use default" checkbox auto-unchecks. Re-checking restores it.
  let respotCommentIsDefault = true;
  let lastQrzInfo = null;
  let lastLookupCall = '';
  let lookupTimer = null;
  let timeUserEdited = false;
  let freqUserEdited = false;
  let modeUserEdited = false;
  let clockTimer = null;

  // ── Helpers ─────────────────────────────────────────────────────────────

  // Maidenhead → lat/lon and great-circle bearing — duplicated here because
  // the renderer can't require() lib/grid.js (contextIsolation strips node
  // access). Kept tiny on purpose; KM4CFT 2026-05-07 asked for beam heading
  // so he doesn't have to bounce out to QRZ for it.
  function gridToLatLonLocal(grid) {
    if (!grid || grid.length < 4) return null;
    const g = grid.toUpperCase();
    let lon = (g.charCodeAt(0) - 65) * 20 + parseInt(g[2], 10) * 2 - 180;
    let lat = (g.charCodeAt(1) - 65) * 10 + parseInt(g[3], 10) * 1 - 90;
    if (grid.length >= 6) {
      lon += (g.charCodeAt(4) - 65) * (2 / 24) + (1 / 24);
      lat += (g.charCodeAt(5) - 65) * (1 / 24) + (1 / 48);
    } else { lon += 1; lat += 0.5; }
    if (!isFinite(lat) || !isFinite(lon)) return null;
    return { lat, lon };
  }
  function bearingDeg(lat1, lon1, lat2, lon2) {
    const toRad = (d) => d * Math.PI / 180;
    const toDeg = (r) => r * 180 / Math.PI;
    const phi1 = toRad(lat1), phi2 = toRad(lat2);
    const dLon = toRad(lon2 - lon1);
    const y = Math.sin(dLon) * Math.cos(phi2);
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }
  /** Short-path bearing from user's grid to target's grid, or null if either
   *  grid is missing/invalid. Returns a 0–359° integer. */
  function computeBeam(targetGrid) {
    if (!myGridPref || !targetGrid) return null;
    const me = gridToLatLonLocal(myGridPref);
    const them = gridToLatLonLocal(targetGrid);
    if (!me || !them) return null;
    return Math.round(bearingDeg(me.lat, me.lon, them.lat, them.lon));
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function showToast(msg, type) {
    toastEl.textContent = msg;
    toastEl.style.background = type === 'error' ? 'var(--accent-red, #e94560)' : 'var(--accent-green, #4ecca3)';
    toastEl.classList.add('visible');
    setTimeout(() => toastEl.classList.remove('visible'), 1800);
  }

  /** Clean a QRZ name field for display ("BOB" / "Bob" / null → "Bob"). */
  function cleanName(n) {
    if (!n) return '';
    const s = String(n).trim();
    if (!s) return '';
    // Title-case if all-caps, otherwise keep as-is.
    if (s === s.toUpperCase()) return s.charAt(0) + s.slice(1).toLowerCase();
    return s;
  }

  /** Build "Bob McDonnell" from a QRZ info record. */
  function qrzDisplayName(info) {
    if (!info) return '';
    const first = cleanName(info.nickname) || cleanName(info.fname);
    const last = cleanName(info.name);
    return [first, last].filter(Boolean).join(' ');
  }

  /** "Bob McDonnell · US-VA" / "Bob · Germany" — same format as Bottom Banner Logger. */
  function qrzNameAndLocation(info) {
    const name = qrzDisplayName(info);
    if (!info) return name;
    const country = (info.country || '').trim();
    const state = (info.state || '').trim();
    let loc = '';
    if (state && /^united states|^usa$/i.test(country)) {
      loc = `US-${state.toUpperCase()}`;
    } else if (country) {
      loc = country;
    } else if (state) {
      loc = state;
    }
    return { name, loc };
  }

  /** "20260914" + "1530" → "2026-09-14 15:30" (UTC). */
  function formatQsoDateTime(date, time) {
    const d = (date || '').padStart(8, '0');
    const t = (time || '').padStart(4, '0').slice(0, 4);
    if (d.length !== 8 && d.length !== 0) return `${date} ${time || ''}`.trim();
    if (!d) return time || '';
    const datePart = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    if (!t) return datePart;
    return `${datePart} ${t.slice(0, 2)}:${t.slice(2, 4)}`;
  }

  /** kHz written the VFO way, 14.074.00 (lib/freq-dots.js). */
  function formatFreq(kHz) {
    if (kHz == null || isNaN(kHz)) return '';
    return FreqDots.fromKhz(kHz);
  }

  /** Render the past-QSOs panel. */
  function renderPastQsos(qsos, totalCount, call) {
    if (!call) {
      pastCountEl.textContent = '';
      pastViewAllEl.style.display = 'none';
      pastBodyEl.innerHTML = '<div class="lp-past-empty">Type a callsign to see prior QSOs from your log.</div>';
      return;
    }
    if (!qsos || qsos.length === 0) {
      pastCountEl.textContent = '';
      pastViewAllEl.style.display = 'none';
      pastBodyEl.innerHTML = `<div class="lp-past-empty">No QSOs with ${escapeHtml(call.toUpperCase())} in your log yet.</div>`;
      return;
    }
    pastCountEl.textContent = `(${totalCount})`;
    if (totalCount > qsos.length) {
      pastViewAllEl.style.display = '';
      pastViewAllEl.textContent = `View all ${totalCount} in Logbook →`;
    } else {
      pastViewAllEl.style.display = '';
      pastViewAllEl.textContent = `View in Logbook →`;
    }
    const rows = qsos.map((q) => {
      const when = formatQsoDateTime(q.date, q.time);
      const band = q.band ? q.band : '';
      const mode = q.mode ? q.mode : '';
      const freq = formatFreq(q.freq);
      const ref = q.ref || '';
      const comment = q.comment || '';
      return `
        <tr>
          <td class="lp-past-when">${escapeHtml(when)}</td>
          <td>${escapeHtml(band)}</td>
          <td class="lp-past-mode">${escapeHtml(mode)}</td>
          <td>${escapeHtml(freq)}</td>
          ${ref ? `<td class="lp-past-ref">${escapeHtml(ref)}</td>` : '<td></td>'}
          ${comment ? `<td class="lp-past-comment">${escapeHtml(comment)}</td>` : ''}
        </tr>`;
    }).join('');
    pastBodyEl.innerHTML = `<div class="lp-past-scroll"><table class="lp-past-table"><tbody>${rows}</tbody></table></div>`;
  }

  /** Update the QRZ button + identity row from a lookup result. */
  function updateIdentity(info, call) {
    lastQrzInfo = info;
    if (call && call.length >= 3) {
      qrzBtn.classList.add('active');
    } else {
      qrzBtn.classList.remove('active');
    }
    if (contactBtn) contactBtn.classList.toggle('active', !!call && call.length >= 3);
    if (info) {
      const { name, loc } = qrzNameAndLocation(info);
      nameInput.value = name || '';
      const beam = computeBeam(info.grid);
      const beamHtml = beam != null
        ? `<span class="lp-beam">· Beam ${String(beam).padStart(3, '0')}°</span>`
        : '';
      let html = '';
      if (name) html += escapeHtml(name);
      if (loc) html += `<span class="lp-loc">${name ? ' · ' : ''}${escapeHtml(loc)}</span>`;
      html += beamHtml;
      identityEl.innerHTML = html;
    } else {
      nameInput.value = '';
      identityEl.innerHTML = '';
    }
  }

  /** The bands and modes already worked with this call (#108, AE5JE). */
  function renderWorkedMatrix(matrix) {
    const el = document.getElementById('lp-worked-matrix');
    if (!el || !window.WorkedMatrix) return;
    el.innerHTML = matrix ? window.WorkedMatrix.workedMatrixHtml(matrix, { showEmpty: true, emptyText: 'Not worked before' }) : '';
  }

  /** Debounced callsign lookup — fires combined QRZ + past-QSO query. */
  function scheduleLookup() {
    const raw = callInput.value.trim().toUpperCase();
    // Cheap input update: enable/disable QRZ button based on length only.
    if (raw && raw.length >= 3) qrzBtn.classList.add('active');
    else qrzBtn.classList.remove('active');
    if (contactBtn) contactBtn.classList.toggle('active', !!raw && raw.length >= 3);

    if (lookupTimer) clearTimeout(lookupTimer);
    if (!raw || raw.length < 3) {
      // Empty state — clear identity / past QSOs immediately, no IPC needed.
      updateIdentity(null, raw);
      renderPastQsos([], 0, '');
      renderWorkedMatrix(null);
      lastLookupCall = '';
      return;
    }
    if (raw === lastLookupCall) return; // no change since last lookup

    lookupTimer = setTimeout(async () => {
      lastLookupCall = raw;
      try {
        const result = await window.api.callsignInfo(raw, 5);
        // Race protection: if the user typed more chars while we were
        // awaiting, ignore stale results.
        if (raw !== callInput.value.trim().toUpperCase()) return;
        updateIdentity(result.qrz, raw);
        // The one line under the call (Contact details): name, town, beam, distance, worked.
        if (result.summary) identityEl.textContent = result.summary;
        renderPastQsos(result.pastQsos, result.totalQsos, raw);
        renderWorkedMatrix(result.workedMatrix);
      } catch (err) {
        console.warn('[log-popout] callsign lookup failed:', err);
      }
    }, 350);
  }

  // ── Form helpers ────────────────────────────────────────────────────────

  function selectChip(type) {
    selectedType = type;
    chipsEl.forEach((c) => c.classList.toggle('active', c.dataset.type === type));
    refSection.classList.toggle('hidden', type === 'dx');
    if (type === 'dx') refInput.value = '';
    // A park name only ever belongs to the reference it arrived with, so any
    // chip change drops it rather than leaving it captioning a different ref.
    if (refNameEl) refNameEl.textContent = '';
    // Show the spot/respot toggle when the chip can spot at all. DX is
    // gated on a live cluster connection (see spotEligible); POTA/WWFF/LLOTA
    // always show. Default-checked state honors the user's persisted
    // preference so unchecking once sticks across chip switches.
    const eligible = spotEligible(type);
    respotSectionEl.classList.toggle('hidden', !eligible);
    if (eligible) {
      respotCheckEl.checked = !!respotDefaultPref;
      // Toggle label reads differently for DX vs an activator re-spot —
      // see W9TEF 2026-05-02 thread, this is a *new* spot the user is
      // putting on the cluster, not a re-spot of someone else.
      if (respotTextEl) {
        respotTextEl.textContent = (type === 'dx')
          ? 'Spot this DX on the cluster'
          : 'Re-spot the activator on the network';
      }
      // Always refresh the comment to the *current network's* template when
      // switching chips, unless the user has already typed a custom comment
      // for this QSO (respotCommentIsDefault === false).
      if (respotCommentIsDefault) {
        respotCommentEl.value = templateFor(type);
      }
    }
  }

  /** Live-clock the date/time fields until the user edits them. */
  function startClock() {
    stopClock();
    const tick = () => {
      if (timeUserEdited) return;
      const now = new Date();
      const iso = now.toISOString();
      dateInput.value = iso.slice(0, 10);
      timeInput.value = iso.slice(11, 16);
    };
    tick();
    clockTimer = setInterval(tick, 1000);
  }
  function stopClock() {
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
  }

  function clearForm(opts) {
    parkOwner.own('');
    callInput.value = '';
    reportCall();
    nameInput.value = '';
    refInput.value = '';
    if (refNameEl) refNameEl.textContent = '';
    notesInput.value = '';
    rstSentInput.value = '59';
    rstRcvdInput.value = '59';
    // Next QSO starts fresh: comment field reverts to current network's
    // template, "Use default" checkbox returns to the user's saved pref.
    respotCommentIsDefault = true;
    respotCheckEl.checked = !!respotDefaultPref;
    selectChip('dx');
    identityEl.innerHTML = '';
    qrzBtn.classList.remove('active');
    if (contactBtn) contactBtn.classList.remove('active');
    renderPastQsos([], 0, '');
    timeUserEdited = false;
    // Don't reset freqUserEdited / modeUserEdited — if the user is QSY-ing
    // manually between ragchews the form should track the rig automatically
    // again (the convention is "user-edited" means the user typed in the
    // field directly, which doesn't survive a save).
    freqUserEdited = false;
    modeUserEdited = false;
    startClock(); // resume live time
    lastLookupCall = '';
    if (!opts || !opts.skipFocus) callInput.focus();
  }

  function bandFromKHz(kHz) {
    if (kHz < 1900) return '160m';
    if (kHz < 4000) return '80m';
    if (kHz < 5500) return '60m';
    if (kHz < 7300) return '40m';
    if (kHz < 10200) return '30m';
    if (kHz < 14400) return '20m';
    if (kHz < 18200) return '17m';
    if (kHz < 21500) return '15m';
    if (kHz < 24999) return '12m';
    if (kHz < 29701) return '10m';
    if (kHz < 54000) return '6m';
    if (kHz < 148000) return '2m';
    if (kHz < 450000) return '70cm';
    return '';
  }

  function modeFamily(m) {
    const u = (m || '').toUpperCase();
    if (u === 'USB' || u === 'LSB') return 'SSB';
    return u;
  }

  /** Build the qsoData object that save-qso expects. */
  function buildQsoData() {
    const callsignRaw = callInput.value.trim().toUpperCase();
    if (!callsignRaw) return { error: 'Callsign required' };
    // The exact kHz behind the box unless the operator typed over it (#794).
    const freqKhzNum = parseFloat(LogFreqField.value(freqInput));
    if (!isFinite(freqKhzNum) || freqKhzNum < 100) return { error: 'Frequency required (kHz)' };
    const date = (dateInput.value || '').replace(/-/g, '');
    // Normalize H:MM / HH:M / 9:5 / 0930 forms → HHMM. Pad each side.
    let timeRaw = (timeInput.value || '').trim();
    if (/^\d{1,2}:\d{1,2}$/.test(timeRaw)) {
      const [hh, mm] = timeRaw.split(':');
      timeRaw = hh.padStart(2, '0') + mm.padStart(2, '0');
    } else {
      timeRaw = timeRaw.replace(/:/g, '');
    }
    const time = timeRaw;
    if (date.length !== 8) return { error: 'Date required (YYYY-MM-DD)' };
    if (time.length < 4) return { error: 'Time required (HH:MM)' };
    const mode = modeFamily(modeSelect.value || 'CW');
    const band = bandFromKHz(freqKhzNum);
    const ref = (refInput.value || '').trim().toUpperCase();
    let sig = '';
    let sigInfo = '';
    let potaRef = '';
    let sotaRef = '';
    let wwffRef = '';
    if (selectedType !== 'dx' && ref) {
      sig = selectedType.toUpperCase();
      sigInfo = ref;
      if (selectedType === 'pota') potaRef = ref;
      else if (selectedType === 'sota') sotaRef = ref;
      else if (selectedType === 'wwff') wwffRef = ref;
    }
    // Re-spot: pick up the checkbox + comment when the chip can spot.
    // Mirrors the spot-row Log dialog flag-set so saveQsoRecord on main
    // runs the same postPotaRespot / wwff / llota / dxc paths. POTA/WWFF/
    // LLOTA require a reference; DX cluster spots don't.
    let respotFields = {};
    const wantsRespot =
      !!respotCheckEl.checked &&
      spotEligible(selectedType) &&
      (selectedType === 'dx' ? true : !!ref);
    if (wantsRespot) {
      const tmpl = respotCommentEl.value.trim() || templateFor(selectedType);
      const respotComment = GridMacros.fillRespotQth(tmpl, myGridPref)
        .replace(/\{rst\}/gi, (rstSentInput.value || '59').slice(0, 3))
        .replace(/\{mycallsign\}/gi, myCallsignPref)
        .replace(/\{op_firstname\}/gi, '');
      if (selectedType === 'pota') respotFields = { respot: true, respotComment };
      else if (selectedType === 'wwff') respotFields = { wwffRespot: true, wwffReference: ref, respotComment };
      else if (selectedType === 'llota') respotFields = { llotaRespot: true, llotaReference: ref, respotComment };
      else if (selectedType === 'dx') respotFields = { dxcRespot: true, respotComment };
    }
    // Only what the operator entered: QRZ name/location, the park's location
    // and the running activation's refs are main's (logContact), read when
    // the QSO is SAVED — not a snapshot from when this window opened, which
    // left JS8/SSTV/JTTY contacts with no MY_SIG and could carry the previous
    // call's QRZ data (logging parity audit 2026-10-19).
    const data = {
      // Another operator on this machine, or '' for the active one (lib/log-as.js)
      logAs: logAsChosen(),
      callsign: callsignRaw,
      frequency: String(freqKhzNum),
      mode,
      band,
      qsoDate: date,
      timeOn: time,
      // Empty = the mode decides (59 / 599 / -00) in main.
      rstSent: (rstSentInput.value || '').slice(0, 3),
      rstRcvd: (rstRcvdInput.value || '').slice(0, 3),
      // String, like every other field here — main normalizes too, but a
      // Number leaving this form is what broke WRL forwarding (W9TEF). A
      // non-numeric entry stays undefined so main's auto-fill still runs,
      // rather than shipping the string "NaN" as the QSO's power.
      txPower: Number.isFinite(Number(powerInput.value)) && powerInput.value.trim()
        ? String(Number(powerInput.value))
        : undefined,
      sig,
      sigInfo,
      potaRef,
      sotaRef,
      wwffRef,
      comment: notesInput.value.trim(),
      // Re-spot fields (only when chip is POTA/WWFF/LLOTA and checkbox
      // is checked). saveQsoRecord on main reads these and triggers the
      // appropriate postPotaRespot / postWwffRespot / postLlotaRespot.
      ...respotFields,
    };
    return { data };
  }

  async function doSave() {
    if (logAsChosen() === null) return; // Log for: nobody ticked
    const built = buildQsoData();
    if (built.error) { showToast(built.error, 'error'); return; }
    if (parkOwner.stopSave()) return; // the reference was another station's (#1431)
    // Defensive: WG9I on macOS darwin v1.5.14 saw
    //   "Cannot read properties of undefined: reading 'saveQso'"
    // here — meaning window.api was undefined at click time. The cause
    // (preload didn't expose, sandbox stripped a require, etc.) is hard
    // to diagnose remotely. Surface a clear actionable message and dump
    // diagnostic info to the console so DevTools paints a useful trace
    // instead of the vague TypeError. (2026-05-05.)
    if (!window.api || typeof window.api.saveQso !== 'function') {
      console.error('[log-popout] window.api missing saveQso',
        { hasApi: !!window.api, apiKeys: window.api ? Object.keys(window.api) : null });
      showToast('Save failed: log-popout preload bridge not loaded. Restart POTACAT and try again. If this persists, send the DevTools console output via Help → Bug Report.', 'error');
      return;
    }
    saveBtn.disabled = true;
    try {
      // One contact, as entered (comma lists of callsigns or refs welcome):
      // logContact turns it into its records, as every log form does.
      const calls = built.data.callsign.split(',').map((c) => c.trim()).filter(Boolean);
      const reviewed = reviewId;
      const result = reviewed
        ? await window.api.logReviewSave(reviewed, built.data)
        : await window.api.logContact(built.data);
      if (result && result.success) {
        const call = calls.join(', ');
        showToast(`✓ Saved ${call}${logAsTail()}`);
        // Sticky form on save: clear callsign-specific fields, keep
        // freq/mode/power so consecutive ragchews are quick. Refresh the
        // past-QSOs panel to include the freshly-saved QSO if user retypes
        // the callsign immediately.
        clearForm();
        endReview();
      } else {
        const err = (result && result.error) || 'Save failed';
        showToast(err, 'error');
      }
    } catch (err) {
      showToast(err.message || 'Save failed', 'error');
    } finally {
      saveBtn.disabled = false;
    }
  }

  // ── Wiring ──────────────────────────────────────────────────────────────

  // Window controls
  minBtn.addEventListener('click', () => window.api.minimizeWindow());
  closeBtn.addEventListener('click', () => window.api.closeWindow());

  // Type chips
  chipsEl.forEach((c) => c.addEventListener('click', () => selectChip(c.dataset.type)));

  // Editing the reference by hand invalidates a park name that came in with a
  // spot — drop it rather than caption the wrong park.
  refInput.addEventListener('input', () => {
    if (refNameEl) refNameEl.textContent = '';
  });

  // The reference came with a spot: a different call clears it (#1431).
  const parkNote = document.getElementById('lp-park-note');
  let parkType = ''; // the program the cleared reference was in
  const parkOwner = window.LogParkOwner.attach({
    call: callInput, refs: [refInput],
    note: parkNote, noteText: parkNote.querySelector('span'), keep: parkNote.querySelector('button'),
    baseCall: JtcatParser.baseCall,
    active: () => selectedType === parkType,
    snapshot: () => ({ type: (parkType = selectedType), name: refNameEl ? refNameEl.textContent : '', ticked: respotCheckEl.checked, said: respotCommentEl.value }),
    onCleared: () => { if (refNameEl) refNameEl.textContent = ''; showReviewText(); },
    onRestored: (inputs, was) => {
      if (selectedType !== was.type) { // the chip was changed since: back as it was
        const ref = refInput.value;
        selectChip(was.type);
        refInput.value = ref;
        respotCheckEl.checked = was.ticked;
        respotCommentEl.value = was.said;
      }
      if (refNameEl) refNameEl.textContent = was.name;
      showReviewText();
    },
  });

  // Callsign input
  callInput.addEventListener('input', () => {
    callInput.value = callInput.value.toUpperCase();
    scheduleLookup();
  });

  // QRZ button — opens qrz.com/db/<call> in default browser
  qrzBtn.addEventListener('click', () => {
    const call = callInput.value.trim().toUpperCase();
    if (!call) return;
    // The station's own call: M/NT6B -> NT6B, not M (JtcatParser.baseCall).
    window.api.openExternal(`https://www.qrz.com/db/${encodeURIComponent(JtcatParser.baseCall(call))}`);
  });

  // Past QSOs "View all" → opens QSO Logbook pop-out filtered by callsign
  pastViewAllEl.addEventListener('click', (e) => {
    e.preventDefault();
    const call = callInput.value.trim().toUpperCase();
    if (call) window.api.searchInLogbook(call);
  });

  // Past QSOs collapsible (W9TEF 2026-05-02). State is per-window in
  // localStorage so the user's preference persists across close/reopen but
  // doesn't fight any other UI surface.
  const PAST_COLLAPSED_KEY = 'potacat-log-popout-past-collapsed';
  function applyPastCollapsed(collapsed) {
    pastEl.classList.toggle('collapsed', !!collapsed);
    pastCaretEl.innerHTML = collapsed ? '&#9656;' : '&#9662;'; // ▸ / ▾
  }
  try {
    applyPastCollapsed(localStorage.getItem(PAST_COLLAPSED_KEY) === '1');
  } catch { applyPastCollapsed(false); }
  function togglePastCollapsed() {
    const next = !pastEl.classList.contains('collapsed');
    applyPastCollapsed(next);
    try { localStorage.setItem(PAST_COLLAPSED_KEY, next ? '1' : '0'); } catch {}
  }
  pastTitleEl.addEventListener('click', togglePastCollapsed);
  pastTitleEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePastCollapsed(); }
  });

  // Field-edit detection — once the user touches a field, stop auto-filling
  // it from CAT updates / live clock.
  timeInput.addEventListener('input', () => { timeUserEdited = true; });
  dateInput.addEventListener('input', () => { timeUserEdited = true; });
  freqInput.addEventListener('input', () => { freqUserEdited = true; });
  modeSelect.addEventListener('change', () => { modeUserEdited = true; });

  // Typing here cancels a pending close after a review (main logReviewCloseSoon).
  let _typingSentAt = 0;
  document.addEventListener('keydown', () => {
    if (!window.api.noteTyping || Date.now() - _typingSentAt < 500) return;
    _typingSentAt = Date.now();
    window.api.noteTyping();
  }, true);

  // Save / clear
  saveBtn.addEventListener('click', doSave);
  clearBtn.addEventListener('click', () => {
    if (reviewId) { const id = reviewId; clearForm(); endReview(); window.api.logReviewCancel(id); return; }
    clearForm();
    endReview();
  });

  // Enter key on callsign field shifts focus to RST Rcvd (typical operating flow);
  // Enter on RST Rcvd saves.
  callInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); rstRcvdInput.focus(); rstRcvdInput.select(); }
  });
  rstRcvdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doSave(); }
  });

  // ── CAT live updates ────────────────────────────────────────────────────

  if (window.api.onCatFrequency) {
    window.api.onCatFrequency((hz) => {
      if (!hz || hz < 100000) return;
      if (freqUserEdited) return; // user is typing — don't fight them
      LogFreqField.fill(freqInput, hz / 1000); // shows 100 Hz, logs the hertz (#794)
    });
  }
  if (window.api.onCatMode) {
    window.api.onCatMode((mode) => {
      if (!mode) return;
      if (modeUserEdited) return;
      const m = modeFamily(mode);
      if ([...modeSelect.options].some((o) => o.value === m)) modeSelect.value = m;
    });
  }

  // ── Prefill on open ─────────────────────────────────────────────────────

  // Modes whose RST is three digits. Mirrors CW_DIGI_MODES_SET in app.js so a
  // spot routed here gets the same 599 the in-window overlay would have given.
  const CW_DIGI_MODES = new Set(['CW', 'FT8', 'FT4', 'FT2', 'RTTY', 'DIGI', 'JS8', 'PSK31', 'PSK', 'JTTY']);
  // SSTV reports RSV (595: readability, strength, picture) or the P scale
  // (P5); lib/sstv-help.js. Voice keeps 59, keyed and digital modes 599.
  function defaultRstFor(mode) {
    if (mode === 'SSTV') return '595';
    return CW_DIGI_MODES.has(mode) ? '599' : '59';
  }

  /** Spot-driven prefill (`force`): the operator clicked Log on a specific
   *  spot, so this window becomes that QSO outright rather than merging into
   *  whatever was half-typed — the same reset the in-window overlay does. Only
   *  this path may overwrite fields; the plain Ctrl+L prefill below still
   *  defers to anything already entered. */
  function applySpotPrefill(p) {
    clearForm({ skipFocus: true });
    callInput.value = String(p.callsign || '').toUpperCase();
    reportCall();
    // Not rounded: 40 m FT4 is 7047.5.
    if (p.freqKhz) LogFreqField.fill(freqInput, p.freqKhz);
    if (p.mode) {
      const m = modeFamily(p.mode);
      if ([...modeSelect.options].some((o) => o.value === m)) modeSelect.value = m;
    }
    // What this prefill says the QSO WAS stays put: clearForm() above resets
    // the "edited" flags, so the next CAT update used to overwrite them with
    // the rig's state. An SSTV log flipped to SSB (the radio is on USB) and
    // the frequency the picture was heard on became wherever the dial was.
    if (p.freqKhz) freqUserEdited = true;
    if (p.mode) modeUserEdited = true;
    if (p.power) powerInput.value = String(p.power);
    if (p.notes) notesInput.value = String(p.notes);
    // selectChip reveals the reference row and re-seeds the re-spot checkbox
    // and comment template for this program — do it before filling the ref.
    selectChip(p.type || 'dx');
    if (p.type && p.type !== 'dx') refInput.value = String(p.reference || '').toUpperCase();
    if (refNameEl) refNameEl.textContent = p.parkName || '';
    parkOwner.own(p.callsign);
    // JS8 (and future digi prefills) carry real signal reports — an SNR each
    // way, extracted from the conversation itself. Honor them; the 599/59
    // default is only for prefills that carry none.
    const rst = defaultRstFor(modeSelect.value);
    // Under review a blank stays blank: main defaults it by mode, as it does
    // for the automatic log.
    rstSentInput.value = p.review ? (p.rstSent || '') : (p.rstSent || rst);
    rstRcvdInput.value = p.review ? (p.rstRcvd || '') : (p.rstRcvd || rst);
    // The EXCHANGE time, when the prefill knows it (JS8: the trailing
    // session's real times — logging happens after a ragchew, and the tap
    // time can be off by an hour or, on an old thread, days). The now
    // defaults set at open stand only when no time is carried.
    if (p.qsoDate && /^\d{8}$/.test(p.qsoDate)) {
      dateInput.value = p.qsoDate.slice(0, 4) + '-' + p.qsoDate.slice(4, 6) + '-' + p.qsoDate.slice(6, 8);
    }
    if (p.timeOn && /^\d{6}$/.test(p.timeOn)) {
      timeInput.value = p.timeOn.slice(0, 2) + ':' + p.timeOn.slice(2, 4);
      // Pinned, or the live clock (startClock, every second) writes "now" over
      // it: the JS8 exchange time and an SSTV picture's arrival were both lost
      // a second after the window opened.
      timeUserEdited = true;
    }
    if (callInput.value) scheduleLookup();
    // A prefill that already knows what we sent (an SSTV reply) leaves only
    // their report on us to type.
    const next = p.rstSent && !p.rstRcvd ? rstRcvdInput : rstSentInput;
    next.focus();
    next.select();
  }

  // A JTCAT contact to review before it is written (lib/log-review.js). It
  // waits behind anything already in the form; main holds the record, so this
  // window only ever carries the one id.
  let reviewId = 0;
  let reviewHeld = null;
  const reviewBar = document.getElementById('lp-review');
  // The note names parks read from the activator's spot comment. It goes with
  // the reference list as it was offered: once the operator edits the box, the
  // note no longer describes what is in it and is dropped (and comes back if
  // the box is put back).
  let reviewShown = null;
  const refText = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();
  function reviewText(p) {
    const noteHolds = p.nferNote && refText(refInput.value) === refText(p.reference);
    return 'Review before saving' + (p.waiting ? ' · ' + p.waiting + ' more waiting' : '')
      + (noteHolds ? ' · ' + p.nferNote : '');
  }
  refInput.addEventListener('input', () => {
    if (reviewId && reviewShown && reviewShown.nferNote) reviewBar.textContent = reviewText(reviewShown);
  });
  /** The reference was cleared or put back by itself (#1431). */
  function showReviewText() {
    if (reviewId && reviewShown) reviewBar.textContent = reviewText(reviewShown);
  }
  function showReview(p) {
    reviewHeld = null;
    reviewId = p.review;
    applySpotPrefill(p);
    // Off, unless JTCAT's "Re-spot the activator" option is on (#351): then
    // ticked, and this box alone decides whether the spot goes out.
    respotCheckEl.checked = !!p.respotOn;
    clearBtn.textContent = "Don't log";
    reviewShown = p;
    reviewBar.textContent = reviewText(p);
    reviewBar.hidden = false;
    window.api.logReviewShown(p.review);
  }
  function endReview() {
    reviewId = 0;
    clearBtn.textContent = 'Clear';
    reviewBar.hidden = true;
    if (reviewHeld && !callInput.value.trim()) showReview(reviewHeld);
  }
  function offerReview(p) {
    if (p.review === reviewId) { reviewBar.textContent = reviewText(p); return; }
    if (reviewId || callInput.value.trim()) {
      reviewHeld = p;
      if (!reviewId) {
        reviewBar.textContent = p.callsign + ' from JTCAT is waiting';
        reviewBar.hidden = false;
      }
      return;
    }
    showReview(p);
  }

  if (window.api.onPrefill) {
    window.api.onPrefill((p) => {
      if (!p) return;
      if (p.review) { offerReview(p); return; }
      if (reviewId) { showToast('Finish the JTCAT contact first', 'error'); return; }
      if (p.force) { applySpotPrefill(p); return; }
      if (p.freqKhz && !freqUserEdited) LogFreqField.fill(freqInput, p.freqKhz);
      if (p.mode && !modeUserEdited) {
        const m = modeFamily(p.mode);
        if ([...modeSelect.options].some((o) => o.value === m)) modeSelect.value = m;
      }
      if (p.power && !powerInput.value) powerInput.value = String(p.power);
      // Pre-fill from a currently-tuned spot: jump callsign in, then skip
      // straight to RST Sent so the operator can type the signal report
      // without an extra click. (W9TEF: "the call should pre-fill, and it
      // should be on RST Sent so I can quickly type in the RST".)
      if (p.callsign && !callInput.value) {
        // A tuned POTA/SOTA/WWFF spot's program and reference (Ctrl+L), like the Log button's.
        if (p.type && p.type !== 'dx') {
          selectChip(p.type);
          refInput.value = String(p.reference || '').toUpperCase();
          if (refNameEl && p.parkName) refNameEl.textContent = p.parkName;
        }
        callInput.value = String(p.callsign).toUpperCase();
        parkOwner.own(p.callsign);
        reportCall();
        // Trigger the callsign lookup so QTH/past QSOs populate.
        scheduleLookup();
        rstSentInput.focus();
        rstSentInput.select();
      }
    });
  }

  // ── Init ────────────────────────────────────────────────────────────────

  (async () => {
    try {
      const settings = await window.api.getSettings();
      // The operator's own Default TX Power, never the old untouched 100;
      // none = the box stays empty and the contact carries no power (#523).
      // "Always log this power" (an amplifier, #837) comes first.
      const dp = window.LogTxPower ? (window.LogTxPower.fixedLogPower(settings) || window.LogTxPower.operatorDefaultPower(settings)) : 0;
      if (dp && powerInput.value === '') powerInput.value = String(dp);
      // Re-spot prefs hydrated from the same settings keys the spot-row
      // Log dialog and Bottom Banner Logger use, so all three desktop
      // logging paths agree on default state and comment template.
      if (settings) {
        respotDefaultPref = settings.respotDefault !== false; // default true
        if (settings.respotTemplate)      potaTemplatePref  = settings.respotTemplate;
        if (settings.wwffRespotTemplate)  wwffTemplatePref  = settings.wwffRespotTemplate;
        if (settings.llotaRespotTemplate) llotaTemplatePref = settings.llotaRespotTemplate;
        if (settings.dxRespotTemplate)    dxTemplatePref    = settings.dxRespotTemplate;
        myCallsignPref = (settings.myCallsign || '').toUpperCase();
        myGridPref = (settings.grid || '').toUpperCase();
      }
      // Apply hydrated defaults to the (currently DX-by-default) chip.
      // selectChip() runs before this resolves, so push the values now.
      respotCheckEl.checked = respotDefaultPref;
      respotCommentEl.value = templateFor(selectedType);
      respotCommentIsDefault = true;
    } catch {}
  })();

  // Persist the *checkbox state* across popouts. The per-QSO comment text
  // is one-shot — never saved as the template. (Chris NR9Q: earlier builds
  // overwrote settings.respotTemplate whenever a user typed a situational
  // note like "Rare park!" into the comment, wiping their saved default.)
  // The saved template only changes from Settings → Spots.
  //
  // "Use default" behavior: checkbox checked → comment shows the current
  // network's templated text. As soon as the user types, the box auto-
  // unchecks and their custom text is preserved. Re-checking restores the
  // template (overwriting the custom text).
  respotCheckEl.addEventListener('change', () => {
    respotDefaultPref = !!respotCheckEl.checked;
    if (respotCheckEl.checked) {
      respotCommentEl.value = templateFor(selectedType);
      respotCommentIsDefault = true;
    } else {
      respotCommentIsDefault = false;
    }
    try { window.api.saveSettings({ respotDefault: respotDefaultPref }); } catch {}
  });
  respotCommentEl.addEventListener('input', () => {
    if (respotCommentEl.value !== templateFor(selectedType)) {
      respotCommentIsDefault = false;
      if (respotCheckEl.checked) respotCheckEl.checked = false;
    }
  });

  // Cluster status drives the DX-chip "Spot this DX on the cluster" toggle.
  // Listener only re-evaluates the DX path so a pota/wwff/llota user's
  // checkbox state isn't reset when a cluster node reconnects mid-form.
  if (window.api.onClusterStatus) {
    window.api.onClusterStatus((s) => {
      const anyConnected = !!(s && Array.isArray(s.nodes) && s.nodes.some((n) => n && n.connected))
        || !!(s && s.connected === true);
      if (anyConnected === clusterConnected) return;
      clusterConnected = anyConnected;
      if (selectedType === 'dx') {
        // Show or hide the section without resetting unrelated state. If
        // the cluster just connected, populate the default template + use
        // the persisted default-checked preference. If it just dropped,
        // hide the section but keep the user's typed comment cached in
        // case they reconnect within the same QSO.
        const eligible = spotEligible('dx');
        respotSectionEl.classList.toggle('hidden', !eligible);
        if (eligible) {
          if (respotTextEl) respotTextEl.textContent = 'Spot this DX on the cluster';
          if (respotCommentIsDefault) respotCommentEl.value = templateFor('dx');
        }
      }
    });
  }

  selectChip('dx');
  startClock();
  callInput.focus();

  // ── Theme (light / dark) ────────────────────────────────────────────────
  function applyTheme(theme) {
    _applyPopoutTheme(theme);
  }
  if (window.api.onTheme) window.api.onTheme(applyTheme);
  // Hydrate from settings on first open in case the IPC race lets the
  // window paint dark before the did-finish-load broadcast lands.
  (async () => {
    try {
      const s = await window.api.getSettings();
      if (s && s.themeNow) applyTheme(s.themeNow);
    } catch {}
  })();

  // ── Zoom (Ctrl+= / Ctrl+- / Ctrl+0) ─────────────────────────────────────
  // Persisted per-window in localStorage so a user's preferred zoom survives
  // close/reopen. Keys are independent of the main window's zoom.
  const ZOOM_KEY = 'potacat-log-popout-zoom';
  const ZOOM_MIN = 0.7, ZOOM_MAX = 2.0, ZOOM_STEP = 0.1;
  function setZoom(z) {
    const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
    window.api.setZoom(clamped);
    try { localStorage.setItem(ZOOM_KEY, clamped.toFixed(2)); } catch {}
  }
  // Restore saved zoom on init.
  try {
    const saved = parseFloat(localStorage.getItem(ZOOM_KEY) || '1');
    if (isFinite(saved) && saved >= ZOOM_MIN && saved <= ZOOM_MAX) setZoom(saved);
  } catch {}
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      setZoom((window.api.getZoom() || 1) + ZOOM_STEP);
    } else if (e.key === '-') {
      e.preventDefault();
      setZoom((window.api.getZoom() || 1) - ZOOM_STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      setZoom(1);
    }
  });
  // Also support Ctrl+wheel zoom (matches every browser convention).
  document.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const dir = e.deltaY < 0 ? 1 : -1;
    setZoom((window.api.getZoom() || 1) + dir * ZOOM_STEP);
  }, { passive: false });
})();
