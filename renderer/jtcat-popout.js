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
// JTCAT Pop-out Window — decode log, map, and controls
(function() {
  'use strict';

  // --- Window controls ---
  // macOS uses native traffic light buttons (hiddenInset) — hide custom controls
  if (window.api.platform === 'darwin') {
    document.querySelector('.titlebar-controls').style.display = 'none';
  }
  document.getElementById('tb-min').addEventListener('click', () => window.api.minimize());
  document.getElementById('tb-max').addEventListener('click', () => window.api.maximize());
  document.getElementById('tb-close').addEventListener('click', () => window.api.close());

  // --- Theme ---
  window.api.onPopoutTheme(function(theme) {
    _applyPopoutTheme(theme);
  });

  // --- State ---
  var decodeLog = [];
  // MSK144 (#685): pings by period (lib/msk144-pings.js) and main's
  // jtcat-msk144-state. trSec / region are the EFFECTIVE values; the
  // *Setting fields are what the operator picked ('auto' or a value).
  var mskPings = window.Msk144Pings ? Msk144Pings.create() : null;
  var mskSt = { trSec: 15, trSetting: 'auto', region: '', regionSetting: 'auto', sh: false, shOffered: false,
    txUntil73: false, depth: 3, ntol: 200, decoder: '', band: '' };
  function isMskMode() { return !!modeSelect && modeSelect.value === 'MSK144'; }
  var cqFilter = false;
  // The Wanted view filter cycles: '' off, 'wanted' (any new DXCC, grid,
  // call or state, as before), 'dxcc' (new DXCC only), 'grid' (new grid only)
  // — level_death: show only new grids or new DX entities.
  var wantedFilter = '';
  var WANTED_CYCLE = ['', 'wanted', 'dxcc', 'grid'];
  var WANTED_LABELS = { '': 'Wanted', wanted: 'Wanted', dxcc: 'New DXCC', grid: 'New grid' };
  function wantedMatches(c) {
    // A Stations view row (#557 part 2): the station's needed marks, not one decode.
    if (c.stationMarks) return JtcatStations.wantedMatch(c.stationMarks, wantedFilter);
    if (wantedFilter === 'dxcc') return !!c.d.newDxcc;
    if (wantedFilter === 'grid') return !!c.d.newGrid;
    return !!c.isWanted;
  }
  function reflectWantedBtn() {
    if (!wantedFilterBtn) return;
    wantedFilterBtn.classList.toggle('active', !!wantedFilter);
    wantedFilterBtn.textContent = WANTED_LABELS[wantedFilter] || 'Wanted';
    wantedFilterBtn.title = wantedFilter === 'dxcc' ? 'Showing only new DXCC entities. Click for new grids.'
      : wantedFilter === 'grid' ? 'Showing only new grids. Click to show everything.'
      : wantedFilter ? 'Showing needed DXCC, grids, calls and states. Click for new DXCC only.'
      : 'Show only needed DXCC/grid/call. Click again for new DXCC only, then new grids only.';
  }
  var chaseFilter = false;
  var chaseTarget = '';   // current chase tag ('' = none); shared with phone
  var sortBySignal = false;
  var searchFilter = '';
  var searchTokens = []; // the filter split on commas/spaces: a line shows if it contains ANY (LZ3AW 2026-10-16)
  var txEnabled = false;
  var transmitting = false;
  var jpTxFreqHz = 1500;
  var jpRxFreqHz = 1500;
  // Each keyboard mode's own audio frequency while another mode is showing.
  // jpTxFreqHz is ONE variable for every mode, so without this a switch into
  // JTTY pushed FT8's offset (or 1500) into the JTTY engine and the next Send
  // saved it as jttyAudioFreq.
  var kbFreqHz = { PSK31: 0, JTTY: 0 };
  var kbLastMode = '';
  var myCallsign = '';
  var myGrid = '';
  var stations = {};   // callsign -> {marker, grid, lat, lon, lastSeen}
  var qsoArcs = {};    // "A↔B" -> {arc, from, to, lastSeen}
  var ARC_SEGMENTS = 32;
  var qrzCache = {};   // callsign -> {name, fetched}
  // Map of UPPERCASE callsign -> {isNewPark, reference} for calls currently
  // visible in POTACAT's main filtered spot list. Pushed from main renderer
  // on each render(); drives the .jp-spotted / .jp-new-park row classes.
  var spottedCalls = new Map();

  // True when the active rig is a FlexRadio. Gates the "RX audio silent —
  // check DAX routing" waterfall overlay: an all-zero passband is a
  // Flex-specific fault (the slice isn't routed to POTACAT's DAX RX channel),
  // not a meaningful signal on any other rig, so the hint is Flex-only.
  var popoutIsFlex = false;
  // Driving a remote shack (main get-settings remoteShack): the FT8 engine,
  // its audio and its transmitter are the SHACK's. This window captures
  // nothing, sends no audio, and draws the shack's spectrum (spec B2).
  var remoteShackMode = false;
  var remoteWfBins = null;      // the latest jtcat-spectrum bins from the shack (0..3000 Hz, 0..255)
  var remoteWfNewFrame = false; // one waterfall line per frame that arrives

  // ULTRACAT (tier-2 easter egg) — reveal/hide the Full Auto CQ controls.
  function applyUltracat(on) {
    document.body.classList.toggle('ultracat', !!on);
    var els = document.querySelectorAll('.ultracat-gated');
    for (var i = 0; i < els.length; i++) els[i].classList.toggle('hidden', !on);
  }
  window.api.onJtcatUltracat(applyUltracat);
  // A Guest Pass moved the on-air call (or gave it back): replies, macros
  // and "to me" use it from the next message.
  var onAirCallPushed = '';
  if (window.api.onJtcatOnAirCall) window.api.onJtcatOnAirCall(function(call) {
    if (!call) return;
    onAirCallPushed = String(call).toUpperCase();
    myCallsign = onAirCallPushed;
    jttyMyCall = myCallsign;
  });

  // Load settings
  window.api.getSettings().then(function(s) {
    myCallsign = onAirCallPushed || (s.myCallsign || '').toUpperCase();
    // A remote desktop hears at the shack: its grid, not this computer's (#774).
    myGrid = ((s.remoteShack && s.shackGrid) || s.grid || '').toUpperCase().substring(0, 4);
    updateCqPreview();
    applyUltracat(!!s.ultracat);
    chaseTarget = s.jtcatChaseTarget || '';
    reflectChaseTarget(chaseTarget);
    if (maxAttemptsInput && typeof s.jtcatMaxQsoAttempts === 'number') {
      maxAttemptsInput.value = s.jtcatMaxQsoAttempts;
    }
    if (callingTimeInput && window.JtcatCallingTime) {
      callingTimeInput.value = window.JtcatCallingTime.clampMinutes(s.jtcatCallingTimeMin);
    }
    if (sessionLimitOn && sessionLimitMin && window.JtcatSessionLimit) {
      sessionLimitOn.checked = window.JtcatSessionLimit.isOn(s);
      sessionLimitMin.value = window.JtcatSessionLimit.clampMinutes(s.jtcatSessionLimitMin);
    }
    logPrompt = s.jtcatLogPrompt === true;
    if (logPromptToggle) logPromptToggle.classList.toggle('active', logPrompt);
    autoRespot = s.jtcatAutoRespot === true;
    if (autoRespotToggle) autoRespotToggle.classList.toggle('active', autoRespot);
    fakeIt = s.jtcatFakeIt === true;
    if (fakeItToggle) fakeItToggle.classList.toggle('active', fakeIt);
    if (relogMinInput) {
      var rm = parseInt(s.jtcatRelogCooldownMin, 10);
      relogMinInput.value = (isFinite(rm) && rm >= 0) ? Math.min(rm, 120) : 15;
    }
    if (reworkDaysInput && typeof s.jtcatReworkDays === 'number') {
      reworkDaysInput.value = s.jtcatReworkDays;
    }
    if (huntMinDbInput) {
      var f = window.JtcatSnrFloor ? window.JtcatSnrFloor.parseDefault(s.jtcatHuntMinDb) : null;
      huntMinDbInput.value = f == null ? '' : String(f);
    }
    if (huntMinDbBandInput) huntMinDbBandInput.value = s.jtcatHuntMinDbByBand || '';
    huntFiltersApplySettings(s);
    if (runPauseInput && typeof s.jtcatRunPauseAfter === 'number') {
      runPauseInput.value = s.jtcatRunPauseAfter;
    }
    modeHopOn = !!s.jtcatModeHop;
    reflectModeHop();
    if (Array.isArray(s.jtcatModeHopModes) && s.jtcatModeHopModes.length) {
      modeHopModes = MODE_HOP_ALL.filter(function(m) { return s.jtcatModeHopModes.indexOf(m) !== -1; });
    }
    renderModeHopChips();
    if (modeHopIdleInput && typeof s.jtcatModeHopIdleMin === 'number') {
      modeHopIdleInput.value = s.jtcatModeHopIdleMin;
    }
    if (typeof s.jtcatWaterfallSpeed === 'number') setWfSpeed(s.jtcatWaterfallSpeed, false);
    if (typeof s.jtcatWaterfallFloor === 'number') setWfFloor(s.jtcatWaterfallFloor, false);
    wfSetShown(s.jtcatShowWaterfall !== false, false); // #391, default on
    if (s.jtcatStationsExpiryMin != null && typeof applyStationsExpiry === 'function') applyStationsExpiry(s.jtcatStationsExpiryMin, false);
    if (typeof s.jtcatShowBandScope === 'boolean') bsSetOn(s.jtcatShowBandScope, false);
    else updateWfSpeedHelp();
    fdMode = !!s.jtcatFdMode;
    if (fdExchInput) fdExchInput.value = s.jtcatFdExch || '';
    reflectFd();
    setJpLayoutChoice(s.jtcatLayout, false); // #857: Automatic unless the operator chose Full or Compact
    setJpChimeChoices(s.jtcatChimeCall, s.jtcatChimeStop); // Options > Sounds, both off unless chosen
    skipTx1 = !!s.jtcatSkipTx1;
    reflectSkipTx1();
    huntCqFallback = !!s.jtcatHuntCqFallback;
    reflectHuntCqFallback();
    huntSpotted = s.jtcatHuntSpotted !== false; // default on
    reflectHuntSpotted();
    nferParks = s.jtcatNferParks !== false; // default on (Casey 2026-11-12)
    if (nferParksToggle) nferParksToggle.classList.toggle('active', nferParks);
    answerCallers = s.jtcatAnswerCallers !== false; // default on
    reflectAnswerCallers();
    resendRr73 = s.jtcatResendRr73 === true; // default off: an automatic transmission (#1243)
    reflectResendRr73();
    holdTxFreq = !!s.jtcatHoldTxFreq;
    reflectHoldTx();
    // Seed the TX display with the pinned offset so a popout reopen shows
    // the held frequency instead of the 1500 default (the engine restores
    // the same value on rebuild via settings.jtcatTxFreqHz).
    if (holdTxFreq && typeof s.jtcatTxFreqHz === 'number' && s.jtcatTxFreqHz >= 100 && s.jtcatTxFreqHz <= 3000) {
      jpTxFreqHz = s.jtcatTxFreqHz;
      txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    }
    houndMode = !!s.jtcatHoundMode;
    reflectHound();
    // Watchlist-group stroke (ft8-watchlist-stroke-parity): build the same
    // lookup the Spots list uses and expose the group colors to CSS.
    // Evaluated at popout open — group edits mid-session apply on reopen.
    if (window.WatchlistGroups) {
      wlGroupLookup = window.WatchlistGroups.buildGroupLookup(s.watchlistGroups);
      var wlGroupsArr = Array.isArray(s.watchlistGroups) ? s.watchlistGroups : [];
      for (var wi = 0; wi < 3; wi++) {
        if (wlGroupsArr[wi] && wlGroupsArr[wi].color) {
          document.documentElement.style.setProperty('--jp-wl-color-' + wi, wlGroupsArr[wi].color);
        }
      }
    }
    // Rig-scoped UI: multi-slice is a FlexRadio concept (slices A-D + DAX RX
    // channels) — hide the Multi button when the active rig isn't a Flex.
    // Evaluated at popout open; a rig switch mid-session re-opens JTCAT anyway.
    if (window.RigFamily) {
      var activeRigForMulti = (s.rigs || []).find(function(r) { return r && r.id === s.activeRigId; });
      popoutIsFlex = !s.remoteShack && window.RigFamily.isFlex(activeRigForMulti);
      if (!popoutIsFlex) {
        var multiBtnEl = document.getElementById('jp-multi-btn');
        if (multiBtnEl) multiBtnEl.classList.add('hidden');
        var multiPanelEl = document.getElementById('jp-multi-panel');
        if (multiPanelEl) multiPanelEl.classList.add('hidden');
      }
    }
    updateMapHome();
    // Center map on home QTH if grid is available
    if (myGrid && map) {
      var pos = gridToLatLon(myGrid);
      if (pos) map.setView([pos.lat, pos.lon], 4);
    }
    // Register own station so QSO arcs can be drawn to/from us
    if (myCallsign && myGrid) registerStation(myCallsign, myGrid);
  });

  var qsoState = null; // current QSO state from main renderer
  var wlGroupLookup = null;
  if (window.api.onWatchlistGroupsUpdated) {
    // Live edits from main Settings apply immediately — the old contract
    // ("evaluated at popout open") made color/list changes look broken.
    window.api.onWatchlistGroupsUpdated(function (groups) {
      try {
        wlGroupLookup = window.WatchlistGroups.buildGroupLookup(groups || []);
        for (var gi = 0; gi < 3; gi++) {
          var col = groups && groups[gi] && groups[gi].color;
          if (col) document.documentElement.style.setProperty('--jp-wl-color-' + gi, col);
        }
        // Repaint history: replaying the decode log through the row builder
        // re-evaluates every visible row against the new lists/colors, so
        // past decodes decorate too (not just future ones).
        if (typeof rebuildBandActivity === 'function') rebuildBandActivity();
      } catch (e) { /* keep the old lookup on any malformed push */ }
    });
  } // watchlist-group Map (lib/watchlist-groups.js), built at settings load

  // --- DOM refs ---
  var bandActivity = document.getElementById('jp-band-activity');
  var myActivity = document.getElementById('jp-my-activity');
  var modeSelect = document.getElementById('jp-mode');
  var cycleEl = document.getElementById('jp-cycle');
  var countdownEl = document.getElementById('jp-countdown');
  var syncEl = document.getElementById('jp-sync');
  var utcClockEl = document.getElementById('jp-utc-clock');

  // UTC clock — updates every second
  function updateUtcClock() {
    var now = new Date();
    var d = now.toISOString().slice(0, 10);
    var t = now.toISOString().slice(11, 19);
    utcClockEl.textContent = d + ' ' + t + 'Z';
  }
  updateUtcClock();
  setInterval(updateUtcClock, 1000);

  // TODAY (#1421): the main window's counter and panel. Main counts and says
  // whether it shows (Settings > Display > QSOs today, one switch for both).
  var todayBtn = document.getElementById('jp-today');
  var todayWidget = QsosTodayWidget.create({
    button: todayBtn,
    number: document.getElementById('jp-today-n'),
    panel: document.getElementById('jp-today-panel'),
    summary: function() { return window.api.qsosTodaySummary(); },
    openDates: function(from, to) { window.api.qsoPopoutOpenDates(from, to); },
  });
  // A full toolbar drops TODAY first, before anything else on it is squeezed:
  // measured with nothing allowed to shrink.
  var toolbarEl = document.querySelector('.jtcat-toolbar');
  function fitToday() {
    todayBtn.classList.remove('jp-no-room');
    if (todayBtn.classList.contains('hidden')) return;
    toolbarEl.classList.add('jp-measure');
    var full = toolbarEl.scrollWidth > toolbarEl.clientWidth;
    toolbarEl.classList.remove('jp-measure');
    if (full) { todayBtn.classList.add('jp-no-room'); todayWidget.close(); }
  }
  window.api.onQsosToday(function(d) {
    if (d && d.show) todayWidget.show(d.count, d.day); else todayWidget.hide();
    fitToday();
  });
  var fitQueued = false;
  var toolbarSizes = new ResizeObserver(function() {
    if (fitQueued) return;
    fitQueued = true;
    requestAnimationFrame(function() { fitQueued = false; fitToday(); });
  });
  toolbarSizes.observe(toolbarEl);
  Array.prototype.forEach.call(toolbarEl.children, function(c) { toolbarSizes.observe(c); });
  var cqFilterBtn = document.getElementById('jp-cq-filter');
  var wantedFilterBtn = document.getElementById('jp-wanted-filter');
  var eventFilterBtn = document.getElementById('jp-event-filter');
  var eventFilter = false;
  var chaseFilterBtn = document.getElementById('jp-chase-filter');
  var chaseSelect = document.getElementById('jp-chase-target');
  var chaseCustom = document.getElementById('jp-chase-custom');
  var cqBtn = document.getElementById('jp-cq');
  var fullAutoCqBtn = document.getElementById('jp-full-auto-cq');
  var maxAttemptsInput = document.getElementById('jp-max-attempts');
  var callingTimeInput = document.getElementById('jp-calling-time');  // #161 TX watchdog minutes
  var sessionLimitOn = document.getElementById('jp-session-limit-on');   // "Stop Run and Hunt after N minutes"
  var sessionLimitMin = document.getElementById('jp-session-limit-min');
  var openWatchlistBtn = document.getElementById('jp-open-watchlist');
  if (openWatchlistBtn) openWatchlistBtn.addEventListener('click', function () {
    if (window.api.openWatchlistSettings) window.api.openWatchlistSettings();
  });
  var reworkDaysInput = document.getElementById('jp-rework-days');
  var huntMinDbInput = document.getElementById('jp-hunt-min-db');
  var huntMinDbBandInput = document.getElementById('jp-hunt-min-db-band');
  var relogMinInput = document.getElementById('jp-relog-min');
  var runPauseInput = document.getElementById('jp-run-pause-after');
  var wfSpeedInput = document.getElementById('jp-wf-speed');
  var wfFloorInput = document.getElementById('jp-wf-floor');
  // Waterfall colours (lib/waterfall-palettes.js): one machine setting for
  // every waterfall. 'auto' = this window's usual maps (null table).
  var wfPalId = 'auto', wfPalOpts = {}, wfPalLut = null, wfPalTrace = null;
  var wfPalSelect = document.getElementById('jp-wf-palette');
  if (window.WaterfallPalettes) {
    WaterfallPalettes.fillSelect(wfPalSelect, 'auto');
    if (wfPalSelect) wfPalSelect.addEventListener('change', function() { window.api.setWaterfallPalette(wfPalSelect.value); });
    WaterfallPalettes.follow(window.api, function(id, o) {
      wfPalId = id; wfPalOpts = o;
      wfPalLut = WaterfallPalettes.lutRgb(id, o);
      wfPalTrace = WaterfallPalettes.trace(id, o);
      if (wfPalSelect) wfPalSelect.value = id;
      if (typeof bsWf !== 'undefined' && bsWf && bsWf.supported) bsWf.setPalette(id, o);
    });
  }
  // Receive audio: the radio or the WebSDR (#243). Main saves it, retunes the
  // WebSDR to JTCAT's dial and sends restart-popout-audio. While the WebSDR is
  // the source a lit chip in the bar says so and switches back (JTCAT will
  // not transmit then; the off switch of a mode that changes TX stays in view).
  var rxSourceSelect = document.getElementById('jp-rx-source');
  var rxSdrChip = document.getElementById('jp-rx-sdr-chip');
  function jpShowRxSource(v) {
    var sdr = v === 'websdr';
    if (rxSourceSelect) rxSourceSelect.value = sdr ? 'websdr' : 'radio';
    if (rxSdrChip) rxSdrChip.hidden = !sdr;
  }
  window.api.getSettings().then(function(s) { jpShowRxSource(s && s.jtcatRxSource); }).catch(function() {});
  if (rxSourceSelect) rxSourceSelect.addEventListener('change', function() { window.api.jtcatSetRxSource(rxSourceSelect.value); });
  if (rxSdrChip) rxSdrChip.addEventListener('click', function() { window.api.jtcatSetRxSource('radio'); });
  if (window.api.onJtcatRxSource) window.api.onJtcatRxSource(jpShowRxSource);
  var wfFloorVal = document.getElementById('jp-wf-floor-val');
  var wfFloor = 0;   // display noise floor, 0..200 (ScopeAxis.applyFloor — shared with the Band Scope)
  var wfSpeedHelp = document.getElementById('jp-wf-speed-help');
  var fdToggle = document.getElementById('jp-fd-toggle');
  var fdExchInput = document.getElementById('jp-fd-exch');
  // Active-mode chips (bottom-bar rework 2026-07-16): the FD/Hound switches
  // live in the ⚙ popover; while a mode is ON a lit chip appears in the bar
  // as the always-reachable off-switch (house rule: never hide the off
  // switch of an enabled feature).
  var fdChip = document.getElementById('jp-fd-chip');
  var houndChip = document.getElementById('jp-hound-chip');
  var fdMode = false;
  var fdSeason = false; // ARRL FD window (from jtcat-fd-window IPC) — gates the Hunt: Field Day option
  var FD_EXCH_RE = /^\d{1,2}[A-F]\s+[A-Z]{2,3}$/;
  // Add/remove the seasonal "Hunt: Field Day" option. Present during the FD
  // window, whenever FD mode is already on, or when main reports hunt mode
  // 'fd' (state must always be representable in the select).
  function ensureFdHuntOption() {
    var sel = document.getElementById('jp-auto-cq');
    if (!sel) return;
    var want = fdSeason || fdMode || sel.value === 'fd';
    var opt = sel.querySelector('option[value="fd"]');
    if (want && !opt) {
      opt = document.createElement('option');
      opt.value = 'fd';
      opt.textContent = 'Hunt: Field Day';
      sel.appendChild(opt);
    } else if (!want && opt && sel.value !== 'fd') {
      opt.remove();
    }
    reflectHuntUi();
  }
  function reflectFd() {
    if (fdToggle) fdToggle.classList.toggle('active', fdMode);
    if (fdChip) fdChip.classList.toggle('hidden', !fdMode);
    if (fdExchInput) fdExchInput.style.display = fdMode ? '' : 'none';
    ensureFdHuntOption();
  }
  // "Hunt: Event stations" — answer CQs from tracked-event stations still
  // needed (Route 66 On The Air, 13 Colonies). Offered while an opted-in
  // checklist event is within a day of its window; main decides that and
  // ships it in jtcat-auto-cq-state as `eventHunt`, so this select, the
  // ECHOCAT web client and the mobile app all show the option together.
  // Like the FD option: never removed while it is the selected value.
  var eventHunt = { available: false, events: [] };
  function ensureEventHuntOption(selectedIsEvent) {
    var sel = document.getElementById('jp-auto-cq');
    if (!sel) return;
    var want = eventHunt.available || selectedIsEvent || sel.value === 'event';
    var opt = sel.querySelector('option[value="event"]');
    if (want && !opt) {
      opt = document.createElement('option');
      opt.value = 'event';
      opt.textContent = 'Hunt: Event stations';
      sel.appendChild(opt);
    } else if (!want && opt && sel.value !== 'event') {
      opt.remove();
      opt = null;
    }
    if (opt) {
      var names = (eventHunt.events || []).map(function(e) { return e.name; }).filter(Boolean);
      opt.title = 'Answer CQs from stations you still need for '
        + (names.length ? names.join(', ') : 'a tracked event');
    }
  }
  // Skip grid (WSJT-X "disable Tx1"): reply to CQs with a report, not a grid
  var skipTx1Toggle = document.getElementById('jp-skip-tx1');
  var huntCqFallbackToggle = document.getElementById('jp-hunt-cq-fallback');
  var huntCqFallback = false;
  // FTx mode hop (Barry 2026-09-07) — rotate FT8/FT4/FT2 on the band we are
  // already on when nobody workable turns up. main.js owns the carousel and
  // the QSY; these are the switches and the readout.
  var modeHopToggle = document.getElementById('jp-mode-hop');
  var modeHopIdleInput = document.getElementById('jp-mode-hop-idle');
  var modeHopModesEl = document.getElementById('jp-mode-hop-modes');
  var modeHopOn = false;
  var MODE_HOP_ALL = ['FT8', 'FT4', 'FT2'];
  var modeHopModes = MODE_HOP_ALL.slice();
  function reflectModeHop() {
    if (modeHopToggle) modeHopToggle.classList.toggle('active', modeHopOn);
  }
  function renderModeHopChips() {
    if (!modeHopModesEl) return;
    modeHopModesEl.innerHTML = '';
    MODE_HOP_ALL.forEach(function(m) {
      var chip = document.createElement('span');
      chip.className = 'jp-mode-chip' + (modeHopModes.indexOf(m) !== -1 ? ' on' : '');
      chip.textContent = m;
      chip.dataset.mode = m;
      chip.addEventListener('click', function(e) {
        e.stopPropagation();
        var i = modeHopModes.indexOf(m);
        if (i === -1) modeHopModes.push(m); else modeHopModes.splice(i, 1);
        // Keep the canonical order so the rotation reads FT8 → FT4 → FT2
        // however the chips were clicked. main normalizes too; this is so
        // the chips and the log agree about the order.
        modeHopModes = MODE_HOP_ALL.filter(function(x) { return modeHopModes.indexOf(x) !== -1; });
        renderModeHopChips();
        window.api.jtcatModeHop({ modes: modeHopModes });
      });
      modeHopModesEl.appendChild(chip);
    });
  }
  // TX slot lock (main.js applyJtcatTxSlotLock is the one writer; this select
  // and every ECHOCAT client follow jtcat-tx-slot-state).
  var txSlotSelect = document.getElementById('jp-tx-slot');
  function reflectTxSlot(lock) {
    if (!txSlotSelect) return;
    var v = (lock === 'even' || lock === 'odd') ? lock : 'auto';
    txSlotSelect.value = v;
    txSlotSelect.classList.toggle('jp-slot-locked', v !== 'auto');
  }
  if (txSlotSelect) {
    txSlotSelect.addEventListener('change', function () {
      reflectTxSlot(txSlotSelect.value);
      window.api.jtcatSetTxSlot(txSlotSelect.value);
    });
    if (window.api.jtcatTxSlotGet) window.api.jtcatTxSlotGet().then(function (st) { reflectTxSlot(st && st.lock); }).catch(function () {});
    if (window.api.onJtcatTxSlotState) window.api.onJtcatTxSlotState(function (st) { reflectTxSlot(st && st.lock); });
  }
  // A reply to a station in the locked slot was refused: say why, and offer
  // to unlock and send the same reply again.
  var slotToastEl = null;
  var slotToastTimer = null;
  function hideSlotToast() {
    if (slotToastTimer) { clearTimeout(slotToastTimer); slotToastTimer = null; }
    if (slotToastEl) { slotToastEl.remove(); slotToastEl = null; }
  }
  if (window.api.onJtcatSlotRefused) window.api.onJtcatSlotRefused(function (r) {
    hideSlotToast();
    slotToastEl = document.createElement('div');
    slotToastEl.className = 'jp-slot-toast';
    var msg = document.createElement('span');
    msg.textContent = (r && r.text) || 'That station transmits in the slot you locked.';
    slotToastEl.appendChild(msg);
    if (r && r.retry) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Unlock and call';
      btn.addEventListener('click', function () {
        hideSlotToast();
        reflectTxSlot('auto');
        window.api.jtcatSetTxSlot('auto');
        window.api.jtcatReply(r.retry);
      });
      slotToastEl.appendChild(btn);
    }
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Keep locked';
    close.addEventListener('click', hideSlotToast);
    slotToastEl.appendChild(close);
    document.body.appendChild(slotToastEl);
    slotToastTimer = setTimeout(hideSlotToast, 12000);
  });
  var logPromptToggle = document.getElementById('jp-log-prompt');
  var logPrompt = false;
  var autoRespotToggle = document.getElementById('jp-auto-respot');
  var autoRespot = false;
  var fakeItToggle = document.getElementById('jp-fake-it');
  var fakeIt = false;   // split operation "Fake It" (main.js fakeItShiftForTx)
  var huntSpottedToggle = document.getElementById('jp-hunt-spotted');
  var huntSpotted = true;   // default on — see main.js jtcatHuntProgramMatch
  var nferParksToggle = document.getElementById('jp-nfer-parks');
  var nferParks = true;     // default on: main.js jtcatNferEnabled, lib/nfer-refs.js
  var skipTx1 = false;
  var holdTxToggle = document.getElementById('jp-hold-tx');
  var holdTxFreq = false;
  function reflectHoldTx() {
    if (holdTxToggle) holdTxToggle.classList.toggle('active', holdTxFreq);
    var jttyHoldBtn = document.getElementById('jp-jtty-hold');
    if (jttyHoldBtn) jttyHoldBtn.classList.toggle('active', holdTxFreq);
  }
  function reflectHuntCqFallback() {
    if (huntCqFallbackToggle) huntCqFallbackToggle.classList.toggle('active', huntCqFallback);
  }
  function reflectHuntSpotted() {
    if (huntSpottedToggle) huntSpottedToggle.classList.toggle('active', huntSpotted);
  }
  function reflectSkipTx1() {
    if (skipTx1Toggle) skipTx1Toggle.classList.toggle('active', skipTx1);
  }
  // Hound mode (FT8 DXpedition, old-style Fox/Hound)
  var houndToggle = document.getElementById('jp-hound-toggle');
  var houndMode = false;
  function reflectHound() {
    if (houndToggle) houndToggle.classList.toggle('active', houndMode);
    if (houndChip) { houndChip.classList.toggle('off', !houndMode); houndChip.setAttribute('aria-pressed', houndMode ? 'true' : 'false'); }
  }
  // Answer callers: while Auto-CQ is on and idle, auto-answer a station calling
  // us directly (abandoned callbacks / late answers), not just CQ callers.
  // Default on (settings.jtcatAnswerCallers !== false).
  var answerCallersToggle = document.getElementById('jp-answer-callers');
  var answerCallers = true;
  function reflectAnswerCallers() {
    if (answerCallersToggle) answerCallersToggle.classList.toggle('active', answerCallers);
  }
  // Send RR73 again when the station we just finished with repeats its report
  // (#1243, main.js jtcatRr73Watch*, lib/jtcat-rr73-resend.js). Default off.
  var resendRr73Toggle = document.getElementById('jp-resend-rr73');
  var resendRr73 = false;
  function reflectResendRr73() {
    if (resendRr73Toggle) resendRr73Toggle.classList.toggle('active', resendRr73);
  }
  var enableTxBtn = document.getElementById('jp-enable-tx');
  // The TX button is a STATE indicator (Casey 2026-07-16): green "TX On" while
  // armed, grey "TX Off" while not — label and color always agree. Every place
  // that arms/disarms TX goes through this one setter.
  function setTxOnState(on) {
    txEnabled = !!on;
    if (enableTxBtn) {
      enableTxBtn.classList.toggle('active', txEnabled);
      enableTxBtn.textContent = txEnabled ? 'TX On' : 'TX Off';
    }
    // HALT shows the state now: solid red while TX is on.
    if (haltTxBtn) haltTxBtn.classList.toggle('armed', txEnabled);
  }
  var haltTxBtn = document.getElementById('jp-halt-tx');
  var tuneBtn = document.getElementById('jp-tune');
  var txMsgEl = document.getElementById('jp-tx-msg');
  // Manual TX message editing — while the inline input is open, QSO-state and
  // TX-status broadcasts must not clobber it; all display writes go through
  // this guard.
  var txMsgEditing = false;
  function setTxMsgDisplay(t) { if (!txMsgEditing) txMsgEl.textContent = t; syncTxMsgDup(); }
  // The header's blue TX message repeated the red step the ladder already
  // highlights ("Reply → HA1BF  HA1BF K3SBP FN20" over the same chip). Show it
  // only when it says something the ladder does not — a typed message, a
  // bracketed nonstandard form — or while it is being edited. Clicking the
  // highlighted TX step opens the same editor.
  var qsoCurrentTxLabel = '';
  function syncTxMsgDup() {
    if (!txMsgEl) return;
    var dup = !txMsgEditing && !!qsoCurrentTxLabel && txMsgEl.textContent.trim() === qsoCurrentTxLabel;
    txMsgEl.classList.toggle('jp-tx-msg-dup', dup);
  }
  var rxTxEl = document.getElementById('jp-rx-tx');
  var txFreqLabel = document.getElementById('jp-tx-freq-label');
  // The audio offset in whole Hz, as WSJT-X shows it. Replies adopt the
  // caller's measured df, which is a float (1675.867919921875 on screen).
  function txFreqText(hz) { return 'TX: ' + Math.round(Number(hz) || 0) + ' Hz'; }
  var qsoTracker = document.getElementById('jp-qso-tracker');
  var qsoLabel = document.getElementById('jp-qso-label');
  var qsoSteps = document.getElementById('jp-qso-steps');
  var qsoCancelBtn = document.getElementById('jp-qso-cancel');
  var qsoSkipBtn = document.getElementById('jp-qso-skip');

  // --- Map ---
  var map = null;
  var markerLayer = L.layerGroup();
  var arcLayer = L.layerGroup();
  var homeMarker = null;
  var nightLayer = null;
  // Worked-states / countries tints (lib/worked-overlay.js): attached when
  // the map is made; F6/F7/F8 work before that too, against main's state.
  var workedOverlayCtl = null;
  var workedOverlayLastState = null;
  if (window.api.onWorkedOverlayState) window.api.onWorkedOverlayState(function (s) { if (s) workedOverlayLastState = s; });
  document.addEventListener('keydown', function (e) {
    if (!window.WorkedOverlay) return;
    if (modeSelect && modeSelect.value === 'JTTY') return; // F1-F12 are the JTTY macros on that pane
    if (workedOverlayCtl) { workedOverlayCtl.onKey(e); return; }
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (e.target && e.target.matches && e.target.matches('input, select, textarea, [contenteditable]')) return;
    var patch = WorkedOverlay.keyPatch(e.key, workedOverlayLastState);
    if (patch && window.api.workedOverlaySet) { e.preventDefault(); window.api.workedOverlaySet(patch); }
  });

  function initMap() {
    var center = [20, 0];
    var zoom = 2;
    if (myGrid) {
      var pos = gridToLatLon(myGrid);
      if (pos) { center = [pos.lat, pos.lon]; zoom = 4; }
    }
    map = L.map('jp-map', { zoomControl: true, worldCopyJump: true }).setView(center, zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OSM', maxZoom: 18, className: 'dark-tiles',
    }).addTo(map);
    // Day/night terminator first so it sits beneath markers/arcs (matches the
    // Propagation map). setLatLngs on refresh preserves this z-order.
    updateNightOverlay();
    setInterval(updateNightOverlay, 60000);
    markerLayer.addTo(map);
    arcLayer.addTo(map);
    updateMapHome();
    if (window.WorkedOverlay) workedOverlayCtl = WorkedOverlay.attach(L, map, window.api);
  }

  // Day/night terminator — ported from the Propagation popout (prop-popout.js).
  // Subsolar point from date + UTC time, terminator latitude per longitude,
  // closed into a dark polygon over the night hemisphere. Drawn at three
  // longitude offsets so it wraps with worldCopyJump panning.
  function computeNightPolygon() {
    var now = new Date();
    var start = new Date(now.getFullYear(), 0, 0);
    var dayOfYear = Math.floor((now - start) / 86400000);
    var utcHours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
    var declRad = (-23.44 * Math.PI / 180) * Math.cos((2 * Math.PI / 365) * (dayOfYear + 10));
    var sunLon = -(utcHours - 12) * 15;
    var tanDecl = Math.tan(declRad);
    var terminator = [];
    for (var lon = -180; lon <= 180; lon += 2) {
      var lonRad = (lon - sunLon) * Math.PI / 180;
      var lat = Math.abs(tanDecl) < 1e-10 ? 0 : Math.atan(-Math.cos(lonRad) / tanDecl) * 180 / Math.PI;
      terminator.push([lat, lon]);
    }
    var darkPoleLat = declRad > 0 ? -90 : 90;
    var rings = [];
    [-360, 0, 360].forEach(function(offset) {
      var ring = terminator.map(function(p) { return [p[0], p[1] + offset]; });
      ring.push([darkPoleLat, 180 + offset]);
      ring.push([darkPoleLat, -180 + offset]);
      ring.unshift([darkPoleLat, -180 + offset]);
      rings.push(ring);
    });
    return rings;
  }

  function updateNightOverlay() {
    if (!map) return;
    var rings = computeNightPolygon();
    if (nightLayer) {
      nightLayer.setLatLngs(rings);
    } else {
      nightLayer = L.polygon(rings, {
        fillColor: '#000', fillOpacity: 0.25, color: '#4fc3f7', weight: 1, opacity: 0.4, interactive: false,
      }).addTo(map);
    }
  }

  function updateMapHome() {
    if (homeMarker && map) { map.removeLayer(homeMarker); homeMarker = null; }
    if (!myGrid || !map) return;
    var bounds = gridToBounds(myGrid);
    if (!bounds) return;
    homeMarker = L.rectangle(bounds, {
      fillColor: '#e94560', fillOpacity: 0.35, color: '#e94560', weight: 2,
    }).addTo(map).bindTooltip(myCallsign || 'Home', { permanent: false });
  }

  function gridToLatLon(grid) {
    if (!grid || grid.length < 4) return null;
    var g = grid.toUpperCase();
    var lonField = g.charCodeAt(0) - 65;
    var latField = g.charCodeAt(1) - 65;
    var lonSquare = parseInt(g[2], 10);
    var latSquare = parseInt(g[3], 10);
    var lon = lonField * 20 + lonSquare * 2 - 180 + 1;
    var lat = latField * 10 + latSquare * 1 - 90 + 0.5;
    return { lat: lat, lon: lon };
  }

  // Returns [[south, west], [north, east]] bounds for a 4-char grid
  function gridToBounds(grid) {
    if (!grid || grid.length < 4) return null;
    var g = grid.toUpperCase();
    var lonField = g.charCodeAt(0) - 65;
    var latField = g.charCodeAt(1) - 65;
    var lonSquare = parseInt(g[2], 10);
    var latSquare = parseInt(g[3], 10);
    var west = lonField * 20 + lonSquare * 2 - 180;
    var south = latField * 10 + latSquare * 1 - 90;
    return [[south, west], [south + 1, west + 2]];
  }

  // The popup and the QRZ name: lib/station-qrz.js, shared with the JTCAT Map
  // pop-out (#1343). The call is a QRZ link, as on the Spots map (kilrath8954
  // 2026-10-31: the popup showed only the operator's name and grid).
  function stationPopupHtml(call, grid) {
    var qrz = qrzCache[call];
    return StationQrz.popupHtml(call, grid, { isMe: call === myCallsign, name: qrz && qrz.name, qsoButton: true });
  }

  function fetchQrzName(call) {
    if (call === myCallsign || qrzCache[call]) return;
    qrzCache[call] = { name: '', fetched: true };
    if (!window.api.qrzLookup) return;
    window.api.qrzLookup(call).then(function(data) {
      if (!data) return;
      qrzCache[call] = { name: StationQrz.nameFromQrz(data), fetched: true };
      // Update popup if station still exists
      var stn = stations[call];
      if (stn && stn.marker) stn.marker.setPopupContent(stationPopupHtml(call, stn.grid));
    }).catch(function() {});
  }

  function registerStation(call, grid) {
    if (!map || !call || !grid || !/^[A-R]{2}[0-9]{2}$/i.test(grid)) return;
    // RR73 (and RR-anything) is a QSO-ending token, not a grid — but it IS
    // shaped like one, so every decoded "... RR73" relocated the sender's
    // marker to grid square RR73 in the middle of nowhere (K3SBP 2026-07-06:
    // K2B teleported off the map right at QSO end; 13C stations send RR73
    // nonstop). Same exclusion main.js's decode-grid enrichment has always
    // applied. Guarded HERE so every register path (CQ parse, directed-msg
    // payload, QSO state) is covered.
    if (/^RR[0-9]{2}$/i.test(grid)) return;
    grid = grid.toUpperCase();
    var bounds = gridToBounds(grid);
    var pos = gridToLatLon(grid);
    if (!bounds || !pos) return;
    var existing = stations[call];
    if (existing) {
      existing.lastSeen = Date.now();
      if (grid !== existing.grid) {
        existing.grid = grid; existing.lat = pos.lat; existing.lon = pos.lon;
        existing.marker.setBounds(bounds);
        existing.marker.setPopupContent(stationPopupHtml(call, grid));
      }
      return;
    }
    var isMe = call === myCallsign;
    var color = isMe ? '#e94560' : '#4fc3f7';
    var marker = L.rectangle(bounds, {
      fillColor: color, fillOpacity: isMe ? 0.35 : 0.25, color: color, weight: 1,
    }).addTo(markerLayer);
    marker.bindPopup(stationPopupHtml(call, grid), { className: 'jp-station-popup', closeButton: false });
    marker.on('popupopen', function() {
      var el = marker.getPopup().getElement();
      if (!el) return;
      var qrzA = el.querySelector('.jp-popup-qrz');
      if (qrzA) {
        qrzA.addEventListener('click', function(ev) {
          ev.preventDefault();
          var c = qrzA.dataset.call;
          var url = c && QrzLink.qrzUrl(c);
          if (url && window.api.openExternal) window.api.openExternal(url);
        });
      }
      var btn = el.querySelector('.jp-popup-qso');
      if (btn) {
        btn.addEventListener('click', function() {
          var c = btn.dataset.call, g = btn.dataset.grid;
          if (c) {
            window.api.jtcatReply({ call: c, grid: g || '', df: 1500, slot: null });
            marker.closePopup();
          }
        });
      }
    });
    stations[call] = { marker: marker, grid: grid, lat: pos.lat, lon: pos.lon, lastSeen: Date.now() };
    // Fetch QRZ name in background
    if (!isMe) fetchQrzName(call);
  }

  // The short way round, cut at the 180 line (#1187); a multi-line for L.polyline.
  function computeArc(lat1, lon1, lat2, lon2) {
    return MapArc.segments(lat1, lon1, lat2, lon2, ARC_SEGMENTS, 0.2);
  }

  function drawQsoArc(fromCall, toCall) {
    var fromStn = stations[fromCall], toStn = stations[toCall];
    if (!fromStn || !toStn) return;
    var key = [fromCall, toCall].sort().join('\u2194');
    var existing = qsoArcs[key];
    var arcPoints = computeArc(fromStn.lat, fromStn.lon, toStn.lat, toStn.lon);
    var involvesMe = (fromCall === myCallsign || toCall === myCallsign);
    var color = involvesMe ? '#e94560' : '#4fc3f7';
    if (existing) {
      existing.arc.setLatLngs(arcPoints);
      existing.arc.setTooltipContent(fromCall + ' \u2192 ' + toCall);
      existing.lastSeen = Date.now(); existing.from = fromCall; existing.to = toCall;
      animateArc(existing.arc, fromCall, toCall, color);
      return;
    }
    var arc = L.polyline(arcPoints, { color: color, weight: 2, opacity: 0.8, dashArray: '8 6', lineCap: 'round' }).addTo(arcLayer);
    arc.bindTooltip(fromCall + ' \u2192 ' + toCall, { sticky: true });
    qsoArcs[key] = { arc: arc, from: fromCall, to: toCall, lastSeen: Date.now() };
    setTimeout(function() { animateArc(arc, fromCall, toCall, color); }, 0);
  }

  function animateArc(arc, fromCall, toCall, color) {
    var el = arc.getElement();
    if (!el) return;
    el.style.stroke = color;
    // Arc geometry is always drawn from fromStn to toStn.
    // But we reuse the same polyline (keyed by sorted callsigns), so the
    // underlying point order might not match the current from->to direction.
    // Compare the first point of the polyline with fromStn's position to
    // determine if the polyline direction matches the intended direction.
    var fromStn = stations[fromCall];
    var pts = arc.getLatLngs();
    var polylineMatchesFrom = false;
    if (fromStn && pts && pts.length > 0) {
      var p0 = pts[0];
      if (Array.isArray(p0)) p0 = p0[0]; // multi-line: first point of the first piece
      polylineMatchesFrom = (Math.abs(p0.lat - fromStn.lat) < 1 && Math.abs(p0.lng - fromStn.lon) < 1);
    }
    el.classList.remove('jtcat-arc-forward', 'jtcat-arc-reverse');
    el.classList.add(polylineMatchesFrom ? 'jtcat-arc-forward' : 'jtcat-arc-reverse');
  }

  function plotDecode(d) {
    if (!map) return;
    var text = (d.text || '').toUpperCase();
    var parts = text.split(/\s+/);
    if (text.startsWith('CQ ')) {
      var pc = JtcatParser.parseCq(text);
      var call = pc.call, grid = pc.grid;
      registerStation(call, grid);
      var stn = stations[call];
      if (stn) stn.marker.setStyle({ fillColor: '#4ecca3', color: '#4ecca3' });
    } else if (parts.length >= 2) {
      var toCall = parts[0], fromCall = parts[1], payload = parts[2] || '';
      if (/^[A-R]{2}[0-9]{2}$/i.test(payload)) registerStation(fromCall, payload);
      if (stations[fromCall]) stations[fromCall].lastSeen = Date.now();
      if (stations[toCall]) stations[toCall].lastSeen = Date.now();
      if (stations[fromCall] && stations[toCall]) drawQsoArc(fromCall, toCall);
    }
  }

  // Cap how many FT8 decode cycles stay in each panel's DOM. renderDecodes()
  // appends a separator + rows every cycle (~4/min) and they were never
  // removed — the live document can't GC attached nodes, so the popout
  // renderer leaked ~4.5 MB/min and Chromium eventually CHECK()-aborted after
  // a few hours of continuous decoding. (78hawkeye, PR #54.)
  var MAX_BA_CYCLES = 10;  // Band Activity — ~2.5 min of visible history
  var MAX_MY_ROWS = 60;    // My Activity grows much slower (directed/TX only); capped by row, not cycle

  // My Activity inlines its time per row (no .jp-cycle-sep), so prune by row
  // count instead of cycle. Same PR #54 leak guard, different key.
  function pruneRowPanel(container, maxRows) {
    var rows = container.querySelectorAll('.jp-row');
    for (var i = 0; i < rows.length - maxRows; i++) {
      rows[i].remove();
    }
  }

  // Remove the oldest cycles (a .jp-cycle-sep and everything up to the next
  // separator) until at most maxCycles remain.
  function pruneCyclePanel(container, maxCycles) {
    var seps = container.querySelectorAll('.jp-cycle-sep');
    if (seps.length <= maxCycles) return;
    var toRemove = seps.length - maxCycles;
    for (var i = 0; i < toRemove; i++) {
      var sep = container.querySelector('.jp-cycle-sep');
      if (!sep) break;
      var next = sep.nextSibling;
      sep.remove();
      while (next && !(next.classList && next.classList.contains('jp-cycle-sep'))) {
        var tmp = next.nextSibling;
        if (next.remove) next.remove();
        next = tmp;
      }
    }
  }

  function clearOld() {
    var now = Date.now();
    Object.keys(qsoArcs).forEach(function(key) {
      if (qsoArcs[key].lastSeen < now - 45000) { arcLayer.removeLayer(qsoArcs[key].arc); delete qsoArcs[key]; }
    });
    Object.keys(stations).forEach(function(call) {
      if (call === myCallsign) return; // never expire our own station
      if (stations[call].lastSeen < now - 180000) { markerLayer.removeLayer(stations[call].marker); delete stations[call]; }
    });
    pruneCyclePanel(bandActivity, MAX_BA_CYCLES);
    pruneRowPanel(myActivity, MAX_MY_ROWS);
  }

  // --- QSO phase definitions ---
  var QSO_PHASES_CQ = [
    // The CQ as sent ("CQ DX K3SBP FN20"); rebuilding it here dropped the
    // modifier and looked like the DX CQ went out plain (K3SBP 2026-10-18).
    { key: 'cq',        dir: 'tx', label: function(q) { return q.cqMsg || ('CQ ' + q.myCall + ' ' + q.myGrid); } },
    { key: 'cq-reply',  dir: 'rx', label: function(q) { return (q.call || '?') + ' ' + q.myCall + ' ' + (q.grid || '??'); } },
    { key: 'cq-report', dir: 'tx', label: function(q) { return (q.call || '?') + ' ' + q.myCall + ' ' + (q.sentReport || '-XX'); } },
    { key: 'cq-r+rpt',  dir: 'rx', label: function(q) { return q.myCall + ' ' + (q.call || '?') + ' R' + (q.report || '-XX'); } },
    { key: 'cq-rr73',   dir: 'tx', label: function(q) { return (q.call || '?') + ' ' + q.myCall + ' RR73'; } },
    { key: 'done',      dir: '--', label: function()  { return 'QSO Complete'; } },
  ];
  var QSO_PHASES_REPLY = [
    { key: 'reply',     dir: 'tx', label: replyStepLabel },
    { key: 'rpt-rx',    dir: 'rx', label: function(q) { return q.myCall + ' ' + q.call + ' ' + (q.report || '-XX'); } },
    { key: 'r+report',  dir: 'tx', label: function(q) { return q.call + ' ' + q.myCall + ' R' + (q.sentReport || '-XX'); } },
    { key: 'rr73-rx',   dir: 'rx', label: function(q) { return q.myCall + ' ' + q.call + ' RR73'; } },
    { key: '73',        dir: 'tx', label: function(q) { return q.call + ' ' + q.myCall + ' 73'; } },
    { key: 'done',      dir: '--', label: function()  { return 'QSO Complete'; } },
  ];

  // The first answer as it really goes out: with Faster contacts (skip Tx1)
  // it is a report, not the grid, and a Field Day reply carries the exchange.
  // Showing the grid there looked like the option was ignored (DA2PK
  // 2026-11-11). While it is being sent, main's txMsg says it exactly;
  // afterwards the report we sent stands for it.
  function replyStepLabel(q) {
    if (q.phase === 'reply' && q.txMsg) return q.txMsg;
    if (skipTx1 && q.sentReport) return q.call + ' ' + q.myCall + ' ' + q.sentReport;
    return q.call + ' ' + q.myCall + ' ' + q.myGrid;
  }

  function renderQsoTracker() {
    reflectCqButton();
    if (!qsoState || qsoState.phase === 'idle') {
      qsoTracker.classList.add('hidden');
      return;
    }
    qsoTracker.classList.remove('hidden');
    // Show Skip button when QSO is active (not done)
    qsoSkipBtn.style.display = qsoState.phase !== 'done' ? '' : 'none';
    var q = qsoState;
    var phases = q.mode === 'cq' ? QSO_PHASES_CQ : QSO_PHASES_REPLY;

    // Header
    if (q.mode === 'cq') {
      qsoLabel.textContent = q.call ? 'CQ \u2192 ' + q.call : 'Calling CQ...';
    } else {
      qsoLabel.textContent = 'Reply \u2192 ' + q.call;
    }

    // Map phase to display index
    var currentIdx = -1;
    for (var i = 0; i < phases.length; i++) {
      if (phases[i].key === q.phase) { currentIdx = i; break; }
    }
    if (q.mode === 'cq' && (q.phase === 'cq-report' || q.phase === 'cq-r-report')) currentIdx = 2;
    if (q.mode === 'cq' && q.phase === 'cq-rr73') currentIdx = 4;
    if (q.mode === 'cq' && q.phase === 'done') currentIdx = 5;
    if (q.mode === 'reply' && q.phase === 'r+report') currentIdx = 2;
    if (q.mode === 'reply' && q.phase === '73') currentIdx = 4;
    if (q.mode === 'reply' && q.phase === 'done') currentIdx = 5;

    var html = '';
    qsoCurrentTxLabel = '';
    for (var i = 0; i < phases.length; i++) {
      var p = phases[i];
      var cls = 'jp-qso-step';
      if (i < currentIdx) cls += ' step-done';
      else if (i === currentIdx) cls += ' step-current step-' + p.dir;
      if (i === currentIdx && p.dir === 'tx') qsoCurrentTxLabel = String(p.label(q)).trim();
      if (i > 0) html += '<span class="jp-qso-arrow">\u25B6</span>';
      html += '<span class="' + cls + '"' + (i === currentIdx && p.dir === 'tx' ? ' title="The message being transmitted. Click to type your own."' : '') + '>' + esc(p.label(q)) + '</span>';
    }
    qsoSteps.innerHTML = html;
    syncTxMsgDup();
  }

  // Decide the *next* TX message based on the CONTENT of a received decode.
  // Standard FT8 sequence:
  //   1. CQ <call> <grid>            (we hear)
  //   2. <us> <them> <their grid>     (we hear, after our CQ)
  //   3. <us> <them> <-SNR>           (we hear, signal report — no R prefix)
  //   4. <us> <them> R<-SNR>          (we hear, R-rogered report — distinct from 3!)
  //   5. <us> <them> RR73 / RRR
  //   6. <us> <them> 73
  //
  // Old code conflated steps 3 and 4 (`R?[+-]\d{2}` matched both, lost the R)
  // and treated step 2 (their grid reply) the same as a fresh CQ-reply,
  // causing double-clicks on a stale step-2 message after we'd already
  // advanced to send a signal report to roll the QSO back to step 2 (us
  // sending grid again). Chris N4RDX 2026-04-29.
  //
  // Returns { step, call, theirGrid?, theirReport? } or null when the
  // message isn't actionable (not a CQ, not addressed to us).
  // Classifier + callsign-shape now live in the shared renderer/jtcat-parser.js
  // (window.JtcatParser), the single source of truth shared with app.js,
  // main.js, and the test suite. These thin delegators keep the existing call
  // sites readable. NOTE: main.js re-derives the step authoritatively from the
  // raw text + the configured callsign (see jtcat-popout-reply), so this local
  // classification only drives popout UI (retune-vs-reply, My Activity).
  function inferReplyStep(decode, myCall) {
    return JtcatParser.inferReplyStep(decode, myCall);
  }

  function _jpLooksLikeCallsign(tok) {
    return JtcatParser.looksLikeCallsign(tok);
  }

  function onDecodeRowClick(d) {
    var action = inferReplyStep(d, myCallsign);
    // MSK144 (#685): a ping's DF is where it was heard, not a place to move
    // to; the transmitter stays at 1500 Hz. A click on a non-reply does nothing.
    if (isMskMode() && !action) return;
    if (!action) {
      // Not a CQ, not addressed to us — just retune. Station-follow is an
      // AUTO move: with Hold TX Freq on the engine will reject it, so don't
      // paint the jump either — the label must always show what will
      // actually transmit (KF0U 2026-07-17: display said the clicked freq,
      // the rig transmitted at the held one all session).
      if (!holdTxFreq) {
        jpTxFreqHz = d.df || 1500;
        txFreqLabel.textContent = txFreqText(jpTxFreqHz);
      }
      window.api.jtcatSetTxFreq(d.df || 1500);
      return;
    }

    if (isMskMode()) {
      jpTxFreqHz = jpRxFreqHz = 1500;
    } else {
      if (!holdTxFreq) {
        jpTxFreqHz = d.df || 1500;
        txFreqLabel.textContent = txFreqText(jpTxFreqHz);
      }
      jpRxFreqHz = d.df || 1500; // RX always tracks the station, hold or not
    }

    console.log('[JTCAT popout]', action.step, '→', action.call, 'df:', d.df, 'slot:', d.slot, 'theirReport:', action.theirReport, 'theirGrid:', action.theirGrid);
    if (action.step === 'reply-cq') addToMyActivity(d);

    window.api.jtcatReply({
      call: action.call,
      // Raw decode text — main re-derives the step from this against the
      // configured callsign, so a stale popout call can't pick the wrong line.
      text: d.text,
      df: d.df || 1500,
      slot: d.slot,
      sliceId: d.sliceId,
      snr: d.db,
      nextStep: action.step,
      theirGrid: action.theirGrid,
      theirReport: action.theirReport,
      // Legacy fields for back-compat with any older main.js handler:
      grid: action.theirGrid || '',
      report: action.theirReport,
      rr73: action.step === 'send-73' || undefined,
    });
  }

  // --- Decode rendering ---
  function esc(s) { return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  // Each FT8/FT4 decode belongs to a fixed cycle that STARTS on a period
  // boundary (:00/:15/:30/:45 for FT8's 15 s; :00/:07.5/… for FT4's 7.5 s).
  // The decode is produced ~800 ms BEFORE the next boundary, so stamping
  // `new Date()` at render time showed :44/:14 instead of the period start.
  // Floor the clock to the current mode's cycle so the time column reads the
  // WSJT-X-style period start. K3SBP 2026-06-15.
  function cycleBoundaryUtc() {
    var mode = modeSelect ? modeSelect.value : 'FT8';
    var cycleMs = (mode === 'MSK144' ? mskSt.trSec * 1000 : mode === 'FT2' ? 3800 : mode === 'FT4' ? 7500 : 15000);
    var d = new Date(Math.floor(Date.now() / cycleMs) * cycleMs);
    return String(d.getUTCHours()).padStart(2, '0') + ':' +
           String(d.getUTCMinutes()).padStart(2, '0') + ':' +
           String(d.getUTCSeconds()).padStart(2, '0');
  }

  // Add a single decode to My Activity pane (e.g. the CQ we clicked to start a QSO)
  function addToMyActivity(d) {
    var mEmpty = myActivity.querySelector('.jp-empty');
    if (mEmpty) mEmpty.remove();
    var row = document.createElement('div');
    row.className = 'jp-row jp-cq';
    // Cells and number formats: lib/decode-row.js (the audio offset here was
    // printed unrounded; the shared builder rounds every number).
    var myTime = d.periodStartMs && DecodeRow.isMsk(d) && window.Msk144Pings ? Msk144Pings.utcLabel(d.periodStartMs) : cycleBoundaryUtc();
    row.innerHTML = DecodeRow.popoutRowInner(d, { time: myTime, text: d.text || '' });
    // No AP badge, deliberately (K3SBP 2026-08-05). How the decoder recovered
    // a call — plain pass or a-priori — is decoder internals; the operator
    // wants the spot. d.ap still rides along on the decode for the engine and
    // the logs, it just isn't decoration.
    row.addEventListener('dblclick', (function(decode) { return function() { onDecodeRowClick(decode); }; })(d));
    myActivity.appendChild(row);
    myActivity.scrollTop = myActivity.scrollHeight;
  }

  // Classify a decode for filtering + row styling. Shared by the live append
  // path and the rebuild-on-toggle path so the two never drift apart.
  function classifyDecode(d) {
    var text = d.text || '';
    var upper = text.toUpperCase();
    return {
      d: d,
      text: text,
      upper: upper,
      isCq: upper.startsWith('CQ '),
      isDirected: !!myCallsign && JtcatParser.isAddressedTo(upper, myCallsign),
      is73: upper.indexOf('RR73') >= 0 || upper.indexOf(' 73') >= 0,
      isWanted: d.newDxcc || d.newCall || d.newGrid || d.wantedState,
    };
  }

  // Current CQ/73 / Wanted / Chase / search filter state. Directed decodes
  // (and 73s) always pass so the operator never loses a reply to their own
  // CQ behind a filter — matches the mobile app + in-window view.
  // Hide decodes below N dB (Hunt filters; nj2dx: a compromise antenna).
  // Display only: Hunt's own minimum is separate. A call to me is never hidden.
  var hideBelowDb = null;
  function hiddenByLevel(c) {
    return hideBelowDb != null && !c.isDirected && typeof c.d.db === 'number' && c.d.db < hideBelowDb;
  }
  function updateHiddenNote() {
    var note = document.getElementById('jp-hidden-note');
    if (!note) return;
    var n = 0;
    if (hideBelowDb != null) {
      for (var i = 0; i < decodeLog.length; i++) {
        var rs = decodeLog[i].results || [];
        for (var j = 0; j < rs.length; j++) if (hiddenByLevel(classifyDecode(rs[j]))) n++;
      }
    }
    note.hidden = !n;
    note.textContent = n ? n + ' hidden below ' + hideBelowDb + ' dB' : '';
  }
  function decodeVisible(c) {
    if (hiddenByLevel(c)) return false;
    if (cqFilter && !c.isCq && !c.is73 && !c.isDirected) return false;
    if (wantedFilter && !wantedMatches(c) && !c.isDirected && !c.is73) return false;
    if (chaseFilter && !c.d.chaseMatch && !c.isDirected && !c.is73) return false;
    // Event filter (events-roadmap #4): only tracked-event stations still
    // useful (needed / new band-mode slot); worked ones are mid-sweep noise.
    if (eventFilter && !(c.d.eventMatch && c.d.eventMatch.status !== 'worked')
        && !c.isDirected && !c.is73) return false;
    if (searchTokens.length && !searchTokens.some(function (t) { return c.upper.indexOf(t) !== -1; })) return false;
    return true;
  }

  function sortDecodes(results) {
    // Sort by signal strength (strongest first) when enabled.
    return sortBySignal ? results.slice().sort(function(a, b) { return (b.db || 0) - (a.db || 0); }) : results;
  }

  // Build one Band Activity row element from a classified decode.
  function buildBandRow(c) {
    var d = c.d;
    var badges = '';
    // Every decoration explains itself on hover in plain language (Casey
    // 2026-07-17: "G, C, O" read as mystery letters — the ◎ chase bullseye
    // was being read as the letter O). State WHAT it means, then the value.
    // (No AP badge — see appendMyActivityRow. Decoder internals, not operator
    // information.)
    if (d.chaseMatch) badges += '<span class="jp-badge jp-badge-chase" title="Chase match — this station matches your chase target (' + esc(chaseTarget) + ')">◎</span>';
    if (d.newDxcc) badges += '<span class="jp-badge jp-badge-dxcc" data-entity="' + esc(d.entity || '') + '" title="D: New DXCC on this band — you have not worked ' + esc(d.entity || 'this entity') + ' on this band yet">D</span>';
    // Wanted state (Worked All States): the state the grid puts them in (a
    // straddling grid shows every candidate with a ?), still needed on this
    // band and mode under the worked-overlay scope (main enriches d.state).
    if (d.wantedState && d.state && d.state.code) badges += '<span class="jp-badge jp-badge-state" title="' + esc(d.state.certain ? 'New state: ' + d.state.code + ' is one you still need on this band and mode' : (d.state.source === 'qrz' ? 'New state? QRZ lists ' + d.state.code + ' as their home state (no grid in the message), one you still need' : 'New state? Grid ' + (d.grid || '') + ' straddles ' + d.state.code + '; at least one of them is one you still need')) + '">' + esc(d.state.code) + (d.state.certain ? '' : '?') + '</span>';
    if (d.newGrid) badges += '<span class="jp-badge jp-badge-grid" data-grid="' + esc(d.grid || '') + '" title="G: New grid — you have not worked grid ' + esc(d.grid || '?') + ' before' + (Number.isFinite(d.gridFromMemory) ? ' (not in this message; they sent it ' + (d.gridFromMemory < 1 ? 'under a minute' : d.gridFromMemory + ' min') + ' ago)' : '') + '">G</span>';
    if (d.newCall) badges += '<span class="jp-badge jp-badge-call" data-call="' + esc(d.call || '') + '" title="C: New call — ' + esc(d.call || 'this station') + ' is not in your log yet">C</span>';
    if (d.watched) badges += '<span class="jp-badge jp-badge-watch" title="W: Watchlist — ' + esc(d.call || 'this station') + ' matches your watchlist">W</span>';
    // Tracked-event station (Casey 2026-07-06): render as a NORMAL-looking
    // row with a [13C]-style badge alongside the letter badges — no tint
    // (an event tint stacked on cq/wanted tints was unreadable). Badge +
    // stroke only when the station is still useful (needed / new band-mode);
    // worked stations are noise mid-sweep and get nothing.
    var evM = d.eventMatch && d.eventMatch.status !== 'worked' ? d.eventMatch : null;
    if (evM && evM.badge) {
      var evTitle = evM.status === 'new-slot' ? 'Tracked event — worked, NEW band/mode' : 'Tracked event — NEEDED';
      badges += '<span class="jp-badge jp-badge-event" style="background:' + esc(evM.badgeColor || '#1776cf') + ';color:#fff;" title="' + evTitle + '">' + esc(evM.badge) + '</span>';
    }
    var entityStr = d.entity ? '<span class="jp-entity" title="' + esc(d.entity).replace(/"/g, '&quot;') + '">' + esc(d.entity) + '</span>' : '';

    var row = document.createElement('div');
    // Spot-list highlight — match on the decoded DX call. isNewPark bumps
    // the styling from a subtle stripe to a stronger green tint so the op
    // can spot unworked parks at a glance during multi-slice operating.
    var spotMatch = d.call ? spottedCalls.get(String(d.call).toUpperCase()) : null;
    var spotClass = spotMatch ? (spotMatch.isNewPark ? ' jp-new-park' : ' jp-spotted') : '';
    // Watchlist-group stroke parity with the phone (spec of record:
    // potacat-app docs/desktop-asks/ft8-watchlist-stroke-parity.md).
    // Match order: transmitting call, then any message token (catches a
    // watched friend BEING CALLED). Stroke always; the 12% tint only when
    // the row is otherwise un-tinted (directed/chase/wanted/spot tints keep
    // priority); emoji appended after the message; W badge untouched.
    // cqTag (main-enriched; local fallback) lets letters-only group entries
    // like NA or POTA match the CQ modifier — RaptorFlight's WSJT-X-style
    // tag highlighting, 2026-08-27.
    var _cqTag = d.cqTag !== undefined ? d.cqTag
      : (window.CqTarget && window.CqTarget.cqTagOf ? window.CqTarget.cqTagOf(c.text) : '');
    var wl = wlGroupLookup ? window.WatchlistGroups.matchDecode(wlGroupLookup, d.call, c.text, _cqTag) : null;
    var wlClass = '';
    if (wl) {
      wlClass = ' jp-wl-g' + wl.idx;
      // jp-cq counts as tinted too (desktop-only green CQ background the
      // mobile precedence list has no equivalent of) — the stroke alone
      // carries the watchlist signal there, keeping CQ rows scannable.
      // Watchlist FILL now outranks every tint except directed-at-me: the
      // whole point is the row POPS from across the room (WSJT-X parity).
      // Directed keeps the top slot — nothing may mute "they're calling ME".
      if (!c.isDirected) wlClass += ' jp-wl-fill-g' + wl.idx;
    } else if (evM) {
      // Event stroke (mobile-parity priority: watchlist group wins, then
      // event needed/new-slot). Stroke only — the row stays normal-looking.
      wlClass = ' jp-event-needed';
    }
    row.className = 'jp-row' + (c.isCq ? ' jp-cq' : '') + (c.isDirected ? ' jp-directed' : '') + (c.isWanted ? ' jp-wanted' : '') + (d.newDxcc ? ' jp-new-dxcc' : '') + (d.chaseMatch ? ' jp-chase' : '') + (d.watched ? ' jp-watched' : '') + spotClass + wlClass;
    // MSK144 (#685): a ping that just arrived glows briefly and settles (a
    // colour fade, no movement). Redrawn mid-fade, it carries on where it was.
    if (d._arrivedAt) {
      var age = Date.now() - d._arrivedAt;
      if (age >= 0 && age < MSK_FRESH_MS) {
        row.classList.add('jp-ping-new');
        row.style.animationDelay = '-' + age + 'ms';
      }
    }
    if (spotMatch && spotMatch.reference) row.title = 'Spotted at ' + spotMatch.reference + (spotMatch.isNewPark ? ' (new park)' : '');
    // Band badge for multi-slice decodes
    var bandBadge = '';
    if (d.band && multiActive) {
      var bColor = BAND_COLORS[d.band] || '#888';
      bandBadge = '<span class="jp-badge jp-badge-band" style="background:' + bColor + ';color:#000;" title="Band — this decode was received on the ' + esc(d.band) + ' slice">' + d.band + '</span>';
    }
    // Cells and number formats: lib/decode-row.js, the copy the layout test renders.
    row.innerHTML = DecodeRow.popoutRowInner(d, {
      bandBadgeHtml: bandBadge, text: c.text, wlEmoji: wl && wl.emoji,
      badgesHtml: badges, entityHtml: entityStr,
    });
    row.addEventListener('dblclick', (function(decode) { return function() { onDecodeRowClick(decode); }; })(d));
    row.addEventListener('contextmenu', (function(decode) { return function(e) { openRowMenu(e, decode); }; })(d));
    return row;
  }

  // Append one cycle's decodes to Band Activity, applying the current filters
  // + sort. Pure DOM build off the supplied results — no My Activity, no map
  // plot, no decodeLog mutation — so the rebuild path can replay it safely.
  // Returns the number of rows actually shown (0 = fully filtered out).
  // MSK144 (#685): periodKey tags the separator and rows with their period
  // (data-period), so a period can be redrawn in place as its pings arrive;
  // target is where they go (Band Activity, or a fragment for that redraw).
  function appendBandCycle(time, results, periodKey, target) {
    var into = target || bandActivity;
    var rows = [];
    sortDecodes(results).forEach(function(d) {
      var c = classifyDecode(d);
      if (!decodeVisible(c)) return;
      rows.push(buildBandRow(c));
    });
    // A filter that hides every decode in this cycle should hide its separator
    // too, so the log doesn't fill with empty timestamps.
    if (rows.length === 0 && (cqFilter || wantedFilter || chaseFilter || searchFilter || hideBelowDb != null)) return 0;
    var sep = document.createElement('div');
    sep.className = 'jp-cycle-sep';
    sep.textContent = time + ' UTC';
    if (periodKey != null) {
      sep.dataset.period = String(periodKey);
      rows.forEach(function(r) { r.dataset.period = String(periodKey); });
    }
    into.appendChild(sep);
    rows.forEach(function(r) { into.appendChild(r); });
    return rows.length;
  }

  // Rebuild the WHOLE Band Activity pane from the retained decodeLog, applying
  // the current filters + sort. The CQ/73 / Wanted / Chase / dB / search
  // controls call this so toggling them re-filters and re-sorts the decodes
  // ALREADY on screen — not just future cycles. My Activity and the map are
  // left untouched (their content isn't filter-dependent: directed decodes
  // always pass, and the map shows all CQ/QSO geometry).
  function rebuildBandActivity() {
    updateHiddenNote();
    var wasAtBottom = bandActivity.scrollTop + bandActivity.clientHeight >= bandActivity.scrollHeight - 20;
    bandActivity.innerHTML = '';
    var shown = 0;
    for (var i = 0; i < decodeLog.length; i++) {
      shown += appendBandCycle(decodeLog[i].time, decodeLog[i].results, decodeLog[i].periodStartMs);
    }
    if (decodeLog.length === 0) {
      bandActivity.innerHTML = '<div class="jp-empty">Waiting for decodes...</div>';
    } else if (shown === 0) {
      bandActivity.innerHTML = '<div class="jp-empty">No decodes match the current filter</div>';
    } else {
      // Respect the same DOM cap as the live append path (leak fix, PR #54).
      // Empty-after-filter cycles add no separator, so this keeps up to
      // MAX_BA_CYCLES *matching* cycles drawn from the full retained log.
      pruneCyclePanel(bandActivity, MAX_BA_CYCLES);
    }
    if (wasAtBottom) bandActivity.scrollTop = bandActivity.scrollHeight;
    renderStations(); // the filters apply to the Stations view too
  }

  // --- Stations view (#557) ---
  // One line per station heard instead of the stream of decodes. The list
  // is lib/jtcat-stations.js (pure), the rows lib/decode-row.js
  // (stationRowInner, the copy the layout test renders). A double-click on a
  // row is a double-click on that station's latest decode: the same
  // onDecodeRowClick, given the same decode object. The view choice and sort
  // are a property of this screen (localStorage, like the filters); how long
  // a station stays is the jtcatStationsExpiryMin setting.
  var stationsEl = document.getElementById('jp-stations');
  // Stream / Stations: one dropdown in the filter row (Stream by default; the
  // choice is remembered across restarts).
  var viewSelect = document.getElementById('jp-view');
  var stationsExpirySelect = document.getElementById('jp-stations-expiry');
  var VIEW_LS_KEY = 'jtcat-band-view';
  var STATIONS_SORT_LS_KEY = 'jtcat-stations-sort';
  var jpStations = JtcatStations.create();
  var stationsView = false;
  var stationsSort = 'last';
  try {
    stationsView = localStorage.getItem(VIEW_LS_KEY) === 'stations';
    stationsSort = JtcatStations.normalizeSort(localStorage.getItem(STATIONS_SORT_LS_KEY));
  } catch (e) {}

  function jpStationsContext() {
    var a = document.querySelector('.jp-band-opt.active');
    return { band: a ? a.dataset.band : '', mode: modeSelect ? modeSelect.value : '', now: Date.now() };
  }
  // Needed marks (#557 part 2): countries and states from the worked roster
  // under the map overlay's scope (main owns it: F8, the map's "Scope"), so
  // the list and the map tints give the same answer. Read here even when the
  // map was never opened.
  var stationsRoster = null;
  var stationsOverlay = { scope: 'band-mode', confirmedOnly: false };
  function stationsTakeOverlay(st) {
    if (!st) return;
    stationsOverlay = { scope: st.scope || 'band-mode', confirmedOnly: !!st.confirmedOnly };
    renderStations();
  }
  if (window.api.getWorkedRoster) Promise.resolve(window.api.getWorkedRoster()).then(function (r) { if (r) { stationsRoster = r; renderStations(); } }).catch(function () {});
  if (window.api.onWorkedRoster) window.api.onWorkedRoster(function (r) { stationsRoster = r || null; renderStations(); });
  if (window.api.workedOverlayGet) Promise.resolve(window.api.workedOverlayGet()).then(stationsTakeOverlay).catch(function () {});
  if (window.api.onWorkedOverlayState) window.api.onWorkedOverlayState(stationsTakeOverlay);
  function stationsMarksCtx() {
    return { roster: stationsRoster, scope: stationsOverlay.scope, confirmedOnly: stationsOverlay.confirmedOnly };
  }
  // "on 20m digital": the scope at this window's band and mode, for the tooltips and the key.
  function stationsScopeText() {
    if (!window.WorkedOverlay || !stationsRoster) return '';
    var c = jpStationsContext();
    return WorkedOverlay.scopeText({ scope: stationsOverlay.scope, band: c.band, mode: c.mode }) +
      (stationsOverlay.confirmedOnly ? ', confirmed only' : '');
  }

  // Band Activity was emptied (Clear, a band or mode change, Stop): so is the list.
  function jpStationsClear() {
    if (mskPings) Msk144Pings.clear(mskPings); // MSK144 pings go with the decodes they belong to
    if (!jpStations) return;
    JtcatStations.clear(jpStations);
    renderStations();
  }
  // The Wanted filter keeps the stations with a needed mark (the button's
  // cycle: any, new country, new grid). The stream's other filters run on the
  // station's latest decode; the search also matches the columns the row
  // shows (call, calling, park, grid, country, state).
  function stationVisible(e, marks) {
    if (!JtcatStations.wantedMatch(marks, wantedFilter)) return false;
    if (!e.decode) return true;
    var c = classifyDecode(e.decode);
    c.upper = [e.call, e.calling, e.park ? e.park.ref : '', e.grid, e.entity, e.state, c.upper].join(' ').toUpperCase();
    c.stationMarks = marks;
    return decodeVisible(c);
  }
  function stationRowClass(e, marks) {
    var me = (myCallsign || '').toUpperCase();
    return 'jp-st-row' + (/^CQ\b/.test(e.calling) ? ' jp-st-cq' : '') + (me && e.calling === me ? ' jp-st-me' : '') +
      (marks && marks.needed ? ' jp-st-needed' : '');
  }
  function renderStations() {
    if (!stationsView || !stationsEl || !jpStations) return;
    var now = Date.now();
    var all = JtcatStations.list(jpStations, { sort: stationsSort, now: now });
    var mctx = stationsMarksCtx();
    var scopeText = stationsScopeText();
    var shown = [];
    for (var a = 0; a < all.length; a++) {
      var marks = JtcatStations.marksOf(all[a], mctx);
      if (stationVisible(all[a], marks)) shown.push({ e: all[a], marks: marks });
    }
    var html = '<div class="jp-st-row jp-st-head">' + DecodeRow.stationHeaderInner('jp', stationsSort) + '</div>';
    if (!all.length) html += '<div class="jp-empty">No stations heard yet</div>';
    else if (!shown.length) html += '<div class="jp-empty">' + (wantedFilter ? 'No station heard gives you anything new' : 'No stations match the current filter') + '</div>';
    for (var i = 0; i < shown.length; i++) {
      html += '<div class="' + stationRowClass(shown[i].e, shown[i].marks) + '" data-call="' + esc(shown[i].e.call) + '">' +
        DecodeRow.stationRowInner(shown[i].e, now, 'jp', { marks: shown[i].marks, scopeText: scopeText }) + '</div>';
    }
    html += '<div class="jp-st-key" aria-label="What the marks mean">' + DecodeRow.stationKeyHtml('jp', scopeText) + '</div>';
    var top = stationsEl.scrollTop;
    stationsEl.innerHTML = html;
    stationsEl.scrollTop = top;
  }
  // Once a second: drop the stations past the expiry, and move every Age on
  // in place (a full redraw between the two clicks of a double-click would
  // lose it).
  setInterval(function() {
    if (!stationsView || !jpStations) return;
    var now = Date.now();
    if (JtcatStations.expire(jpStations, now)) { renderStations(); return; }
    var rows = stationsEl.querySelectorAll('.jp-st-row[data-call]');
    for (var i = 0; i < rows.length; i++) {
      var e = jpStations.byCall[rows[i].getAttribute('data-call')];
      var age = rows[i].querySelector('.jp-st-age');
      if (e && age) age.textContent = DecodeRow.formatAge(now - e.lastHeard);
    }
  }, 1000);
  function stationFromEvent(ev) {
    var row = ev.target && ev.target.closest ? ev.target.closest('.jp-st-row[data-call]') : null;
    var e = row ? jpStations.byCall[row.getAttribute('data-call')] : null;
    return e && e.decode ? e : null;
  }
  if (stationsEl) {
    stationsEl.addEventListener('dblclick', function(ev) {
      var e = stationFromEvent(ev);
      if (e) onDecodeRowClick(e.decode);
    });
    stationsEl.addEventListener('contextmenu', function(ev) {
      var e = stationFromEvent(ev);
      if (e) openRowMenu(ev, e.decode);
    });
    stationsEl.addEventListener('click', function(ev) {
      var h = ev.target && ev.target.closest ? ev.target.closest('.jp-st-head [data-sort]') : null;
      if (!h) return;
      stationsSort = JtcatStations.normalizeSort(h.getAttribute('data-sort'));
      try { localStorage.setItem(STATIONS_SORT_LS_KEY, stationsSort); } catch (e) {}
      renderStations();
    });
  }
  function setBandView(toStations, save) {
    stationsView = !!toStations;
    bandActivity.hidden = stationsView;
    if (stationsEl) stationsEl.hidden = !stationsView;
    if (viewSelect) viewSelect.value = stationsView ? 'stations' : 'stream';
    if (save) { try { localStorage.setItem(VIEW_LS_KEY, stationsView ? 'stations' : 'stream'); } catch (e) {} }
    if (stationsView) renderStations();
    else bandActivity.scrollTop = bandActivity.scrollHeight;
  }
  if (viewSelect) viewSelect.addEventListener('change', function() { setBandView(viewSelect.value === 'stations', true); });
  function applyStationsExpiry(v, persist) {
    var n = JtcatStations.setExpiryMin(jpStations, v);
    if (stationsExpirySelect) stationsExpirySelect.value = String(n);
    if (persist) window.api.saveSettings({ jtcatStationsExpiryMin: n });
    renderStations();
  }
  if (stationsExpirySelect) stationsExpirySelect.addEventListener('change', function() { applyStationsExpiry(stationsExpirySelect.value, true); });
  setBandView(stationsView, false);

  function renderDecodes(data) {
    var results = data.results || [];
    var decodeSlot = data.slot || null; // slot the decoded audio was from
    var time = '';
    if (results.length > 0) {
      time = cycleBoundaryUtc();
      decodeLog.push({ time: time, results: results });
      if (decodeLog.length > 50) decodeLog.shift();
    }

    // Remove placeholder
    var empty = bandActivity.querySelector('.jp-empty');
    if (empty) empty.remove();

    if (!time) return;

    // Band Activity — append just this cycle (filtered + sorted exactly like
    // the rebuild path). Live decodes stay an efficient append; only toggles
    // pay for a full rebuild.
    appendBandCycle(time, results);
    updateHiddenNote();

    // My Activity + map plot — driven off the same filter so a hidden decode
    // doesn't leak into the map / My Activity (faithful to the original single
    // loop). Directed decodes always pass, so My Activity is unaffected by the
    // CQ/Wanted filters in practice.
    sortDecodes(results).forEach(function(d) {
      d.slot = decodeSlot; // attach slot so click handler knows which slot this station was on
      var c = classifyDecode(d);
      if (!decodeVisible(c)) return;

      if (c.isDirected) {
        var mEmpty = myActivity.querySelector('.jp-empty');
        if (mEmpty) mEmpty.remove();
        // My Activity inlines the cycle time per row instead of a separator
        // line (it's sparse — usually one entry per cycle, so a dedicated
        // header line just wastes vertical space). Band Activity keeps its
        // separators, where one header amortizes across many decodes.
        var myRow = buildBandRow(c);
        myRow.className = 'jp-row jp-directed';
        myRow.insertAdjacentHTML('afterbegin', '<span class="jp-time">' + time + '</span>');
        myActivity.appendChild(myRow);
      }

      plotDecode(d);
    });

    // Stations view: fold this cycle in (after the slot is stamped on each
    // decode, so a row click answers in the right slot).
    JtcatStations.addDecodes(jpStations, results, jpStationsContext());
    renderStations();

    clearOld();
    // Auto-scroll
    bandActivity.scrollTop = bandActivity.scrollHeight;
    myActivity.scrollTop = myActivity.scrollHeight;
  }

  // --- Event handlers ---
  // A QSO was logged: decodes already drawn stop showing that station as a
  // new call / grid / DXCC (the flags are stamped once, at decode time).
  if (window.api.onJtcatWorkedUpdate) window.api.onJtcatWorkedUpdate(function(w) {
    var n = 0;
    for (var i = 0; i < decodeLog.length; i++) n += DecodeRow.clearWorkedFlags(decodeLog[i].results, w);
    if (n) rebuildBandActivity();
    // The Stations list holds decodes the stream may have dropped already.
    if (jpStations) { DecodeRow.clearWorkedFlags(JtcatStations.decodesOf(jpStations), w); renderStations(); }
    // My Activity rows are not rebuilt from the log; drop their badges in place.
    var call = String(w.call || '').toUpperCase(), grid = String(w.grid || '').toUpperCase().slice(0, 4);
    myActivity.querySelectorAll('.jp-badge-call, .jp-badge-grid, .jp-badge-dxcc').forEach(function(b) {
      if ((call && b.getAttribute('data-call') === call) || (grid && b.getAttribute('data-grid') === grid) ||
          (w.entity && b.getAttribute('data-entity') === w.entity)) b.remove();
    });
  });

  window.api.onJtcatDecode(function(data) {
    // Keep our cached callsign current from the authoritative copy main stamps
    // on every batch, so classification never runs against a stale/empty call
    // (the original "reply to my CQ → grid instead of report" trigger).
    // During a Guest Pass this is the pass's station call (main onAirCall).
    if (data && data.myCall) { myCallsign = data.myCall.toUpperCase(); jttyMyCall = myCallsign; updateCqPreview(); }
    // MSK144 (#685): the period's batch updates the pings already on screen.
    if (data && data.mode === 'MSK144') { mskOnBatch(data); return; }
    renderDecodes(data);
    // NOTE: do NOT set "Sync: OK" here. Decodes arriving says nothing about
    // the PC clock — the real sync status comes from the NTP monitor via
    // onJtcatClock below. (K3SBP 2026-06-10: old code lit "Sync: OK" on every
    // cycle even with the clock 10 s off UTC and 0 decodes.)
  });

  // Spot-list highlight push from the main renderer. Rebuild the Map, then
  // re-tag already-rendered rows in place so existing decodes recolor
  // instantly when the user flips a filter in the main spot table.
  if (window.api.onJtcatSpotsHighlight) {
    window.api.onJtcatSpotsHighlight(function(data) {
      spottedCalls.clear();
      var calls = (data && data.calls) || [];
      for (var i = 0; i < calls.length; i++) {
        var c = calls[i];
        if (!c || !c.call) continue;
        spottedCalls.set(String(c.call).toUpperCase(), { isNewPark: !!c.isNewPark, reference: c.reference || '' });
      }
      // Repaint existing rows — iterate both band-activity and my-activity
      // because both may hold matching decodes.
      [bandActivity, myActivity].forEach(function(container) {
        if (!container) return;
        var rows = container.querySelectorAll('.jp-row');
        rows.forEach(function(row) {
          var msg = row.querySelector('.jp-msg');
          if (!msg) return;
          // Extract the DX call from the message (token 1 for CQ, token 1
          // for direct — good enough heuristic for FT8/FT4 grammar).
          var parts = (msg.textContent || '').trim().split(/\s+/);
          var dxCall = '';
          if (parts[0] === 'CQ') dxCall = parts[1] === 'DX' ? parts[2] : parts[1];
          else dxCall = parts[1] || '';
          if (!dxCall) { row.classList.remove('jp-spotted', 'jp-new-park'); return; }
          var match = spottedCalls.get(dxCall.toUpperCase());
          row.classList.toggle('jp-spotted', !!(match && !match.isNewPark));
          row.classList.toggle('jp-new-park', !!(match && match.isNewPark));
          if (match && match.reference) row.title = 'Spotted at ' + match.reference + (match.isNewPark ? ' (new park)' : '');
          else if (!match) row.removeAttribute('title');
        });
      });
    });
  }

  window.api.onJtcatCycle(function(data) {
    if (data.mode === 'MSK144') { mskOnCycle(data); return; }
    if (data.mode === 'FT2') {
      cycleEl.textContent = 'FT2';
      cycleEl.className = 'jtcat-cycle';
    } else {
      cycleEl.textContent = data.slot === 'even' ? 'E' : data.slot === 'odd' ? 'O' : '--';
      cycleEl.className = 'jtcat-cycle' + (data.slot === 'even' ? ' jtcat-slot-even' : data.slot === 'odd' ? ' jtcat-slot-odd' : '');
    }
  });

  var lastClockState = null; // last offset the monitor reported (set in applyClock)
  window.api.onJtcatStatus(function(data) {
    if (data && data.state === 'running') setEngineStopped(false);
    // Engine stopped. Clear the sync readout for an OK/unknown clock, BUT keep a
    // bad/warn banner up — the clock is still wrong and must be fixed before the
    // next run, so engine restarts (e.g. a SmartSDR/AetherSDR handoff cycling
    // the engine) must not flicker the warning away.
    if (data && data.state === 'stopped') {
      if (lastClockState && (lastClockState.level === 'bad' || lastClockState.level === 'warn')) {
        applyClock(lastClockState);
      } else {
        applyClock(null);
      }
    }
  });

  // --- Real clock-sync indicator + notice banner ---
  // Driven by the NTP offset monitor in main (jtcat-clock). FT8 is time-locked,
  // so a PC clock off by more than ~1 s silently kills decoding even though the
  // audio and waterfall look perfect.
  var clockBanner   = document.getElementById('jp-clock-banner');
  var clockMsg      = document.getElementById('jp-clock-msg');
  var clockSyncBtn  = document.getElementById('jp-clock-sync');
  var clockSetBtn   = document.getElementById('jp-clock-settings');
  var clockReBtn    = document.getElementById('jp-clock-recheck');
  var clockBannerHideTimer = null;

  // The banner's face is one of three classes (styled in jtcat-popout.html),
  // never an inline colour — so the buttons' contrast follows the face.
  function setClockBannerLevel(level) {
    if (!clockBanner) return;
    clockBanner.classList.remove('bad', 'warn', 'ok');
    clockBanner.classList.add(level);
  }

  function fmtOffset(ms) {
    return (ms > 0 ? '+' : '') + (ms / 1000).toFixed(1) + 's';
  }

  function applyClock(d) {
    if (!syncEl) return;
    // Only the buttons this OS can honour (main's canFix / canOpenSettings, lib/ntp.js).
    if (d && clockSyncBtn) clockSyncBtn.style.display = d.canFix === false ? 'none' : '';
    if (d && clockSetBtn) clockSetBtn.style.display = d.canOpenSettings === false ? 'none' : '';
    lastClockState = d; // remembered so engine-stop can keep a bad banner up
    syncEl.classList.remove('jtcat-synced');
    syncEl.style.color = '';
    if (clockBanner) clockBanner.classList.add('hidden');

    if (!d) { syncEl.textContent = 'Sync: —'; return; }

    if (d.level === 'unknown') {
      // NTP unreachable — don't claim bad, just show we couldn't check.
      syncEl.textContent = 'Sync: ? (no NTP)';
      syncEl.style.color = '#888';
      syncEl.title = 'Could not reach an NTP server to measure clock offset' + (d.error ? ' (' + d.error + ')' : '');
      return;
    }

    var off = fmtOffset(d.offsetMs || 0);
    syncEl.title = 'PC clock offset vs ' + (d.server || 'NTP') + ': ' + off;

    if (d.level === 'ok') {
      syncEl.textContent = 'Sync: OK';
      syncEl.classList.add('jtcat-synced');
      if (d.rebaselined && clockBanner && clockMsg) {
        clockMsg.textContent = '✓ Clock corrected — FT8 timing re-baselined, decoding resumed.';
        setClockBannerLevel('ok');
        clockBanner.classList.remove('hidden');
        clearTimeout(clockBannerHideTimer);
        clockBannerHideTimer = setTimeout(function () { clockBanner.classList.add('hidden'); }, 6000);
      }
      return;
    }

    // warn / bad — light the indicator and raise the banner.
    //
    // The message names the ASYMMETRY, because that is the whole trap: a
    // clock under a second out decodes everything perfectly, so the operator
    // sees a busy band and concludes the station is fine while nobody comes
    // back to a single call. Telling them "decoding may be unreliable" —
    // which is what this said — actively teaches the wrong test, since their
    // decoding looks great. K3SBP lost two weeks to exactly that.
    var bad = d.level === 'bad';
    syncEl.textContent = 'Sync: ' + off + (bad ? ' ✕' : ' ⚠');
    syncEl.style.color = bad ? '#e94560' : '#f0a500';
    if (clockBanner && clockMsg) {
      var deaf = Math.abs(d.offsetMs || 0) >= 2000;
      clockMsg.textContent = bad
        ? '⚠ PC clock is ' + off + ' off UTC — stations you call will NOT decode you, so nobody answers.'
          + (deaf ? ' Your own decoding will fail too.' : ' You will still decode them normally, which is why this is easy to miss.')
        : '⚠ PC clock is ' + off + ' off UTC — you will decode fine, but weaker stations may not decode YOU. Sync recommended.';
      setClockBannerLevel(bad ? 'bad' : 'warn');
      clockBanner.classList.remove('hidden');
    }
  }

  if (window.api.onJtcatClock) window.api.onJtcatClock(applyClock);

  if (clockSetBtn && window.api.jtcatOpenTimeSettings) {
    clockSetBtn.addEventListener('click', function() { window.api.jtcatOpenTimeSettings(); });
  }
  if (clockReBtn && window.api.jtcatCheckClock) {
    clockReBtn.addEventListener('click', function() {
      if (clockMsg) clockMsg.textContent = 'Checking clock…';
      window.api.jtcatCheckClock().then(function(c) { if (c) applyClock(c); });
    });
  }
  if (clockSyncBtn && window.api.jtcatSyncClock) {
    clockSyncBtn.addEventListener('click', function() {
      if (clockMsg) clockMsg.textContent = 'Syncing clock…';
      window.api.jtcatSyncClock().then(function(res) {
        if (res && res.clock) applyClock(res.clock);
        if (res && res.sync && !res.sync.success && clockMsg) {
          // w32tm failed (usually: not Administrator). Tell the user, and the
          // "Time settings…" button is right there as the no-admin path.
          clockMsg.textContent = '⚠ ' + (res.sync.message || 'Sync failed') + ' — use “Time settings…”.';
        }
      });
    });
  }

  // Fetch whatever the monitor last measured (the engine may already have been
  // running before this popout opened, so we won't get a fresh broadcast).
  if (window.api.jtcatGetClock) {
    window.api.jtcatGetClock().then(function(c) { if (c) applyClock(c); });
  }

  // PTT mode indicator: shown only when it is a warning. CAT keying is the
  // normal case and was a permanent "PTT: CAT" chip (K3SBP 2026-10-18); with
  // no CAT link the radio must key itself on VOX, which is worth saying.
  var pttModeEl = document.getElementById('jp-ptt-mode');
  if (window.api.onCatStatus) {
    window.api.onCatStatus(function(s) {
      if (!pttModeEl) return;
      if (s.connected || s.wsjtxMode) {
        pttModeEl.textContent = 'PTT: CAT';
        pttModeEl.classList.remove('is-vox');
        pttModeEl.classList.add('is-cat');
        pttModeEl.title = 'PTT via CAT command';
        pttModeEl.style.display = 'none';
      } else {
        pttModeEl.textContent = 'PTT: VOX';
        pttModeEl.classList.remove('is-cat');
        pttModeEl.classList.add('is-vox');
        pttModeEl.title = 'No CAT connected — enable VOX on your radio';
        pttModeEl.style.display = '';
      }
    });
  }

  // Radio frequency display
  var radioFreqEl = document.getElementById('jp-radio-freq');
  if (window.api.onCatFrequency) {
    window.api.onCatFrequency(function(hz) {
      if (!radioFreqEl || !hz) return;
      radioFreqEl.textContent = FreqDots.hzMhz(hz);
      radioHz = hz;
      syncBandMode();
    });
  }
  if (window.api.onCatMode) window.api.onCatMode(function(m) { radioMode = String(m || ''); syncBandMode(); });

  // Stopped from outside this window (a voice or CW spot tuned the radio away,
  // a phone pressed Stop). The window stays open, says so, and the picker
  // starts the engine again.
  var engineStopped = false, radioHz = 0, radioMode = '';
  function setEngineStopped(on) {
    if (engineStopped === on) return;
    engineStopped = on;
    document.body.classList.toggle('jp-engine-stopped', on);
    if (on) {
      decodeLog = [];
      jpStationsClear();
      bandActivity.innerHTML = '<div class="jp-empty">Stopped</div>';
    }
    syncBandMode();
    if (pkIsOpen()) pkRender();
  }
  if (window.api.onJtcatEngineStopped) window.api.onJtcatEngineStopped(function() { setEngineStopped(true); });

  // PSK31 and JTTY are transceive keyboard modes: the audio frequency IS
  // both directions, the pane's own sync (pskSyncFreq / jttySyncFreq) owns
  // the ordering with the engine, and a split marker makes no sense.
  function isKeyboardMode() { return modeSelect.value === 'PSK31' || modeSelect.value === 'JTTY'; }

  // Idle JTTY moved bands at sunrise/sunset: select that band here, so the
  // window, the radio and the band menu agree (the marker row arrives on the
  // JTTY row stream).
  if (window.api.onJtcatIdleQsy) window.api.onJtcatIdleQsy(function(d) {
    if (!d || !d.band) return;
    var btn = document.querySelector('.jp-band-opt[data-band="' + d.band + '"]');
    if (btn && modeSelect.value === 'JTTY') selectBand(btn, true);
  });

  // A TX frequency the mobile device set. The keyboard panes keep their own
  // copy and push it back on every mode change and save it on every Send, so
  // they MUST adopt it — the tx-status re-anchor below skips them, and a move
  // they never heard about was reverted (K3SBP 2026-10-19, JTTY stuck at
  // 1500 Hz). Transceive modes move RX with it, like a waterfall click.
  if (window.api.onJtcatTxFreqSet) window.api.onJtcatTxFreqSet(function(data) {
    var hz = data && Math.round(Number(data.hz));
    if (!hz) return;
    if (kbFreqHz.hasOwnProperty(data.mode)) kbFreqHz[data.mode] = hz;
    if (data.mode && data.mode !== modeSelect.value) return;
    jpTxFreqHz = hz;
    if (isKeyboardMode()) {
      jpRxFreqHz = hz;
      window.api.jtcatSetRxFreq(hz);
      if (modeSelect.value === 'PSK31') updatePskStatus(hz, null, null);
    }
    txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    // The shack moved a JTTY CQ to the clearest spot: say so by the composer.
    if (data.note && data.mode === 'JTTY' && typeof jttyNoteFreq === 'function') jttyNoteFreq(String(data.note).replace('%F', String(hz)));
  });

  window.api.onJtcatTxStatus(function(data) {
    // Re-anchor the TX display to ENGINE truth. The label/marker were pure
    // renderer-optimism before, so with Hold TX Freq on they could show a
    // frequency the engine never accepted (KF0U 2026-07-17). txFreq rides
    // every tx/rx status; skip per-slice statuses (multi panes have their
    // own markers) and the keyboard modes (their sync owns that ordering).
    if (data.txFreq && !data.sliceId && !isKeyboardMode() && jpTxFreqHz !== data.txFreq) {
      jpTxFreqHz = data.txFreq;
      txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    }
    // A CQ has no partner to listen to, so RX comes to our own frequency —
    // replies arrive there. Without this the RX marker (and the engine's RX
    // focus) stayed on the last QSO partner's offset after every QSO.
    if (data.state === 'tx' && data.txFreq && !data.sliceId && !isKeyboardMode()
        && /^CQ\s/.test(data.message || '') && jpRxFreqHz !== data.txFreq) {
      jpRxFreqHz = data.txFreq;
      window.api.jtcatSetRxFreq(data.txFreq);
    }
    transmitting = data.state === 'tx';
    if (isMskMode()) mskRenderStatus();
    rxTxEl.textContent = transmitting ? 'TX' : 'RX';
    rxTxEl.style.color = transmitting ? '#e94560' : '';
    // Highlight the TX waterfall pane in multi-slice mode
    if (multiActive) {
      document.querySelectorAll('.jp-wf-pane.wf-tx-active').forEach(function(el) { el.classList.remove('wf-tx-active'); });
      if (transmitting && data.sliceId) {
        for (var p of multiWfPanes) {
          if (p.sliceId === data.sliceId) {
            p.canvas.parentElement.classList.add('wf-tx-active');
            break;
          }
        }
      }
    }
    // Draw TX arc to the station we're working
    if (transmitting && qsoState && qsoState.call && myCallsign) {
      drawQsoArc(myCallsign, qsoState.call);
    }
    // Pulse the active QSO step when transmitting
    qsoSteps.querySelectorAll('.step-pulsing').forEach(function(el) { el.classList.remove('step-pulsing'); });
    if (transmitting) {
      var active = qsoSteps.querySelector('.step-current.step-tx');
      if (active) active.classList.add('step-pulsing');
    }
    if (transmitting && data.message) {
      setTxMsgDisplay(data.message);
      // Add TX row — prefixed with a .jp-cycle-sep so pruneCyclePanel() can
      // evict it like any decode cycle. Without the separator the row is
      // orphaned and accumulates forever (one per TX slot). (78hawkeye, PR #54.)
      var txTime = cycleBoundaryUtc();
      // df = the offset THIS slot went out on (txFreq is stamped at key-down),
      // not the slider now: a late reply after a move still lines up (#503).
      // MSK144 (#685): T, dB, DF cells; it always sends at 1500 Hz.
      var txRowHtml = isMskMode() ? DecodeRow.mskTxRowInner(data.message, 'jp') : DecodeRow.txRowInner(data.message, 'jp', data.txFreq, '--');
      var baEmpty = bandActivity.querySelector('.jp-empty');
      if (baEmpty) baEmpty.remove();
      var baSep = document.createElement('div');
      baSep.className = 'jp-cycle-sep';
      baSep.textContent = txTime + ' UTC';
      bandActivity.appendChild(baSep);
      var row = document.createElement('div');
      row.className = 'jp-row jp-tx';
      row.innerHTML = txRowHtml;
      bandActivity.appendChild(row);
      bandActivity.scrollTop = bandActivity.scrollHeight;
      // Also add TX row to My Activity — but inline the time per row (no
      // separator line) to match the directed-decode rows in this pane.
      var mEmpty = myActivity.querySelector('.jp-empty');
      if (mEmpty) mEmpty.remove();
      var myTxRow = document.createElement('div');
      myTxRow.className = 'jp-row jp-tx';
      myTxRow.innerHTML = '<span class="jp-time">' + txTime + '</span>' + txRowHtml;
      myActivity.appendChild(myTxRow);
      myActivity.scrollTop = myActivity.scrollHeight;
    }
  });

  // --- QSO state from main process ---
  window.api.onJtcatQsoState(function(data) {
    if (!data || data.phase === 'idle') {
      qsoState = null;
    } else if (data.phase === 'error') {
      qsoState = null;
      setTxOnState(false);
      cqBtn.classList.remove('active');
      setTxMsgDisplay(data.error || 'Error');
      if (data.txRefused || data.followRadio) {
        txErrorMessage.textContent = data.error || 'TX stopped';
        txErrorFollow.hidden = !data.followRadio || !window.api.jtcatFollowRadio;
        txError.hidden = false;
      } else {
        showJtcatErrorToast(data.error || 'TX stopped');
      }
      // The retry cap stopped a QSO whose RR73 never came: not logged (#807).
      // Send 73 puts the 73 on the air, which logs it. Stays up for a minute.
      if (data.send73) {
        var sb = document.createElement('button');
        sb.className = 'jp-toast-action';
        sb.textContent = 'Send 73';
        sb.addEventListener('click', function(e) {
          e.stopPropagation();
          window.api.jtcatSkipPhase({ unconfirmed: true });
          qsoToast.classList.remove('visible');
          qsoToast.classList.remove('error');
        });
        qsoToast.appendChild(sb);
        if (qsoToastTimer) clearTimeout(qsoToastTimer);
        qsoToastTimer = setTimeout(function() {
          qsoToast.classList.remove('visible');
          qsoToast.classList.remove('error');
          delete qsoToast.dataset.errorToast;
        }, 60000);
      }
      renderQsoTracker();
      return;
    } else {
      qsoState = data;
      // Draw arc to QSO partner — direction based on current phase
      if (qsoState.call && myCallsign) {
        if (qsoState.grid) registerStation(qsoState.call, qsoState.grid);
        // RX phases mean we just heard them -> arc goes them->us
        // TX phases mean we're about to send -> arc goes us->them
        var rxPhases = { 'cq-reply': 1, 'cq-r+rpt': 1, 'rpt-rx': 1, 'rr73-rx': 1 };
        var theyAreSource = rxPhases[qsoState.phase];
        if (theyAreSource) {
          drawQsoArc(qsoState.call, myCallsign);
        } else {
          drawQsoArc(myCallsign, qsoState.call);
        }
      }
    }
    renderQsoTracker();
    // Sync CQ button active state
    var cqActive = qsoState && qsoState.mode === 'cq' && qsoState.phase !== 'done';
    cqBtn.classList.toggle('active', !!cqActive);
    // Keep TX msg in sync
    if (qsoState && qsoState.txMsg) setTxMsgDisplay(qsoState.txMsg);
    else if (!qsoState) setTxMsgDisplay('\u2014');
    // Sync TX button state
    if (qsoState && qsoState.phase !== 'done') setTxOnState(true);
    if (qsoState && qsoState.phase === 'done') setTxOnState(false);
  });

  // --- QSO Logged notification ---
  var txError = document.getElementById('jp-tx-error');
  var txErrorMessage = document.getElementById('jp-tx-error-message');
  var txErrorFollow = document.getElementById('jp-tx-error-follow');
  txErrorFollow.addEventListener('click', function() { window.api.jtcatFollowRadio(); });
  document.getElementById('jp-tx-error-dismiss').addEventListener('click', function() {
    txError.hidden = true;
  });

  var qsoToast = document.getElementById('jp-qso-toast');
  var qsoToastTimer = null;

  // QSO logged: a card in the middle of the window, 6 s (Casey 2026-11-11).
  // A newer QSO replaces it; it never takes focus. Edit in log opens the main
  // window, where the log is; OK just closes it.
  var qsoCard = document.getElementById('jp-qso-card');
  var qsoCardTimer = null;
  function hideQsoCard() {
    if (qsoCardTimer) { clearTimeout(qsoCardTimer); qsoCardTimer = null; }
    qsoCard.classList.remove('visible');
  }
  window.api.onJtcatQsoLogged(function(data) {
    hideQsoCard();
    document.getElementById('jp-qso-card-call').textContent = data.callsign || '';
    // The park(s) it was logged at; the note names any read from the
    // activator's own spot comment (main.js jtcatWriteLog, lib/nfer-refs.js).
    document.getElementById('jp-qso-card-parks').textContent = data.parksText || '';
    document.getElementById('jp-qso-card-note').textContent = data.parksNote || '';
    var sub = [data.band, data.mode];
    if (data.rstSent) sub.push('sent ' + data.rstSent);
    if (data.rstRcvd) sub.push('rcvd ' + data.rstRcvd);
    sub.push(data.grid);
    document.getElementById('jp-qso-card-sub').textContent = sub.filter(Boolean).join(' · ');
    // Today's count, the toolbar's TODAY number with this QSO in it (main.js
    // jtcatWriteLog, lib/qsos-today.js). None from an older shack: no band.
    var countN = window.QsosToday ? QsosToday.cardCount(data) : null;
    var countBand = document.getElementById('jp-qso-card-count');
    countBand.hidden = countN === null;
    if (countN !== null) {
      document.getElementById('jp-qso-card-count-n').textContent = QsosToday.countText(countN);
      document.getElementById('jp-qso-card-count-l').textContent = QsosToday.cardLabel(countN);
      countBand.setAttribute('aria-label', QsosToday.cardText(countN) + ', UTC'); // one phrase for a screen reader
    }
    void qsoCard.offsetWidth; // restart the countdown bar for a QSO that replaces one on screen
    qsoCard.classList.add('visible');
    qsoCardTimer = setTimeout(hideQsoCard, 6000);
  });
  document.getElementById('jp-qso-card-edit').addEventListener('click', function() { hideQsoCard(); window.api.focusMain(); });
  document.getElementById('jp-qso-card-ok').addEventListener('click', hideQsoCard);

  qsoToast.addEventListener('click', function() {
    if (qsoToastTimer) clearTimeout(qsoToastTimer);
    qsoToast.classList.remove('visible');
    qsoToast.classList.remove('error');
    qsoToast.classList.remove('info');
    // Focus main POTACAT window — QSO log is there (only meaningful for
    // the success toast; clicking an error toast just dismisses it).
    if (!qsoToast.dataset.errorToast) window.api.focusMain();
    delete qsoToast.dataset.errorToast;
  });

  // Shared "TX stopped / something went wrong" toast. Reuses jp-qso-toast
  // with the .error variant so we don't introduce a second floating UI
  // element. Stays up longer than the success toast (8s vs 5s) since the
  // user may need a moment to read why TX gave up.
  function showJtcatErrorToast(message, sub) {
    if (qsoToastTimer) clearTimeout(qsoToastTimer);
    qsoToast.innerHTML = esc(message) +
      (sub ? '<div class="jp-toast-sub">' + esc(sub) + '</div>' : '');
    qsoToast.classList.remove('info'); // #857's one-time note
    qsoToast.classList.add('visible');
    qsoToast.classList.add('error');
    qsoToast.dataset.errorToast = '1';
    qsoToastTimer = setTimeout(function() {
      qsoToast.classList.remove('visible');
      qsoToast.classList.remove('error');
      delete qsoToast.dataset.errorToast;
    }, 8000);
  }

  // Non-blocking dupe warning (orange) — "already worked, calling anyway".
  // Informational only: the reply proceeds; the operator can Halt TX.
  function showJtcatWarnToast(message, sub) {
    if (qsoToastTimer) clearTimeout(qsoToastTimer);
    qsoToast.innerHTML = esc(message) +
      (sub ? '<div class="jp-toast-sub">' + esc(sub) + '</div>' : '');
    qsoToast.classList.remove('info'); // #857's one-time note
    qsoToast.classList.add('visible');
    qsoToast.classList.add('warn');
    qsoToast.dataset.errorToast = '1'; // suppress the click-focuses-main behavior
    qsoToastTimer = setTimeout(function() {
      qsoToast.classList.remove('visible');
      qsoToast.classList.remove('warn');
      delete qsoToast.dataset.errorToast;
    }, 6000);
  }
  // #463: macOS refuses POTACAT the microphone (the main window keeps it until sound arrives).
  if (window.api.onMacMicNotice) {
    window.api.onMacMicNotice(function(d) {
      if (d && d.show && d.message) showJtcatWarnToast(d.message);
    });
  }
  if (window.api.onJtcatDupeWarning) {
    window.api.onJtcatDupeWarning(function(data) {
      showJtcatWarnToast((data && data.message) || 'Already worked', data && data.sub);
    });
  }
  // Stalled-QSO closeout notice — the QSO hit the tries cap with reports
  // exchanged both ways, so main logged it and is sending a final 73.
  // Orange info toast, NOT the error path (which would clear the QSO state
  // out from under the courtesy leg). Arrives after the green Logged toast
  // and takes over the shared slot.
  if (window.api.onJtcatQsoNotice) {
    window.api.onJtcatQsoNotice(function(data) {
      showJtcatWarnToast((data && data.message) || 'QSO closed out');
    });
  }

  // --- Spot Target banner (Table-view FT8/FT4 spot click → auto-call) ---
  // States from main's jtcat-spot-target broadcast: armed (waiting + Call now
  // gated on having heard them at least once — parity is unknowable before
  // that), engaged (calling), cleared (per-reason toast). The banner's
  // Cancel/Call now buttons round-trip through main so state stays single-
  // sourced.
  var spotTargetBanner = document.getElementById('jp-spot-target-banner');
  var spotTargetMsg = document.getElementById('jp-spot-target-msg');
  var spotTargetCallNowBtn = document.getElementById('jp-spot-target-callnow');
  var spotTargetCancelBtn = document.getElementById('jp-spot-target-cancel');
  // Sync the popout's mode select + band button to the target's spot. The
  // mode-change dispatch reuses the existing handler (updateBandFreqs →
  // jtcatSetMode → persist → selectBand on the active button), which fixes
  // the long-standing "FT4 spot with popout already open in FT8" gap. All
  // checks are mismatch-gated so the heard-refresh broadcasts every cycle
  // are no-ops here. A stopped engine (a voice spot QSY stops it) also goes
  // through selectBand, which starts it, even on the same band and mode
  // (VK4KTW #804); once started, the refreshes are no-ops again.
  function spotTargetResync(data) {
    if (!data.mode || !data.freqKhz) return;
    // JS8 is its own window now — it was removed from this popout's mode
    // selector, so a JS8 spot must not try to set (and blank) the FT8 mode
    // here. It belongs to the JS8 window.
    if (data.mode === 'JS8') return;
    var btns = document.querySelectorAll('.jp-band-opt');
    var bestBtn = null, bestDist = Infinity;
    btns.forEach(function(btn) {
      var d = Math.abs(parseInt(btn.dataset.freq, 10) - data.freqKhz);
      if (d < bestDist) { bestDist = d; bestBtn = btn; }
    });
    if (!bestBtn) return;
    var activeBtn = document.querySelector('.jp-band-opt.active');
    if (modeSelect.value !== data.mode) {
      btns.forEach(function(b) { b.classList.remove('active'); });
      bestBtn.classList.add('active');
      modeSelect.value = data.mode;
      modeSelect.dispatchEvent(new Event('change'));
    } else if (activeBtn !== bestBtn || engineStopped) {
      selectBand(bestBtn, true);
    }
  }
  if (window.api.onJtcatSpotTarget) {
    window.api.onJtcatSpotTarget(function(data) {
      if (!data) return;
      if (data.notice) showJtcatWarnToast(data.notice);
      if (data.status === 'cleared') {
        if (spotTargetBanner) spotTargetBanner.classList.add('hidden');
        if (data.reason === 'worked') showJtcatWarnToast('Worked ' + data.call + ' — spot target cleared');
        else if (data.reason === 'expired') showJtcatWarnToast('Spot target ' + data.call + ' expired — not heard for 10 minutes');
        else if (data.reason === 'qsy') showJtcatWarnToast('Spot target ' + data.call + ' cleared — band or mode changed');
        else if (data.reason === 'run') showJtcatWarnToast('Spot target ' + data.call + ' cleared — Run mode started');
        return;
      }
      if (!spotTargetBanner) return;
      spotTargetBanner.classList.remove('hidden');
      if (data.status === 'engaged') {
        spotTargetMsg.textContent = 'Spot target ' + data.call + ' — calling';
        if (spotTargetCallNowBtn) spotTargetCallNowBtn.disabled = true;
        if (data.trigger) {
          showJtcatWarnToast(
            data.trigger === 'manual' ? 'Calling ' + data.call + ' now' : 'Heard ' + data.call + ' — calling',
            data.holdTx ? 'Hold TX on — calling on your held offset, not their frequency' : undefined);
        }
        return;
      }
      // armed
      var heardTxt = data.heard
        ? ' — last heard ' + data.heard.agoSec + 's ago (' + (data.heard.slot || '?') + ' slot)'
        : '';
      spotTargetMsg.textContent = 'Spot target ' + data.call + ' — waiting for their CQ or QSO end' + heardTxt;
      if (spotTargetCallNowBtn) {
        spotTargetCallNowBtn.disabled = !data.heard;
        spotTargetCallNowBtn.title = data.heard
          ? 'Call the target immediately using the slot and frequency from the last time they were heard'
          : 'Not heard yet — odd/even slot unknown';
      }
      spotTargetResync(data);
    });
  }
  if (spotTargetCancelBtn) {
    spotTargetCancelBtn.addEventListener('click', function() {
      if (window.api.jtcatSpotTargetClear) window.api.jtcatSpotTargetClear();
      if (spotTargetBanner) spotTargetBanner.classList.add('hidden');
    });
  }
  if (spotTargetCallNowBtn) {
    spotTargetCallNowBtn.addEventListener('click', function() {
      if (!spotTargetCallNowBtn.disabled && window.api.jtcatSpotTargetCallNow) window.api.jtcatSpotTargetCallNow();
    });
  }

  // --- Countdown timer + cycle progress bar (bottom status strip) ---
  var cycleFillEl = document.getElementById('jp-cycle-fill');
  setInterval(function() {
    var mode = modeSelect.value;
    if (mode === 'PSK31' || mode === 'JTTY') {
      // Continuous mode — no periods. During a one-shot Send the bar sweeps
      // across the transmission (main reports the exact buffer duration in
      // tx-status durMs) and the big countdown shows seconds remaining;
      // idle RX shows a green empty bar and an em dash. (Casey 2026-07-14:
      // the first cut just went solid red with no time estimate.)
      if (transmitting && pskTxDurMs > 0) {
        var pskEl = Date.now() - pskTxT0;
        var pskFrac = Math.max(0, Math.min(1, pskEl / pskTxDurMs));
        countdownEl.textContent = Math.max(0, Math.ceil((pskTxDurMs - pskEl) / 1000)) + 's';
        if (cycleFillEl) {
          cycleFillEl.style.width = (pskFrac * 100).toFixed(1) + '%';
          cycleFillEl.classList.add('tx');
        }
      } else {
        countdownEl.textContent = '—';
        if (cycleFillEl) {
          cycleFillEl.style.width = transmitting ? '100%' : '0%';
          cycleFillEl.classList.toggle('tx', !!transmitting);
        }
      }
      return;
    }
    var cycleSec = mode === 'MSK144' ? mskSt.trSec : mode === 'WSPR' ? 120 : mode === 'FT2' ? 3.8 : mode === 'FT4' ? 7.5 : 15; // JS8 Normal shares FT8's 15

    var cycleMs = cycleSec * 1000;
    var msInto = Date.now() % cycleMs;
    var remaining = (cycleMs - msInto) / 1000;
    countdownEl.textContent = (remaining < 10 ? remaining.toFixed(1) : Math.ceil(remaining)) + 's';
    // WSJT-X-style period progress — green while receiving, red while our
    // transmitter is keyed. Readable from across the shack without digits.
    if (cycleFillEl) {
      cycleFillEl.style.width = ((msInto / cycleMs) * 100).toFixed(1) + '%';
      cycleFillEl.classList.toggle('tx', !!transmitting);
    }
    if (mode === 'WSPR') updateWsprNext(msInto, remaining);
    if (mode === 'MSK144') mskTickCount(Date.now() - msInto);
  }, 200);

  // FT2 dial frequencies (kHz) per band — from IU8LMC published table
  var FT2_BAND_FREQS = {
    '160m': 1843, '80m': 3578, '60m': 5360, '40m': 7052, '30m': 10144,
    '20m': 14084, '17m': 18108, '15m': 21144, '12m': 24923, '10m': 28184,
    '2m': 144184,
  };
  // FT4 dial frequencies (kHz) per band
  var FT4_BAND_FREQS = {
    '160m': 1840, '80m': 3568, '60m': 5357, '40m': 7047.5, '30m': 10140,
    '20m': 14080, '17m': 18104, '15m': 21140, '12m': 24919, '10m': 28180,
    '6m': 50318, '2m': 144170,
  };
  var FT8_BAND_FREQS = {
    '160m': 1840, '80m': 3573, '60m': 5357, '40m': 7074, '30m': 10136,
    '20m': 14074, '17m': 18100, '15m': 21074, '12m': 24915, '10m': 28074,
    '6m': 50313, '2m': 144174, '1.25m': 222065, '70cm': 432174, '23cm': 1296174,
  };
  // WSPR USB dial frequencies (kHz) — the radio tunes here; signals sit
  // 1400–1600 Hz above. Matches lib/wspr/bands.js.
  var WSPR_BAND_FREQS = {
    '160m': 1836.6, '80m': 3568.6, '60m': 5287.2, '40m': 7038.6, '30m': 10138.7,
    '20m': 14095.6, '17m': 18104.6, '15m': 21094.6, '12m': 24924.6, '10m': 28124.6,
    '6m': 50293.0, '2m': 144489.0,
  };
  // PSK31 USB dial frequencies (kHz) — the conventional PSK watering holes.
  // Activity sits 0.5–2.5 kHz above the dial; the default 1500 Hz audio
  // center lands mid-sub-band. (40m: 7070 is the Americas convention;
  // 7040 remains common in EU — click the waterfall or type a freq to move.)
  var PSK_BAND_FREQS = {
    '160m': 1838, '80m': 3580, '60m': 5357, '40m': 7070, '30m': 10142,
    '20m': 14070, '17m': 18100, '15m': 21070, '12m': 24920, '10m': 28120,
    '6m': 50291,
  };
  // JTTY USB dial frequencies (kHz): the "very preliminary" list the WSJT
  // team published with 3.2.0-rc1 (2026-09-23), 14090 being the main meeting
  // place. NOT the RTTY sub-band edges — 14080 is FT4's dial, and the first
  // live test here found only 7.5 s FT4 bursts there (Casey 2026-10-04).
  // 60 m has no published dial; the PSK/JS8 channel is used. Expect these to
  // move if JTTY catches on.
  var JTTY_BAND_FREQS = {
    '160m': 1838, '80m': 3575, '60m': 5357, '40m': 7090, '30m': 10140,
    '20m': 14090, '17m': 18100, '15m': 21090, '12m': 24920, '10m': 28090,
    '6m': 50160, '2m': 144160,
  };
  // JS8 dial frequencies (kHz) per band — the JS8Call community defaults.
  var JS8_BAND_FREQS = {
    '160m': 1842, '80m': 3578, '60m': 5357, '40m': 7078, '30m': 10130,
    '20m': 14078, '17m': 18104, '15m': 21078, '12m': 24922, '10m': 28078,
    '6m': 50318,
  };
  // Bands this radio is used on (rig editor; main.js rig-bands). The band
  // picker hides the others; the band the radio is on stays visible so the
  // select never shows something else than the dial.
  var jpRigBands = null;
  function applyJpRigBands() {
    if (!window.RigBands) return;
    var sel = document.getElementById('jp-band');
    var cur = sel ? sel.value : '';
    window.RigBands.applyToElements(document, '.jp-band-opt', jpRigBands, function(el) {
      return el.value === cur ? '' : el.dataset.band;
    });
    if (typeof wsprBuildHopChips === 'function') wsprBuildHopChips();
  }
  if (window.api.rigBandsGet) {
    window.api.rigBandsGet().then(function(d) { jpRigBands = (d && d.bands) || null; applyJpRigBands(); }).catch(function() {});
    window.api.onRigBands(function(d) { jpRigBands = (d && d.bands) || null; applyJpRigBands(); });
  }

  // The dial table for a mode: band -> kHz. A band missing from it has no dial
  // in that mode (6m has no FT2 frequency), which the picker shows greyed.
  function bandTableFor(m) {
    if (m === 'MSK144') return mskBandTable();
    return m === 'WSPR' ? WSPR_BAND_FREQS : m === 'PSK31' ? PSK_BAND_FREQS : m === 'JTTY' ? JTTY_BAND_FREQS : m === 'JS8' ? JS8_BAND_FREQS : m === 'FT2' ? FT2_BAND_FREQS : m === 'FT4' ? FT4_BAND_FREQS : FT8_BAND_FREQS;
  }
  function updateBandFreqs() {
    var table = bandTableFor(modeSelect.value);
    document.querySelectorAll('.jp-band-opt').forEach(function(btn) {
      var band = btn.dataset.band;
      // No dial in this mode: no stale dial from the last mode either (2 m
      // WSPR tuned the FT8 dial, 144.174, artificialjumpprotection 11-03).
      btn.dataset.freq = table[band] || '';
    });
  }

  // The More menu picked PSK31/JTTY while this window was already open: switch
  // exactly as if the operator used the dropdown (same handler, same order).
  if (window.api.onJtcatPopoutSelectMode) {
    window.api.onJtcatPopoutSelectMode(function(mode) {
      if (!mode || modeSelect.value === mode) return;
      if (!Array.prototype.some.call(modeSelect.options, function(o) { return o.value === mode; })) return;
      modeSelect.value = mode;
      modeSelect.dispatchEvent(new Event('change'));
    });
  }

  // --- Mode change ---
  modeSelect.addEventListener('change', function() {
    if (kbFreqHz.hasOwnProperty(kbLastMode)) kbFreqHz[kbLastMode] = jpTxFreqHz;
    if (kbFreqHz[modeSelect.value]) {
      jpTxFreqHz = kbFreqHz[modeSelect.value];
      txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    }
    kbLastMode = modeSelect.value;
    updateBandFreqs();
    applyWsprMode(modeSelect.value === 'WSPR');
    applyPskMode(modeSelect.value === 'PSK31');
    applyJttyMode(modeSelect.value === 'JTTY');
    applyMskMode(modeSelect.value === 'MSK144');
    window.api.jtcatSetMode(modeSelect.value);
    // IPC is ordered: this lands after the family-switch rebuild above.
    if (modeSelect.value === 'PSK31') pskSyncFreq();
    if (modeSelect.value === 'JTTY') jttySyncFreq();
    // Persist the mode so reopening JTCAT comes back in FT4/FT2 instead of
    // silently reverting to FT8 (which left the radio parked on the FT8 sub-
    // band and looked like "FT4 never decodes"). K3SBP 2026-06-10.
    window.api.saveSettings({ jtcatLastMode: modeSelect.value });
    // Retune to the active band's new frequency for the selected mode
    var activeBtn = document.querySelector('.jp-band-opt.active');
    // MSK144 has dials on 6 m and up only: from 20 m it goes to the first band it has.
    if (activeBtn && modeSelect.value === 'MSK144' && !(parseFloat(activeBtn.dataset.freq) > 0)) activeBtn = mskFirstBand() || activeBtn;
    if (activeBtn) selectBand(activeBtn, true);
  });

  // --- Controls ---
  // Band-activity filters persist across close/reopen (K3SBP 2026-08-05 —
  // "I tend to keep CQ/73 and Wanted selected"). Per-window localStorage, the
  // same idiom as the RX/TX sliders and the splitter position, since this is a
  // property of this screen rather than of the operator or the radio.
  // The SEARCH box is deliberately NOT persisted: a stale search term silently
  // hides everything on reopen and reads as a broken decoder, whereas a stuck
  // toggle is visible on the button.
  var FILTER_LS_KEY = 'jtcat-filters';
  function saveFilters() {
    try {
      localStorage.setItem(FILTER_LS_KEY, JSON.stringify({
        cq: cqFilter, wanted: wantedFilter, chase: chaseFilter,
        event: eventFilter, sort: sortBySignal,
      }));
    } catch (e) {}
  }
  function restoreFilters() {
    var saved;
    try { saved = JSON.parse(localStorage.getItem(FILTER_LS_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved) return;
    cqFilter = !!saved.cq;
    // An older save is true/false; true is the full Wanted filter.
    wantedFilter = saved.wanted === true ? 'wanted' : (WANTED_CYCLE.indexOf(saved.wanted) > 0 ? saved.wanted : '');
    chaseFilter = !!saved.chase;
    eventFilter = !!saved.event;
    sortBySignal = !!saved.sort;
    cqFilterBtn.classList.toggle('active', cqFilter);
    reflectWantedBtn();
    if (chaseFilterBtn) chaseFilterBtn.classList.toggle('active', chaseFilter);
    if (eventFilterBtn) eventFilterBtn.classList.toggle('active', eventFilter);
  }

  cqFilterBtn.addEventListener('click', function() {
    cqFilter = !cqFilter;
    cqFilterBtn.classList.toggle('active', cqFilter);
    saveFilters();
    rebuildBandActivity();
  });

  wantedFilterBtn.addEventListener('click', function() {
    wantedFilter = WANTED_CYCLE[(WANTED_CYCLE.indexOf(wantedFilter) + 1) % WANTED_CYCLE.length];
    reflectWantedBtn();
    saveFilters();
    rebuildBandActivity();
  });

  if (eventFilterBtn) {
    eventFilterBtn.addEventListener('click', function() {
      eventFilter = !eventFilter;
      eventFilterBtn.classList.toggle('active', eventFilter);
      saveFilters();
      rebuildBandActivity();
    });
  }

  // --- Chase target picker (CqTarget shared module) ---
  // Quick-pick tags that live in the dropdown directly; anything else (a US
  // state or DXCC prefix) lives in the custom input under the "Custom…" option.
  var CHASE_QUICK = (window.CqTarget && window.CqTarget.QUICK_PICKS) || [];
  var chaseQuickSet = {};
  CHASE_QUICK.forEach(function(p) { chaseQuickSet[p.tag] = true; });

  (function buildChasePicker() {
    if (!chaseSelect) return;
    var html = '<option value="">everyone</option>';
    var lastCat = '';
    CHASE_QUICK.forEach(function(p) {
      if (p.category !== lastCat) {
        if (lastCat) html += '</optgroup>';
        html += '<optgroup label="' + esc(p.category) + '">';
        lastCat = p.category;
      }
      html += '<option value="' + esc(p.tag) + '">' + esc(p.label || p.tag) + '</option>';
    });
    if (lastCat) html += '</optgroup>';
    html += '<option value="__custom">a state or country…</option>';
    chaseSelect.innerHTML = html;
  })();

  // Reflect a tag into the picker UI without firing change handlers.
  function reflectChaseTarget(tag) {
    if (!chaseSelect) return;
    tag = tag || '';
    updateCqPreview(tag);
    if (!tag) { chaseSelect.value = ''; if (chaseCustom) chaseCustom.style.display = 'none'; return; }
    if (chaseQuickSet[tag]) {
      chaseSelect.value = tag;
      if (chaseCustom) chaseCustom.style.display = 'none';
    } else {
      chaseSelect.value = '__custom';
      if (chaseCustom) { chaseCustom.style.display = ''; chaseCustom.value = tag; }
    }
  }

  // "Sends CQ NA K3SBP FN20": the CQ as it will go out, from the same
  // builder main uses (CqTarget.buildCqTxMsg).
  function updateCqPreview(tag) {
    var el = document.getElementById('jp-cq-preview');
    if (!el) return;
    var t = tag != null ? tag : (chaseTarget || '');
    var call = myCallsign || '', grid = myGrid || '';
    el.textContent = (call && window.CqTarget) ? window.CqTarget.buildCqTxMsg(call, grid, t) : ('CQ ' + (call || '(set your callsign)') + ' ' + grid).trim();
  }
  // Validate + apply locally, then tell main (which persists + syncs the phone).
  function applyChaseTarget(rawTag) {
    var v = window.CqTarget ? window.CqTarget.validateTag(rawTag) : { ok: true, tag: (rawTag || '').toUpperCase() };
    if (!v.ok) { reflectChaseTarget(chaseTarget); return; } // revert on invalid (too long)
    chaseTarget = v.tag;
    reflectChaseTarget(chaseTarget);
    if (window.api.jtcatSetChaseTarget) window.api.jtcatSetChaseTarget(chaseTarget);
  }

  if (chaseSelect) {
    chaseSelect.addEventListener('change', function() {
      if (chaseSelect.value === '__custom') {
        if (chaseCustom) { chaseCustom.style.display = ''; chaseCustom.focus(); }
        return; // wait for the custom field to commit
      }
      applyChaseTarget(chaseSelect.value);
    });
  }
  if (chaseCustom) {
    var commitCustom = function() { applyChaseTarget(chaseCustom.value); };
    chaseCustom.addEventListener('change', commitCustom);
    chaseCustom.addEventListener('blur', commitCustom);
    chaseCustom.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); commitCustom(); chaseCustom.blur(); } });
  }
  if (chaseFilterBtn) {
    chaseFilterBtn.addEventListener('click', function() {
      chaseFilter = !chaseFilter;
      chaseFilterBtn.classList.toggle('active', chaseFilter);
      saveFilters();
      rebuildBandActivity();
    });
  }
  // Live sync from main (phone changed it, or echo of our own change).
  if (window.api.onJtcatChaseTarget) {
    window.api.onJtcatChaseTarget(function(state) {
      chaseTarget = (state && state.tag) || '';
      reflectChaseTarget(chaseTarget);
    });
  }

  var sortSignalBtn = document.getElementById('jp-sort-signal');
  sortSignalBtn.addEventListener('click', function() {
    sortBySignal = !sortBySignal;
    sortSignalBtn.classList.toggle('active', sortBySignal);
    saveFilters();
    rebuildBandActivity();
  });
  // Restore now that every button handle exists (sortSignalBtn is declared
  // last of the five), then paint the list through the restored filters.
  restoreFilters();
  sortSignalBtn.classList.toggle('active', sortBySignal);
  rebuildBandActivity();

  var searchInput = document.getElementById('jp-search');
  searchInput.addEventListener('input', function() {
    searchFilter = searchInput.value.toUpperCase().trim();
    searchTokens = searchFilter.split(/[\s,;]+/).filter(Boolean);
    rebuildBandActivity();
  });

  // --- Multi-slice ---
  var multiPanel = document.getElementById('jp-multi-panel');
  var multiSlicesEl = document.getElementById('jp-multi-slices');
  var multiBtn = document.getElementById('jp-multi-btn');
  var multiAddBtn = document.getElementById('jp-multi-add');
  var multiStartBtn = document.getElementById('jp-multi-start');
  var multiStopBtn = document.getElementById('jp-multi-stop');
  var multiActive = false;
  var multiSliceConfigs = JSON.parse(localStorage.getItem('jtcat-multi-slices') || '[]');
  var audioDeviceList = []; // cached device list

  function saveMultiSliceConfigs() {
    localStorage.setItem('jtcat-multi-slices', JSON.stringify(multiSliceConfigs));
  }

  var BAND_COLORS = {
    '160m': '#ff4444', '80m': '#ff8c00', '60m': '#ffd700', '40m': '#4ecca3',
    '30m': '#00cccc', '20m': '#4488ff', '17m': '#8844ff', '15m': '#cc44ff',
    '12m': '#ff44cc', '10m': '#ff4488', '6m': '#e0e0e0', '2m': '#88ff88',
  };
  var BAND_FREQS = { '160m': 1840, '80m': 3573, '60m': 5357, '40m': 7074, '30m': 10136, '20m': 14074, '17m': 18100, '15m': 21074, '12m': 24915, '10m': 28074, '6m': 50313, '2m': 144174, '1.25m': 222065, '70cm': 432174, '23cm': 1296174 };
  var SLICE_NAMES = { 5002: 'A', 5003: 'B', 5004: 'C', 5005: 'D' };

  if (multiBtn) multiBtn.addEventListener('click', function() {
    multiPanel.classList.toggle('hidden');
    multiBtn.classList.toggle('active', !multiPanel.classList.contains('hidden'));
    if (!multiPanel.classList.contains('hidden')) {
      if (multiSliceConfigs.length === 0) {
        multiSliceConfigs = [
          { sliceId: 'slice-a', slicePort: 5002, band: '20m', audioDeviceId: '' },
          { sliceId: 'slice-b', slicePort: 5003, band: '40m', audioDeviceId: '' },
        ];
      }
      refreshAudioDevices();
    }
  });

  function refreshAudioDevices() {
    window.api.enumerateAudioDevices().then(function(devices) {
      audioDeviceList = devices;
      renderMultiSlices();
    });
  }

  function renderMultiSlices() {
    multiSlicesEl.innerHTML = '';
    multiSliceConfigs.forEach(function(cfg, idx) {
      var row = document.createElement('div');
      row.className = 'jp-multi-row';

      // Slice selector
      var sliceSel = document.createElement('select');
      sliceSel.title = 'Flex slice';
      [5002, 5003, 5004, 5005].forEach(function(p) {
        var opt = document.createElement('option');
        opt.value = p;
        opt.textContent = 'Slice ' + SLICE_NAMES[p];
        if (p === cfg.slicePort) opt.selected = true;
        sliceSel.appendChild(opt);
      });
      sliceSel.addEventListener('change', function() {
        cfg.slicePort = parseInt(sliceSel.value, 10);
        cfg.sliceId = 'slice-' + SLICE_NAMES[cfg.slicePort].toLowerCase();
        saveMultiSliceConfigs();
      });
      row.appendChild(sliceSel);

      // Band selector
      var bandSel = document.createElement('select');
      bandSel.title = 'Band';
      Object.keys(BAND_FREQS).forEach(function(b) {
        if (window.RigBands && !window.RigBands.allowed(jpRigBands, b) && b !== cfg.band) return;
        var opt = document.createElement('option');
        opt.value = b;
        opt.textContent = b;
        if (b === cfg.band) opt.selected = true;
        bandSel.appendChild(opt);
      });
      bandSel.addEventListener('change', function() { cfg.band = bandSel.value; saveMultiSliceConfigs(); });
      row.appendChild(bandSel);

      // Audio device selector
      var audioSel = document.createElement('select');
      audioSel.title = 'Audio input (DAX RX channel)';
      audioSel.style.width = '160px';
      var defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = '(default)';
      audioSel.appendChild(defOpt);
      audioDeviceList.forEach(function(d) {
        var opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || d.deviceId.slice(0, 20);
        if (d.deviceId === cfg.audioDeviceId) opt.selected = true;
        audioSel.appendChild(opt);
      });
      audioSel.addEventListener('change', function() { cfg.audioDeviceId = audioSel.value; saveMultiSliceConfigs(); });
      row.appendChild(audioSel);

      // Remove button
      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.textContent = '\u2715';
      delBtn.style.cssText = 'font-size:12px;color:#e94560;background:none;border:none;cursor:pointer;padding:0 4px;';
      delBtn.addEventListener('click', function() {
        multiSliceConfigs.splice(idx, 1);
        saveMultiSliceConfigs();
        renderMultiSlices();
      });
      row.appendChild(delBtn);

      multiSlicesEl.appendChild(row);
    });
  }

  if (multiAddBtn) multiAddBtn.addEventListener('click', function() {
    var usedPorts = multiSliceConfigs.map(function(c) { return c.slicePort; });
    var nextPort = [5002, 5003, 5004, 5005].find(function(p) { return usedPorts.indexOf(p) === -1; }) || 5005;
    var usedBands = multiSliceConfigs.map(function(c) { return c.band; });
    var nextBand = Object.keys(BAND_FREQS).find(function(b) { return usedBands.indexOf(b) === -1; }) || '20m';
    multiSliceConfigs.push({ sliceId: 'slice-' + SLICE_NAMES[nextPort].toLowerCase(), slicePort: nextPort, band: nextBand, audioDeviceId: '' });
    saveMultiSliceConfigs();
    renderMultiSlices();
  });

  // Multi-slice audio capture state
  var multiAudioStreams = new Map(); // sliceId -> { ctx, stream, processor }

  async function startMultiAudio() {
    stopMultiAudio();
    for (var cfg of multiSliceConfigs) {
      try {
        var constraints = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
        if (cfg.audioDeviceId) constraints.deviceId = { exact: cfg.audioDeviceId };
        var stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
        var ctx = new AudioContext();
        if (ctx.state === 'suspended') await ctx.resume();
        var source = ctx.createMediaStreamSource(stream);
        var dsRatio = ctx.sampleRate / 12000;

        var sliceId = cfg.sliceId;
        try {
          await ctx.audioWorklet.addModule('jtcat-audio-worklet.js');
          var worklet = new AudioWorkletNode(ctx, 'jtcat-processor', { processorOptions: { dsRatio: dsRatio } });
          worklet.port.onmessage = (function(id) { return function(e) { window.api.jtcatSliceAudio(id, e.data); }; })(sliceId);
          source.connect(worklet);
          worklet.connect(ctx.destination);
          multiAudioStreams.set(sliceId, { ctx: ctx, stream: stream, processor: worklet });
        } catch (wErr) {
          var bufSize = Math.pow(2, Math.ceil(Math.log2(4096 * Math.ceil(dsRatio))));
          if (bufSize > 16384) bufSize = 16384;
          var sp = ctx.createScriptProcessor(bufSize, 1, 1);
          sp.onaudioprocess = (function(id, ratio) {
            // Fractional phase (per slice), never an integer stride: a 44.1k
            // context (ratio 3.675) floored to 3 hands the engine 14700 Hz
            // as 12000 Hz — zero decodes.
            var phase = 0;
            return function(e) {
              var input = e.data ? e.data : e.inputBuffer.getChannelData(0);
              var out = [];
              for (var i = 0; i < input.length; i++) {
                phase++;
                if (phase >= ratio) { phase -= ratio; out.push(input[i]); }
              }
              window.api.jtcatSliceAudio(id, new Float32Array(out));
            };
          })(sliceId, dsRatio);
          source.connect(sp);
          sp.connect(ctx.destination);
          multiAudioStreams.set(sliceId, { ctx: ctx, stream: stream, processor: sp });
        }
        console.log('[Multi] Audio started for ' + sliceId + ' device=' + (cfg.audioDeviceId || 'default'));
      } catch (err) {
        console.error('[Multi] Audio failed for ' + cfg.sliceId + ':', err.message);
      }
    }
  }

  function stopMultiAudio() {
    multiAudioStreams.forEach(function(entry) {
      if (entry.processor) try { entry.processor.disconnect(); } catch(e) {}
      if (entry.ctx) entry.ctx.close().catch(function() {});
      if (entry.stream) entry.stream.getTracks().forEach(function(t) { t.stop(); });
    });
    multiAudioStreams.clear();
  }

  if (multiStartBtn) multiStartBtn.addEventListener('click', async function() {
    if (multiSliceConfigs.length === 0) return;
    multiActive = true;
    multiStartBtn.style.display = 'none';
    multiStopBtn.style.display = '';

    // Tune each slice to its band
    for (var cfg of multiSliceConfigs) {
      var freqKhz = BAND_FREQS[cfg.band] || 14074;
      window.api.tune(String(freqKhz), 'FT8', undefined, cfg.slicePort);
    }

    // Start engines in main process
    var sliceData = multiSliceConfigs.map(function(c) {
      return { sliceId: c.sliceId, mode: modeSelect.value, band: c.band, freqKhz: BAND_FREQS[c.band] || 14074, slicePort: c.slicePort };
    });
    if (remoteShackMode) return; // multi-slice runs on the shack PC
    window.api.jtcatStartMulti(sliceData);

    // Start audio captures
    await startMultiAudio();

    // Clear decode log
    bandActivity.innerHTML = '<div class="jp-empty">Multi-slice decoding...</div>';
    jpStationsClear();
    myActivity.innerHTML = '<div class="jp-empty">No activity yet</div>';

    // Auto-focus first slice for waterfall
    focusedSlice = multiSliceConfigs[0].sliceId;
    setTimeout(function() {
      buildWaterfallSliceBar();
      buildMultiWaterfalls();
    }, 500); // delay to let audio streams init
  });

  if (multiStopBtn) multiStopBtn.addEventListener('click', function() {
    multiActive = false;
    multiStartBtn.style.display = '';
    multiStopBtn.style.display = 'none';
    stopMultiAudio();
    window.api.jtcatStop();
    // Hide waterfall slice bar and multi-waterfalls
    var wfSliceBar = document.getElementById('jp-wf-slice-bar');
    if (wfSliceBar) { wfSliceBar.classList.add('hidden'); wfSliceBar.innerHTML = ''; }
    focusedSlice = null;
    buildMultiWaterfalls(); // will hide multi, show single
  });

  // Waterfall slice selector — switch which slice's audio drives the waterfall analyser
  var focusedSlice = null; // sliceId of the slice currently shown in waterfall

  function buildWaterfallSliceBar() {
    var wfSliceBar = document.getElementById('jp-wf-slice-bar');
    if (!wfSliceBar || !multiActive) return;
    wfSliceBar.classList.remove('hidden');
    wfSliceBar.style.display = 'flex';
    wfSliceBar.innerHTML = '';
    multiSliceConfigs.forEach(function(cfg) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = cfg.band + ' (' + SLICE_NAMES[cfg.slicePort] + ')';
      btn.style.cssText = 'font-size:10px;padding:2px 8px;border-radius:3px;border:1px solid ' +
        (BAND_COLORS[cfg.band] || '#888') + ';background:' +
        (focusedSlice === cfg.sliceId ? (BAND_COLORS[cfg.band] || '#888') : 'transparent') +
        ';color:' + (focusedSlice === cfg.sliceId ? '#000' : (BAND_COLORS[cfg.band] || '#888')) +
        ';cursor:pointer;font-weight:600;';
      btn.addEventListener('click', function() {
        focusedSlice = cfg.sliceId;
        // Switch the analyser to this slice's audio context
        var entry = multiAudioStreams.get(cfg.sliceId);
        if (entry && entry.ctx) {
          // Create or reuse analyser on this slice's context
          if (!entry.analyser) {
            entry.analyser = entry.ctx.createAnalyser();
            entry.analyser.fftSize = window.JtcatWfBins.fftSizeFor(modeSelect.value, entry.ctx.sampleRate); // #165
            entry.analyser.smoothingTimeConstant = 0.3;
            // Connect the source to the analyser
            var src = entry.ctx.createMediaStreamSource(entry.stream);
            src.connect(entry.analyser);
          }
          popoutAnalyser = entry.analyser;
        }
        buildWaterfallSliceBar(); // re-render to update active state
      });
      wfSliceBar.appendChild(btn);
    });
  }

  // Side-by-side waterfalls — one per slice
  var multiWfPanes = []; // [{sliceId, canvas, ctx, analyser}]
  var multiWfAnim = null;

  function buildMultiWaterfalls() {
    var container = document.getElementById('jp-wf-multi');
    var singleWf = document.getElementById('jp-wf-single');
    if (!container) return;

    // Stop existing animation
    if (multiWfAnim) { cancelAnimationFrame(multiWfAnim); multiWfAnim = null; }
    multiWfPanes = [];
    container.innerHTML = '';

    bsApplyVisibility();   // multi-slice brings the audio waterfalls back on a Flex
    if (!multiActive || multiSliceConfigs.length === 0) {
      container.classList.add('hidden');
      if (singleWf) singleWf.style.display = '';
      return;
    }

    // Hide single waterfall, show multi
    if (singleWf) singleWf.style.display = 'none';
    container.classList.remove('hidden');

    multiSliceConfigs.forEach(function(cfg) {
      var pane = document.createElement('div');
      pane.className = 'jp-wf-pane';

      // Band label
      var label = document.createElement('div');
      label.className = 'jp-wf-label';
      label.textContent = cfg.band;
      label.style.background = BAND_COLORS[cfg.band] || '#888';
      label.style.color = '#000';
      pane.appendChild(label);

      // Canvas
      var canvas = document.createElement('canvas');
      canvas.width = 300;
      canvas.height = 60;
      pane.appendChild(canvas);

      // TX marker line
      var txLine = document.createElement('div');
      txLine.className = 'jp-wf-tx-line';
      txLine.style.left = '50%';
      pane.appendChild(txLine);

      // TX freq label
      var txHz = document.createElement('div');
      txHz.className = 'jp-wf-tx-hz';
      txHz.textContent = '1500';
      txHz.style.left = '50%';
      pane.appendChild(txHz);

      // Click to set TX freq on this slice
      (function(sliceId, canvasEl, txLineEl, txHzEl) {
        canvasEl.addEventListener('click', function(e) {
          var rect = canvasEl.getBoundingClientRect();
          var x = e.clientX - rect.left;
          var fraction = x / rect.width;
          var hz = Math.max(100, Math.min(3000, Math.round(fraction * 3000 / 10) * 10));
          // Update TX marker
          var pct = (hz / 3000) * 100;
          txLineEl.style.left = pct + '%';
          txHzEl.textContent = hz;
          txHzEl.style.left = pct + '%';
          // Set TX freq on the engine for this slice
          window.api.jtcatSetTxFreq(hz);
          // Focus this slice for TX
          if (jtcatManager) window.api.saveSettings({ _multiTxSlice: sliceId });
        });
      })(cfg.sliceId, canvas, txLine, txHz);

      container.appendChild(pane);

      // Get analyser from audio stream
      var entry = multiAudioStreams.get(cfg.sliceId);
      var analyser = null;
      if (entry && entry.ctx && entry.stream) {
        analyser = entry.ctx.createAnalyser();
        analyser.fftSize = window.JtcatWfBins.fftSizeFor(modeSelect.value, entry.ctx.sampleRate); // #165
        analyser.smoothingTimeConstant = 0.3;
        var src = entry.ctx.createMediaStreamSource(entry.stream);
        src.connect(analyser);
      }

      multiWfPanes.push({ sliceId: cfg.sliceId, canvas: canvas, ctx: canvas.getContext('2d'), analyser: analyser, sampleRate: entry ? entry.ctx.sampleRate : 48000, txLine: txLine, txHz: txHz });
    });

    // "Show the audio waterfall" off (#391): the panes exist, hidden, and are never drawn.
    if (!wfShown) return;
    // Start waterfall animation loop
    function drawMultiWf() {
      for (var p of multiWfPanes) {
        if (!p.analyser || !p.ctx) continue;
        var w = p.canvas.width, h = p.canvas.height;
        // Scroll down
        var imgData = p.ctx.getImageData(0, 0, w, h - 1);
        p.ctx.putImageData(imgData, 0, 1);
        // Draw new line at top
        var bins = new Uint8Array(p.analyser.frequencyBinCount);
        p.analyser.getByteFrequencyData(bins);
        if (wfFloor > 0 && window.ScopeAxis) bins = window.ScopeAxis.applyFloor(bins, wfFloor);
        // Map 0-3kHz (FT8 passband) to canvas width
        // AudioContext sample rate is typically 48kHz, so 3kHz = bins * (3000 / (sampleRate/2))
        var nyquist = (p.sampleRate || 48000) / 2;
        var useBins = Math.max(1, Math.floor(bins.length * 3000 / nyquist));
        // #165: the loudest bin under each pixel, never just the first.
        var px = window.JtcatWfBins.perPixel(bins, useBins, w);
        for (var x = 0; x < w; x++) {
          var val = px[x];
          // Color: dark blue -> cyan -> yellow -> red
          var r, g, b;
          if (wfPalLut) { var li = (val <= 0 ? 0 : val >= 255 ? 255 : val | 0) * 3; r = wfPalLut[li]; g = wfPalLut[li + 1]; b = wfPalLut[li + 2]; }
          else if (val < 85) { r = 0; g = 0; b = Math.floor(val * 2); }
          else if (val < 170) { r = 0; g = Math.floor((val - 85) * 3); b = 170; }
          else { r = Math.floor((val - 170) * 3); g = 255; b = 170 - Math.floor((val - 170) * 2); }
          p.ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
          p.ctx.fillRect(x, 0, 1, 1);
        }
      }
      multiWfAnim = requestAnimationFrame(drawMultiWf);
    }
    multiWfAnim = requestAnimationFrame(drawMultiWf);
  }

  document.getElementById('jp-clear').addEventListener('click', function() {
    bandActivity.innerHTML = '<div class="jp-empty">Waiting for decodes...</div>';
    jpStationsClear();
    myActivity.innerHTML = '<div class="jp-empty">No activity yet</div>';
  });

  cqBtn.addEventListener('click', function() {
    // Call CQ directed at the current chase target (CQ <tag> <call> <grid>).
    window.api.jtcatCallCq(chaseTarget);
  });
  // "Call CQ" reads "Calling CQ" in red while a CQ of ours is on the air
  // (renderQsoTracker calls this on every QSO state change).
  function reflectCqButton() {
    if (!cqBtn) return;
    var live = !!(qsoState && qsoState.mode === 'cq' && qsoState.phase !== 'done' && qsoState.phase !== 'idle');
    cqBtn.textContent = live ? 'Calling CQ' : 'Call CQ';
    cqBtn.classList.toggle('live', live);
  }

  enableTxBtn.addEventListener('click', function() {
    setTxOnState(!txEnabled);
    window.api.jtcatEnableTx(txEnabled);
  });

  haltTxBtn.addEventListener('click', function() {
    setTxOnState(false);
    window.api.jtcatCancelQso();
    // The one halt in main: stops the tones, every PTT route, Run, Hunt and
    // the WSPR beacon. Cancel alone left a message in flight on the air.
    window.api.jtcatHaltTx();
    setTxMsgDisplay('--');
  });

  // GridTracker (or another WSJT-X companion) answered a decode: exactly a
  // double-click on that row here, and its stop button is this Halt.
  if (window.api.onJtcatExternalReply) window.api.onJtcatExternalReply(function(d) { onDecodeRowClick(d); });
  if (window.api.onJtcatExternalHalt) window.api.onJtcatExternalHalt(function() { haltTxBtn.click(); });

  // Tune lives in the FT8 controls bar AND in the PSK31/JTTY panes (the pane
  // swap hides the bar, which left those modes with no way to tune — Casey
  // 2026-10-04). Every .jp-tune button is the same control with the same state.
  var tuneBtns = Array.prototype.slice.call(document.querySelectorAll('.jp-tune'));
  tuneBtns.forEach(function(b) {
    b.addEventListener('click', function() { window.api.jtcatTuneToggle(); });
  });
  window.api.onJtcatTuneState(function(state) {
    tuneBtns.forEach(function(b) {
      if (state.active) {
        b.classList.add('active');
        b.textContent = 'Tune ' + state.secondsRemaining;
      } else {
        b.classList.remove('active');
        b.textContent = 'Tune';
      }
    });
  });

  qsoCancelBtn.addEventListener('click', function() {
    window.api.jtcatCancelQso();
  });

  qsoSkipBtn.addEventListener('click', function() {
    window.api.jtcatSkipPhase();
  });

  document.getElementById('jp-open-log').addEventListener('click', function() {
    window.api.openQsoLog();
  });

  // ATU — momentary antenna-tuner match cycle through the one rig-control
  // dispatcher in main. Not a toggle: every press starts a tune (a button that
  // bypassed the tuner on the second tap would be surprising, and the desktop,
  // VFO popout and phone all share this behavior).
  // Same control in the controls bar and in the PSK31/JTTY panes (.jp-atu).
  var atuBtns = Array.prototype.slice.call(document.querySelectorAll('.jp-atu'));
  if (atuBtns.length && window.api.rigControl) {
    var atuTimer = null;
    atuBtns.forEach(function(b) {
      b.addEventListener('click', function() {
        window.api.rigControl({ action: 'atu-tune' });
        atuBtns.forEach(function(x) { x.classList.add('tuning'); });
        if (atuTimer) clearTimeout(atuTimer);
        atuTimer = setTimeout(function() { atuBtns.forEach(function(x) { x.classList.remove('tuning'); }); atuTimer = null; }, 5000);
      });
    });
  }

  // Hunt (auto-answer other stations' CQs; renamed from "Auto:" 2026-07-16)
  var autoCqSelect = document.getElementById('jp-auto-cq');
  autoCqSelect.addEventListener('change', function() {
    // Hunt: Field Day (seasonal option) — one pick turns on the FD exchange
    // mode AND filters the hunt to CQ FD callers. Without a valid exchange
    // the state machine would silently fall back to the standard ladder
    // (jtcatFdContext returns null), so surface the exchange box immediately.
    if (autoCqSelect.value === 'fd' && !fdMode) {
      fdMode = true;
      reflectFd();
      window.api.saveSettings({ jtcatFdMode: true });
      if (fdExchInput && !FD_EXCH_RE.test((fdExchInput.value || '').toUpperCase().trim())) {
        fdExchInput.focus();
        fdExchInput.style.borderColor = 'var(--accent-red, #e94560)';
      }
    }
    window.api.jtcatSetAutoCqMode(autoCqSelect.value);
    if (autoCqSelect.value !== 'off') {
      setTxOnState(true);
      window.api.jtcatEnableTx(true);
    }
  });
  window.api.onJtcatAutoCqState(function(state) {
    // Mode 'fd' can arrive while the seasonal option isn't rendered (e.g.
    // set before the season check resolved) — make it representable first.
    if (state.mode === 'fd' && !autoCqSelect.querySelector('option[value="fd"]')) {
      var fdOpt = document.createElement('option');
      fdOpt.value = 'fd';
      fdOpt.textContent = 'Hunt: Field Day';
      autoCqSelect.appendChild(fdOpt);
    }
    // Same for 'event': the offer rides this message, and a mode set from a
    // mobile device must be representable whether or not the offer is open.
    if (state.eventHunt) eventHunt = state.eventHunt;
    // huntMode is the real choice ('custom' included); mode is what an older
    // phone sees. targets = the Custom list.
    var chosen = state.huntMode || state.mode || 'off';
    if (Array.isArray(state.targets) && state.targets.length) huntTargets = state.targets.slice();
    ensureEventHuntOption(chosen === 'event' || huntTargets.indexOf('event') >= 0);
    autoCqSelect.value = chosen;
    autoCqSelect.style.borderColor = chosen !== 'off' ? 'var(--pota)' : '';
    reflectHuntUi();
  });
  // Hunt button + what-to-hunt select (2026-11-02). The hidden #jp-auto-cq
  // select stays the one value main and the phone see; the button is on/off
  // and the select remembers what to hunt while off (per window, like the
  // filters). The seasonal fd/event options appear here as the select gets them.
  var huntBtn = document.getElementById('jp-hunt-btn');
  var huntTargetSel = document.getElementById('jp-hunt-target');
  var HUNT_LABELS = { pota: 'POTA activators', sota: 'SOTA activators', all: 'Anyone calling CQ', 'wanted-country': 'New countries', 'new-grid': 'New grids', dx: 'DX only (other continents)', chase: 'Same as Call', watchlist: 'Watchlist', 'wanted-state': 'States I need', fd: 'Field Day stations', event: 'Event stations' };
  var huntTarget = 'all';
  try { huntTarget = localStorage.getItem('jtcat-hunt-target') || 'all'; } catch (e) {}
  // Hunt: Custom answers any ticked target (settings.jtcatHuntTargets).
  var huntTargets = ['pota'];
  function parseHuntTargets(v) {
    var list = Array.isArray(v) ? v : String(v || '').split(',');
    var out = [];
    list.forEach(function (t) { t = String(t).trim(); if (t && t !== 'custom' && t !== 'off' && out.indexOf(t) < 0) out.push(t); });
    return out;
  }
  // The ticked boxes: Custom's list, or the one target picked.
  function tickedTargets() { return huntTarget === 'custom' ? huntTargets : [huntTarget]; }
  function renderTargetBoxes() {
    var box = document.getElementById('jp-hunt-targets');
    if (!box || !autoCqSelect) return;
    var ticked = tickedTargets();
    var html = '';
    Array.prototype.forEach.call(autoCqSelect.options, function (o) {
      if (o.value === 'off' || o.value === 'custom' || o.value === 'fd') return;
      html += '<label><input type="checkbox" data-target="' + esc(o.value) + '"' + (ticked.indexOf(o.value) >= 0 ? ' checked' : '') + '> '
        + esc(HUNT_LABELS[o.value] || o.textContent.replace(/^Hunt:\s*/, '')) + '</label>';
    });
    box.innerHTML = html;
  }
  // Ticking a second box makes Hunt Custom; down to one box it is that target
  // again. The last box cannot be unticked: Hunt always answers something.
  function onTargetBoxChange(e) {
    var box = document.getElementById('jp-hunt-targets');
    var set = [];
    Array.prototype.forEach.call(box.querySelectorAll('input[data-target]'), function (i) { if (i.checked) set.push(i.getAttribute('data-target')); });
    if (!set.length) { e.target.checked = true; return; }
    var next = set.length === 1 ? set[0] : 'custom';
    // Saved on every change, down to one target too, so "Custom (N)" and the
    // phone never keep a list the operator has since unticked.
    huntTargets = set;
    window.api.saveSettings({ jtcatHuntTargets: set.join(',') });
    huntTarget = next;
    try { localStorage.setItem('jtcat-hunt-target', huntTarget); } catch (err) {}
    if (autoCqSelect.value !== 'off' && autoCqSelect.value !== next) setHunt(next);
    else reflectHuntUi();
  }
  (function () { var b = document.getElementById('jp-hunt-targets'); if (b) b.addEventListener('change', onTargetBoxChange); })();
  function reflectHuntUi() {
    if (!huntBtn || !huntTargetSel || !autoCqSelect) return;
    var mode = autoCqSelect.value || 'off';
    var on = mode !== 'off';
    if (on) huntTarget = mode;
    var html = '';
    Array.prototype.forEach.call(autoCqSelect.options, function(o) {
      if (o.value === 'off') return;
      var label = o.value === 'custom' ? 'Custom (' + huntTargets.length + ')' : (HUNT_LABELS[o.value] || o.textContent.replace(/^Hunt:\s*/, ''));
      html += '<option value="' + esc(o.value) + '"' + (o.title ? ' title="' + esc(o.title) + '"' : '') + '>' + esc(label) + '</option>';
    });
    huntTargetSel.innerHTML = html;
    if (!Array.prototype.some.call(huntTargetSel.options, function(o) { return o.value === huntTarget; })) {
      huntTarget = huntTargetSel.options.length ? huntTargetSel.options[0].value : 'all';
    }
    huntTargetSel.value = huntTarget;
    renderTargetBoxes();
    huntBtn.textContent = on ? 'Hunting' : 'Hunt';
    huntBtn.classList.toggle('active', on);
    huntBtn.setAttribute('aria-pressed', String(on));
  }
  function setHunt(mode) {
    autoCqSelect.value = mode;
    autoCqSelect.dispatchEvent(new Event('change'));
    reflectHuntUi();
  }
  if (huntBtn) huntBtn.addEventListener('click', function() { setHunt(autoCqSelect.value !== 'off' ? 'off' : huntTarget); });
  if (huntTargetSel) huntTargetSel.addEventListener('change', function() {
    huntTarget = huntTargetSel.value;
    try { localStorage.setItem('jtcat-hunt-target', huntTarget); } catch (e) {}
    if (autoCqSelect.value !== 'off') setHunt(huntTarget);
  });
  reflectHuntUi();
  // Seasonal gate for the Hunt: Field Day option — active from ~7 days before
  // ARRL FD weekend through its end (computed main-side from the contest
  // calendar). Failure just means no seasonal option; FD stays reachable in ⚙.
  if (window.api.jtcatFdWindow) {
    window.api.jtcatFdWindow().then(function(w) {
      fdSeason = !!(w && w.active);
      ensureFdHuntOption();
    }).catch(function() {});
  }

  // ULTRACAT — Full Auto CQ run mode (button hidden unless π-unlocked)
  var fullAutoCqActive = false;
  // A Run start this window asked for and has no answer to yet (#1085): the
  // answer that refuses it carries the reason, shown in the error toast. A
  // replayed or unrelated state (no start pending) shows nothing.
  var runStartPendingUntil = 0;
  if (fullAutoCqBtn) {
    fullAutoCqBtn.addEventListener('click', function() {
      var turningOn = !fullAutoCqActive;
      // Run drives TX: the TX on rides with the start (txOn), so a refused
      // start leaves TX off wherever the engine is (#1085).
      window.api.jtcatSetFullAutoCq(turningOn ? { on: true, modifier: chaseTarget, txOn: true } : { on: false, modifier: chaseTarget });
      if (turningOn) {
        runStartPendingUntil = Date.now() + 15000;
        setTxOnState(true);
      }
    });
  }
  window.api.onJtcatFullAutoCqState(function(state) {
    fullAutoCqActive = !!(state && state.active);
    var paused = !!(state && state.paused);
    if (runStartPendingUntil && (fullAutoCqActive || Date.now() > runStartPendingUntil)) runStartPendingUntil = 0;
    if (runStartPendingUntil && state && state.reason) {
      runStartPendingUntil = 0;
      showJtcatErrorToast(String(state.reason));
    }
    if (fullAutoCqBtn) {
      fullAutoCqBtn.classList.toggle('active', fullAutoCqActive);
      // Paused = still running, deliberately not transmitting because the band
      // is worked out. Shown on the button so a silent TX always has a visible
      // reason; it clears itself when a new station calls CQ.
      fullAutoCqBtn.classList.toggle('paused', fullAutoCqActive && paused);
      // "Run" (contest slang: call CQ and work the pileup) — renamed from
      // "Auto CQ" to end the CQ / Hunt / Auto CQ name collision.
      fullAutoCqBtn.textContent = !fullAutoCqActive ? 'Run' : (paused ? 'Run ‖' : 'Run ●');
      fullAutoCqBtn.title = (fullAutoCqActive && paused)
        ? 'Paused — everyone workable has been worked. Listening; CQ resumes when a new station calls.'
        : '';
    }
    // A paused run still owns TX and will resume on its own, so the TX-armed
    // indicator stays on — only a real stop clears it.
    if (!fullAutoCqActive) setTxOnState(false);
  });
  if (maxAttemptsInput) {
    maxAttemptsInput.addEventListener('change', function() {
      var n = parseInt(maxAttemptsInput.value, 10);
      if (!isFinite(n) || n < 1) n = 1;
      if (n > 60) n = 60;
      maxAttemptsInput.value = n;
      window.api.saveSettings({ jtcatMaxQsoAttempts: n });
    });
  }
  // Calling time (#161): the transmit watchdog's minutes, clamped by the same
  // rule main.js applies (lib/jtcat-calling-time.js, 1-30, default 6).
  if (callingTimeInput && window.JtcatCallingTime) {
    callingTimeInput.addEventListener('change', function() {
      var n = window.JtcatCallingTime.clampMinutes(callingTimeInput.value);
      callingTimeInput.value = n;
      window.api.saveSettings({ jtcatCallingTimeMin: n });
    });
  }
  // Session limit (lib/jtcat-session-limit.js, 5-240, default 60, off by
  // default). Main reads it when Run or Hunt starts.
  if (sessionLimitOn && sessionLimitMin && window.JtcatSessionLimit) {
    sessionLimitOn.addEventListener('change', function() {
      window.api.saveSettings({ jtcatSessionLimitOn: sessionLimitOn.checked });
    });
    sessionLimitMin.addEventListener('change', function() {
      var n = window.JtcatSessionLimit.clampMinutes(sessionLimitMin.value);
      sessionLimitMin.value = n;
      window.api.saveSettings({ jtcatSessionLimitMin: n });
    });
  }
  // Hunt's signal floor (lib/jtcat-snr-floor.js): normalised on change, and
  // the by-band line says which pieces it could not read.
  if (huntMinDbInput && window.JtcatSnrFloor) {
    huntMinDbInput.addEventListener('change', function() {
      var f = window.JtcatSnrFloor.parseDefault(huntMinDbInput.value);
      huntMinDbInput.value = f == null ? '' : String(f);
      window.api.saveSettings({ jtcatHuntMinDb: f == null ? '' : String(f) });
    });
  }
  if (huntMinDbBandInput && window.JtcatSnrFloor) {
    huntMinDbBandInput.addEventListener('change', function() {
      var r = window.JtcatSnrFloor.parseByBand(huntMinDbBandInput.value);
      var text = window.JtcatSnrFloor.formatByBand(r.map);
      huntMinDbBandInput.value = text;
      var help = document.getElementById('jp-hunt-min-db-band-help');
      if (help) help.textContent = r.bad.length
        ? 'Could not read: ' + r.bad.join(', ') + '. Write a band and a level, like 20m -18.'
        : 'A band listed here uses its own level; any other band uses the one above.';
      window.api.saveSettings({ jtcatHuntMinDbByBand: text });
    });
  }
  if (reworkDaysInput) {
    reworkDaysInput.addEventListener('change', function() {
      var n = parseInt(reworkDaysInput.value, 10);
      if (!isFinite(n) || n < 0) n = 0;  // 0 = worked-before never expires
      if (n > 3650) n = 3650;
      reworkDaysInput.value = n;
      window.api.saveSettings({ jtcatReworkDays: n });
    });
  }
  if (relogMinInput) {
    relogMinInput.addEventListener('change', function() {
      var n = parseInt(relogMinInput.value, 10);
      if (!isFinite(n) || n < 0) n = 0;  // 0 = guard off, log every exchange
      if (n > 120) n = 120;
      relogMinInput.value = n;
      window.api.saveSettings({ jtcatRelogCooldownMin: n });
    });
  }
  if (runPauseInput) {
    runPauseInput.addEventListener('change', function() {
      var n = parseInt(runPauseInput.value, 10);
      if (!isFinite(n) || n < 0) n = 0;   // 0 = never pause (legacy behavior)
      if (n > 60) n = 60;
      runPauseInput.value = n;
      window.api.saveSettings({ jtcatRunPauseAfter: n });
    });
  }
  if (modeHopToggle) {
    modeHopToggle.addEventListener('click', function() {
      modeHopOn = !modeHopOn;
      reflectModeHop();
      // Not saveSettings: the jtcat-mode-hop channel also resets the idle
      // clock and logs which modes are actually reachable on this band.
      window.api.jtcatModeHop({ enabled: modeHopOn, modes: modeHopModes });
    });
  }
  if (modeHopIdleInput) {
    modeHopIdleInput.addEventListener('change', function() {
      var n = parseInt(modeHopIdleInput.value, 10);
      if (!isFinite(n) || n < 1) n = 1;
      if (n > 60) n = 60;
      modeHopIdleInput.value = n;
      window.api.jtcatModeHop({ idleMin: n });
    });
  }

  // --- Waterfall speed -----------------------------------------------------
  // Lines drawn per second. The canvas is only 80 px tall, so at the legacy
  // 60 lines/sec (one line per animation frame) it holds about 1.3 SECONDS of
  // history — a single 15 s FT8 transmission paints ~900 lines, far more than
  // fits, which is why signals read as endless vertical worms instead of the
  // compact per-transmission blocks WSJT-X shows. Slowing it down is what
  // makes the display answer "how busy is this band right now?" (Casey
  // 2026-08-04). Frames between drawn lines are AVERAGED, not dropped, so a
  // weak or brief signal can't fall through the gaps.
  var wfLinesPerSec = 60;   // 60 = legacy behavior (one line per frame)
  function updateWfSpeedHelp() {
    if (!wfSpeedHelp) return;
    var h = (jpWaterfall && jpWaterfall.height) || 80;
    var span = h / wfLinesPerSec;
    var periods = span / 15;
    var fits = periods < 0.95 ? 'less than one FT8 period fits'
      : periods < 1.5 ? 'about one FT8 period fits'
      : 'about ' + Math.round(periods) + ' FT8 periods fit';
    wfSpeedHelp.textContent = 'Lines drawn per second. At ' + wfLinesPerSec + ' the waterfall holds roughly ' +
      (span >= 10 ? Math.round(span) : span.toFixed(1)) + ' seconds of history — ' + fits +
      '. Lower is slower: each transmission becomes a short block (as in WSJT-X) and whole periods fit on screen, which is what shows how busy the band is. Higher is faster and finer-grained, but only a moment of history fits.';
  }
  function setWfSpeed(n, persist) {
    n = parseInt(n, 10);
    if (!isFinite(n) || n < 1) n = 1;
    if (n > 60) n = 60;
    wfLinesPerSec = n;
    if (wfSpeedInput) wfSpeedInput.value = n;
    wfResetAccum();
    updateWfSpeedHelp();
    if (persist) window.api.saveSettings({ jtcatWaterfallSpeed: n });
  }
  if (wfSpeedInput) {
    wfSpeedInput.addEventListener('change', function() { setWfSpeed(wfSpeedInput.value, true); });
  }
  // "Show the audio waterfall" (#391): an operator whose radio's own band scope
  // already shows the band can switch this one off. Off hides the pane and
  // stops drawing it: the loop leaves at its first line and no frame is asked
  // for. The decoder is fed by the capture worklet (startPopoutAudio), never by
  // the waterfall, so decoding and TX carry on; main measures the quiet TX
  // frequency itself when no window reports, and phones get main's own
  // spectrum. The warnings the loop raised (RX gain at 0, silent DAX) and the
  // JTTY Clear-spot levels keep running on a slow tick (wfOffTick).
  var wfShowToggle = document.getElementById('jp-wf-show');
  var wfShown = true;
  function wfApplyShown() {
    if (wfShowToggle) wfShowToggle.classList.toggle('active', wfShown);
    var single = document.getElementById('jp-wf-single');
    if (single) single.classList.toggle('jp-wf-off', !wfShown);
    var multi = document.getElementById('jp-wf-multi');
    if (multi) multi.classList.toggle('jp-wf-off', !wfShown);
  }
  function wfSetShown(on, persist) {
    var was = wfShown;
    wfShown = on !== false;
    wfApplyShown();
    if (!wfShown) {
      if (popoutWaterfallAnim) { cancelAnimationFrame(popoutWaterfallAnim); popoutWaterfallAnim = null; }
      if (multiWfAnim) { cancelAnimationFrame(multiWfAnim); multiWfAnim = null; }
    } else if (!was) {
      resizeWaterfall();   // the canvas measured 0x0 while hidden
      wfResetAccum();
      if (popoutAnalyser && !popoutWaterfallAnim) popoutWaterfallAnim = requestAnimationFrame(popoutWaterfallLoop);
      if (multiActive) buildMultiWaterfalls();
    }
    if (persist) window.api.saveSettings({ jtcatShowWaterfall: wfShown });
  }
  if (wfShowToggle) wfShowToggle.addEventListener('click', function() { wfSetShown(!wfShown, true); });
  // Display floor — the FT-710 scope's Floor slider, on this waterfall too
  // (Casey 2026-09-21). Applied AFTER the silence watchdog reads the raw
  // bins, so a high floor can never fake an 'RX audio silent' verdict.
  function setWfFloor(n, persist) {
    n = parseInt(n, 10);
    if (!isFinite(n) || n < 0) n = 0;
    if (n > 200) n = 200;
    wfFloor = n;
    if (wfFloorInput) wfFloorInput.value = n;
    if (wfFloorVal) wfFloorVal.textContent = n;
    if (persist) window.api.saveSettings({ jtcatWaterfallFloor: n });
  }
  if (wfFloorInput) {
    wfFloorInput.addEventListener('input', function() { setWfFloor(wfFloorInput.value, false); });
    wfFloorInput.addEventListener('change', function() { setWfFloor(wfFloorInput.value, true); });
  }

  // ─── Band scope strip: the radio's OWN spectrum inside this window ─────────
  // The FT-710 streams its band scope over USB (lib/yaesu-scope.js); main runs
  // the helper while this strip is shown, sends scope-state (axis, status,
  // availability) and scope-frame (850 bins). Drawn on renderer/waterfall.js,
  // axis maths from lib/scope-axis.js — the same code the Band Scope window and
  // the web client use. The audio waterfall below it is untouched.
  var bsWrap = document.getElementById('jp-bandscope');
  var bsRow = document.getElementById('jp-bandscope-row');
  var bsToggle = document.getElementById('jp-bandscope-toggle');
  var bsTrace = document.getElementById('jp-bs-trace');
  var bsWfCanvas = document.getElementById('jp-bs-wf');
  var bsFreq = document.getElementById('jp-bs-freq');
  var bsEnableBtn = document.getElementById('jp-bs-enable');
  var bsWf = null;
  var bsState = null;
  var bsLatest = null;
  var bsSmooth = null;
  var bsDialHz = 0;
  var bsOn = false;
  var bsAvailable = false;
  var bsLastWatch = null;
  var bsClickShift = false;   // Shift held on the press that made this click

  function bsAxis() {
    var A = window.ScopeAxis; var s = bsState || {};
    return A.scopeAxis({ centerHz: A.axisCenterFor(s, bsDialHz), spanHz: s.spanHz || 0, anchor: s.anchor || 'center' });
  }
  // A Flex's own waterfall REPLACES the audio waterfall (Casey 2026-10-30:
  // "For Flex users, they should just see this new waterfall, not the old
  // waterfall too ... the bandscope is just unnecessary for digital modes").
  // Required, no checkbox. The audio waterfall stays until the radio's is
  // live (starting, SmartSDR hosting the radio, an error) and in multi-slice
  // (one pan cannot show four bands). Its analyser keeps running hidden: the
  // RX-silent watchdog reads it, and that warning moves onto this waterfall,
  // since a radio can draw signals perfectly while the decoder hears nothing.
  function bsFlex() { return !!(bsAvailable && bsState && bsState.sourceKind === 'flex'); }
  function bsRadioWf() { return bsFlex() && bsState.status === 'live' && !multiActive; }
  function bsShowing() { return !!(bsAvailable && (bsOn || bsFlex())); }
  function bsSyncWatch() {
    var want = bsShowing();
    if (want === bsLastWatch) return;
    bsLastWatch = want;
    if (window.api.scopeWatch) window.api.scopeWatch(want);
  }
  function bsApplyVisibility() {
    var radioWf = bsRadioWf();
    var show = radioWf || (bsOn && bsAvailable && !bsFlex());
    if (bsRow) bsRow.classList.toggle('hidden', !bsAvailable || bsFlex());
    if (bsWrap) {
      bsWrap.classList.toggle('hidden', !show);
      bsWrap.classList.toggle('jp-bs-radio-wf', radioWf);
    }
    var single = document.getElementById('jp-wf-single');
    if (single) single.classList.toggle('jp-wf-replaced', radioWf);
    var silent = document.getElementById('jp-wf-silent');
    var silentHome = radioWf ? bsWrap : single;
    if (silent && silentHome && silent.parentNode !== silentHome) silentHome.appendChild(silent);
    if (show && !bsWf && bsWfCanvas && typeof Waterfall !== 'undefined') {
      bsWf = new Waterfall(bsWfCanvas, { bins: 850, historyRows: 256, colormap: 'turbo', gamma: 0.6, palette: wfPalId, paletteOpts: wfPalOpts });
      if (bsWf.supported) bsWf.onClick(function(frac) { bsTune(frac); });
    }
    if (show && bsWf && bsWf.supported) bsWf.resize();
    bsSyncWatch();
  }
  function bsSetOn(on, persist) {
    bsOn = !!on;
    if (bsToggle) bsToggle.checked = bsOn;
    bsApplyVisibility();
    if (persist) window.api.saveSettings({ jtcatShowBandScope: bsOn });
  }
  function bsTune(frac) {
    var ax = bsAxis();
    if (!ax.known) return;
    // The digital view (main: lib/scope-digital-view.js): a click picks the
    // AUDIO frequency, like a click on the audio waterfall below. Retuning
    // the radio here would pull the whole passband off the watering hole.
    var dw = bsState && bsState.decodeWindow;
    var dialNow = bsDialHz || (bsState && bsState.centerHz) || 0;
    if (dw && dialNow) {
      if (isMskMode()) { mskFixedFreqNotice(); return; }
      var abs = window.ScopeAxis.binToHz(ax, Math.max(0, Math.min(1, frac)) * 849);
      var audio = Math.abs(abs - dialNow);
      audio = Math.round(Math.max(100, Math.min(3000, audio)) / 10) * 10;
      jpTxFreqHz = audio;
      if (txFreqLabel) txFreqLabel.textContent = txFreqText(audio);
      window.api.jtcatSetTxFreq(audio, true); // operator move — honored under Hold TX Freq, re-pins
      // Shift+click: TX only (split), as on the audio waterfall; never in a transceive mode.
      if (!(bsClickShift && !isKeyboardMode())) { jpRxFreqHz = audio; window.api.jtcatSetRxFreq(audio); }
      return;
    }
    var hz = window.ScopeAxis.snapTapHz(window.ScopeAxis.binToHz(ax, Math.max(0, Math.min(1, frac)) * 849), bsState && bsState.spanHz);
    window.api.tune((hz / 1000).toFixed(3), null);
  }
  function bsDraw() {
    if (!bsTrace || !bsShowing()) return;
    var A = window.ScopeAxis;
    var ax = bsAxis();
    var dpr = window.devicePixelRatio || 1;
    var w = Math.max(1, Math.round(bsTrace.clientWidth * dpr)), h = Math.max(1, Math.round(bsTrace.clientHeight * dpr));
    if (bsTrace.width !== w || bsTrace.height !== h) { bsTrace.width = w; bsTrace.height = h; }
    var ctx = bsTrace.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.lineWidth = 1;
    for (var i = 1; i < 10; i++) { var gx = Math.round(i * w / 10) + 0.5; ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke(); }
    if (bsSmooth) {
      ctx.strokeStyle = wfPalTrace || '#4fc3f7'; ctx.lineWidth = 1.2 * dpr; ctx.beginPath();
      for (var b = 0; b < 850; b++) { var x = b * (w - 1) / 849; var y = h - 2 * dpr - (bsSmooth[b] / 255) * (h - 4 * dpr); if (b === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
      ctx.stroke();
    }
    var dial = bsDialHz || (bsState && bsState.centerHz) || 0;   // no dial yet (no radio): main's centre
    var rxBin = dial ? A.hzToBin(ax, dial) : null;
    if (rxBin != null) { var mx = Math.round(rxBin * (w - 1) / 849) + 0.5; ctx.strokeStyle = '#e94560'; ctx.lineWidth = 1.5 * dpr; ctx.beginPath(); ctx.moveTo(mx, 0); ctx.lineTo(mx, h); ctx.stroke(); }
    // Passband + band edges (lib/scope-view.js): shading only, no labels — the strip is short.
    var st = bsState || {};
    if (window.ScopeView) window.ScopeView.drawOverlay(ctx, { w: w, h: h, dpr: dpr, axis: ax, dialHz: dial, passband: st.passband, txHz: st.txHz, bandPlan: st.bandPlan, labels: false, flag: false });
    // The digital view: the decode window shaded and its edges marked, and
    // the TX audio frequency in red (the dial line sits off-screen to the left).
    var dwin = st.decodeWindow;
    if (dwin && dial) {
      var wl = A.hzToBin(ax, dial + dwin.lo), wh = A.hzToBin(ax, dial + dwin.hi);
      var b0 = wl == null ? 0 : wl, b1 = wh == null ? 849 : wh;
      var x0 = Math.min(b0, b1) * (w - 1) / 849, x1 = Math.max(b0, b1) * (w - 1) / 849;
      ctx.fillStyle = 'rgba(79,195,247,0.10)'; ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
      ctx.strokeStyle = 'rgba(79,195,247,0.6)'; ctx.lineWidth = 1 * dpr; ctx.setLineDash([3 * dpr, 3 * dpr]);
      ctx.beginPath();
      if (wl != null) { ctx.moveTo(x0 + 0.5, 0); ctx.lineTo(x0 + 0.5, h); }
      if (wh != null) { ctx.moveTo(x1 - 0.5, 0); ctx.lineTo(x1 - 0.5, h); }
      ctx.stroke(); ctx.setLineDash([]);
    }
    var marks = rxBin == null ? [] : [{ pos: rxBin / 849, color: '#e94560', kind: 'rx' }];
    if (dwin && dial && jpTxFreqHz) {
      var txBin = A.hzToBin(ax, dial + (dwin.lo < 0 ? -jpTxFreqHz : jpTxFreqHz));
      if (txBin != null) {
        var tx = Math.round(txBin * (w - 1) / 849) + 0.5;
        ctx.strokeStyle = '#ff2222'; ctx.lineWidth = 1 * dpr; ctx.beginPath(); ctx.moveTo(tx, 0); ctx.lineTo(tx, h); ctx.stroke();
        marks.push({ pos: txBin / 849, color: '#ff2222', kind: 'tx' });
      }
    }
    if (window.ScopeView) marks = marks.concat(window.ScopeView.passbandMarkers(st.passband, dial, ax));
    if (bsWf && bsWf.supported) bsWf.setMarkers(marks);
    // The frequency scale strip: the same painter as the Band Scope window
    // and ECHOCAT Web (lib/scope-view.js), so the ticks agree everywhere.
    if (bsFreq && window.ScopeView) {
      var fw = Math.max(1, Math.round(bsFreq.clientWidth * dpr)), fh = Math.max(1, Math.round(bsFreq.clientHeight * dpr));
      if (bsFreq.width !== fw || bsFreq.height !== fh) { bsFreq.width = fw; bsFreq.height = fh; }
      window.ScopeView.drawFreqScale(bsFreq.getContext('2d'), { w: fw, h: fh, dpr: dpr, axis: ax, dialHz: dial });
    }
  }
  if (window.api.onScopeState) {
    window.api.onScopeState(function(s) {
      bsState = s || null;
      bsAvailable = !!(s && s.available);
      var st = (s && s.status) || 'stopped';
      var statusEl = document.getElementById('jp-bs-status');
      if (statusEl) {
        statusEl.textContent = ({ stopped: 'Stopped', starting: 'Starting', live: s && s.kind === 1 ? 'Live (synthetic)' : 'Live', blocked: 'Blocked', error: 'Error', unavailable: 'Unavailable' })[st] || st;
        statusEl.style.color = st === 'live' ? '#4ecca3' : (st === 'blocked' || st === 'error') ? '#e94560' : '';
        if (s && s.diag && st !== 'live') statusEl.title = (s.diag.headline || '') + (s.diag.action ? ' — ' + s.diag.action : '');
        else statusEl.title = '';
      }
      var spanEl = document.getElementById('jp-bs-span');
      if (spanEl) spanEl.textContent = s && s.spanHz ? 'Span ' + window.ScopeAxis.formatSpan(s.spanHz) : '';
      var modeEl = document.getElementById('jp-bs-mode');
      if (modeEl) modeEl.textContent = (s && s.modeLabel) || (s && s.anchor ? (window.ScopeAxis ? window.ScopeAxis.anchorLabel(s.anchor) : String(s.anchor).toUpperCase()) : '');
      var needEnable = !!(s && s.kind !== 1 && (s.scuLan === '0' || (s.diag && s.diag.key === 'silent')));
      if (bsEnableBtn) {
        bsEnableBtn.classList.toggle('hidden', !needEnable);
        bsEnableBtn.textContent = (s && s.enableLabel) || 'Enable SCU-LAN10';
      }
      bsApplyVisibility();
      bsDraw();
    });
  }
  if (window.api.onScopeFrame) {
    window.api.onScopeFrame(function(f) {
      if (!bsShowing() || !f || !f.bins || f.bins.length !== 850) return;
      var bins = (wfFloor > 0 && window.ScopeAxis) ? window.ScopeAxis.applyFloor(f.bins, wfFloor) : f.bins;
      bsLatest = bins;
      if (!bsSmooth) bsSmooth = new Float32Array(850);
      for (var i = 0; i < 850; i++) bsSmooth[i] = bsSmooth[i] * 0.45 + bins[i] * 0.55;
      if (bsWf && bsWf.supported) bsWf.pushFrame(bins);
      bsDraw();
    });
  }
  if (window.api.onCatFrequency) {
    window.api.onCatFrequency(function(hz) { if (hz > 0) { bsDialHz = hz; if (bsShowing()) bsDraw(); } });
  }
  if (bsToggle) bsToggle.addEventListener('change', function() { bsSetOn(bsToggle.checked, true); });
  if (bsWfCanvas) bsWfCanvas.addEventListener('mousedown', function(e) { bsClickShift = !!e.shiftKey; });
  if (bsFreq) bsFreq.addEventListener('mousedown', function(e) { bsClickShift = !!e.shiftKey; });
  if (bsTrace) bsTrace.addEventListener('click', function(e) { var r = bsTrace.getBoundingClientRect(); if (r.width > 0) bsTune((e.clientX - r.left) / r.width); });
  if (bsFreq) bsFreq.addEventListener('click', function(e) { var r = bsFreq.getBoundingClientRect(); if (r.width > 0) bsTune((e.clientX - r.left) / r.width); });
  if (bsEnableBtn) bsEnableBtn.addEventListener('click', function() { if (window.api.scopeEnableOnRadio) window.api.scopeEnableOnRadio(); });
  window.addEventListener('resize', function() { if (bsShowing()) { if (bsWf && bsWf.supported) bsWf.resize(); bsDraw(); } });

  // ARRL Field Day mode toggle + exchange entry. Shared by the ⚙ row and the
  // bar chip (the chip delegates here). Turning FD OFF while Hunt: Field Day
  // is selected also drops the hunt to Off — otherwise we'd keep answering
  // CQ FD callers with a standard grid/report exchange.
  function toggleFdMode() {
    fdMode = !fdMode;
    reflectFd();
    window.api.saveSettings({ jtcatFdMode: fdMode });
    if (fdMode && fdExchInput) {
      fdExchInput.focus();
      if (!FD_EXCH_RE.test((fdExchInput.value || '').toUpperCase().trim())) {
        fdExchInput.style.borderColor = 'var(--accent-red, #e94560)';
      }
    }
    if (!fdMode) {
      var sel = document.getElementById('jp-auto-cq');
      if (sel && sel.value === 'fd') {
        sel.value = 'off';
        window.api.jtcatSetAutoCqMode('off');
        ensureFdHuntOption(); // may retire the seasonal option off-season
      }
    }
  }
  if (fdToggle) fdToggle.addEventListener('click', toggleFdMode);
  if (fdChip) fdChip.addEventListener('click', toggleFdMode);
  if (fdExchInput) {
    fdExchInput.addEventListener('change', function() {
      var v = (fdExchInput.value || '').toUpperCase().trim().replace(/\s+/g, ' ');
      fdExchInput.value = v;
      var ok = FD_EXCH_RE.test(v);
      fdExchInput.style.borderColor = ok || !v ? '' : 'var(--accent-red, #e94560)';
      if (ok) window.api.saveSettings({ jtcatFdExch: v });
    });
  }

  // Skip grid toggle — reply to CQs with a signal report instead of our grid
  if (skipTx1Toggle) {
    skipTx1Toggle.addEventListener('click', function() {
      skipTx1 = !skipTx1;
      reflectSkipTx1();
      window.api.saveSettings({ jtcatSkipTx1: skipTx1 });
    });
  }

  // Hunt → Run fallback (KQ4MHD): call CQ into a quiet band, hand back to
  // hunting when it wakes up. main.js owns the switching; this is the switch.
  if (huntCqFallbackToggle) {
    huntCqFallbackToggle.addEventListener('click', function() {
      huntCqFallback = !huntCqFallback;
      reflectHuntCqFallback();
      window.api.saveSettings({ jtcatHuntCqFallback: huntCqFallback });
    });
  }

  // Hunt spotted activators who call a plain CQ. The spot list is the same
  // authority a hunter uses by hand; without this, POTA hunt hears an entire
  // activation and answers none of it because the message says "CQ" and not
  // "CQ POTA" (feature request 2026-09-02).
  if (logPromptToggle) {
    logPromptToggle.addEventListener('click', function() {
      logPrompt = !logPrompt;
      logPromptToggle.classList.toggle('active', logPrompt);
      window.api.saveSettings({ jtcatLogPrompt: logPrompt });
    });
  }
  if (autoRespotToggle) {
    autoRespotToggle.addEventListener('click', function() {
      autoRespot = !autoRespot;
      autoRespotToggle.classList.toggle('active', autoRespot);
      window.api.saveSettings({ jtcatAutoRespot: autoRespot });
    });
  }
  if (fakeItToggle) {
    fakeItToggle.addEventListener('click', function() {
      fakeIt = !fakeIt;
      fakeItToggle.classList.toggle('active', fakeIt);
      window.api.saveSettings({ jtcatFakeIt: fakeIt });
    });
  }
  if (huntSpottedToggle) {
    huntSpottedToggle.addEventListener('click', function() {
      huntSpotted = !huntSpotted;
      reflectHuntSpotted();
      window.api.saveSettings({ jtcatHuntSpotted: huntSpotted });
    });
  }
  // Log every park of a two-fer (#353): the parks the activator's own spot names.
  if (nferParksToggle) {
    nferParksToggle.addEventListener('click', function() {
      nferParks = !nferParks;
      nferParksToggle.classList.toggle('active', nferParks);
      window.api.saveSettings({ jtcatNferParks: nferParks });
    });
  }

  // Answer callers toggle — auto-answer a station calling us directly while
  // Auto-CQ is on and idle (main.js jtcatTryAnswerDirectCaller reads the
  // setting; honored for both popout and phone owners).
  if (answerCallersToggle) {
    answerCallersToggle.addEventListener('click', function() {
      answerCallers = !answerCallers;
      reflectAnswerCallers();
      window.api.saveSettings({ jtcatAnswerCallers: answerCallers });
    });
  }
  if (resendRr73Toggle) {
    resendRr73Toggle.addEventListener('click', function() {
      resendRr73 = !resendRr73;
      reflectResendRr73();
      window.api.saveSettings({ jtcatResendRr73: resendRr73 });
    });
  }

  // Hold TX Freq toggle — WSJT-X "Hold Tx Freq": keep our TX audio frequency
  // fixed instead of following each answered station. Uses the DEDICATED IPC
  // (not saveSettings) so main live-applies the engine setter and echoes the
  // state to the phone — same channel the mobile Hold TX button rides.
  if (holdTxToggle) {
    holdTxToggle.addEventListener('click', function() {
      holdTxFreq = !holdTxFreq;
      reflectHoldTx();
      window.api.jtcatSetHoldTxFreq(holdTxFreq);
    });
  }

  // Hound toggle — FT8 DXpedition (old-style Fox/Hound) hunting mode.
  // Shared by the ⚙ row and the bar chip.
  function toggleHoundMode() {
    houndMode = !houndMode;
    reflectHound();
    window.api.saveSettings({ jtcatHoundMode: houndMode });
  }
  if (houndToggle) houndToggle.addEventListener('click', toggleHoundMode);
  if (houndChip) houndChip.addEventListener('click', toggleHoundMode);

  // ⚙ Options popover — hosts the per-session preferences + special modes
  // (bottom-bar rework 2026-07-16). Toggles on the ⚙ button; closes on
  // outside click or Esc. Rows inside keep their own click handlers.
  // --- Hunt filters popover (plan docs/plan-jtcat-hunt-priorities.md) ---
  var hfBtn = document.getElementById('jp-hunt-filters-btn');
  var hfPop = document.getElementById('jp-hunt-filters-pop');
  var hfDot = document.getElementById('jp-hunt-filters-dot');
  var hideBelowOn = document.getElementById('jp-hide-below-on');
  var hideBelowInput = document.getElementById('jp-hide-below');
  function setHuntFiltersOpen(open) {
    if (!hfPop) return;
    hfPop.classList.toggle('hidden', !open);
    if (hfBtn) hfBtn.setAttribute('aria-expanded', String(!!open));
  }
  // The dot shows whenever any filter differs from today's behaviour.
  var huntPriority = 'strongest';
  var priorityInputs = document.querySelectorAll('input[name="jp-hunt-priority"]');
  function reflectHuntPriority() {
    if (!priorityInputs) return;
    for (var i = 0; i < priorityInputs.length; i++) priorityInputs[i].checked = priorityInputs[i].value === huntPriority;
  }
  // Never answer + auto-skip (settings.jtcatIgnoreCalls / jtcatAutoSkipMin).
  var ignoreCalls = [];
  var autoSkipMin = 30;
  var ignoreListEl = document.getElementById('jp-ignore-list');
  var ignoreAddInput = document.getElementById('jp-ignore-add');
  var autoSkipOn = document.getElementById('jp-auto-skip-on');
  var autoSkipInput = document.getElementById('jp-auto-skip-min');
  function normIgnore(v) {
    v = String(v || '').trim().toUpperCase();
    return /^[A-Z0-9\/]{1,12}\*?$/.test(v) && /[A-Z0-9]/.test(v) ? v : '';
  }
  function parseIgnore(v) {
    var out = [];
    String(v || '').split(',').forEach(function (e) { e = normIgnore(e); if (e && out.indexOf(e) < 0) out.push(e); });
    return out;
  }
  function renderIgnoreList() {
    if (!ignoreListEl) return;
    ignoreListEl.innerHTML = ignoreCalls.map(function (c) {
      return '<span class="jp-hf-chip">' + esc(c) + '<button type="button" data-unignore="' + esc(c) + '" aria-label="Answer ' + esc(c) + ' again" title="Remove">&times;</button></span>';
    }).join('');
  }
  function saveIgnore() {
    window.api.saveSettings({ jtcatIgnoreCalls: ignoreCalls.join(',') });
    renderIgnoreList();
    huntFiltersReflectDot();
  }
  function addIgnore(v) {
    var e = normIgnore(v);
    if (!e || ignoreCalls.indexOf(e) >= 0) return false;
    ignoreCalls.push(e);
    saveIgnore();
    return true;
  }
  function removeIgnore(v) {
    var i = ignoreCalls.indexOf(v);
    if (i < 0) return;
    ignoreCalls.splice(i, 1);
    saveIgnore();
  }
  if (ignoreListEl) ignoreListEl.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-unignore]');
    if (b) removeIgnore(b.getAttribute('data-unignore'));
  });
  function addFromInput() {
    if (!ignoreAddInput) return;
    if (addIgnore(ignoreAddInput.value)) ignoreAddInput.value = '';
    else ignoreAddInput.style.borderColor = 'var(--accent-red, #e94560)';
  }
  if (ignoreAddInput) {
    ignoreAddInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addFromInput(); } });
    ignoreAddInput.addEventListener('input', function () { ignoreAddInput.style.borderColor = ''; });
  }
  var ignoreAddBtn = document.getElementById('jp-ignore-add-btn');
  if (ignoreAddBtn) ignoreAddBtn.addEventListener('click', addFromInput);
  function saveAutoSkip() {
    var v = autoSkipInput ? parseInt(autoSkipInput.value, 10) : NaN;
    if (isFinite(v)) autoSkipMin = Math.max(1, Math.min(240, v));
    var on = !autoSkipOn || autoSkipOn.checked;
    window.api.saveSettings({ jtcatAutoSkipMin: on ? autoSkipMin : 0 });
    huntFiltersReflectDot();
  }
  if (autoSkipOn) autoSkipOn.addEventListener('change', saveAutoSkip);
  if (autoSkipInput) autoSkipInput.addEventListener('change', function () { if (autoSkipOn) autoSkipOn.checked = true; saveAutoSkip(); });
  // The station a decode came from: the CQ's caller, else the second call.
  function senderCallOf(text) {
    var up = String(text || '').toUpperCase();
    if (JtcatParser.isCqText(up)) { var pc = JtcatParser.parseCq(up); return pc && pc.call ? pc.call : ''; }
    var t = up.replace(/[<>]/g, '').trim().split(/\s+/);
    return t.length >= 2 && JtcatParser.looksLikeCallsign(t[1]) ? t[1] : '';
  }
  var rowMenu = document.getElementById('jp-row-menu');
  var rowMenuBtn = document.getElementById('jp-row-menu-ignore');
  var rowMenuCall = '';
  // Open the sender's QRZ page (#1343): the spots table's habit, in the decode list.
  var rowMenuQrz = document.getElementById('jp-row-menu-qrz');
  function closeRowMenu() { if (rowMenu) rowMenu.hidden = true; rowMenuCall = ''; }
  function openRowMenu(e, d) {
    var call = senderCallOf(d && d.text);
    if (!call || !rowMenu || !rowMenuBtn || call === (myCallsign || '').toUpperCase()) return;
    e.preventDefault();
    rowMenuCall = call;
    rowMenuBtn.textContent = ignoreCalls.indexOf(call) >= 0 ? 'Answer ' + call + ' again' : 'Never answer ' + call;
    if (rowMenuQrz) { rowMenuQrz.textContent = 'Open ' + call + ' on QRZ.com'; rowMenuQrz.hidden = !QrzLink.qrzUrl(call); }
    rowMenu.hidden = false;
    rowMenu.style.left = Math.min(e.clientX, window.innerWidth - rowMenu.offsetWidth - 8) + 'px';
    rowMenu.style.top = Math.min(e.clientY, window.innerHeight - rowMenu.offsetHeight - 8) + 'px';
    rowMenuBtn.focus();
  }
  if (rowMenuBtn) rowMenuBtn.addEventListener('click', function () {
    if (!rowMenuCall) return;
    if (ignoreCalls.indexOf(rowMenuCall) >= 0) removeIgnore(rowMenuCall);
    else addIgnore(rowMenuCall);
    closeRowMenu();
  });
  if (rowMenuQrz) rowMenuQrz.addEventListener('click', function () {
    var url = rowMenuCall && QrzLink.qrzUrl(rowMenuCall);
    closeRowMenu();
    if (url && window.api.openExternal) window.api.openExternal(url);
  });
  // Prior contacts card (#154): the log's contacts with this station, read-only.
  var rowMenuPrior = document.getElementById('jp-row-menu-prior');
  if (rowMenuPrior) rowMenuPrior.addEventListener('click', function (e) {
    var call = rowMenuCall, x = e.clientX, y = e.clientY;
    closeRowMenu();
    if (!call || !window.api.priorContacts || !window.PriorContacts) return;
    window.api.priorContacts(call).then(function (data) { PriorContacts.showCard(call, data, x, y); })
      .catch(function (err) { console.error('[prior-contacts]', err); });
  });
  document.addEventListener('mousedown', function (e) { if (rowMenu && !rowMenu.hidden && !rowMenu.contains(e.target)) closeRowMenu(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && rowMenu && !rowMenu.hidden) closeRowMenu(); });
  function huntFiltersReflectDot() {
    if (hfDot) hfDot.hidden = hideBelowDb == null && huntPriority === 'strongest' && !ignoreCalls.length && autoSkipMin > 0 && (!autoSkipOn || autoSkipOn.checked);
  }
  for (var pi = 0; pi < priorityInputs.length; pi++) {
    priorityInputs[pi].addEventListener('change', function (e) {
      if (!e.target.checked) return;
      huntPriority = e.target.value;
      window.api.saveSettings({ jtcatHuntPriority: huntPriority });
      huntFiltersReflectDot();
    });
  }
  function huntFiltersApplySettings(s) {
    var v = (s && s.jtcatHideBelowDb != null && s.jtcatHideBelowDb !== '') ? parseInt(s.jtcatHideBelowDb, 10) : NaN;
    hideBelowDb = isFinite(v) ? v : null;
    if (hideBelowOn) hideBelowOn.checked = hideBelowDb != null;
    if (hideBelowInput && hideBelowDb != null) hideBelowInput.value = String(hideBelowDb);
    huntPriority = ['strongest', 'farthest', 'needed'].indexOf(s && s.jtcatHuntPriority) >= 0 ? s.jtcatHuntPriority : 'strongest';
    ignoreCalls = parseIgnore(s && s.jtcatIgnoreCalls);
    renderIgnoreList();
    var sk = (s && s.jtcatAutoSkipMin != null && s.jtcatAutoSkipMin !== '') ? parseInt(s.jtcatAutoSkipMin, 10) : 30;
    if (!isFinite(sk)) sk = 30;
    if (autoSkipOn) autoSkipOn.checked = sk > 0;
    if (sk > 0) autoSkipMin = sk;
    if (autoSkipInput) autoSkipInput.value = String(autoSkipMin);
    var saved = parseHuntTargets(s && s.jtcatHuntTargets);
    if (saved.length) { huntTargets = saved; reflectHuntUi(); }
    reflectHuntPriority();
    huntFiltersReflectDot();
    rebuildBandActivity();
  }
  function saveHideBelow() {
    var on = hideBelowOn && hideBelowOn.checked;
    var v = hideBelowInput ? parseInt(hideBelowInput.value, 10) : NaN;
    hideBelowDb = on && isFinite(v) ? Math.max(-30, Math.min(20, v)) : null;
    window.api.saveSettings({ jtcatHideBelowDb: hideBelowDb == null ? '' : String(hideBelowDb) });
    huntFiltersReflectDot();
    rebuildBandActivity();
  }
  if (hideBelowOn) hideBelowOn.addEventListener('change', saveHideBelow);
  if (hideBelowInput) hideBelowInput.addEventListener('change', function () { if (hideBelowOn && !hideBelowOn.checked) hideBelowOn.checked = true; saveHideBelow(); });
  if (hfBtn && hfPop) {
    hfBtn.addEventListener('click', function (e) { e.stopPropagation(); setHuntFiltersOpen(hfPop.classList.contains('hidden')); });
    document.addEventListener('mousedown', function (e) {
      if (hfPop.classList.contains('hidden')) return;
      if (hfPop.contains(e.target) || hfBtn.contains(e.target)) return;
      setHuntFiltersOpen(false);
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !hfPop.classList.contains('hidden')) setHuntFiltersOpen(false); });
  }
  // A device changed the filters: reload the panel from the saved keys.
  if (window.api.onJtcatHuntFiltersSaved) {
    window.api.onJtcatHuntFiltersSaved(function (s) {
      if (!s) return;
      if (huntMinDbInput) {
        var f = window.JtcatSnrFloor ? window.JtcatSnrFloor.parseDefault(s.jtcatHuntMinDb) : null;
        huntMinDbInput.value = f == null ? '' : String(f);
      }
      if (huntMinDbBandInput) huntMinDbBandInput.value = s.jtcatHuntMinDbByBand || '';
      huntFiltersApplySettings(s);
    });
  }
  // The status line: main sends it each period while Hunt runs.
  var huntStatusEl = document.getElementById('jp-hunt-status');
  if (window.api.onJtcatHuntStatus && huntStatusEl) {
    window.api.onJtcatHuntStatus(function (st) {
      if (!st || st.off || !st.text) { huntStatusEl.hidden = true; huntStatusEl.textContent = ''; return; }
      huntStatusEl.hidden = false;
      huntStatusEl.textContent = st.text;
    });
  }

  // The session limit line: "Run: 42 min left", then "Run stopped: your
  // 60-minute limit ran out." until Run or Hunt starts again. A click hides
  // the stopped line.
  var sessionLimitEl = document.getElementById('jp-session-limit');
  var sessionLimitDismissed = '';
  if (window.api.onJtcatSessionLimit && sessionLimitEl) {
    window.api.onJtcatSessionLimit(function (st) {
      var text = (st && st.text) || '';
      var stopped = !!(st && st.stopped);
      if (!stopped) sessionLimitDismissed = '';
      if (!text || (stopped && text === sessionLimitDismissed)) { sessionLimitEl.hidden = true; sessionLimitEl.textContent = ''; return; }
      sessionLimitEl.hidden = false;
      sessionLimitEl.textContent = text;
      sessionLimitEl.classList.toggle('stopped', stopped);
      sessionLimitEl.title = stopped ? 'Click to hide' : '';
    });
    sessionLimitEl.addEventListener('click', function () {
      if (!sessionLimitEl.classList.contains('stopped')) return;
      sessionLimitDismissed = sessionLimitEl.textContent;
      sessionLimitEl.hidden = true;
    });
  }

  var optionsBtn = document.getElementById('jp-options-btn');
  var optionsPop = document.getElementById('jp-options-pop');
  function setOptionsPopOpen(open) {
    if (!optionsPop) return;
    optionsPop.classList.toggle('hidden', !open);
    if (optionsBtn) optionsBtn.classList.toggle('active', open);
  }
  if (optionsBtn && optionsPop) {
    optionsBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      setOptionsPopOpen(optionsPop.classList.contains('hidden'));
    });
    document.addEventListener('click', function(e) {
      if (optionsPop.classList.contains('hidden')) return;
      if (optionsPop.contains(e.target) || e.target === optionsBtn) return;
      setOptionsPopOpen(false);
    });
    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && !optionsPop.classList.contains('hidden')) setOptionsPopOpen(false);
    });
  }

  // Live sync from main when a phone flips a shared JTCAT toggle
  // (jtcat-set-skip-tx1 / jtcat-set-hound-mode via ECHOCAT).
  if (window.api.onJtcatFlagState) {
    window.api.onJtcatFlagState(function(data) {
      if (!data) return;
      if (data.key === 'jtcatSkipTx1') { skipTx1 = !!data.enabled; reflectSkipTx1(); }
      if (data.key === 'jtcatFakeIt') { fakeIt = !!data.enabled; if (fakeItToggle) fakeItToggle.classList.toggle('active', fakeIt); }
      else if (data.key === 'jtcatHoundMode') { houndMode = !!data.enabled; reflectHound(); }
      else if (data.key === 'jtcatHoldTxFreq') { holdTxFreq = !!data.enabled; reflectHoldTx(); }
      else if (data.key === 'jtcatResendRr73') { resendRr73 = !!data.enabled; reflectResendRr73(); }
    });
  }

  // Main moved JTCAT to the band the radio is on (a dial turned onto another
  // band's FT8/FT4/FT2 dial, or "Follow the radio"). The radio is already
  // there: mark the band, never tune (GitHub #115).
  if (window.api.onJtcatBandFollow) window.api.onJtcatBandFollow(function(d) {
    if (!d) return;
    var khz = Number(d.freqKhz) || 0;
    var btn = (d.band && document.querySelector('.jp-band-opt[data-band="' + d.band + '"]')) || null;
    document.querySelectorAll('.jp-band-opt').forEach(function(b) { b.classList.remove('active'); });
    if (btn) btn.classList.add('active');
    bandSelectFollowActive();
    decodeLog = [];
    jpStationsClear();
    bandActivity.innerHTML = '<div class="jp-empty">Following the radio to ' + esc(d.band || FreqDots.khzMhz(khz)) + '...</div>';
    myActivity.innerHTML = '<div class="jp-empty">No activity yet</div>';
    markerLayer.clearLayers();
    arcLayer.clearLayers();
    stations = {};
    qsoArcs = {};
    if (myCallsign && myGrid && map) registerStation(myCallsign, myGrid);
    if (btn && khz) window.api.saveSettings({ jtcatLastBandFreq: parseFloat(btn.dataset.freq) || khz });
  });

  // Band buttons
  function selectBand(btn, save) {
    pkDxpOn = null; // a band pick leaves a DXpedition's dial (#1033)
    var freq = parseFloat(btn.dataset.freq);
    if (!(freq > 0)) { showJtcatErrorToast('No ' + modeSelect.value + ' dial on ' + btn.dataset.band); return; }
    // A stopped engine (a voice/CW spot QSY stops it) is started first, or the
    // radio moves and "Switching to 17m..." waits for decodes that can never
    // come (bobve 10-30; an FT8 spot click and the mode select both land
    // here). Start before tuning: starting clears the dial anchor the tune sets.
    if (engineStopped) {
      window.api.jtcatStart(modeSelect.value);
      setEngineStopped(false);
    }
    window.api.tune(freq, modeSelect.value);
    // WSPR: tell the decoder which dial we're on (MHz) so it reports absolute
    // spot frequencies and picks the band.
    if (modeSelect.value === 'WSPR' && window.api.jtcatSetWsprDial) {
      window.api.jtcatSetWsprDial(btn.dataset.band);
      wsprClearSpots();
    }
    document.querySelectorAll('.jp-band-opt').forEach(function(b) { b.classList.remove('active'); });
    btn.classList.add('active');
    // Clear decodes
    decodeLog = [];
    jpStationsClear();
    bandActivity.innerHTML = '<div class="jp-empty">' + (save ? 'Switching to ' + btn.dataset.band + '...' : 'Waiting for signals...') + '</div>';
    myActivity.innerHTML = '<div class="jp-empty">No activity yet</div>';
    markerLayer.clearLayers();
    arcLayer.clearLayers();
    stations = {};
    qsoArcs = {};
    // Re-register own station so QSO arcs can draw to/from us
    if (myCallsign && myGrid && map) registerStation(myCallsign, myGrid);
    if (save) {
      // Partial save — only save the band freq, don't trigger full CAT reconnect
      window.api.saveSettings({ jtcatLastBandFreq: freq });
    }
  }

  // The band dropdown: picking an option is the old button click. Every
  // other path (spot follow, mode hop, WSPR band hop, restore) still marks an
  // option "active" directly, so the select follows that class rather than
  // each path having to remember it.
  var bandSelect = document.getElementById('jp-band');
  function bandSelectFollowActive() {
    var a = bandSelect && bandSelect.querySelector('.jp-band-opt.active');
    if (a && bandSelect.value !== a.value) bandSelect.value = a.value;
  }
  if (bandSelect) {
    bandSelect.addEventListener('change', function() {
      setTimeout(applyJpRigBands, 0); // the band just left hides if the radio is not used on it
      var opt = bandSelect.options[bandSelect.selectedIndex];
      if (opt) selectBand(opt, true);
    });
    new MutationObserver(bandSelectFollowActive).observe(bandSelect, { subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  // --- Band and mode picker (Casey 2026-11-02; the phone's Digi picker) ---
  // The toolbar's one "20m FT8" button and the dialog it opens.
  // The hidden #jp-band / #jp-mode selects stay the sources of truth: the
  // picker only PICKS until Switch, then drives them exactly as the dropdowns
  // did (selectBand for a band, the mode select's change event for a mode).
  var bandModeBtn = document.getElementById('jp-bandmode');
  var bmBandEl = document.getElementById('jp-bm-band');
  var bmModeEl = document.getElementById('jp-bm-mode');
  var pickerEl = document.getElementById('jp-picker');
  var pkModesEl = document.getElementById('jp-pk-modes');
  var pkBandsEl = document.getElementById('jp-pk-bands');
  var pkApplyBtn = document.getElementById('jp-pk-apply');
  var pkHintEl = document.getElementById('jp-pk-hint');
  var PK_MODE_LABEL = { FT8: 'FT8', FT4: 'FT4', FT2: 'FT2', WSPR: 'WSPR', PSK31: 'PSK', JTTY: 'JTTY', MSK144: 'MSK144' };
  var pk = { mode: '', band: '', dxp: '' };
  // #1033 DXpeditions on the air (main's list, lib/dxpedition-dials.js) and
  // the one the radio was last tuned to from here (null after any band pick).
  var pkDxpList = [];
  var pkDxpOn = null;
  var pkDxpsEl = document.getElementById('jp-pk-dxps');
  var pkDxpSecEl = document.getElementById('jp-pk-dxp-sec');
  // Dials the VFO way everywhere (14.074.00, 7.047.50; lib/freq-dots.js).
  function pkFmtMhz(k) {
    return FreqDots.khzMhz(k);
  }
  function pkActiveBand() {
    var a = document.querySelector('.jp-band-opt.active');
    return a ? a.dataset.band : (bandSelect ? bandSelect.value : '');
  }
  function pkModeLabel(m) { return PK_MODE_LABEL[m] || m; }
  // The toolbar button follows the selects: band and mode.
  function syncBandMode() {
    if (!bandModeBtn) return;
    var band = pkActiveBand();
    bandModeBtn.classList.toggle('jp-stopped', engineStopped);
    if (bmBandEl) bmBandEl.textContent = (engineStopped && pkRadioBand()) || band || '--';
    if (bmModeEl) bmModeEl.textContent = engineStopped ? (radioMode || 'Stopped') : pkModeLabel(modeSelect.value);
    // Running, but the radio is off JTCAT's dial: the distance at which main's
    // pre-TX guard refuses to transmit.
    var dial = document.querySelector('.jp-band-opt.active');
    var expectKhz = pkDxpOn ? pkDxpOn.khz : parseFloat(dial ? dial.dataset.freq : 0);
    var off = !engineStopped && !multiActive && radioHz > 0 && !!dial && Math.abs(radioHz - expectKhz * 1000) > 2500;
    if (radioFreqEl) {
      radioFreqEl.style.color = off ? 'var(--accent-orange, #f0a500)' : '#4fc3f7';
      radioFreqEl.title = !off ? 'Radio frequency'
        : pkDxpOn ? 'Radio frequency: off the ' + pkDxpOn.call + ' dial'
        : 'Radio frequency: off the ' + pkModeLabel(modeSelect.value) + ' dial for ' + band;
    }
  }
  // The band the radio is on, by the nearest JTCAT dial.
  function pkRadioBand() {
    var best = '', bestD = Infinity;
    document.querySelectorAll('.jp-band-opt').forEach(function(o) {
      var d = Math.abs(parseFloat(o.dataset.freq) * 1000 - radioHz);
      if (d < bestD) { bestD = d; best = o.dataset.band; }
    });
    return radioHz > 0 ? best : '';
  }
  // #1033 DXpeditions on the air with a published FT8/FT4 dial, under the
  // bands. Shown only when one is on a band this radio uses. Picking one is
  // like picking a band: nothing changes until Switch. Returns the picked row.
  function pkRenderDxps(curBand) {
    if (!pkDxpsEl || !pkDxpSecEl) return null;
    var bands = [];
    document.querySelectorAll('.jp-band-opt').forEach(function(bo) { if (!bo.hidden || bo.dataset.band === curBand) bands.push(bo.dataset.band); });
    var modes = Array.prototype.map.call(modeSelect.options, function(o) { return o.value; });
    var rows = window.DxpeditionDials ? DxpeditionDials.pickerDxpeditionDials(pkDxpList, { bands: bands, modes: modes }) : [];
    var picked = null;
    pkDxpsEl.innerHTML = '';
    rows.forEach(function(d) {
      var on = d.key === pk.dxp;
      if (on) picked = d;
      var tag = DxpeditionDials.dxpeditionTag(d);
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'jp-pk-band jp-pk-dxp' + (on ? ' on' : '');
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(on));
      b.dataset.dxp = d.key;
      b.setAttribute('aria-label', d.call + ', ' + d.mode + ', ' + pkFmtMhz(d.khz).replace(' MHz', ' megahertz') + (tag ? ', ' + tag : ''));
      b.title = (d.entity ? d.entity + ': ' : '') + d.call + ' on ' + d.mode + ' ' + pkFmtMhz(d.khz) + (d.end ? ', until ' + d.end : '');
      b.innerHTML = '<span class="jp-pk-band-name">' + esc(d.call) + '</span>' +
        '<span class="jp-pk-band-dial">' + esc(d.mode + ' ' + FreqDots.fromKhz(d.khz)) + '</span>' +
        (tag ? '<span class="jp-pk-dxp-tag">' + esc(tag) + '</span>' : '');
      b.addEventListener('click', function() { pk.dxp = d.key; pk.mode = d.mode; pk.band = d.band; pkRender(); });
      pkDxpsEl.appendChild(b);
    });
    var dxpEl = pkDxpsEl, dxpSec = pkDxpSecEl;
    dxpSec.hidden = dxpEl.hidden = !rows.length;
    if (!picked) pk.dxp = '';
    return picked;
  }
  function pkRenderDxpApply(d) {
    var same = !engineStopped && !!pkDxpOn && pkDxpOn.key === d.key;
    if (pkApplyBtn) {
      pkApplyBtn.disabled = same;
      pkApplyBtn.textContent = (same ? 'On ' : 'Tune to ') + d.call + ' ' + d.mode + ' ' + FreqDots.fromKhz(d.khz);
    }
    if (pkHintEl) {
      var note = DxpeditionDials.dxpeditionNote(d, houndMode);
      pkHintEl.textContent = (same ? 'Tuned to their published dial.'
        : 'Tunes the radio to ' + pkFmtMhz(d.khz) + (engineStopped ? ' and starts decoding.' : ' and keeps decoding.')) + (note ? ' ' + note : '');
    }
  }
  // Tune to a DXpedition: the band pick first (its mode, its band, starting a
  // stopped engine), then the JTCAT tune to their dial. A tune from this
  // window moves main's pre-TX dial anchor, so TX is allowed on their dial.
  function tuneDxpedition(d) {
    var bandOpt = document.querySelector('.jp-band-opt[data-band="' + d.band + '"]');
    var hasMode = Array.prototype.some.call(modeSelect.options, function(x) { return x.value === d.mode; });
    if (hasMode && modeSelect.value !== d.mode) {
      if (bandOpt) {
        document.querySelectorAll('.jp-band-opt').forEach(function(bo) { bo.classList.remove('active'); });
        bandOpt.classList.add('active');
      }
      modeSelect.value = d.mode;
      modeSelect.dispatchEvent(new Event('change')); // selectBand on the band's own dial; the tune below lands after it
    } else if (bandOpt && parseFloat(bandOpt.dataset.freq) > 0) {
      selectBand(bandOpt, true);
    }
    // Start before tuning: starting clears the dial anchor the tune then sets.
    if (engineStopped) {
      window.api.jtcatStart(modeSelect.value);
      setEngineStopped(false);
    }
    window.api.tune(d.khz, d.mode);
    pkDxpOn = d;
    document.querySelectorAll('.jp-band-opt').forEach(function(b) { b.classList.toggle('active', b.dataset.band === d.band); });
    bandSelectFollowActive();
    syncBandMode();
    showJtcatWarnToast('Tuned to ' + d.call + ' on ' + FreqDots.khzMhz(d.khz) + ' ' + d.mode, DxpeditionDials.dxpeditionNote(d, houndMode));
  }
  // Switch with a DXpedition picked.
  function pkApplyDxpedition() {
    var rows = window.DxpeditionDials ? DxpeditionDials.pickerDxpeditionDials(pkDxpList, {}) : [];
    var d = rows.filter(function(r) { return r.key === pk.dxp; })[0];
    if (d) tuneDxpedition(d);
    pkClose();
  }
  function pkIsOpen() { return !!pickerEl && !pickerEl.classList.contains('hidden'); }
  function pkRender() {
    if (!pkModesEl || !pkBandsEl) return;
    var curMode = modeSelect.value, curBand = pkActiveBand();
    var table = bandTableFor(pk.mode);
    pkModesEl.innerHTML = '';
    Array.prototype.forEach.call(modeSelect.options, function(o) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'jp-pk-mode' + (o.value === pk.mode ? ' on' : '');
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(o.value === pk.mode));
      b.dataset.mode = o.value;
      b.textContent = pkModeLabel(o.value);
      // A Beta mode says so under its name (MSK144, #685), in the chip itself.
      if (o.dataset && o.dataset.beta) {
        var betaEl = document.createElement('span');
        betaEl.className = 'jp-pk-beta';
        betaEl.textContent = 'Beta';
        b.appendChild(betaEl);
        b.setAttribute('aria-label', pkModeLabel(o.value) + ', Beta');
      }
      if (o.title) b.title = o.title;
      b.addEventListener('click', function() {
        pk.mode = o.value;
        pk.dxp = '';
        // Keep the band if the new mode has a dial for it, else the first that does.
        var t = bandTableFor(pk.mode);
        if (!t[pk.band]) {
          var first = '';
          document.querySelectorAll('.jp-band-opt').forEach(function(bo) { if (!first && !bo.hidden && t[bo.dataset.band]) first = bo.dataset.band; });
          pk.band = t['20m'] && !isBandHidden('20m') ? '20m' : (first || pk.band);
        }
        pkRender();
      });
      pkModesEl.appendChild(b);
    });
    pkBandsEl.innerHTML = '';
    var shown = 0;
    document.querySelectorAll('.jp-band-opt').forEach(function(bo) {
      var band = bo.dataset.band;
      if (bo.hidden && band !== curBand) return; // rig-bands: not a band this radio uses
      var khz = table[band];
      // MSK144 (#685): only the bands the region's table lists, not greyed boxes.
      if (!khz && (pk.mode === 'MSK144' || band === '4m')) return; // 4 m has a dial in MSK144 only
      var b = document.createElement('button');
      b.type = 'button';
      var bandOn = band === pk.band && !pk.dxp;
      b.className = 'jp-pk-band' + (bandOn ? ' on' : '');
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(bandOn));
      b.dataset.band = band;
      if (!khz) {
        b.disabled = true;
        b.setAttribute('aria-label', band + ', no ' + pkModeLabel(pk.mode) + ' frequency');
        b.innerHTML = '<span class="jp-pk-band-name">' + esc(band) + '</span><span class="jp-pk-band-dial">No ' + esc(pkModeLabel(pk.mode)) + ' dial</span>';
      } else {
        b.setAttribute('aria-label', band + ', ' + pkFmtMhz(khz).replace(' MHz', ' megahertz'));
        b.innerHTML = '<span class="jp-pk-band-name">' + esc(band) + '</span><span class="jp-pk-band-dial">' + esc(pkFmtMhz(khz)) + '</span>';
        b.addEventListener('click', function() { pk.band = band; pk.dxp = ''; pkRender(); });
      }
      pkBandsEl.appendChild(b);
      shown++;
    });
    if (!shown) pkBandsEl.innerHTML = '<div class="jp-pk-hint">This radio has no ' + esc(pkModeLabel(pk.mode)) + ' bands.</div>';
    var dxpRow = pkRenderDxps(curBand);
    if (dxpRow) { pkRenderDxpApply(dxpRow); return; }
    // On a DXpedition's dial, picking its own band again is a switch back to the standard dial.
    var same = !engineStopped && pk.mode === curMode && pk.band === curBand && !pkDxpOn;
    var dial = table[pk.band];
    if (pkApplyBtn) {
      pkApplyBtn.disabled = same || !dial;
      pkApplyBtn.textContent = same ? 'Running ' + pkModeLabel(curMode) + ' on ' + curBand : 'Switch to ' + pkModeLabel(pk.mode) + ' on ' + pk.band;
    }
    if (pkHintEl) {
      pkHintEl.textContent = same ? 'Pick a band or mode to switch. Nothing changes until you press the button.'
        : (dial ? 'Tunes the radio to ' + pkFmtMhz(dial) + (engineStopped ? ' and starts decoding.' : ' and keeps decoding.') : 'Pick a band with a ' + pkModeLabel(pk.mode) + ' dial.');
    }
  }
  function isBandHidden(band) {
    var o = document.querySelector('.jp-band-opt[data-band="' + band + '"]');
    return !o || o.hidden;
  }
  function pkOpen() {
    if (!pickerEl) return;
    pk.mode = modeSelect.value;
    pk.band = pkActiveBand();
    pk.dxp = pkDxpOn && !engineStopped ? pkDxpOn.key : '';
    // Stopped: offer the band the radio went to, when this mode has a dial there.
    if (engineStopped && bandTableFor(pk.mode)[pkRadioBand()] && !isBandHidden(pkRadioBand())) pk.band = pkRadioBand();
    pkRender();
    pickerEl.classList.remove('hidden');
    if (bandModeBtn) bandModeBtn.setAttribute('aria-expanded', 'true');
    var on = pkBandsEl.querySelector('.jp-pk-band.on') || (pkDxpsEl && pkDxpsEl.querySelector('.jp-pk-dxp.on')) || pkModesEl.querySelector('.jp-pk-mode.on');
    if (on) on.focus();
  }
  function pkClose() {
    if (!pickerEl) return;
    pickerEl.classList.add('hidden');
    if (bandModeBtn) { bandModeBtn.setAttribute('aria-expanded', 'false'); bandModeBtn.focus(); }
  }
  // Switch: band and mode together. A mode change goes through the mode
  // select's own change handler, which retunes to the ACTIVE band's dial for
  // the new mode, so the band is marked active first; a band-only change is
  // the same selectBand call the old dropdown made.
  function pkApply() {
    if (pk.dxp) { pkApplyDxpedition(); return; }
    var curMode = modeSelect.value, curBand = pkActiveBand(), wasStopped = engineStopped;
    var opt = document.querySelector('.jp-band-opt[data-band="' + pk.band + '"]');
    if (!opt || !bandTableFor(pk.mode)[pk.band]) return;
    // Start before tuning: starting clears the dial anchor the tune then sets.
    if (engineStopped) {
      window.api.jtcatStart(pk.mode);
      setEngineStopped(false);
      if (pk.mode === curMode) selectBand(opt, true);
    }
    if (pk.mode !== curMode) {
      document.querySelectorAll('.jp-band-opt').forEach(function(bo) { bo.classList.remove('active'); });
      opt.classList.add('active');
      modeSelect.value = pk.mode;
      modeSelect.dispatchEvent(new Event('change'));
    } else if ((pk.band !== curBand || pkDxpOn) && !wasStopped) {
      selectBand(opt, true);
    }
    pkClose();
  }
  if (bandModeBtn) bandModeBtn.addEventListener('click', function() { pkIsOpen() ? pkClose() : pkOpen(); });
  var pkScrim = document.getElementById('jp-picker-scrim');
  if (pkScrim) pkScrim.addEventListener('click', pkClose);
  var pkDone = document.getElementById('jp-picker-done');
  if (pkDone) pkDone.addEventListener('click', pkClose);
  if (pkApplyBtn) pkApplyBtn.addEventListener('click', pkApply);
  // B opens the picker (outside text fields); inside it Esc closes, Enter
  // switches, and the arrow keys walk the group the focus is in (4 across).
  document.addEventListener('keydown', function(e) {
    var t = e.target;
    var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    if (!pkIsOpen()) {
      if ((e.key === 'b' || e.key === 'B') && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); pkOpen(); }
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); pkClose(); return; }
    if (e.key === 'Enter' && !(t && t.id === 'jp-picker-done')) { e.preventDefault(); if (pkApplyBtn && !pkApplyBtn.disabled) pkApply(); return; }
    var dirs = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -4, ArrowDown: 4 };
    if (!(e.key in dirs)) return;
    var group = t && t.closest ? t.closest('.jp-pk-bands, .jp-pk-modes') : null;
    if (!group) return;
    e.preventDefault();
    var items = Array.prototype.slice.call(group.querySelectorAll('button'));
    var step = group === pkModesEl ? (dirs[e.key] < 0 ? -1 : 1)
      : group === pkDxpsEl && Math.abs(dirs[e.key]) === 4 ? dirs[e.key] / 4 * 3 : dirs[e.key]; // DXpeditions are 3 across
    var i = items.indexOf(t), j = i + step;
    if (j < 0 || j >= items.length) return;
    items[j].focus();
    if (!items[j].disabled) items[j].click();
  });
  // Follow every path that moves the selects, with or without a change event:
  // the band's "active" class (observed), the mode select's value (a setter
  // wrap, since mode hop and restore assign it directly), and rig-bands.
  if (bandSelect) new MutationObserver(function() { syncBandMode(); if (pkIsOpen()) pkRender(); }).observe(bandSelect, { subtree: true, attributes: true, attributeFilter: ['class', 'data-freq', 'hidden'] });
  (function() {
    var d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (!d || !d.set) return;
    Object.defineProperty(modeSelect, 'value', {
      configurable: true,
      get: function() { return d.get.call(this); },
      set: function(v) { d.set.call(this, v); syncBandMode(); },
    });
  })();
  modeSelect.addEventListener('change', syncBandMode);
  syncBandMode();

  // DXpeditions on the air with a published FT8/FT4 dial (level_death
  // 2026-10-31; the feed's `freqs`, lib/dxpedition-dials.js). They sat in the
  // old band menu until the picker replaced it; since #1033 they are a group
  // in the picker (pkRenderDxps), tuned by tuneDxpedition.
  function renderDxpeditionDials(list) {
    pkDxpList = Array.isArray(list) ? list : [];
    if (pkIsOpen()) pkRender();
  }
  if (window.api.onJtcatDxpeditions) window.api.onJtcatDxpeditions(renderDxpeditionDials);
  if (window.api.jtcatDxpeditionsGet) window.api.jtcatDxpeditionsGet().then(renderDxpeditionDials).catch(function() {});

  // main.js hopped the FTx mode on us (settings.jtcatModeHop). The radio and
  // the engine have already moved — this is only the display catching up, so
  // nothing here re-tunes or re-saves: doing either would fight the QSY that
  // just happened. Assigning modeSelect.value does not fire change, which is
  // exactly why the mode select can be updated safely from here.
  if (window.api.onJtcatModeHopped) {
    window.api.onJtcatModeHopped(function(d) {
      if (!d || !d.mode) return;
      pkDxpOn = null; // the hop moved the radio to the new mode's own dial
      modeSelect.value = d.mode;
      updateBandFreqs();  // band buttons now carry the new mode's dials
      document.querySelectorAll('.jp-band-opt').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.band === d.band);
      });
      // The mode we left decoded a different frequency on a different
      // cadence. Leaving its decodes stacked above the new ones reads as one
      // band that suddenly went strange, so clear down exactly as a band
      // change does.
      decodeLog = [];
      jpStationsClear();
      bandActivity.innerHTML = '<div class="jp-empty">' + (d.from || 'That mode') +
        ' was quiet — listening on ' + d.mode + '...</div>';
      myActivity.innerHTML = '<div class="jp-empty">No activity yet</div>';
      markerLayer.clearLayers();
      arcLayer.clearLayers();
      stations = {};
      qsoArcs = {};
      if (myCallsign && myGrid && map) registerStation(myCallsign, myGrid);
    });
  }

  // ===================== WSPR =====================
  // WSPR is a beacon/propagation mode, not a QSO mode. This pane swaps in for
  // the FT8 decode/QSO UI: a rich spot list (who heard what, how far) + beacon
  // controls. Decode comes from the separate wsprd process via main.js.
  var wsprPane = document.getElementById('jp-wspr-pane');
  var decodePane = document.querySelector('.jp-decode-pane');
  var controlsBar = document.querySelector('.jp-controls');
  var wsprListEl = document.getElementById('jp-wspr-list');
  var wsprMetaEl = document.getElementById('jp-wspr-meta');
  var wsprNextEl = document.getElementById('jp-wspr-next');
  var wsprTxEnable = document.getElementById('jp-wspr-tx-enable');
  var wsprTxPctEl = document.getElementById('jp-wspr-txpct');
  var wsprTxPctVal = document.getElementById('jp-wspr-txpct-val');
  var wsprDbmEl = document.getElementById('jp-wspr-dbm');
  var wsprDbmFromHost = false;                                      // the host's beacon state has drawn the menu
  // The Reported power menu: Auto (follows the beacon's RF power, #268) or a
  // fixed WSPR value 0..60 dBm, drawn by lib/wspr/dbm.js exactly as ECHOCAT
  // Web draws it, so both show the same value.
  function wsprRenderDbm(st) {
    if (!wsprDbmEl || !window.WsprDbm || !st) return;
    var m = window.WsprDbm.menu(st);
    if (wsprDbmEl.options.length !== m.options.length) {
      wsprDbmEl.innerHTML = '';
      m.options.forEach(function(o) { var el = document.createElement('option'); el.value = o.value; wsprDbmEl.appendChild(el); });
    }
    m.options.forEach(function(o, i) { wsprDbmEl.options[i].textContent = o.text; });
    wsprDbmEl.value = m.value;
  }
  var wsprRunEl = document.getElementById('jp-wspr-run');          // how long the beacon runs (0 = until stopped)
  var wsprRunAsked = false;                                        // the one-time question has been answered
  var wsprRunAskVisible = function() { var a = document.getElementById('jp-wspr-run-ask'); return !!(a && !a.classList.contains('hidden')); };
  var wsprUploadEl = document.getElementById('jp-wspr-upload');
  var wsprSortBtn = document.getElementById('jp-wspr-sort');
  var wsprClearBtn = document.getElementById('jp-wspr-clear');
  var wsprStatsEl = document.getElementById('jp-wspr-stats');
  var wsprShowHeard = document.getElementById('jp-wspr-show-heard');
  var wsprHopCb = document.getElementById('jp-wspr-hop');
  var wsprHopBandsEl = document.getElementById('jp-wspr-hop-bands');
  var wsprHopSel = [];
  var wsprSpots = [];
  var wsprHeard = [];           // "where am I heard" reception reports (wspr.live)
  var wsprSortByDx = false;
  var wsprDistUnit = 'mi';
  var wsprMarkerLayer = L.layerGroup();   // who I hear (RX spots)
  var wsprHeardLayer = L.layerGroup();    // who hears me (TX footprint)

  function wsprFmtDist(mi) {
    return wsprDistUnit === 'km' ? Math.round(mi * 1.60934) + ' km' : mi + ' mi';
  }

  function wsprEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function(c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function wsprFmtTime(t) {
    if (t && /^\d{4}$/.test(t)) return t.slice(0, 2) + ':' + t.slice(2);
    return t || '';
  }
  // SNR colour steps: one table for the dots, the "heard you" lines AND the
  // map legend, so the legend can never disagree with what is drawn.
  var WSPR_SNR_STEPS = [
    { min: -10, color: '#4ecca3', label: '−10 dB or better' },   // strong — green
    { min: -20, color: '#f0a500', label: '−11 to −20 dB' }, // moderate — amber
    { min: -Infinity, color: '#e94560', label: 'below −20 dB' },  // weak — red
  ];
  var WSPR_SNR_NONE = { color: '#888', label: 'no SNR reported' };
  function wsprSnrColor(snr) {
    if (snr == null) return WSPR_SNR_NONE.color;
    for (var i = 0; i < WSPR_SNR_STEPS.length; i++) if (snr >= WSPR_SNR_STEPS[i].min) return WSPR_SNR_STEPS[i].color;
    return WSPR_SNR_STEPS[WSPR_SNR_STEPS.length - 1].color;
  }
  // The map legend for WSPR (a user remembered one; there wasn't). Shown only
  // in WSPR mode, beside the dots it explains.
  var wsprLegend = null;
  function wsprLegendControl() {
    if (wsprLegend || typeof L === 'undefined') return wsprLegend;
    wsprLegend = L.control({ position: 'bottomright' });
    wsprLegend.onAdd = function() {
      var d = L.DomUtil.create('div', 'jp-wspr-legend');
      var t = document.createElement('div');
      t.className = 'jp-wspr-legend-title';
      t.textContent = 'Signal (SNR)';
      d.appendChild(t);
      WSPR_SNR_STEPS.concat([WSPR_SNR_NONE]).forEach(function(step) {
        var row = document.createElement('div');
        row.className = 'jp-wspr-legend-row';
        var dot = document.createElement('span');
        dot.className = 'jp-wspr-legend-dot';
        dot.style.background = step.color;
        row.appendChild(dot);
        row.appendChild(document.createTextNode(step.label));
        d.appendChild(row);
      });
      var note = document.createElement('div');
      note.className = 'jp-wspr-legend-note';
      note.textContent = 'Dots: stations heard. Dashed lines: stations that heard you.';
      d.appendChild(note);
      L.DomEvent.disableClickPropagation(d);
      return d;
    };
    return wsprLegend;
  }

  function applyWsprMode(on) {
    if (wsprPane) wsprPane.classList.toggle('hidden', !on);
    if (decodePane) decodePane.classList.toggle('hidden', on);
    if (controlsBar) controlsBar.classList.toggle('hidden', on);
    if (on) setOptionsPopOpen(false); // bar is hiding — don't strand the ⚙ popover
    if (on && qsoTracker) qsoTracker.classList.add('hidden');
    // The toolbar "TX: 1500 Hz" is the FT8/FT4/FT2 audio offset — meaningless in
    // WSPR, where each transmission picks a random spot in the 200 Hz sub-band.
    if (txFreqLabel) txFreqLabel.style.display = on ? 'none' : '';
    if (map) {
      if (on) {
        markerLayer.clearLayers(); arcLayer.clearLayers();
        if (!map.hasLayer(wsprMarkerLayer)) wsprMarkerLayer.addTo(map);
        if (wsprShowHeard.checked && !map.hasLayer(wsprHeardLayer)) wsprHeardLayer.addTo(map);
        var lg = wsprLegendControl();
        if (lg && !lg._map) lg.addTo(map);
      } else {
        if (map.hasLayer(wsprMarkerLayer)) wsprMarkerLayer.remove();
        if (map.hasLayer(wsprHeardLayer)) wsprHeardLayer.remove();
        if (wsprLegend && wsprLegend._map) wsprLegend.remove();
      }
    }
    if (on) wsprRender();
  }

  function wsprInit(s) {
    s = s || {};
    wsprDistUnit = s.distUnit === 'km' ? 'km' : 'mi';
    if (s.wsprTxPct != null) wsprTxPctEl.value = s.wsprTxPct;
    if (wsprRunEl) wsprRunEl.value = String(Number(s.wsprBeaconRunMin) > 0 ? Math.round(Number(s.wsprBeaconRunMin)) : 0);
    if (wsprRunEl && !Array.prototype.some.call(wsprRunEl.options, function(o) { return o.value === wsprRunEl.value; })) wsprRunEl.value = '0';
    wsprRunAsked = !!s.wsprBeaconRunAsked;
    wsprTxPctVal.textContent = wsprTxPctEl.value + '%';
    // Reported power: the host's beacon state draws the menu (it knows the
    // beacon's RF power); until it arrives, the saved choice.
    if (!wsprDbmFromHost) wsprRenderDbm({ dBmAuto: s.wsprDbmAuto, dBm: s.wsprDbm != null ? s.wsprDbm : 30 });
    wsprUploadEl.checked = !!s.wsprUpload;

    wsprTxPctEl.addEventListener('input', function() { wsprTxPctVal.textContent = wsprTxPctEl.value + '%'; });
    wsprTxPctEl.addEventListener('change', function() {
      var v = parseInt(wsprTxPctEl.value, 10);
      window.api.saveSettings({ wsprTxPct: v });
      if (window.api.jtcatWsprBeacon) window.api.jtcatWsprBeacon({ txPct: v });
    });
    wsprDbmEl.addEventListener('change', function() {
      // Auto or a fixed value; the host saves it and echoes the beacon state.
      if (window.api.jtcatWsprBeacon && window.WsprDbm) window.api.jtcatWsprBeacon(window.WsprDbm.controlFromMenu(wsprDbmEl.value));
    });
    wsprUploadEl.addEventListener('change', function() {
      window.api.saveSettings({ wsprUpload: wsprUploadEl.checked });
    });
    function wsprBeaconSend(extra) {
      if (!window.api.jtcatWsprBeacon) return;
      window.api.jtcatWsprBeacon(Object.assign({
        enabled: wsprTxEnable.checked,
        txPct: parseInt(wsprTxPctEl.value, 10),
        runMin: wsprRunEl ? parseInt(wsprRunEl.value, 10) || 0 : 0,
      }, extra || {}));
    }
    var wsprRunAsk = document.getElementById('jp-wspr-run-ask');
    var wsprRunAskSel = document.getElementById('jp-wspr-run-ask-sel');
    wsprTxEnable.addEventListener('change', function() {
      // First time on: ask how long it should run (K2BDE). The answer lands in
      // the Run select, where it can be changed any time after.
      if (wsprTxEnable.checked && !wsprRunAsked && wsprRunAsk) {
        wsprTxEnable.checked = false;
        if (wsprRunAskSel && wsprRunEl) wsprRunAskSel.value = wsprRunEl.value;
        wsprRunAsk.classList.remove('hidden');
        return;
      }
      wsprBeaconSend();
    });
    var wsprRunAskGo = document.getElementById('jp-wspr-run-ask-go');
    var wsprRunAskCancel = document.getElementById('jp-wspr-run-ask-cancel');
    if (wsprRunAskGo) wsprRunAskGo.addEventListener('click', function() {
      if (wsprRunEl && wsprRunAskSel) wsprRunEl.value = wsprRunAskSel.value;
      wsprRunAsked = true;
      if (wsprRunAsk) wsprRunAsk.classList.add('hidden');
      wsprTxEnable.checked = true;
      wsprBeaconSend({ runAsked: true });
    });
    if (wsprRunAskCancel) wsprRunAskCancel.addEventListener('click', function() { if (wsprRunAsk) wsprRunAsk.classList.add('hidden'); });
    if (wsprRunEl) wsprRunEl.addEventListener('change', function() {
      // A new run time while armed re-arms the clock from now; while idle it is just saved.
      if (window.api.jtcatWsprBeacon) window.api.jtcatWsprBeacon({ runMin: parseInt(wsprRunEl.value, 10) || 0, runAsked: true });
      wsprRunAsked = true;
    });
    wsprSortBtn.addEventListener('click', function() {
      wsprSortByDx = !wsprSortByDx;
      wsprSortBtn.classList.toggle('active', wsprSortByDx);
      wsprRender();
    });
    wsprClearBtn.addEventListener('click', wsprClearSpots);
    wsprShowHeard.addEventListener('change', function() {
      if (!map) return;
      if (wsprShowHeard.checked && modeSelect.value === 'WSPR') {
        if (!map.hasLayer(wsprHeardLayer)) wsprHeardLayer.addTo(map);
      } else if (map.hasLayer(wsprHeardLayer)) {
        wsprHeardLayer.remove();
      }
    });
    // Band-hop chips + toggle
    wsprHopSel = Array.isArray(s.wsprHopBands) ? s.wsprHopBands.slice() : [];
    wsprBuildHopChips();
    wsprHopCb.checked = !!s.wsprHopEnabled && wsprHopSel.length >= 2;
    wsprHopCb.addEventListener('change', function() {
      window.api.jtcatWsprHop({ enabled: wsprHopCb.checked, bands: wsprHopSel });
    });
  }

  // One toggle chip per WSPR band; click to include/exclude from the hop set.
  function wsprBuildHopChips() {
    if (!wsprHopBandsEl) return;
    var order = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m'];
    wsprHopBandsEl.innerHTML = '';
    order.forEach(function(b) {
      if (!WSPR_BAND_FREQS[b]) return;
      if (window.RigBands && !window.RigBands.allowed(jpRigBands, b)) return; // not a band this radio is used on
      var chip = document.createElement('span');
      chip.className = 'jp-wspr-chip' + (wsprHopSel.indexOf(b) >= 0 ? ' on' : '');
      chip.textContent = b.replace('m', '');
      chip.title = b + ' — ' + FreqDots.khzMhz(WSPR_BAND_FREQS[b]);
      chip.dataset.band = b;
      chip.addEventListener('click', function() {
        var i = wsprHopSel.indexOf(b);
        if (i >= 0) wsprHopSel.splice(i, 1); else wsprHopSel.push(b);
        chip.classList.toggle('on', wsprHopSel.indexOf(b) >= 0);
        window.api.jtcatWsprHop({ bands: wsprHopSel, enabled: wsprHopCb.checked });
      });
      wsprHopBandsEl.appendChild(chip);
    });
  }

  function wsprClearSpots() {
    wsprSpots = [];
    wsprMarkerLayer.clearLayers();
    wsprRender();
  }

  function updateWsprNext(msInto, remaining) {
    if (!wsprNextEl) return;
    var armed = wsprTxEnable && wsprTxEnable.checked;
    var inTxWin = armed && msInto >= 1000 && msInto < 111600;
    wsprNextEl.classList.toggle('tx', !!inTxWin);
    var label = inTxWin ? 'TX' : (armed ? 'Beacon' : 'RX');
    var t = remaining < 60 ? Math.ceil(remaining) + 's'
      : Math.floor(remaining / 60) + ':' + (Math.ceil(remaining % 60) < 10 ? '0' : '') + Math.ceil(remaining % 60);
    wsprNextEl.textContent = label + ' · ' + t;
  }

  function wsprAddSpots(payload) {
    if (!payload) return;
    if (payload.error) wsprMetaEl.textContent = '⚠ ' + payload.error;
    var spots = payload.spots || [];
    spots.forEach(function(s) {
      s._key = (s.call || '?') + '|' + (s.freqMHz || 0).toFixed(6);
      s._new = true;
      var i = wsprSpots.findIndex(function(x) { return x._key === s._key; });
      if (i >= 0) wsprSpots.splice(i, 1);
      wsprSpots.unshift(s);
    });
    if (wsprSpots.length > 300) wsprSpots.length = 300;
    wsprRender();
    spots.forEach(wsprAddMarker);
  }

  function wsprRender() {
    if (!wsprListEl) return;
    var rows = wsprSpots.slice();
    if (wsprSortByDx) rows.sort(function(a, b) { return (b.distanceMi || 0) - (a.distanceMi || 0); });
    var maxDist = 0;
    wsprSpots.forEach(function(s) { if (s.distanceMi > maxDist) maxDist = s.distanceMi; });
    if (!rows.length) {
      wsprListEl.innerHTML = '<div class="jp-empty">No WSPR spots yet — listening on a 2-minute cycle…</div>';
    } else {
      wsprListEl.innerHTML = rows.map(function(s) {
        var dist = s.distanceMi != null
          ? (wsprDistUnit === 'km' ? Math.round(s.distanceMi * 1.60934) + ' km' : s.distanceMi + ' mi') : '';
        var isDx = s.distanceMi && s.distanceMi === maxDist && maxDist > 0;
        return '<div class="jp-wspr-row' + (s._new ? ' is-new' : '') + (isDx ? ' is-dx' : '') + '">' +
          '<span class="w-time">' + wsprEsc(wsprFmtTime(s.timeUtc)) + '</span>' +
          '<span class="w-db">' + (s.snr != null ? s.snr : '') + '</span>' +
          '<span class="w-dt">' + (s.dt != null ? s.dt.toFixed(1) : '') + '</span>' +
          '<span class="w-freq">' + (s.freqMHz != null ? FreqDots.fromMhz(s.freqMHz) : '') + '</span>' +
          '<span class="w-dr">' + (s.drift != null ? s.drift : '') + '</span>' +
          '<span class="w-call">' + wsprEsc(s.call || '') + '</span>' +
          '<span class="w-grid">' + wsprEsc(s.grid || '') + '</span>' +
          '<span class="w-country" title="' + wsprEsc(s.entity || '') + '">' + wsprEsc(s.entity || '') + '</span>' +
          '<span class="w-reg">' + wsprEsc(s.continent || '') + '</span>' +
          '<span class="w-dist">' + dist + '</span>' +
          '<span class="w-az">' + (s.bearing != null ? s.bearing + '°' : '') + '</span>' +
          '</div>';
      }).join('');
    }
    var calls = {};
    wsprSpots.forEach(function(s) { if (s.call) calls[s.call] = 1; });
    wsprMetaEl.textContent = wsprSpots.length + ' spot' + (wsprSpots.length !== 1 ? 's' : '') +
      ' · ' + Object.keys(calls).length + ' call' + (Object.keys(calls).length !== 1 ? 's' : '');
    wsprRenderStats();
    setTimeout(function() { wsprSpots.forEach(function(s) { s._new = false; }); }, 1300);
  }

  // The data that makes WSPR sing: coverage counts, best DX, miles-per-watt,
  // and how many stations are hearing YOU. Uses the shared WsprStats module.
  function wsprRenderStats() {
    if (!wsprStatsEl) return;
    var st = window.WsprStats ? window.WsprStats.computeWsprStats(wsprSpots) : null;
    var heardCalls = {};
    wsprHeard.forEach(function(r) { if (r.rxCall) heardCalls[r.rxCall] = 1; });
    var heardN = Object.keys(heardCalls).length;
    if ((!st || st.spots === 0) && !heardN) {
      wsprStatsEl.innerHTML = '<span class="jp-wspr-stat-dim">Listening… spots and your footprint appear each 2-minute cycle.</span>';
      return;
    }
    var p = [];
    if (st && st.spots) {
      p.push('<span class="s-k">RX</span> <span class="s-v">' + st.spots + '</span>');
      p.push('<span class="s-v">' + st.uniqueCalls + '</span> <span class="s-k">calls</span>');
      if (st.uniqueEntities) p.push('<span class="s-v">' + st.uniqueEntities + '</span> <span class="s-k">DXCC</span>');
      if (st.uniqueContinents) p.push('<span class="s-v">' + st.uniqueContinents + '</span> <span class="s-k">cont</span>');
      if (st.bestDx) p.push('<span class="s-k">DX</span> <span class="s-dx">' + wsprEsc(st.bestDx.call) + ' ' + wsprFmtDist(st.bestDx.distanceMi) + '</span>');
      if (st.bestMpw && window.WsprStats) p.push('<span class="s-mpw">' + window.WsprStats.formatMpw(st.bestMpw.milesPerWatt) + '</span>');
    }
    if (heardN) {
      var farHeard = wsprHeard.reduce(function(m, r) { return Math.max(m, r.distanceMi || 0); }, 0);
      p.push('<span class="s-k">heard by</span> <span class="s-heard">' + heardN + '</span>' +
        (farHeard ? ' <span class="s-k">to</span> <span class="s-heard">' + wsprFmtDist(farHeard) + '</span>' : ''));
    }
    wsprStatsEl.innerHTML = p.join('&nbsp;&nbsp; ');
  }

  // "Where am I heard" — render the beacon footprint: a dashed line from home to
  // every receiver that decoded us, SNR-colored, with white-ringed markers so
  // it reads distinctly from the RX-spot layer (who I hear).
  function wsprRenderHeard(payload) {
    wsprHeard = (payload && payload.reports) || [];
    wsprHeardLayer.clearLayers();
    if (map) {
      if (wsprShowHeard.checked && modeSelect.value === 'WSPR' && !map.hasLayer(wsprHeardLayer)) wsprHeardLayer.addTo(map);
      var home = myGrid ? gridToLatLon(myGrid) : null;
      wsprHeard.forEach(function(r) {
        var lat = r.lat, lon = r.lon;
        if ((lat == null || lon == null) && r.rxGrid) { var ll = gridToLatLon(r.rxGrid); if (ll) { lat = ll.lat; lon = ll.lon; } }
        if (lat == null || lon == null) return;
        var color = wsprSnrColor(r.snr);
        if (home) wsprHeardLayer.addLayer(L.polyline(MapArc.segments(home.lat, home.lon, lat, lon, 1, 0), { color: color, weight: 1, opacity: 0.55, dashArray: '4 3' }));
        var m = L.circleMarker([lat, lon], { radius: 4, color: '#fff', weight: 1, fillColor: color, fillOpacity: 0.9 });
        m.bindPopup(wsprQrzCallHtml(r.rxCall) + ' heard you' +
          '<br>' + (r.snr != null ? r.snr + ' dB' : '') +
          (r.distanceMi != null ? ' · ' + wsprFmtDist(r.distanceMi) : '') +
          (r.bearing != null ? ' · ' + r.bearing + '°' : ''), { className: 'jp-station-popup' });
        wsprWireQrz(m);
        wsprHeardLayer.addLayer(m);
      });
    }
    wsprRenderStats();
  }

  // A QRZ-clickable callsign for map popups. CSP-safe: rendered as a link and
  // wired on popupopen to open qrz.com in the external browser.
  function wsprQrzCallHtml(call) {
    return '<a href="#" class="wspr-qrz" data-call="' + wsprEsc(call || '') + '" ' +
      'style="color:#4fc3f7;font-weight:700;text-decoration:underline;cursor:pointer;">' + wsprEsc(call || '') + '</a>';
  }
  function wsprWireQrz(marker) {
    marker.on('popupopen', function() {
      var el = marker.getPopup().getElement();
      if (!el) return;
      var a = el.querySelector('.wspr-qrz');
      if (!a) return;
      a.addEventListener('click', function(ev) {
        ev.preventDefault();
        var c = a.dataset.call;
        if (c && window.api.openExternal) window.api.openExternal('https://www.qrz.com/db/' + encodeURIComponent(JtcatParser.baseCall(c)));
      });
    });
  }

  function wsprAddMarker(s) {
    if (!map || !s.grid) return;
    var ll = gridToLatLon(s.grid);
    if (!ll) return;
    if (!map.hasLayer(wsprMarkerLayer)) wsprMarkerLayer.addTo(map);
    var color = wsprSnrColor(s.snr);
    var m = L.circleMarker([ll.lat, ll.lon], { radius: 5, color: color, weight: 1, fillColor: color, fillOpacity: 0.7 });
    m.bindPopup(wsprQrzCallHtml(s.call) + ' ' + wsprEsc(s.grid || '') +
      '<br>' + (s.snr != null ? s.snr + ' dB' : '') +
      (s.distanceMi != null ? ' · ' + (wsprDistUnit === 'km' ? Math.round(s.distanceMi * 1.60934) + ' km' : s.distanceMi + ' mi') : '') +
      (s.entity ? '<br>' + wsprEsc(s.entity) : ''), { className: 'jp-station-popup' });
    wsprWireQrz(m);
    wsprMarkerLayer.addLayer(m);
    if (myGrid) {
      var home = gridToLatLon(myGrid);
      if (home) wsprMarkerLayer.addLayer(L.polyline(MapArc.segments(home.lat, home.lon, ll.lat, ll.lon, 1, 0), { color: color, weight: 1, opacity: 0.22 }));
    }
  }

  if (window.api.onJtcatWsprSpots) {
    window.api.onJtcatWsprSpots(function(payload) { wsprAddSpots(payload); });
  }
  if (window.api.onJtcatWsprHeard) {
    window.api.onJtcatWsprHeard(function(payload) { wsprRenderHeard(payload); });
  }
  // Band hop QSY'd the radio — reflect the new active band in the toolbar + chip.
  if (window.api.onJtcatWsprHopBand) {
    window.api.onJtcatWsprHopBand(function(d) {
      if (!d || !d.band) return;
      document.querySelectorAll('.jp-band-opt').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.band === d.band);
      });
      if (wsprHopBandsEl) {
        var chips = wsprHopBandsEl.querySelectorAll('.jp-wspr-chip');
        for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('hopping', chips[i].dataset.band === d.band);
      }
    });
  }
  // Main process confirms/reverts the beacon toggle (e.g. if arming failed
  // because the operator's call/grid isn't set, or we're not in WSPR mode).
  if (window.api.onJtcatWsprBeaconState) {
    var wsprBeaconStatusEl = document.getElementById('jp-wspr-beacon-status');
    window.api.onJtcatWsprBeaconState(function(st) {
      if (wsprTxEnable) wsprTxEnable.checked = !!(st && st.enabled);
      if (st && st.runAsked) wsprRunAsked = true;
      if (st && st.runMin != null && wsprRunEl && !wsprRunAskVisible()) wsprRunEl.value = String(st.runMin);
      if (st && st.dBm != null) { wsprDbmFromHost = true; wsprRenderDbm(st); window.WsprDbm.showPower(document.getElementById('jp-wspr-power'), st); }
      // Per-slot feedback. A beacon that says nothing during listen slots is
      // indistinguishable from a dead one (N7BBQ armed at 20%, watched 5
      // silent minutes — a 51% outcome — and reported TX broken).
      if (!wsprBeaconStatusEl) return;
      if (!st || !st.enabled) { wsprBeaconStatusEl.textContent = ''; wsprBeaconStatusEl.className = 'jp-wspr-beacon-status'; return; }
      if (st.slotTx === undefined) return; // plain arm/disarm confirm — keep current text
      wsprBeaconStatusEl.textContent = st.slotTx ? 'TX this slot' : 'listening this slot';
      wsprBeaconStatusEl.className = 'jp-wspr-beacon-status' + (st.slotTx ? ' tx' : '');
    });
  }
  // ================== end WSPR ==================

  // ===================== PSK31 =====================
  // Continuous keyboard mode — no slots, no QSO state machine. The pane swaps
  // in for the decode/QSO UI (same applyWsprMode pattern): scrolling decoded
  // text on top, a TX composer with macros below. RX text arrives from the
  // main-process PskEngine in ~250ms batches on jtcat-psk-rx; Send fires a
  // one-shot transmission via jtcat-psk-send (Send IS the arm action — there
  // is no Enable TX in PSK mode).
  var pskPane = document.getElementById('jp-psk-pane');
  var pskRxEl = document.getElementById('jp-psk-rx');
  var pskTxEl = document.getElementById('jp-psk-tx');
  var pskFreqEl = document.getElementById('jp-psk-freq');
  var pskQualityEl = document.getElementById('jp-psk-quality');
  var pskTheirEl = document.getElementById('jp-psk-their');
  var pskMacrosEl = document.getElementById('jp-psk-macros');
  var pskSendBtn = document.getElementById('jp-psk-send');
  var pskStopBtn = document.getElementById('jp-psk-stop');
  var pskLogBtn = document.getElementById('jp-psk-log');
  var pskClearBtn = document.getElementById('jp-psk-clear');
  var multiBtnEl = document.getElementById('jp-multi-btn');
  var PSK_RX_CAP = 20000;          // chars kept in the RX scrollback
  var pskEchoTimer = null;         // TX progress reveal
  var pskMacroDefs = null;         // from settings.pskMacros or defaults

  // $CALL = the "their call" box; lowercase body text is deliberate — short
  // varicode. Trailing \n keeps successive macro taps readable on air.
  // Six user-editable slots (W4MPT 2026-07-12): CQ, Call (answer a CQ),
  // Exch (report), Brag (station details — edit the [BRACKETED] bits),
  // 73, and a blank free-text slot. Left-click inserts at the cursor;
  // right-click (or left-click on a blank slot) opens the editor.
  var PSK_MACRO_SLOTS = 6;
  var PSK_DEFAULT_MACROS = [
    { label: 'CQ',   text: 'CQ CQ CQ de $MYCALL $MYCALL $MYCALL pse K\n' },
    { label: 'Call', text: '$CALL $CALL de $MYCALL $MYCALL $MYCALL K\n' },
    { label: 'Exch', text: '$CALL de $MYCALL  UR RSQ 599 599  QTH grid $GRID $GRID  BTU $CALL de $MYCALL K\n' },
    { label: 'Brag', text: '$CALL de $MYCALL  rig [RIG] es [WATTS]w to [ANTENNA]  op [NAME] QTH [TOWN]  hw cpy? $CALL de $MYCALL K\n' },
    { label: '73',   text: '$CALL de $MYCALL  TNX FER QSO 73 73  sk\n' },
    { label: 'Txt',  text: '' },
  ];

  // Canonicalize settings.pskMacros to exactly six slots. A saved array wins
  // slot-by-slot; short/invalid entries in a saved array become blank slots
  // (NOT defaults — a legacy 4-macro custom set must not sprout a duplicate
  // default 73 button). No saved array at all = the six defaults.
  function pskNormalizeMacros(saved) {
    var src = Array.isArray(saved) && saved.length ? saved : null;
    var out = [];
    for (var i = 0; i < PSK_MACRO_SLOTS; i++) {
      var m = src ? src[i] : PSK_DEFAULT_MACROS[i];
      if (m && typeof m.label === 'string' && m.label.trim()) {
        out.push({ label: m.label.trim().slice(0, 8), text: String(m.text == null ? '' : m.text) });
      } else {
        out.push(src ? { label: 'M' + (i + 1), text: '' } : PSK_DEFAULT_MACROS[i]);
      }
    }
    return out;
  }

  function applyPskMode(on) {
    if (pskPane) pskPane.classList.toggle('hidden', !on);
    // applyWsprMode / applyJttyMode own these toggles for their modes; don't
    // fight them (mode-change runs applyWsprMode, then this, then applyJttyMode).
    var otherPane = modeSelect.value === 'WSPR' || modeSelect.value === 'JTTY';
    if (decodePane) decodePane.classList.toggle('hidden', on || otherPane);
    if (controlsBar) controlsBar.classList.toggle('hidden', on || otherPane);
    if (on) setOptionsPopOpen(false); // bar is hiding — don't strand the ⚙ popover
    if (on && qsoTracker) qsoTracker.classList.add('hidden');
    // Multi-slice is FT8-family only.
    if (multiBtnEl) multiBtnEl.style.display = on ? 'none' : '';
    if (on) updatePskStatus(jpTxFreqHz, null, null);
  }

  // Push the displayed audio center to the engine. Must run AFTER the
  // family switch rebuilds the slice (jtcatSetMode/jtcatStart) — a fresh
  // PskEngine starts at 1500 Hz regardless of what the markers show.
  function pskSyncFreq() {
    jpRxFreqHz = jpTxFreqHz;
    window.api.jtcatSetTxFreq(jpTxFreqHz);
    window.api.jtcatSetRxFreq(jpTxFreqHz);
  }

  function updatePskStatus(freqHz, metric, snrDb) {
    if (pskFreqEl && freqHz != null) pskFreqEl.textContent = freqHz + ' Hz';
    if (pskQualityEl) {
      pskQualityEl.textContent = metric == null ? 'Q —'
        : 'Q ' + metric + (snrDb != null ? ' · ' + (snrDb > 0 ? '+' : '') + snrDb + ' dB' : '');
    }
  }

  function pskAppendRx(text, cssClass) {
    if (!pskRxEl || !text) return null;
    var span = document.createElement('span');
    if (cssClass) span.className = cssClass;
    span.textContent = text;
    pskRxEl.appendChild(span);
    // Cap the scrollback — drop whole leading spans until under budget.
    var total = pskRxEl.textContent.length;
    while (total > PSK_RX_CAP && pskRxEl.firstChild && pskRxEl.firstChild !== span) {
      total -= pskRxEl.firstChild.textContent.length;
      pskRxEl.removeChild(pskRxEl.firstChild);
    }
    pskRxEl.scrollTop = pskRxEl.scrollHeight;
    return span;
  }

  function pskSubstituteMacro(text) {
    var their = (pskTheirEl && pskTheirEl.value || '').trim().toUpperCase();
    return String(text)
      .replace(/\$MYCALL/g, (myCallsign || 'NOCALL').toUpperCase())
      .replace(/\$GRID/g, (myGrid || '').toUpperCase())
      .replace(/\$CALL/g, their || '?');
  }

  function pskBuildMacros(s) {
    pskMacroDefs = pskNormalizeMacros(s.pskMacros);
    pskRenderMacros();
  }

  function pskRenderMacros() {
    if (!pskMacrosEl) return;
    pskMacrosEl.innerHTML = '';
    pskMacroDefs.forEach(function(m, slot) {
      var btn = document.createElement('button');
      btn.className = 'jtcat-filter-btn';
      btn.textContent = m.label;
      btn.title = (m.text.trim() ? pskSubstituteMacro(m.text).trim() + '\n\n' : 'Blank slot — ')
        + 'right-click to edit';
      btn.addEventListener('click', function() {
        if (!m.text.trim()) { pskOpenMacroEditor(slot); return; }
        // $GRID with no grid set: refused, never "QTH grid" with nothing after it.
        if (GridMacros.pskMacroBlocked(m.text, myGrid)) { showJtcatWarnToast(GridMacros.NO_GRID_TEXT); return; }
        var t = pskSubstituteMacro(m.text);
        // Insert at the cursor so macros compose naturally mid-buffer.
        var start = pskTxEl.selectionStart != null ? pskTxEl.selectionStart : pskTxEl.value.length;
        var end = pskTxEl.selectionEnd != null ? pskTxEl.selectionEnd : start;
        pskTxEl.value = pskTxEl.value.slice(0, start) + t + pskTxEl.value.slice(end);
        pskTxEl.selectionStart = pskTxEl.selectionEnd = start + t.length;
        pskTxEl.focus();
      });
      btn.addEventListener('contextmenu', function(e) {
        e.preventDefault();
        pskOpenMacroEditor(slot);
      });
      pskMacrosEl.appendChild(btn);
    });
  }

  // ---- macro slot editor (W4MPT) ----
  var pskMeEl = document.getElementById('jp-psk-macro-editor');
  var pskMeLabelEl = document.getElementById('jp-psk-me-label');
  var pskMeTextEl = document.getElementById('jp-psk-me-text');
  var pskMeSlot = -1;

  function pskOpenMacroEditor(slot) {
    if (!pskMeEl) return;
    pskMeSlot = slot;
    pskMeLabelEl.value = pskMacroDefs[slot].label;
    pskMeTextEl.value = pskMacroDefs[slot].text;
    pskMeEl.classList.remove('hidden');
    pskMeTextEl.focus();
  }

  function pskCloseMacroEditor() {
    pskMeSlot = -1;
    if (pskMeEl) pskMeEl.classList.add('hidden');
  }

  function pskSaveMacros(defs) {
    // null = revert to defaults (settings-save is a spread merge, so null
    // overwrites the stored array and pskNormalizeMacros falls back).
    window.api.saveSettings({ pskMacros: defs });
    pskMacroDefs = pskNormalizeMacros(defs);
    pskRenderMacros();
    pskCloseMacroEditor();
  }

  function pskInit(s) {
    if (!pskPane) return;
    pskBuildMacros(s || {});
    // Squelch slider — live-applies to the engine and persists (main owns
    // the setting). First on-air run: a carrier near the center + one fixed
    // threshold flooded the pane with noise garbage; band conditions vary,
    // so the operator gets the knob (same reason fldigi has one).
    var pskSqlEl = document.getElementById('jp-psk-sql');
    var pskSqlValEl = document.getElementById('jp-psk-sql-val');
    if (pskSqlEl) {
      var sql0 = parseInt(s && s.pskSquelch, 10) || 50;
      pskSqlEl.value = sql0;
      if (pskSqlValEl) pskSqlValEl.textContent = String(sql0);
      pskSqlEl.addEventListener('input', function() {
        if (pskSqlValEl) pskSqlValEl.textContent = String(pskSqlEl.value);
      });
      pskSqlEl.addEventListener('change', function() {
        if (window.api.jtcatPskSetSql) window.api.jtcatPskSetSql(parseInt(pskSqlEl.value, 10));
      });
    }
    if (s && s.pskAudioCenter) kbFreqHz.PSK31 = Math.max(100, Math.min(3000, parseInt(s.pskAudioCenter, 10) || 1500));
    if (s && s.pskAudioCenter && modeSelect.value === 'PSK31') {
      jpTxFreqHz = Math.max(100, Math.min(3000, parseInt(s.pskAudioCenter, 10) || 1500));
      jpRxFreqHz = jpTxFreqHz;
      txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    }

    pskSendBtn.addEventListener('click', function() {
      var text = pskTxEl.value;
      if (!text.trim()) return;
      window.api.jtcatPskSend(text);
      // Persist the audio center the operator actually transmits on.
      window.api.saveSettings({ pskAudioCenter: jpTxFreqHz });
    });
    pskStopBtn.addEventListener('click', function() {
      window.api.jtcatHaltTx();
    });
    pskLogBtn.addEventListener('click', function() {
      window.api.openQsoLog();
    });
    pskClearBtn.addEventListener('click', function() {
      if (pskRxEl) pskRxEl.innerHTML = '';
    });
    var meSave = document.getElementById('jp-psk-me-save');
    var meCancel = document.getElementById('jp-psk-me-cancel');
    var meReset = document.getElementById('jp-psk-me-reset');
    if (meSave) meSave.addEventListener('click', function() {
      if (pskMeSlot < 0) return;
      pskMacroDefs[pskMeSlot] = {
        label: (pskMeLabelEl.value.trim() || 'M' + (pskMeSlot + 1)).slice(0, 8),
        text: pskMeTextEl.value,
      };
      pskSaveMacros(pskMacroDefs);
    });
    if (meCancel) meCancel.addEventListener('click', pskCloseMacroEditor);
    if (meReset) meReset.addEventListener('click', function() { pskSaveMacros(null); });
    if (pskMeEl) pskMeEl.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { pskCloseMacroEditor(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (meSave) meSave.click(); }
    });
    // Ctrl+Enter in the composer = Send (Enter alone stays a newline — PSK
    // text is multi-line by nature).
    pskTxEl.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        pskSendBtn.click();
      }
    });
    // Double-click a callsign in the RX stream to capture it for $CALL.
    pskRxEl.addEventListener('dblclick', function() {
      var word = String(window.getSelection() || '').trim().toUpperCase();
      // Callsign-ish: 3-10 chars, letters+digits (optional /suffix), has a digit.
      if (/^[A-Z0-9/]{3,10}$/.test(word) && /\d/.test(word) && /[A-Z]/.test(word)) {
        if (pskTheirEl) pskTheirEl.value = word;
      }
    });
  }

  if (window.api.onJtcatPskRx) {
    window.api.onJtcatPskRx(function(batch) {
      if (!batch || !batch.chars) return;
      pskAppendRx(batch.chars);
      updatePskStatus(batch.freqHz, batch.metric, batch.snrDb);
    });
  }

  // TX echo with a paced reveal — your transmitted text appears in red in
  // the RX stream (fldigi/DigiPan convention), revealed at roughly the pace
  // it goes out on air (uniform over the buffer duration main reports).
  var pskEchoSpan = null;
  var pskEchoMsg = '';
  var pskTxT0 = 0;      // wall-clock start of the current one-shot TX
  var pskTxDurMs = 0;   // its buffer duration — drives the status-strip sweep
  window.api.onJtcatTxStatus(function(data) {
    if (modeSelect.value !== 'PSK31') return;
    if (data.state !== 'tx') { pskTxDurMs = 0; }
    if (data.state === 'tx' && data.message) {
      if (pskEchoTimer) { clearInterval(pskEchoTimer); pskEchoTimer = null; }
      var msg = data.message;
      var span = pskAppendRx('\n', 'p-tx-echo');
      if (!span) return;
      pskEchoSpan = span;
      pskEchoMsg = msg;
      var durMs = data.durMs && data.durMs > 2000 ? data.durMs : msg.length * 320 + 2000;
      pskTxT0 = Date.now();
      pskTxDurMs = durMs;
      // ~1s idle preamble before the first character, ~1s carrier postamble
      // after the last (32 symbols each at 31.25 baud).
      var textMs = Math.max(1000, durMs - 2000);
      var t0 = Date.now() + 1000;
      pskEchoTimer = setInterval(function() {
        var frac = (Date.now() - t0) / textMs;
        var n = Math.max(0, Math.min(msg.length, Math.round(frac * msg.length)));
        span.textContent = '\n' + msg.slice(0, n);
        pskRxEl.scrollTop = pskRxEl.scrollHeight;
        if (n >= msg.length) { clearInterval(pskEchoTimer); pskEchoTimer = null; }
      }, 150);
      pskSendBtn.disabled = true;
    } else if (data.state !== 'tx') {
      // Back to RX — snap any partial echo to the full text (a Halt mid-
      // message leaves the reveal wherever it was, which reads as "the rest
      // never went out" — but the buffer DID stop; show what was sent is
      // unknowable, so show the whole message dimmed as the record of intent)
      // and re-arm Send.
      if (pskEchoTimer) { clearInterval(pskEchoTimer); pskEchoTimer = null; }
      if (pskEchoSpan && pskEchoMsg) pskEchoSpan.textContent = '\n' + pskEchoMsg;
      pskEchoSpan = null;
      pskEchoMsg = '';
      pskSendBtn.disabled = false;
    }
  });
  // ================== end PSK31 ==================

  // ===================== JTTY =====================
  // WSJT-X 3.2's keyboard/contest mode (lib/jtty-engine.js). Continuous like
  // PSK31 — no slots, no QSO state machine — but MESSAGE-framed: the engine
  // reports whole decoder updates (a message grows frame by frame and closes
  // on its EOM), so this pane is a decodes list, not a character stream, and
  // the composer is one line of up to 80 characters with WSJT-X's F1–F8
  // templates (%M my call, %H their call, %E exchange, %Q next call). Send IS
  // the arm action; main refuses — never trims — a message the grammar
  // cannot carry, and the frame counter beside the composer says so first.
  var jttyPane = document.getElementById('jp-jtty-pane');
  var jttyListEl = document.getElementById('jp-jtty-list');
  var jttyTxEl = document.getElementById('jp-jtty-tx');
  var jttyFramesEl = document.getElementById('jp-jtty-frames');
  var jttyProfileEl = document.getElementById('jp-jtty-profile');
  var jttyHisEl = document.getElementById('jp-jtty-his');
  var jttyExchEl = document.getElementById('jp-jtty-exch');
  var jttySerialEl = document.getElementById('jp-jtty-serial');
  var jttyQueuedEl = document.getElementById('jp-jtty-queued');
  var jttyTemplatesEl = document.getElementById('jp-jtty-templates');
  var jttySendBtn = document.getElementById('jp-jtty-send');
  var jttyStopBtn = document.getElementById('jp-jtty-stop');
  var jttyLogBtn = document.getElementById('jp-jtty-log');
  var jttyClearBtn = document.getElementById('jp-jtty-clear');
  var jttyStyleEl = document.getElementById('jp-jtty-style');
  var jttyRptEl = document.getElementById('jp-jtty-rpt');
  var JTTY_ROW_CAP = 300;
  var JTTY_PROFILES = ['unknown', 'field-day', 'rtty-roundup'];
  // Macros = { label, text, key } from lib/jtty-macros.js (window.JttyMacros):
  // the eight WSJT-X templates on F1–F8 by default, editable (name, text,
  // hotkey, add/remove) and persisted as settings.jttyMacros. A macro whose
  // text is one of WSJT-X's eight packs its exchange natively even under the
  // Serial/Unknown profile; any other text is literal.
  var jttyMacros = JttyMacros.defaults(JttyMacros.DEFAULT_STYLE);
  // Message style (lib/jtty-macros.js): 'ft8' = the ordinary QSO with grids
  // and measured reports (the default), 'contest' = 599 + serial. Each keeps
  // its own saved list; jttySaved holds both so a switch shows the other's.
  var jttyStyle = JttyMacros.DEFAULT_STYLE;
  var jttySaved = {};
  // What the decodes told us, per sender (JttyMacros.senderOf): the SNR we
  // measured (their %R), the grid they sent, and the report they gave us.
  var jttySnrByCall = {};
  var jttyGridByCall = {};
  var jttyRcvdRptByCall = {};
  var jttyMyCall = '';
  var jttyMyGrid = '';
  var jttyRows = {};             // decoder message id -> row element
  // The row MODEL the chats are a view over (lib/jtty-chats.js): every line,
  // ours included, as {key, kind, text, complete, freqHz, snrDb, utcMs}. The
  // DOM rows above are its rendering; a chat renders the rows chatRows picks.
  var jttyRowList = [];
  var jttyRowByKey = {};
  var jttyChatState = new JttyChats.ChatState();
  var jttyChatPendingClose = '';  // "Log and close": close this chat when its JTTY QSO is saved
  var jttyTabsEl = document.getElementById('jp-jtty-tabs');
  var jttyChatEl = document.getElementById('jp-jtty-chat');
  var jttyPrefixEl = document.getElementById('jp-jtty-prefix');
  var jttyCountEl = document.getElementById('jp-jtty-count');
  var jttyQuickBtn = document.getElementById('jp-jtty-quick');
  var jttyTxSeq = 0;
  var jttyComposeNative = -1;    // template index that filled the composer; -1 = typed/edited
  var jttyValidateTimer = null;

  function jttyPad2(n) { return (n < 10 ? '0' : '') + n; }

  function applyJttyMode(on) {
    if (jttyPane) jttyPane.classList.toggle('hidden', !on);
    var otherPane = modeSelect.value === 'WSPR' || modeSelect.value === 'PSK31';
    if (decodePane) decodePane.classList.toggle('hidden', on || otherPane);
    if (controlsBar) controlsBar.classList.toggle('hidden', on || otherPane);
    if (on) setOptionsPopOpen(false); // bar is hiding — don't strand the ⚙ popover
    if (on && qsoTracker) qsoTracker.classList.add('hidden');
    // Multi-slice is FT8-family only.
    if (multiBtnEl) multiBtnEl.style.display = on ? 'none' : '';
    if (on) { jttyRenderTemplates(); jttyPreview(); }
  }

  // Push the displayed audio frequency to the engine. Must run AFTER the
  // family switch rebuilds the slice — a fresh JttyEngine starts at 1500 Hz
  // regardless of what the markers show.
  // Frequency etiquette (lib/jtty-macros.js): transceive; answering moves
  // onto the station answered; being called stays put; Hold TX freezes it.
  // jttyOcc is a ~30 s running average of the passband for "Clear spot".
  var jttyOcc = null;
  var jttyOccHzPerBin = 0;
  var jttyOccMs = 0;
  var jttyOccLastTs = 0;
  var JTTY_OCC_TAU_MS = 30000;
  function jttyFeedLevels(data, n) {
    var now = Date.now();
    var dt = jttyOccLastTs ? Math.min(1000, now - jttyOccLastTs) : 0;
    jttyOccLastTs = now;
    if (!n) return;
    jttyOcc = JttyMacros.accumulateLevels(jttyOcc, data.subarray ? data.subarray(0, n) : data.slice(0, n), dt / JTTY_OCC_TAU_MS);
    jttyOccHzPerBin = 3000 / n;
    jttyOccMs += dt;
  }
  function jttyNoteFreq(text) {
    if (!jttyFramesEl) return;
    jttyFramesEl.textContent = text;
    jttyFramesEl.classList.remove('bad');
  }
  function jttyMoveTo(hz, note) {
    var f = Math.max(JttyMacros.TONE_MIN, Math.min(JttyMacros.TONE_MAX, Math.round(Number(hz) || 0)));
    if (!f) return;
    jpTxFreqHz = f;
    jttySyncFreq();
    window.api.saveSettings({ jttyAudioFreq: f });
    if (note) jttyNoteFreq(note.replace('%F', String(f)));
  }
  function jttyClearSpot() {
    if (!jttyOcc || jttyOccMs < 5000) { jttyNoteFreq('Listening, try again shortly'); return; }
    var spot = JttyMacros.clearestSpot(jttyOcc, jttyOccHzPerBin, { prefer: jpTxFreqHz });
    if (!spot) { jttyNoteFreq('No audio to measure yet'); return; }
    jttyMoveTo(spot.hz, spot.hz === jpTxFreqHz ? 'Already quietest (%F Hz)' : 'Quietest spot: %F Hz');
  }

  function jttySyncFreq() {
    jpTxFreqHz = Math.max(200, Math.min(2700, jpTxFreqHz));
    jpRxFreqHz = jpTxFreqHz;
    txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    window.api.jtcatSetTxFreq(jpTxFreqHz);
    window.api.jtcatSetRxFreq(jpTxFreqHz);
  }

  function jttyProfile() {
    var p = jttyProfileEl ? jttyProfileEl.value : 'unknown';
    return JTTY_PROFILES.indexOf(p) >= 0 ? p : 'unknown';
  }
  function jttySerial() {
    var n = parseInt(jttySerialEl && jttySerialEl.value, 10);
    return Math.max(1, Math.min(9999, n > 0 ? n : 1));
  }
  function jttySerialText() {
    var n = jttySerial();
    return n < 100 ? ('00' + n).slice(-3) : String(n);
  }
  // What %E stands for under the current profile: 599 + serial, or the
  // Field Day class/section the operator keeps under the gear (jtcatFdExch).
  function jttyDefaultExchange() {
    if (jttyProfile() === 'field-day') return ((fdExchInput && fdExchInput.value) || '').trim().toUpperCase();
    return '599 ' + jttySerialText();
  }
  // The exchange box follows the serial/profile until the operator types in
  // it (dataset.auto = '0'); the serial buttons always rewrite it.
  function jttyRefreshExchange(force) {
    if (!jttyExchEl) return;
    if (force || jttyExchEl.dataset.auto !== '0') {
      jttyExchEl.value = jttyDefaultExchange();
      jttyExchEl.dataset.auto = '1';
    }
  }
  function jttyFields() {
    return {
      myCall: jttyMyCall,
      theirCall: (jttyHisEl && jttyHisEl.value) || '',
      nextCall: (jttyQueuedEl && jttyQueuedEl.value) || '',
      exchange: (jttyExchEl && jttyExchEl.value) || '',
      grid: jttyMyGrid,
      serial: jttySerialText(),
      report: (jttyRptEl && jttyRptEl.value) || '',
    };
  }
  function jttySubstitute(t) { return JttyMacros.substitute(t, jttyFields()); }
  // Native templates default to a serial exchange even under the Unknown
  // profile (design doc: "No activity means Unknown even though native macros
  // default to serial exchanges"). Packing such a message with the RTTY
  // Roundup rules is what makes "K1ABC 599 001" one frame instead of two; an
  // edited template is literal text under the operator's own profile, as in
  // WSJT-X. A per-message profile — it never changes the selector.
  function jttyPackProfile() {
    // FT8 style hides the profile picker, so it packs as plain text — a
    // profile picked once for a contest must not apply unseen.
    if (jttyStyle === 'ft8') return 'unknown';
    var p = jttyProfile();
    var m = jttyComposeNative >= 0 ? jttyMacros[jttyComposeNative] : null;
    if (jttyStyle === 'contest' && p === 'unknown' && m && JttyMacros.isNativeText(m.text) && /%E/.test(m.text)) return 'rtty-roundup';
    return p;
  }

  // Frame count / duration — or the refusal — beside the composer, from the
  // same validator the engine runs (jtcat-jtty-validate). Debounced per key.
  function jttyPreview() {
    if (!jttyTxEl || !jttyFramesEl) return;
    if (jttyValidateTimer) clearTimeout(jttyValidateTimer);
    jttyValidateTimer = setTimeout(function() {
      jttyValidateTimer = null;
      jttyRefreshPrefix();
      var typed = jttyTxEl.value;
      var text = jttyOutgoingText(); // in a chat: with the THEIR MY pair, which is on air and counts
      if (!text.trim()) {
        jttyFramesEl.textContent = '';
        jttyFramesEl.classList.remove('bad');
        if (jttySendBtn) jttySendBtn.disabled = !!transmitting;
        return;
      }
      if (!window.api.jtcatJttyValidate) return;
      var profile = jttyPackProfile();
      window.api.jtcatJttyValidate(text, profile).then(function(v) {
        if (!v || jttyTxEl.value !== typed) return; // stale
        if (v.ok) {
          jttyFramesEl.textContent = v.nframes + (v.nframes === 1 ? ' frame · ' : ' frames · ') + v.durationSec.toFixed(1) + ' s';
          jttyFramesEl.classList.remove('bad');
          if (jttySendBtn) jttySendBtn.disabled = !!transmitting;
        } else {
          jttyFramesEl.textContent = v.reason;
          jttyFramesEl.classList.add('bad');
          if (jttySendBtn) jttySendBtn.disabled = true;
        }
      }).catch(function() {});
    }, 120);
  }

  // A CQ goes out on the clearest spot: decided on the SHACK's send path
  // (main.js jttyCqToClearSpot, the Clear spot measurement), so a CQ from
  // this window, a phone or a remote POTACAT is treated alike; the move
  // comes back as jtcat-tx-freq-set with a note.
  function jttySend() {
    if (!jttyTxEl) return;
    var text = jttyOutgoingText();
    if (!text.trim() || transmitting) return;
    var profile = jttyPackProfile();
    var go = function() {
      window.api.jtcatJttySend(text, profile);
      if (jttyActiveChat()) { jttyTxEl.value = ''; jttyComposeNative = -1; jttyRefreshPrefix(); }
      // Persist the audio frequency the operator actually transmits on.
      window.api.saveSettings({ jttyAudioFreq: jpTxFreqHz });
    };
    if (!window.api.jtcatJttyValidate) { go(); return; }
    window.api.jtcatJttyValidate(text, profile).then(function(v) {
      if (v && !v.ok) {
        jttyFramesEl.textContent = v.reason;
        jttyFramesEl.classList.add('bad');
        return;
      }
      go();
    }).catch(go);
  }

  function jttyFlash(el) {
    if (!el) return;
    el.style.outline = '2px solid #e94560';
    setTimeout(function() { el.style.outline = ''; }, 600);
  }
  function jttyUseTemplate(i, send) {
    var m = jttyMacros[i];
    if (!m || !jttyTxEl) return;
    // A macro that names a station needs the station — don't send "%H"
    // expanded to nothing and let the packer fail on an empty word.
    var need = JttyMacros.needs(m.text);
    if (need.theirCall && !((jttyHisEl && jttyHisEl.value) || '').trim()) { if (jttyHisEl) jttyHisEl.focus(); jttyFlash(jttyHisEl); return; }
    if (need.nextCall && !((jttyQueuedEl && jttyQueuedEl.value) || '').trim()) { if (jttyQueuedEl) jttyQueuedEl.focus(); jttyFlash(jttyQueuedEl); return; }
    if (need.myCall && !jttyMyCall) { jttyFramesEl.textContent = 'Set your callsign in Settings first'; jttyFramesEl.classList.add('bad'); return; }
    if (need.grid && !jttyMyGrid) { jttyFramesEl.textContent = 'Set your grid in Settings first'; jttyFramesEl.classList.add('bad'); return; }
    if (need.report && !((jttyRptEl && jttyRptEl.value) || '').trim()) {
      jttyFramesEl.textContent = 'No report yet: click their row, or type one';
      jttyFramesEl.classList.add('bad');
      if (jttyRptEl) jttyRptEl.focus();
      jttyFlash(jttyRptEl);
      return;
    }
    jttyTxEl.value = jttySubstitute(m.text);
    jttyComposeNative = i;
    jttyPreview();
    if (send) jttySend(); else jttyTxEl.focus();
  }
  function jttyRenderTemplates() {
    if (!jttyTemplatesEl) return;
    jttyTemplatesEl.innerHTML = '';
    jttyMacros.forEach(function(m, i) {
      var btn = document.createElement('button');
      btn.className = 'jp-btn jp-jtty-tpl';
      btn.textContent = m.label;
      if (m.key) {
        var k = document.createElement('span');
        k.className = 'k';
        k.textContent = m.key;
        btn.appendChild(k);
      }
      btn.title = m.text + '\n→ ' + (jttySubstitute(m.text) || '(empty)') + (m.key ? '\n\nHotkey ' + m.key + '.' : '') + '\nClick: compose. Shift+click: compose and send. Right-click: edit.';
      btn.addEventListener('click', function(e) { jttyUseTemplate(i, e.shiftKey); });
      btn.addEventListener('contextmenu', function(e) { e.preventDefault(); jttyOpenEditor(i); });
      jttyTemplatesEl.appendChild(btn);
    });
  }

  // --- macro editor (right-click a macro, or + for a new one): name, text, hotkey ---
  var jttyEdEl = document.getElementById('jp-jtty-editor');
  var jttyEdLabelEl = document.getElementById('jp-jtty-ed-label');
  var jttyEdTextEl = document.getElementById('jp-jtty-ed-text');
  var jttyEdKeyEl = document.getElementById('jp-jtty-ed-key');
  var jttyEdSlot = -1; // index being edited; jttyMacros.length = a new macro
  function jttyFillKeySelect(current) {
    if (!jttyEdKeyEl) return;
    jttyEdKeyEl.innerHTML = '';
    [''].concat(JttyMacros.HOTKEYS).forEach(function(k) {
      var o = document.createElement('option');
      o.value = k;
      var holder = -1;
      for (var j = 0; j < jttyMacros.length; j++) if (k && jttyMacros[j].key === k && j !== jttyEdSlot) holder = j;
      o.textContent = k ? (holder >= 0 ? k + ' (' + jttyMacros[holder].label + ')' : k) : 'none';
      jttyEdKeyEl.appendChild(o);
    });
    jttyEdKeyEl.value = current || '';
  }
  function jttyOpenEditor(i) {
    if (!jttyEdEl) return;
    jttyEdSlot = i;
    var m = jttyMacros[i] || { label: '', text: '', key: '' };
    jttyEdLabelEl.value = m.label;
    jttyEdTextEl.value = m.text;
    jttyFillKeySelect(m.key);
    var removeBtn = document.getElementById('jp-jtty-ed-remove');
    if (removeBtn) removeBtn.disabled = !jttyMacros[i];
    jttyEdEl.classList.remove('hidden');
    (m.label ? jttyEdTextEl : jttyEdLabelEl).focus();
  }
  function jttyCloseEditor() {
    jttyEdSlot = -1;
    if (jttyEdEl) jttyEdEl.classList.add('hidden');
  }
  // The report we send follows the SNR measured on Their Call until the
  // operator types one (dataset.auto, as the exchange does).
  function jttyRefreshReport(force) {
    if (!jttyRptEl) return;
    if (!force && jttyRptEl.dataset.auto === '0') return;
    var his = ((jttyHisEl && jttyHisEl.value) || '').trim().toUpperCase();
    jttyRptEl.value = his && jttySnrByCall[his] != null ? JttyMacros.formatReport(jttySnrByCall[his]) : '';
    jttyRptEl.dataset.auto = '1';
  }
  function jttyApplyStyle() {
    if (jttyPane) jttyPane.classList.toggle('jtty-ft8', jttyStyle === 'ft8');
    if (jttyStyle !== 'ft8' && jttyChatState.active) jttyChatState.activate('');
    if (jttyPane) jttyPane.classList.toggle('jtty-chat', !!jttyActiveChat());
    jttyRenderTabs();
    jttyRenderChat();
    if (jttyStyleEl) jttyStyleEl.value = jttyStyle;
    jttyMacros = JttyMacros.forSettings(Object.assign({}, jttySaved, { jttyMacroStyle: jttyStyle })).macros;
    jttyComposeNative = -1;
    jttyRenderTemplates();
  }
  function jttySaveMacros(list) {
    // null = reset: a null setting is the "use defaults" state, like pskMacros.
    // (jttyTemplates was the pre-macro shape; clearing it keeps the migration
    // from resurrecting old text over a reset.)
    var patch = {};
    patch[JttyMacros.settingsKey(jttyStyle)] = list;
    if (jttyStyle === 'contest') patch.jttyTemplates = null;
    window.api.saveSettings(patch);
    Object.assign(jttySaved, patch);
    jttyMacros = JttyMacros.normalize(list, null, jttyStyle);
    jttyRenderTemplates();
    jttyCloseEditor();
  }

  // --- decodes list ---
  function jttyPruneRows() {
    while (jttyListEl.children.length > JTTY_ROW_CAP) {
      var first = jttyListEl.firstChild;
      if (first.dataset && first.dataset.id) delete jttyRows[first.dataset.id];
      jttyListEl.removeChild(first);
    }
  }
  function jttyScrollIfPinned(wasAtBottom) {
    if (wasAtBottom) jttyListEl.scrollTop = jttyListEl.scrollHeight;
  }
  function jttyAtBottom() {
    return jttyListEl.scrollHeight - jttyListEl.scrollTop - jttyListEl.clientHeight < 40;
  }
  function jttyRowFor(u) {
    var row = jttyRows[u.id];
    if (row) return row;
    row = document.createElement('div');
    row.className = 'jp-row jp-jtty-row';
    row.dataset.id = String(u.id);
    row.innerHTML = '<span class="jp-time"></span><span class="jp-db"></span><span class="jp-df"></span><span class="jp-msg"></span>';
    row.addEventListener('click', function() {
      var text = row.dataset.text || '';
      jttyPickCall(text);
      if (row.dataset.freq && JttyMacros.shouldFollowStation(text, jttyMyCall, holdTxFreq)) {
        jttyMoveTo(row.dataset.freq, 'On their freq: %F Hz');
      }
    });
    // Double-click: a chat with the station (FT8 style; Contest stays in the feed).
    row.addEventListener('dblclick', function() {
      if (jttyStyle !== 'ft8') return;
      var call = jttyChatCallOf(row.dataset.text || '');
      if (call) jttyOpenChat(call, true);
    });
    jttyListEl.appendChild(row);
    jttyRows[u.id] = row;
    jttyPruneRows();
    return row;
  }
  // One decoder update: the row for this message id is created or rewritten.
  // A marker row (idle JTTY's sunrise/sunset band change): a divider, not a
  // decode — nothing to click, no SNR, no sender.
  function jttyApplyMarker(u) {
    if (jttyRows[u.id]) return;
    var pinned = jttyAtBottom();
    var row = document.createElement('div');
    row.className = 'jp-row jp-jtty-marker';
    row.dataset.id = String(u.id);
    row.style.cssText = 'justify-content:center;text-align:center;color:var(--accent-blue,#4fc3f7);border-top:1px solid var(--accent-blue,#4fc3f7);border-bottom:1px solid var(--accent-blue,#4fc3f7);margin:4px 0;padding:2px 0;font-weight:bold;';
    var d = new Date(u.utcMs || Date.now());
    row.textContent = jttyPad2(d.getUTCHours()) + ':' + jttyPad2(d.getUTCMinutes()) + 'Z  ' + u.text;
    jttyListEl.appendChild(row);
    jttyRows[u.id] = row;
    jttyPruneRows();
    jttyScrollIfPinned(pinned);
    jttyModelUpsert({ key: 'mk-' + jttyEpoch + '-' + u.id, kind: 'marker', text: u.text || '', complete: true, freqHz: null, snrDb: null, utcMs: u.utcMs || Date.now() });
  }
  function jttyApplyUpdate(u) {
    if (!jttyListEl || !u || u.id == null) return;
    if (u.marker) { jttyApplyMarker(u); return; }
    var pinned = jttyAtBottom();
    var row = jttyRowFor(u);
    var d = new Date(u.utcMs || Date.now());
    row.querySelector('.jp-time').textContent = jttyPad2(d.getUTCHours()) + ':' + jttyPad2(d.getUTCMinutes()) + ':' + jttyPad2(d.getUTCSeconds());
    row.querySelector('.jp-db').textContent = DecodeRow.formatDb(u.snrDb);
    row.querySelector('.jp-df').textContent = DecodeRow.formatDf(u.freqHz);
    row.querySelector('.jp-msg').textContent = u.text + (u.complete ? '' : ' …');
    row.dataset.text = u.text || '';
    if (u.freqHz > 0) row.dataset.freq = String(Math.round(u.freqHz));
    row.classList.toggle('jp-jtty-growing', !u.complete);
    var sender = JttyMacros.senderOf(u.text);
    if (sender) {
      row.dataset.sender = sender;
      if (typeof u.snrDb === 'number') jttySnrByCall[sender] = u.snrDb;
      var g = JttyMacros.gridOf(u.text);
      if (g) jttyGridByCall[sender] = g;
      var r = JttyMacros.reportTo(u.text, jttyMyCall);
      if (r) jttyRcvdRptByCall[sender] = r;
      if (sender === ((jttyHisEl && jttyHisEl.value) || '').trim().toUpperCase()) jttyRefreshReport(false);
    }
    var up = String(u.text || '').toUpperCase();
    row.classList.toggle('jp-cq', /^CQ\b/.test(up));
    row.classList.toggle('jp-directed', !!jttyMyCall && JtcatParser.isAddressedTo(up, jttyMyCall));
    jttyScrollIfPinned(pinned);
    // The model, and the chats: a station calling us opens one (never
    // switching to it); the open chat redraws if this line is in it.
    var m = jttyModelUpsert({ key: 'rx-' + jttyEpoch + '-' + u.id, kind: 'rx', text: u.text || '', complete: !!u.complete,
      freqHz: u.freqHz > 0 ? u.freqHz : null, snrDb: typeof u.snrDb === 'number' ? u.snrDb : null, utcMs: u.utcMs || Date.now() });
    if (jttyStyle === 'ft8' && jttyChatState.noteRow(m, jttyMyCall)) jttyRenderTabs();
    jttyChatRowChanged(m);
  }
  // Click a row: the first callsign-looking word that isn't ours becomes %H.
  function jttyPickCall(text) {
    var words = String(text).toUpperCase().split(/\s+/);
    for (var i = 0; i < words.length; i++) {
      var w = words[i].replace(/[^A-Z0-9/]/g, '');
      if (w && w !== jttyMyCall && w !== 'CQ' && /^[A-Z0-9/]{3,10}$/.test(w) && /\d/.test(w) && /[A-Z]/.test(w) && !/^\d+$/.test(w)) {
        if (jttyHisEl) jttyHisEl.value = w;
        jttyRefreshReport(true);
        jttyRenderTemplates();
        return;
      }
    }
  }

  // --- chats (lib/jtty-chats.js): a tab per station over the row model ---
  function jttyActiveChat() { return jttyStyle === 'ft8' ? jttyChatState.get(jttyChatState.active) : null; }
  // The station a row is about, for opening a chat: whoever sent it, else
  // the first callsign in it that is not ours.
  function jttyChatCallOf(text) {
    var s = JttyChats.senderOf(text);
    if (s && s !== jttyMyCall) return s;
    var w = String(text).toUpperCase().split(/\s+/);
    for (var i = 0; i < w.length; i++) {
      var c = w[i].replace(/^</, '').replace(/>$/, '');
      if (c !== jttyMyCall && c !== 'CQ' && /^[A-Z0-9/]{3,11}$/.test(c) && /\d/.test(c) && /[A-Z]/.test(c)) return c;
    }
    return '';
  }
  function jttyOpenChat(call, activate) {
    jttyChatState.open(call, { activate: !!activate });
    if (activate) jttySetActiveChat(call);
    else jttyRenderTabs();
  }
  function jttySetActiveChat(call) {
    jttyChatState.leave();
    jttyChatState.activate(call || '');
    var chat = jttyActiveChat();
    if (jttyPane) jttyPane.classList.toggle('jtty-chat', !!chat);
    if (jttyPane && !chat) jttyPane.classList.remove('jtty-quick');
    // The chat's station is Their Call, so the macros and the prefix agree.
    if (chat && jttyHisEl && jttyHisEl.value.trim().toUpperCase() !== chat.call) {
      jttyHisEl.value = chat.call;
      jttyRefreshReport(true);
      jttyRenderTemplates();
    }
    jttyRenderTabs();
    jttyRenderChat();
    jttyPreview();
    if (chat && jttyTxEl) jttyTxEl.focus();
  }
  function jttyCloseChat(call) {
    var rows = JttyChats.chatRows(jttyRowList, call, jttyMyCall);
    var last = rows.length ? rows[rows.length - 1] : null;
    // A line still arriving must not reopen the chat it was just closed on.
    jttyChatState.close(call, last && last.kind === 'rx' && !last.complete ? last.key : '');
    if (jttyChatPendingClose === String(call).toUpperCase()) jttyChatPendingClose = '';
    jttySetActiveChat(jttyChatState.active);
  }
  function jttyLogChat(call, andClose) {
    var his = String(call || '').toUpperCase();
    if (!his || !window.api.openLogWith) return;
    var grid = jttyGridByCall[his] || '';
    var sent = (his === ((jttyHisEl && jttyHisEl.value) || '').trim().toUpperCase() && jttyRptEl && jttyRptEl.value.trim())
      || (jttySnrByCall[his] != null ? JttyMacros.formatReport(jttySnrByCall[his]) : '') || '599';
    window.api.openLogWith({
      force: true, type: 'dx', callsign: his, mode: 'JTTY',
      rstSent: sent, rstRcvd: jttyRcvdRptByCall[his] || '599',
      notes: 'JTTY' + (grid ? ' grid ' + grid : ''),
    });
    jttyChatPendingClose = andClose ? his : '';
  }
  function jttyRenderTabs() {
    if (!jttyTabsEl) return;
    jttyTabsEl.innerHTML = '';
    if (jttyStyle !== 'ft8') { jttyTabsEl.style.display = 'none'; return; }
    jttyTabsEl.style.display = '';
    var now = Date.now();
    var mk = function(label, call, active) {
      var t = document.createElement('div');
      t.className = 'jp-jtty-tab' + (active ? ' active' : '');
      var name = document.createElement('span');
      name.textContent = label;
      t.appendChild(name);
      t.addEventListener('click', function() { jttySetActiveChat(call); });
      return t;
    };
    jttyTabsEl.appendChild(mk('All traffic', '', !jttyChatState.active));
    jttyChatState.chats.forEach(function(chat) {
      var rows = JttyChats.chatRows(jttyRowList, chat.call, jttyMyCall);
      var t = mk(chat.call, chat.call, jttyChatState.active === chat.call);
      var unread = jttyChatState.active === chat.call ? 0 : JttyChats.chatUnread(rows, chat.lastViewedMs);
      if (unread) { var b = document.createElement('span'); b.className = 'badge'; b.textContent = String(unread); t.appendChild(b); }
      var heard = JttyChats.chatLastHeard(rows);
      if (heard != null && now - heard > JttyChats.IDLE_MS) t.classList.add('idle');
      if (chat.logged) t.classList.add('logged');
      t.title = chat.call + (chat.logged ? ' (logged)' : '') + (heard != null ? ' — last heard ' + Math.round((now - heard) / 60000) + ' min ago' : '') + '\nRight-click: Log, Close.';
      var x = document.createElement('span');
      x.className = 'x';
      x.textContent = '\u00d7';
      x.title = 'Close this chat (the lines stay in All traffic)';
      x.addEventListener('click', function(e) { e.stopPropagation(); jttyCloseChat(chat.call); });
      t.appendChild(x);
      t.addEventListener('contextmenu', function(e) { e.preventDefault(); jttyTabMenu(e, chat.call); });
      jttyTabsEl.appendChild(t);
    });
  }
  var jttyMenuEl = null;
  function jttyHideMenu() { if (jttyMenuEl) { jttyMenuEl.remove(); jttyMenuEl = null; } }
  function jttyTabMenu(e, call) {
    jttyHideMenu();
    var m = document.createElement('div');
    m.className = 'jp-jtty-menu';
    var items = [
      ['Log ' + call, function() { jttyLogChat(call, false); }],
      ['Log and close', function() { jttyLogChat(call, true); }],
      ['Close', function() { jttyCloseChat(call); }],
      ['Close all logged', function() { jttyChatState.closeLogged(); jttySetActiveChat(jttyChatState.active); }],
    ];
    items.forEach(function(it) {
      var d = document.createElement('div');
      d.textContent = it[0];
      d.addEventListener('click', function() { jttyHideMenu(); it[1](); });
      m.appendChild(d);
    });
    m.style.left = Math.min(e.clientX, window.innerWidth - 170) + 'px';
    m.style.top = Math.min(e.clientY, window.innerHeight - 120) + 'px';
    document.body.appendChild(m);
    jttyMenuEl = m;
  }
  document.addEventListener('click', jttyHideMenu);
  function jttyRenderChat() {
    if (!jttyChatEl) return;
    var chat = jttyActiveChat();
    jttyChatEl.classList.toggle('hidden', !chat);
    if (!chat) { jttyChatEl.innerHTML = ''; return; }
    var pinned = jttyChatEl.scrollHeight - jttyChatEl.scrollTop - jttyChatEl.clientHeight < 40;
    jttyChatEl.innerHTML = '';
    var rows = JttyChats.chatRows(jttyRowList, chat.call, jttyMyCall);
    if (!rows.length) {
      var em = document.createElement('div');
      em.className = 'jp-empty';
      em.textContent = 'Nothing with ' + chat.call + ' yet. Type below; your line goes out as "' + chat.call + ' ' + jttyMyCall + ' ..."';
      jttyChatEl.appendChild(em);
      return;
    }
    rows.forEach(function(r) {
      var b = document.createElement('div');
      var ours = r.kind === 'tx';
      b.className = 'jp-bubble ' + (ours ? 'ours' : 'theirs') + (r.complete ? '' : ' growing');
      var parts = JttyChats.bubbleParts(r.text, chat.call, jttyMyCall);
      if (parts.pair) { var p = document.createElement('span'); p.className = 'pair'; p.textContent = parts.pair; b.appendChild(p); }
      b.appendChild(document.createTextNode(parts.body + (r.complete ? '' : ' \u2026')));
      var d = new Date(r.utcMs);
      var meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = jttyPad2(d.getUTCHours()) + ':' + jttyPad2(d.getUTCMinutes()) + 'Z'
        + (r.freqHz ? ' \u00b7 ' + Math.round(r.freqHz) + ' Hz' : '') + (r.snrDb != null ? ' \u00b7 ' + (r.snrDb > 0 ? '+' : '') + r.snrDb + ' dB' : '');
      b.appendChild(meta);
      jttyChatEl.appendChild(b);
    });
    if (pinned) jttyChatEl.scrollTop = jttyChatEl.scrollHeight;
  }
  // A row arrived or grew: redraw the open chat when it belongs there, and
  // the tabs (unread counts) otherwise.
  function jttyChatRowChanged(row) {
    if (jttyStyle !== 'ft8') return;
    var chat = jttyActiveChat();
    if (chat && JttyChats.chatRows([row], chat.call, jttyMyCall).length) jttyRenderChat();
    else if (chat && JttyChats.chatRows(jttyRowList, chat.call, jttyMyCall).some(function(r) { return r.key === row.key; })) jttyRenderChat();
    jttyRenderTabs();
  }
  // What the composer will send: in a chat, the "THEIR MY" pair ahead of the text.
  function jttyOutgoingText() {
    var text = jttyTxEl ? jttyTxEl.value : '';
    var chat = jttyActiveChat();
    return chat ? JttyChats.chatOutgoing(text, chat.call, jttyMyCall) : text.replace(/\s+/g, ' ').trim();
  }
  function jttyRefreshPrefix() {
    var chat = jttyActiveChat();
    var prefix = chat ? JttyChats.chatPrefix(jttyTxEl ? jttyTxEl.value : '', chat.call, jttyMyCall) : '';
    if (jttyPrefixEl) { jttyPrefixEl.textContent = prefix; jttyPrefixEl.classList.toggle('hidden', !prefix); }
    if (jttyCountEl) {
      var n = jttyOutgoingText().length;
      jttyCountEl.textContent = chat ? n + '/80' : '';
      jttyCountEl.classList.toggle('bad', n > 80);
    }
  }
  // A live target event's one line in the status strip ("Sun saved: 6 of 10"),
  // the feed's words from main.js (lib/event-meter.js), set as text.
  if (window.api.onJtcatEventMeter) {
    window.api.onJtcatEventMeter(function(d) {
      var el = document.getElementById('jp-event-meter');
      if (!el) return;
      el.textContent = (d && d.text) || '';
      el.title = (d && d.text) || '';
      el.classList.toggle('done', !!(d && d.done));
      el.hidden = !(d && d.text);
    });
  }

  // A QSO with this station was logged (any route: the Log window, the quick
  // log, a phone): the tab shows it, and "Log and close" closes it.
  if (window.api.onJtcatJttyLogged) {
    window.api.onJtcatJttyLogged(function(d) {
      var call = String((d && d.callsign) || '').toUpperCase();
      if (!call || !jttyChatState.markLogged(call)) return;
      if (jttyChatPendingClose === call) { jttyChatPendingClose = ''; jttyCloseChat(call); return; }
      jttyRenderTabs();
    });
  }

  var jttyEpoch = 0; // the engine the on-screen rows belong to; ids restart with each engine
  function jttyClearRows() {
    if (jttyListEl) jttyListEl.innerHTML = '';
    jttyRows = {};
    jttyRowList = [];
    jttyRowByKey = {};
    jttyRenderChat();
    jttyRenderTabs();
  }
  function jttyModelUpsert(row) {
    var cur = jttyRowByKey[row.key];
    if (cur) { Object.assign(cur, row); return cur; }
    jttyRowList.push(row);
    jttyRowByKey[row.key] = row;
    while (jttyRowList.length > JTTY_ROW_CAP) { var gone = jttyRowList.shift(); delete jttyRowByKey[gone.key]; }
    return row;
  }
  if (window.api.onJtcatJttyRx) {
    window.api.onJtcatJttyRx(function(batch) {
      if (!batch || !Array.isArray(batch.updates)) return;
      if (batch.epoch && batch.epoch !== jttyEpoch) { jttyClearRows(); jttyEpoch = batch.epoch; }
      batch.updates.forEach(jttyApplyUpdate);
    });
  }
  // The engine refused a Send (ours or a remote client's) — say why here too.
  if (window.api.onJtcatJttyRefused) {
    window.api.onJtcatJttyRefused(function(d) {
      if (!jttyFramesEl || !d) return;
      jttyFramesEl.textContent = d.reason || 'refused';
      jttyFramesEl.classList.add('bad');
    });
  }

  // Our own transmission as a row (red, like FT8's TX rows), and the status
  // strip's sweep — shared with PSK31's (pskTxT0/pskTxDurMs drive it).
  window.api.onJtcatTxStatus(function(data) {
    if (modeSelect.value !== 'JTTY' || !jttyListEl) return;
    if (data.state === 'tx' && data.message) {
      pskTxT0 = Date.now();
      pskTxDurMs = data.durMs && data.durMs > 500 ? data.durMs : 0;
      var pinned = jttyAtBottom();
      var row = document.createElement('div');
      row.className = 'jp-row jp-tx jp-jtty-row';
      var d = new Date();
      row.innerHTML = '<span class="jp-time"></span><span class="jp-db">TX</span><span class="jp-df"></span><span class="jp-msg"></span>';
      row.querySelector('.jp-time').textContent = jttyPad2(d.getUTCHours()) + ':' + jttyPad2(d.getUTCMinutes()) + ':' + jttyPad2(d.getUTCSeconds());
      row.querySelector('.jp-df').textContent = String(data.txFreq || jpTxFreqHz);
      row.querySelector('.jp-msg').textContent = data.message;
      jttyListEl.appendChild(row);
      jttyPruneRows();
      jttyScrollIfPinned(pinned);
      if (jttySendBtn) jttySendBtn.disabled = true;
      var txRow = jttyModelUpsert({ key: 'tx-' + (++jttyTxSeq), kind: 'tx', text: String(data.message), complete: true,
        freqHz: Number(data.txFreq || jpTxFreqHz) || null, snrDb: null, utcMs: Date.now() });
      jttyChatRowChanged(txRow);
    } else if (data.state !== 'tx') {
      pskTxDurMs = 0;
      if (jttySendBtn) jttySendBtn.disabled = false;
      jttyPreview();
    }
  });

  // Hotkeys compose (Shift = compose and send), as in WSJT-X. Only while the
  // pane is up, never over a modifier chord the OS or Electron owns, and only
  // keys a macro actually claims — the rest keep their normal meaning.
  document.addEventListener('keydown', function(e) {
    if (modeSelect.value !== 'JTTY') return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (jttyEdEl && !jttyEdEl.classList.contains('hidden')) return; // editing, not operating
    var i = JttyMacros.indexForKey(jttyMacros, e.key || '');
    if (i < 0) return;
    e.preventDefault();
    jttyUseTemplate(i, e.shiftKey);
  });

  function jttyInit(s) {
    if (!jttyPane) return;
    s = s || {};
    jttyMyCall = onAirCallPushed || String(s.myCallsign || '').toUpperCase().trim();
    jttyMyGrid = String(s.grid || '').toUpperCase().trim();
    jttySaved = { jttyMacros: s.jttyMacros, jttyTemplates: s.jttyTemplates, jttyFt8Macros: s.jttyFt8Macros };
    jttyStyle = JttyMacros.forSettings(s).style;
    jttyApplyStyle();
    if (jttyProfileEl) jttyProfileEl.value = JTTY_PROFILES.indexOf(s.jttyProfile) >= 0 ? s.jttyProfile : 'unknown';
    if (jttySerialEl) jttySerialEl.value = String(parseInt(s.jttySerial, 10) > 0 ? parseInt(s.jttySerial, 10) : 1);
    jttyRefreshExchange(true);
    jttyRenderTemplates();
    if (s.jttyAudioFreq) kbFreqHz.JTTY = Math.max(200, Math.min(2700, parseInt(s.jttyAudioFreq, 10) || 1500));
    if (s.jttyAudioFreq && modeSelect.value === 'JTTY') {
      jpTxFreqHz = Math.max(200, Math.min(2700, parseInt(s.jttyAudioFreq, 10) || 1500));
      jpRxFreqHz = jpTxFreqHz;
      txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    }

    if (jttyProfileEl) jttyProfileEl.addEventListener('change', function() {
      if (window.api.jtcatJttySetProfile) window.api.jtcatJttySetProfile(jttyProfile());
      jttyRefreshExchange(true);
      jttyRenderTemplates();
      jttyPreview();
    });
    function serialChanged() {
      if (jttySerialEl) jttySerialEl.value = String(jttySerial());
      window.api.saveSettings({ jttySerial: jttySerial() });
      jttyRefreshExchange(true);
      jttyRenderTemplates();
    }
    if (jttySerialEl) jttySerialEl.addEventListener('change', serialChanged);
    var up = document.getElementById('jp-jtty-serial-up');
    var dn = document.getElementById('jp-jtty-serial-dn');
    if (up) up.addEventListener('click', function() { jttySerialEl.value = String(jttySerial() + 1); serialChanged(); });
    if (dn) dn.addEventListener('click', function() { jttySerialEl.value = String(jttySerial() - 1); serialChanged(); });
    if (jttyExchEl) jttyExchEl.addEventListener('input', function() { jttyExchEl.dataset.auto = '0'; jttyRenderTemplates(); });
    if (jttyHisEl) jttyHisEl.addEventListener('input', function() { jttyRefreshReport(false); jttyRenderTemplates(); });
    if (jttyRptEl) jttyRptEl.addEventListener('input', function() { jttyRptEl.dataset.auto = jttyRptEl.value.trim() ? '0' : '1'; jttyRenderTemplates(); });
    if (jttyStyleEl) jttyStyleEl.addEventListener('change', function() {
      jttyStyle = JttyMacros.styleOf(jttyStyleEl.value);
      window.api.saveSettings({ jttyMacroStyle: jttyStyle });
      jttyApplyStyle();
      jttyPreview();
    });
    if (jttyQueuedEl) jttyQueuedEl.addEventListener('input', jttyRenderTemplates);
    if (fdExchInput) fdExchInput.addEventListener('change', function() { if (jttyProfile() === 'field-day') { jttyRefreshExchange(false); jttyRenderTemplates(); } });

    if (jttyQuickBtn) jttyQuickBtn.addEventListener('click', function() { if (jttyPane) jttyPane.classList.toggle('jtty-quick'); });
    if (jttyTxEl) {
      jttyTxEl.addEventListener('input', function() { jttyComposeNative = -1; jttyRefreshPrefix(); jttyPreview(); });
      jttyTxEl.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') { e.preventDefault(); jttySend(); }
      });
    }
    if (jttySendBtn) jttySendBtn.addEventListener('click', jttySend);
    if (jttyStopBtn) jttyStopBtn.addEventListener('click', function() { window.api.jtcatHaltTx(); });
    // Log: with a station in Their Call, open the Log QSO window AS that QSO
    // (mode JTTY → ADIF MFSK/JTTY). FT8 style: the report we sent and the one
    // they gave us, their grid in the comment. Contest style: 599 both ways,
    // the exchange we sent in the comment. No station = the plain logbook.
    if (jttyLogBtn) jttyLogBtn.addEventListener('click', function() {
      var his = ((jttyHisEl && jttyHisEl.value) || '').trim().toUpperCase();
      if (his && window.api.openLogWith && jttyStyle === 'ft8') {
        var grid = jttyGridByCall[his] || '';
        window.api.openLogWith({
          force: true, type: 'dx', callsign: his, mode: 'JTTY',
          rstSent: ((jttyRptEl && jttyRptEl.value) || '').trim() || '599',
          rstRcvd: jttyRcvdRptByCall[his] || '599',
          notes: 'JTTY' + (grid ? ' grid ' + grid : ''),
        });
        return;
      }
      if (his && window.api.openLogWith) {
        var ex = ((jttyExchEl && jttyExchEl.value) || '').trim().toUpperCase();
        window.api.openLogWith({
          force: true, type: 'dx', callsign: his, mode: 'JTTY',
          rstSent: '599', rstRcvd: '599',
          notes: 'JTTY' + (ex ? ' sent ' + ex : ''),
        });
        return;
      }
      window.api.openQsoLog();
    });
    if (jttyClearBtn) jttyClearBtn.addEventListener('click', jttyClearRows);
    var clearSpotBtn = document.getElementById('jp-jtty-clearspot');
    if (clearSpotBtn) clearSpotBtn.addEventListener('click', jttyClearSpot);
    var jttyHoldBtn = document.getElementById('jp-jtty-hold');
    if (jttyHoldBtn) jttyHoldBtn.addEventListener('click', function() {
      holdTxFreq = !holdTxFreq;
      reflectHoldTx();
      window.api.jtcatSetHoldTxFreq(holdTxFreq);
    });
    reflectHoldTx();

    var edSave = document.getElementById('jp-jtty-ed-save');
    var edCancel = document.getElementById('jp-jtty-ed-cancel');
    var edRemove = document.getElementById('jp-jtty-ed-remove');
    var edReset = document.getElementById('jp-jtty-ed-reset');
    var edAdd = document.getElementById('jp-jtty-add');
    if (edSave) edSave.addEventListener('click', function() {
      if (jttyEdSlot < 0) return;
      var text = jttyEdTextEl.value.replace(/\s+/g, ' ').trim();
      if (!text) { jttyFlash(jttyEdTextEl); jttyEdTextEl.focus(); return; }
      var list = jttyMacros.map(function(m) { return { label: m.label, text: m.text, key: m.key }; });
      var entry = { label: jttyEdLabelEl.value.trim() || ('M' + (jttyEdSlot + 1)), text: text, key: '' };
      if (jttyEdSlot < list.length) list[jttyEdSlot] = entry; else list.push(entry);
      jttySaveMacros(JttyMacros.assignHotkey(list, Math.min(jttyEdSlot, list.length - 1), jttyEdKeyEl ? jttyEdKeyEl.value : ''));
    });
    if (edCancel) edCancel.addEventListener('click', jttyCloseEditor);
    if (edRemove) edRemove.addEventListener('click', function() {
      if (jttyEdSlot < 0 || jttyEdSlot >= jttyMacros.length) { jttyCloseEditor(); return; }
      var list = jttyMacros.filter(function(_, i) { return i !== jttyEdSlot; });
      jttySaveMacros(list.length ? list : null);
    });
    if (edReset) edReset.addEventListener('click', function() { jttySaveMacros(null); });
    if (edAdd) edAdd.addEventListener('click', function() {
      if (jttyMacros.length >= JttyMacros.MAX_MACROS) { jttyFlash(edAdd); return; }
      jttyOpenEditor(jttyMacros.length);
    });
    if (jttyEdEl) jttyEdEl.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') jttyCloseEditor();
      else if (e.key === 'Enter') { e.preventDefault(); if (edSave) edSave.click(); }
    });
  }
  // ================== end JTTY ==================

  // Auto-restore last band, tune, and start decoding
  window.api.getSettings().then(function(s) {
    // Restore the last mode FIRST so the band buttons carry the correct
    // (FT4/FT2) sub-band frequencies before we match/select a band below.
    if (s.jtcatLastMode === 'FT4' || s.jtcatLastMode === 'FT2' || s.jtcatLastMode === 'WSPR' || s.jtcatLastMode === 'PSK31' || s.jtcatLastMode === 'JTTY' || s.jtcatLastMode === 'MSK144') {
      modeSelect.value = s.jtcatLastMode;
      updateBandFreqs();
    }
    kbLastMode = modeSelect.value;
    wsprInit(s);
    pskInit(s);
    jttyInit(s);
    applyWsprMode(modeSelect.value === 'WSPR');
    applyPskMode(modeSelect.value === 'PSK31');
    applyJttyMode(modeSelect.value === 'JTTY');
    applyMskMode(modeSelect.value === 'MSK144');
    var lastFreq = s.jtcatLastBandFreq || 14074;
    var bandBtn = document.querySelector('.jp-band-opt[data-freq="' + lastFreq + '"]');
    // If no exact match, find the band button closest to the requested frequency
    if (!bandBtn) {
      var bestBtn = null, bestDist = Infinity;
      document.querySelectorAll('.jp-band-opt').forEach(function(btn) {
        var d = Math.abs(parseInt(btn.dataset.freq, 10) - lastFreq);
        if (d < bestDist) { bestDist = d; bestBtn = btn; }
      });
      bandBtn = bestBtn;
    }
    if (!bandBtn) bandBtn = document.querySelector('.jp-band-opt[data-band="20m"]');
    if (s.remoteShack) enterRemoteShackMode();
    window.api.jtcatStart(modeSelect.value);
    // Starting the engine clears the TX dial anchor, so tune after starting.
    if (bandBtn) selectBand(bandBtn, false);
    // IPC is ordered: lands after jtcat-start built the PSK/JTTY slice, so the
    // restored audio frequency survives the fresh engine's 1500 Hz default.
    if (modeSelect.value === 'PSK31') pskSyncFreq();
    if (modeSelect.value === 'JTTY') jttySyncFreq();
    // Start audio capture directly in the popout window (never for a remote
    // shack: its engine hears its own radio).
    if (!remoteShackMode) startPopoutAudio(s.remoteAudioInput || '', jpCaptureSource(s));
  });

  // The shack's FT8 engine, from here. The waterfall loop below reads a
  // stand-in analyser that serves the shack's bins as the first half of a
  // 6 kHz-wide spectrum, so markers, floor and the JTTY clear-spot search all
  // work unchanged; one line is drawn per frame that arrives (~10 a second).
  function enterRemoteShackMode() {
    if (remoteShackMode) return;
    remoteShackMode = true;
    popoutAnalyser = {
      get frequencyBinCount() { return remoteWfBins ? remoteWfBins.length * 2 : 320; },
      getByteFrequencyData: function(arr) {
        arr.fill(0);
        if (remoteWfBins) for (var i = 0; i < remoteWfBins.length && i < arr.length; i++) arr[i] = remoteWfBins[i];
      },
    };
    if (window.api.onJtcatRemoteSpectrum) {
      window.api.onJtcatRemoteSpectrum(function(bins) {
        if (!bins || !bins.length) return;
        remoteWfBins = bins;
        remoteWfNewFrame = true;
      });
    }
    var mb = document.getElementById('jp-multi-btn');
    if (mb) mb.classList.add('hidden');
    var mp = document.getElementById('jp-multi-panel');
    if (mp) mp.classList.add('hidden');
    if (!popoutWaterfallAnim) popoutWaterfallAnim = requestAnimationFrame(popoutWaterfallLoop);
    if (window.api.jtcatLog) window.api.jtcatLog('[JTCAT popout] Driving the remote shack\'s FT8 engine: no local audio capture');
  }

  // Silence watchdog: engine detected 3+ cycles of zeros — restart audio capture
  if (window.api.onRestartPopoutAudio) {
    window.api.onRestartPopoutAudio(async function() {
      if (remoteShackMode) return;
      console.log('[JTCAT popout] Silence watchdog — restarting audio capture');
      var s = await window.api.getSettings();
      startPopoutAudio(s.remoteAudioInput || '', jpCaptureSource(s));
    });
  }

  // --- Audio capture (runs in the popout window, sends samples to main process) ---
  var popoutAudioCtx = null;
  var popoutAudioStream = null;
  var popoutAudioProcessor = null;
  var popoutAnalyser = null;
  var popoutRxGainNode = null;
  var popoutRxGainLevel = 1.0;
  var popoutTxGainLevel = 1.0;
  var popoutWaterfallAnim = null;
  var popoutQuietFreqFrame = 0;
  var popoutSpectrumFrame = 0;

  // --- SmartSDR Direct: synthetic audio stream for the pop-out waterfall ---
  // On "SmartSDR Direct" the pop-out's audio is VITA-49 dax_rx frames
  // forwarded by main, not a Windows DAX device. A single source
  // AudioWorkletNode owns a ring buffer + linear-interp resampler; the
  // frame handler port.postMessages PCM at it. The MediaStreamDestination
  // it feeds is plugged into startPopoutAudio() the same place
  // getUserMedia's stream would go, so the rest of the pipeline (gain,
  // analyser, waterfall, worklet) is unchanged. K3SBP 2026-06-02 —
  // replaces the per-frame createBuffer+createBufferSource churn that
  // drove the renderer-backpressure log.
  var popoutVita49Ctx = null;
  var popoutVita49Dest = null;
  var popoutVita49Node = null;

  // Frame-path diagnostics (K3SBP 2026-07-18 blank-waterfall hunt): the
  // frame crosses the contextBridge here — the ONE difference from the
  // isolation harness that painted fine. Log the first consumed frame, and
  // if frames are being REJECTED for ~2s straight (400 frames), log WHY —
  // node missing vs a bridge-mangled pcm payload.
  var _vitaConsumedLogged = false;
  var _vitaRejectCount = 0;
  if (window.api.onJtcatVita49Audio) {
    window.api.onJtcatVita49Audio(function (frame) {
      // Return false so the preload acks immediately when this window
      // isn't the live consumer — see preload-jtcat-popout.js.
      if (!popoutVita49Node || !frame || !frame.pcm || !frame.pcm.length) {
        _vitaRejectCount++;
        if (_vitaRejectCount === 400 && window.api.jtcatLog) {
          var t = frame && frame.pcm ? Object.prototype.toString.call(frame.pcm) : '(missing)';
          window.api.jtcatLog('[JTCAT popout] VITA frames REJECTED for ~2s: node=' + !!popoutVita49Node +
            ' pcmType=' + t + ' len=' + (frame && frame.pcm ? frame.pcm.length : 'n/a') +
            ' — the waterfall is starving at the frame handler.');
        }
        return false;
      }
      _vitaRejectCount = 0;
      if (!_vitaConsumedLogged && window.api.jtcatLog) {
        _vitaConsumedLogged = true;
        window.api.jtcatLog('[JTCAT popout] First VITA frame consumed: ' +
          Object.prototype.toString.call(frame.pcm) + ' len=' + frame.pcm.length + ' — feeding the waterfall');
      }
      if (popoutVita49Ctx && popoutVita49Ctx.state === 'suspended') popoutVita49Ctx.resume().catch(function () {});
      var pcm = (frame.pcm instanceof Float32Array) ? frame.pcm : new Float32Array(frame.pcm);
      popoutVita49Node.port.postMessage(pcm);
      return true;
    });
  }

  // RX Gain slider — synced through main (settings.jtcatRxGain) so the main
  // window and ECHOCAT clients see and control the SAME value. This slider at
  // 0 is what blanked the waterfall on 2026-07-18 while nothing else could
  // see it. localStorage stays as an early-boot seed + migration source from
  // pre-sync builds; the settings value wins when present.
  var jpRxGain = document.getElementById('jp-rx-gain');
  var jpRxGainVal = document.getElementById('jp-rx-gain-val');
  function jpApplyRxGainPct(pct, persistLocal) {
    pct = Math.round(Number(pct));
    if (!isFinite(pct)) return;
    pct = Math.max(0, Math.min(100, pct));
    if (jpRxGain) {
      jpRxGain.value = pct;
      jpLevelText(jpRxGainVal, pct + '%');
    }
    popoutRxGainLevel = pct / 100;
    if (popoutRxGainNode) popoutRxGainNode.gain.value = popoutRxGainLevel;
    if (persistLocal) { try { localStorage.setItem('jtcat-rx-gain', pct); } catch (e) {} }
  }
  var savedRxPct = parseInt(localStorage.getItem('jtcat-rx-gain'), 10);
  if (!isNaN(savedRxPct)) jpApplyRxGainPct(savedRxPct, false);
  window.api.getSettings().then(function (s) {
    if (s && typeof s.jtcatRxGain === 'number') {
      jpApplyRxGainPct(Math.round(s.jtcatRxGain * 100), true);
    } else if (!isNaN(savedRxPct) && window.api.jtcatSetRxGain) {
      // Pre-sync localStorage value — promote it to the synced setting once.
      window.api.jtcatSetRxGain(savedRxPct / 100);
    }
  }).catch(function () {});
  if (jpRxGain) {
    jpRxGain.addEventListener('input', function() {
      var pct = parseInt(jpRxGain.value, 10);
      jpApplyRxGainPct(pct, true);
      if (window.api.jtcatSetRxGain) window.api.jtcatSetRxGain(pct / 100);
    });
  }
  if (window.api.onJtcatSetRxGain) {
    window.api.onJtcatSetRxGain(function (level) {
      jpApplyRxGainPct(Number(level) * 100, true);
    });
  }

  // --- Radio meters (CAT scales match the VFO pop-out) ----------------------
  var jpAlcBar = document.getElementById('jp-alc-bar'), jpAlcVal = document.getElementById('jp-alc-val');
  window.api.onCatAlc(function(val) { AlcMeter.draw(jpAlcBar, jpAlcVal, val); });

  var jpSmeterBar = document.getElementById('jp-smeter-bar');
  var jpSmeterVal = document.getElementById('jp-smeter-val');
  var jpSwrBar = document.getElementById('jp-swr-bar');
  var jpSwrVal = document.getElementById('jp-swr-val');
  var jpSwrIdleTimer = null;

  function jpBlankSwr() {
    if (!jpSwrBar) return;
    jpSwrBar.style.width = '0%';
    jpSwrVal.textContent = '—';
    jpSwrVal.style.color = '';
  }
  /** SWR only exists during TX. Frames stop when the carrier does, so blank
   *  after a quiet spell instead of freezing on the last match forever. */
  function jpSwrSeen() {
    if (jpSwrIdleTimer) clearTimeout(jpSwrIdleTimer);
    jpSwrIdleTimer = setTimeout(function() { jpSwrIdleTimer = null; jpBlankSwr(); }, 10000);
  }
  function jpDrawSwr(swr) {
    if (!jpSwrBar) return;
    var pct = Math.min(100, ((swr - 1) / 4) * 100);
    var color = swr <= 1.5 ? '#4ecca3' : swr <= 2.0 ? '#ffd740' : swr <= 3.0 ? '#f0a500' : '#e94560';
    jpSwrBar.style.width = pct + '%';
    jpSwrBar.style.background = color;
    jpSwrVal.textContent = swr < 10 ? swr.toFixed(1) : '>10';
    jpSwrVal.style.color = color;
    jpSwrSeen();
  }

  if (window.api.onCatSmeter && jpSmeterBar) {
    window.api.onCatSmeter(function(val) {
      var v = Number(val) || 0;
      var pct = Math.min(100, (v / 255) * 100);
      var color = v < 80 ? '#4ecca3' : v < 160 ? '#ffd740' : '#e94560';
      jpSmeterBar.style.width = pct + '%';
      jpSmeterBar.style.background = color;
      jpSmeterVal.textContent = v <= 120
        ? 'S' + Math.round(v * 9 / 120)
        : 'S9+' + Math.round((v - 120) * 60 / 135);
      jpSmeterVal.style.color = color;
    });
  }
  if (window.api.onCatSwr) {
    window.api.onCatSwr(function(val) {
      var v = Number(val) || 0;
      if (v <= 0) { jpBlankSwr(); return; }
      jpDrawSwr(1.0 + (v / 60));
    });
  }
  // Flex reports a true ratio on its own channel; it arrives alongside the
  // raw value and is the more accurate of the two, so it simply overwrites.
  if (window.api.onCatSwrRatio) {
    window.api.onCatSwrRatio(function(swr) {
      var v = Number(swr) || 0;
      if (v <= 0) { jpBlankSwr(); return; }
      jpDrawSwr(v);
    });
  }

  // --- PWR meter (measured forward power, Flex TX bridge) --------------------
  // Frames only flow during TX; main sends a 0 a few seconds after they stop.
  // Auto-scales to the highest reading seen this session (a 1 W beacon and a
  // 100 W CQ both need a visible bar), same as the VFO pop-out.
  var jpPwrGroup = document.getElementById('jp-pwr-group');
  var jpPwrBar = document.getElementById('jp-pwr-bar');
  var jpPwrVal = document.getElementById('jp-pwr-val');
  var jpPwrMaxSeen = 10;
  if (window.api.onCatFwdPower && jpPwrBar) {
    window.api.onCatFwdPower(function(val) {
      var w = Number(val) || 0;
      if (jpPwrGroup) jpPwrGroup.classList.remove('hidden'); // the rig has a wattmeter
      if (w <= 0) {
        jpPwrBar.style.width = '0%';
        jpPwrVal.textContent = '\u2014';
        jpPwrVal.style.color = '';
        return;
      }
      jpPwrMaxSeen = PwrScale.next(jpPwrMaxSeen, w);
      jpPwrBar.style.width = Math.min(100, (w / jpPwrMaxSeen) * 100) + '%';
      jpPwrBar.style.background = '#4fc3f7';
      jpPwrVal.textContent = (w >= 10 ? Math.round(w) : w.toFixed(1)) + ' W';
      jpPwrVal.style.color = '#4fc3f7';
    });
  }

  // --- TX Pwr: the RADIO's RF power, in watts --------------------------------
  // Hydrated from main's jtcat-rig-power push (a slice of rig-state: value +
  // the model's clamp/step/choices + whether a set would take) and written
  // back through the one rig-control dispatcher, exactly like the Rig panel's
  // TX Power slider in the main window. Before 2026-09-10 the only "TX Pwr"
  // in this window was the audio-drive slider below — a no-op on Flex Direct,
  // where the radio itself had been left at the WSPR beacon's 1 W for weeks.
  var jpRfGroup = document.getElementById('jp-rf-power-group');
  var jpRfRange = document.getElementById('jp-rf-power');
  var jpRfSelect = document.getElementById('jp-rf-power-select');
  var jpRfVal = document.getElementById('jp-rf-power-val');
  var jpRfCaps = { minPower: 0, maxPower: 100, powerStep: 1, powerDecimals: 0, powerChoices: null };
  var jpRfLastInputAt = 0;
  var jpRfSendTimer = null;
  var jpRfPendingWatts = null;
  var jpRfKnown = false;
  var JP_WSPR_CAP_WATTS = 1; // main.js JTCAT_WSPR_MAX_WATTS

  function jpRfFormat(w) {
    var d = jpRfCaps.powerDecimals || 0;
    // A TCI rig's level is its drive in percent, not watts.
    return (d > 0 ? Number(w).toFixed(d) : String(Math.round(Number(w)))) + (jpRfCaps.powerUnit === '%' ? '%' : ' W');
  }
  // A readout may hold an open typing box (jpWheelAndType). A level set
  // elsewhere drops it: taking it off the page fires its blur, which would
  // send the old or half-typed number as the new level (#1203).
  function jpLevelText(valEl, text) {
    var box = valEl.querySelector('input');
    if (box) box.dropped = true;
    valEl.textContent = text;
  }
  function jpRfPaintValue(w, known) {
    if (!jpRfVal) return;
    // The radio's power is read all the time: do not take the box away mid-type.
    var openBox = jpRfVal.querySelector('input');
    if (openBox && !openBox.finished) { openBox.repaint = function() { jpRfPaintValue(w, known); }; return; }
    jpRfKnown = !!known;
    if (!known) { jpRfVal.textContent = '\u2014'; jpRfVal.style.color = ''; jpRfVal.title = 'RF power not reported by the radio yet'; return; }
    jpRfVal.textContent = jpRfFormat(w);
    // At the beacon cap in a non-WSPR mode = the exact state that hid a month
    // of unanswered CQs. Say so where the number is.
    var lowForMode = jpRfCaps.powerUnit !== '%' && w > 0 && w <= JP_WSPR_CAP_WATTS && modeSelect && modeSelect.value !== 'WSPR';
    jpRfVal.style.color = lowForMode ? '#e94560' : '';
    jpRfVal.title = lowForMode
      ? 'The radio is at the WSPR beacon\u2019s ' + JP_WSPR_CAP_WATTS + ' W cap. Raise it here unless QRP is intended.'
      : 'Radio RF power setting';
  }
  function jpRfSend(watts) {
    jpRfPendingWatts = watts;
    if (jpRfSendTimer) return;
    // 80 ms coalesce, same as the main window's throttledRigControl — a drag
    // must not flood a serial rig with one PC command per pixel.
    jpRfSendTimer = setTimeout(function() {
      jpRfSendTimer = null;
      var w = jpRfPendingWatts; jpRfPendingWatts = null;
      if (w == null || !window.api.rigControl) return;
      window.api.rigControl({ action: 'set-tx-power', value: w });
    }, 80);
  }
  function jpRfApply(p) {
    if (!p || !jpRfGroup) return;
    AlcMeter.show(document.getElementById('jp-alc-group'), jpAlcBar, jpAlcVal, !!p.alc, p.rigId); // only for a radio that reports ALC
    jpRfCaps = {
      powerUnit: p.powerUnit === '%' ? '%' : 'W',
      minPower: p.minPower != null ? p.minPower : 0,
      maxPower: p.maxPower != null ? p.maxPower : 100,
      powerStep: p.powerStep != null ? p.powerStep : 1,
      powerDecimals: p.powerDecimals != null ? p.powerDecimals : 0,
      powerChoices: Array.isArray(p.powerChoices) && p.powerChoices.length ? p.powerChoices : null,
    };
    var known = !!p.known && p.watts > 0;
    // Nothing to show AND nothing to set: no rig, or one with no power control.
    if (!known && !p.settable) { jpRfGroup.classList.add('hidden'); return; }
    jpRfGroup.classList.remove('hidden');
    var useSelect = !!jpRfCaps.powerChoices;
    if (jpRfSelect) {
      jpRfSelect.classList.toggle('hidden', !useSelect);
      if (useSelect) {
        var want = jpRfCaps.powerChoices.map(String).join('|');
        if (jpRfSelect.dataset.choices !== want) {
          jpRfSelect.innerHTML = '';
          jpRfCaps.powerChoices.forEach(function(c) {
            var o = document.createElement('option'); o.value = String(c); o.textContent = jpRfFormat(c); jpRfSelect.appendChild(o);
          });
          jpRfSelect.dataset.choices = want;
        }
        jpRfSelect.disabled = !p.settable;
      }
    }
    if (jpRfRange) {
      jpRfRange.classList.toggle('hidden', useSelect);
      jpRfRange.min = jpRfCaps.minPower;
      jpRfRange.max = jpRfCaps.maxPower;
      jpRfRange.step = jpRfCaps.powerStep;
      jpRfRange.disabled = !p.settable;
      jpRfRange.title = p.settable
        ? 'Radio RF power: ' + jpRfCaps.minPower + '\u2013' + jpRfCaps.maxPower + ' W'
        : 'Radio RF power (read-only \u2014 no live CAT/SmartSDR power control)';
    }
    // Do not yank the knob out from under a drag: the echo of our own set is
    // in flight, and a mid-drag readback would snap the thumb back a pixel.
    var dragging = document.activeElement === jpRfRange || document.activeElement === jpRfSelect ||
                   (Date.now() - jpRfLastInputAt) < 600;
    if (known && !dragging) {
      if (jpRfRange && !useSelect) jpRfRange.value = p.watts;
      if (jpRfSelect && useSelect) jpRfSelect.value = String(p.watts);
    }
    if (!dragging) jpRfPaintValue(p.watts, known);
  }
  if (jpRfRange) {
    jpRfRange.addEventListener('input', function() {
      jpRfLastInputAt = Date.now();
      var w = Number(jpRfRange.value);
      jpRfPaintValue(w, true);
      jpRfSend(w);
    });
    jpRfRange.addEventListener('change', function() { jpRfRange.blur(); });
  }
  if (jpRfSelect) {
    jpRfSelect.addEventListener('change', function() {
      jpRfLastInputAt = Date.now();
      var w = Number(jpRfSelect.value);
      jpRfPaintValue(w, true);
      jpRfSend(w);
      jpRfSelect.blur();
    });
  }
  if (window.api.onJtcatRigPower) window.api.onJtcatRigPower(jpRfApply);
  // The red-at-1 W tell depends on the mode; repaint when it changes.
  if (modeSelect) modeSelect.addEventListener('change', function() {
    if (!jpRfGroup || jpRfGroup.classList.contains('hidden') || !jpRfKnown) return;
    var src = jpRfCaps.powerChoices ? jpRfSelect : jpRfRange;
    if (src) jpRfPaintValue(Number(src.value), true);
  });

  // Drive slider (was labelled "TX Pwr" until 2026-09-10) — the AUDIO level
  // POTACAT feeds the radio, SYNCED through main (settings.jtcatTxGain), the
  // same arrangement RX gain got on 2026-07-20. Until 2026-09-09 this slider
  // pushed its moves up but never heard anyone else's, so it read 100%
  // while a phone had the shack at 5% — a keyed radio putting out 0 W with
  // nothing on screen to say why (NA7C, IC-7300). localStorage is only the
  // first-paint cache; the persisted setting wins once it arrives. It sets
  // modulation, not RF power: on the SmartSDR Direct route it does nothing
  // (the dax_tx feed goes out at full scale), so startPopoutAudio dims it.
  var jpTxDriveGroup = document.getElementById('jp-tx-drive-group');
  function jpSetDriveRelevance(audioSource) {
    if (!jpTxDriveGroup) return;
    var inert = audioSource === 'smartsdr';
    jpTxDriveGroup.style.opacity = inert ? '0.45' : '';
    jpTxDriveGroup.title = inert
      ? 'Audio drive has no effect on the SmartSDR Direct route (the DAX TX feed is sent at full scale). Use TX Pwr \u2014 the radio\u2019s RF power \u2014 instead.'
      : 'Audio drive % into the radio (logarithmic \u2014 fine control at the low end). Sets modulation level, not RF power; TX Pwr is the radio\u2019s power. Remembered for each radio and band. Click the number to type a value.';
  }
  var jpTxGain = document.getElementById('jp-tx-gain');
  var jpTxGainVal = document.getElementById('jp-tx-gain-val');
  // TX Pwr: square curve for fine low-end control (same as main window)
  function txPwrToGain(pct) { return (pct / 100) * (pct / 100); }
  function gainToTxPwr(gain) { return Math.round(Math.sqrt(Math.max(0, gain)) * 100); }
  function jpApplyTxGainPct(pct, persistLocal) {
    pct = Math.round(Number(pct));
    if (!isFinite(pct)) return;
    pct = Math.max(0, Math.min(100, pct));
    if (jpTxGain) {
      jpTxGain.value = pct;
      jpLevelText(jpTxGainVal, pct + '%');
    }
    popoutTxGainLevel = txPwrToGain(pct);
    if (persistLocal) { try { localStorage.setItem('jtcat-tx-gain', pct); } catch (e) {} }
  }
  var savedTxPct = parseInt(localStorage.getItem('jtcat-tx-gain'), 10);
  if (!isNaN(savedTxPct)) jpApplyTxGainPct(savedTxPct, false);
  window.api.getSettings().then(function (s) {
    if (s && typeof s.jtcatTxGain === 'number') {
      jpApplyTxGainPct(gainToTxPwr(s.jtcatTxGain), true);
    } else if (!isNaN(savedTxPct) && window.api.jtcatSetTxGain) {
      // Pre-sync localStorage value — promote it to the synced setting once.
      window.api.jtcatSetTxGain(txPwrToGain(savedTxPct));
    }
  }).catch(function () {});
  if (jpTxGain) {
    jpTxGain.addEventListener('input', function() {
      var pct = parseInt(jpTxGain.value, 10);
      jpApplyTxGainPct(pct, true);
      window.api.jtcatSetTxGain(popoutTxGainLevel);
    });
  }
  if (window.api.onJtcatSetTxGain) {
    window.api.onJtcatSetTxGain(function (level) {
      jpApplyTxGainPct(gainToTxPwr(Number(level)), true);
    });
  }

  // --- Fine control on the level sliders (K4RVC 2026-10-20) ----------------
  // The TX Pwr / Drive / RX gain sliders are 56-80 px wide, so a mouse drag
  // moves several units per pixel. Two extra ways in, both feeding the same
  // 'input'/'change' events the existing handlers listen to: the mouse wheel
  // over the slider or its readout steps by the slider's own step (Shift =
  // 5 steps), and a click on the readout turns it into a box to type the
  // number. A choices list (a radio with fixed power steps) is stepped
  // option by option.
  function jpWheelAndType(ctrl, valEl, opts) {
    if (!ctrl || !valEl) return;
    opts = opts || {};
    var sel = opts.select || null;
    function liveCtrl() { return (sel && !sel.classList.contains('hidden')) ? sel : ctrl; }
    function fire(el) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function stepBy(dir, big) {
      var el = liveCtrl();
      if (el.disabled) return;
      if (el.tagName === 'SELECT') {
        var i = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + dir));
        if (i === el.selectedIndex) return;
        el.selectedIndex = i;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      var step = Number(el.step) || 1;
      var min = Number(el.min) || 0, max = Number(el.max);
      if (!isFinite(max)) max = 100;
      var v = Number(el.value) + dir * step * (big ? 5 : 1);
      v = Math.max(min, Math.min(max, v));
      var d = String(step).split('.')[1];
      v = Number(v.toFixed(d ? d.length : 0));
      if (v === Number(el.value)) return;
      el.value = v;
      fire(el);
    }
    function onWheel(e) {
      if (e.deltaY === 0) return;
      e.preventDefault();
      stepBy(e.deltaY < 0 ? 1 : -1, e.shiftKey);
    }
    ctrl.addEventListener('wheel', onWheel, { passive: false });
    if (sel) sel.addEventListener('wheel', onWheel, { passive: false });
    valEl.addEventListener('wheel', onWheel, { passive: false });
    valEl.style.cursor = 'text';
    if (!valEl.title) valEl.title = 'Scroll to adjust, click to type a value';
    valEl.addEventListener('click', function () {
      var el = liveCtrl();
      if (el.disabled || el.tagName === 'SELECT' || valEl.querySelector('input')) return;
      var box = document.createElement('input');
      box.type = 'number';
      box.min = el.min; box.max = el.max; box.step = el.step || 1;
      box.value = String(Number(el.value));
      box.style.cssText = 'width:52px;font-size:11px;background:var(--bg-tertiary,#0f1419);color:var(--text-primary);border:1px solid var(--border-primary);border-radius:3px;padding:0 3px;';
      var old = valEl.textContent;
      valEl.textContent = '';
      valEl.appendChild(box);
      box.focus(); box.select();
      var done = false;
      function finish(commit) {
        if (done || box.dropped) return; done = true;
        box.finished = true;
        var v = Number(box.value);
        if (commit && isFinite(v) && box.value.trim() !== '') {
          v = Math.max(Number(el.min) || 0, Math.min(Number(el.max) || 100, v));
          el.value = v;
          fire(el);
        } else {
          valEl.textContent = old;
          if (box.repaint) box.repaint(); // the radio's power moved while the box was open
        }
      }
      box.addEventListener('keydown', function (k) {
        if (k.key === 'Enter') { k.preventDefault(); finish(true); }
        else if (k.key === 'Escape') { k.preventDefault(); finish(false); }
      });
      // Leaving the box sends only a number that was typed, and not when it is
      // left for the slider: the slider is the new level then (#1203).
      var opened = box.value;
      box.addEventListener('blur', function (e) { finish(box.value !== opened && !(e && e.relatedTarget === el)); });
    });
  }
  jpWheelAndType(jpRxGain, jpRxGainVal);
  jpWheelAndType(jpTxGain, jpTxGainVal);
  jpWheelAndType(jpRfRange, jpRfVal, { select: jpRfSelect });

  // The watch outlives a rebuild (its back-off counts rebuilds); the timer
  // does not.
  var _popoutStallWatch = null;
  var _popoutStallTimer = null;
  // #463: on a Mac that refuses the microphone, the input is exact zeros from
  // the first buffer (lib/mac-mic-access.js; main decides what to say).
  var _popoutMicWatch = null;
  function popoutMicNote(samples) {
    if (!_popoutMicWatch) return;
    var now = Date.now();
    var ev = _popoutMicWatch.note(samples, now);
    if (ev && window.api.macMicSilence) window.api.macMicSilence({ surface: 'jtcat', silent: ev === 'silent', silentMs: _popoutMicWatch.silentFor(now) });
  }
  function popoutArmStallWatch(track) {
    var now = Date.now();
    if (window.MacMicAccess && window.api.platform === 'darwin') {
      if (_popoutMicWatch) _popoutMicWatch.started(now);
      else _popoutMicWatch = new window.MacMicAccess.SilenceWatch(now);
      if (window.api.macMicCaptureStart) window.api.macMicCaptureStart('jtcat').catch(function () {});
    }
    if (_popoutStallWatch) _popoutStallWatch.started(now);
    else _popoutStallWatch = new window.CaptureStall.CaptureStallWatch(now);
    if (_popoutStallTimer) clearInterval(_popoutStallTimer);
    _popoutStallTimer = setInterval(function () {
      if (!_popoutStallWatch || !popoutAudioCtx) return;
      var d = _popoutStallWatch.tick(Date.now(), {
        ctxState: popoutAudioCtx.state,
        trackMuted: !!(track && track.muted),
        trackEnded: !!(track && track.readyState === 'ended'),
      });
      if (d.action === 'resume') {
        popoutAudioCtx.resume().catch(function () {});
      } else if (d.action === 'restart' && _lastAudioArgs) {
        var msg = '[JTCAT popout] Audio capture stalled (' + d.reason + ') — restarting capture';
        console.warn(msg);
        if (window.api.jtcatLog) window.api.jtcatLog(msg);
        startPopoutAudio(_lastAudioArgs.deviceId, _lastAudioArgs.audioSource);
      }
    }, 5000);
  }

  function stopPopoutAudio() {
    if (_popoutStallTimer) { clearInterval(_popoutStallTimer); _popoutStallTimer = null; }
    if (popoutAudioProcessor) { popoutAudioProcessor.disconnect(); popoutAudioProcessor = null; }
    popoutAnalyser = null;
    // No analyser means no RX-silent verdict — drop any overlay.
    wfSilentShown = false;
    setWfSilentOverlay(false);
    popoutRxGainNode = null;
    if (popoutAudioCtx) { popoutAudioCtx.close().catch(function() {}); popoutAudioCtx = null; }
    if (popoutAudioStream) { popoutAudioStream.getTracks().forEach(function(t) { t.stop(); }); popoutAudioStream = null; }
    // SmartSDR Direct synthetic-stream context — the frame handler no-ops
    // once popoutVita49Node is null, cleanly stopping the synthetic feed.
    if (popoutVita49Node) {
      try { popoutVita49Node.disconnect(); } catch (e) { /* already gone */ }
      popoutVita49Node = null;
    }
    if (popoutVita49Ctx) { popoutVita49Ctx.close().catch(function() {}); popoutVita49Ctx = null; }
    popoutVita49Dest = null;
    // Tell main we are no longer an IP-audio sink so it can fall back to the
    // main window (see setJtcatIpAudioReady(true) in startPopoutAudio).
    if (window.api.setJtcatIpAudioReady) window.api.setJtcatIpAudioReady(false);
  }

  // Stall watchdog + retry state (K3SBP 2026-07-18 blank-waterfall hunt):
  // an await inside startPopoutAudio can HANG without throwing (a wedged
  // AudioContext resume / worklet load during DAXv2 device churn) — which
  // produced neither the success nor the failure log. Breadcrumb the stage,
  // log a STALLED line if start doesn't finish in 8s, and turn the
  // RX-silent overlay into a click-to-retry.
  var _audioStartStage = null;
  var _audioStartWatchdog = null;
  var _lastAudioArgs = null;

  // JTCAT receiving from the WebSDR (#243): the capture is main's 12 kHz
  // 'jtcat-vita49-audio' frames, whatever the rig's own audio source is.
  function jpCaptureSource(s) {
    return s && s.jtcatRxSource === 'websdr' ? 'websdr' : (s && s.audioSource);
  }
  async function startPopoutAudio(deviceId, audioSource) {
    _lastAudioArgs = { deviceId: deviceId, audioSource: audioSource };
    jpSetDriveRelevance(audioSource);
    _audioStartStage = 'stop-old';
    if (_audioStartWatchdog) clearTimeout(_audioStartWatchdog);
    _audioStartWatchdog = setTimeout(function () {
      if (window.api.jtcatLog) {
        window.api.jtcatLog('[JTCAT popout] Audio start STALLED at stage "' + _audioStartStage +
          '" after 8s (source=' + (audioSource || 'device') + ') — a hung await, usually the Windows ' +
          'audio subsystem mid-DAXv2-device-churn. Click the waterfall overlay to retry.');
      }
      if (jpWfSilentEl) {
        jpWfSilentEl.classList.add('show');
        jpWfSilentEl.style.pointerEvents = 'auto';
        jpWfSilentEl.style.cursor = 'pointer';
        jpWfSilentEl.innerHTML = '<strong>Audio not started — click to retry</strong>';
      }
    }, 8000);
    // Clean up any stale audio state (e.g. after ECHOCAT used the same device)
    stopPopoutAudio();
    _audioStartStage = 'settle';
    await new Promise(function(r) { setTimeout(r, 300); });
    try {
      // Yaesu SCU-LAN10 audio arrives the same way: main forwards it as
      // 'jtcat-vita49-audio' frames at 24 kHz (handleYaesuLanAudioFrame).
      // So does Icom network audio (sendIcomNetworkJtcatUiAudio), once this
      // window declares itself ready below; without it the pop-out opened the
      // default input, a Mac's webcam microphone (#936).
      if (window.RxDirectSource.jtcatPopoutUsesMainFeed(audioSource)) {
        _audioStartStage = 'ctx-create';
        // SmartSDR Direct: audio is the VITA-49 dax_rx stream that main
        // forwards as 'jtcat-vita49-audio' frames. A single AudioWorkletNode
        // owns the ring buffer + linear-interp resampler and feeds a
        // MediaStreamDestination; downstream is identical to the
        // getUserMedia path. K3SBP 2026-06-02 — eliminates per-frame
        // BufferSource churn.
        popoutVita49Ctx = new AudioContext();
        _audioStartStage = 'ctx-resume (state=' + popoutVita49Ctx.state + ')';
        if (popoutVita49Ctx.state === 'suspended') {
          try { await popoutVita49Ctx.resume(); } catch (e) { /* logged below if it bites */ }
        }
        _audioStartStage = 'worklet-load';
        try {
          await popoutVita49Ctx.audioWorklet.addModule('jtcat-vita49-source-worklet.js');
        } catch (e) {
          console.error('[JTCAT popout] failed to load VITA-49 source worklet:', e);
          throw e;
        }
        _audioStartStage = 'source-node';
        popoutVita49Node = new AudioWorkletNode(popoutVita49Ctx, 'jtcat-vita49-source', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: window.RxDirectSource.jtcatPopoutFeedOptions(audioSource),
        });
        popoutVita49Dest = popoutVita49Ctx.createMediaStreamDestination();
        popoutVita49Node.connect(popoutVita49Dest);
        popoutAudioStream = popoutVita49Dest.stream;
        // Declare this window an IP-audio sink. The Icom-network path in main
        // (sendIcomNetworkJtcatUiAudio) routes VITA frames to popout-or-main
        // by readiness, and the popout preload never exposed this call — so
        // the popout was ALWAYS "not ready" and RS-BA1/Icom-network users got
        // no popout waterfall at all, the frames going to the main window
        // which suppresses its own capture while the popout is open. The
        // SmartSDR path sends to both windows and was unaffected, which is
        // why this hid for so long. (K3SBP 2026-08-05.)
        if (window.api.setJtcatIpAudioReady) window.api.setJtcatIpAudioReady(true);
        console.log('[JTCAT popout] Audio source: ' + (audioSource === 'websdr' ? 'WebSDR' : audioSource === 'tci' ? 'TCI (Zeus / Thetis)' : audioSource === 'icom-network' ? 'Icom network' : 'SmartSDR Direct (VITA-49 dax_rx)') + ' via AudioWorklet');
      } else {
        var constraints = {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
        if (deviceId) constraints.deviceId = { exact: deviceId };
        _audioStartStage = 'getUserMedia';
        try {
          popoutAudioStream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
        } catch (e) {
          console.warn('[JTCAT popout] Configured input failed, using default:', e.message);
          // CAT-visible: a dead saved device id falling back to the DEFAULT
          // input (often the mic) looks like "no waterfall / no decodes" with
          // zero explanation. DAXv2 (SmartSDR 4.2.18+) REPLACED every DAX
          // Windows endpoint, so saved device ids from before the upgrade all
          // die exactly this way — re-pick the device in Settings > Radio.
          if (window.api.jtcatLog) {
            // A raw ALSA id is a different failure from a stale one and needs a
            // different fix: nothing in the browser capture path can open an
            // alsa: id, so "re-select your device" is useless advice unless it
            // also says which entry to pick (KF1G 2026-09-05).
            const savedId = String(constraints.deviceId && constraints.deviceId.exact || '');
            window.api.jtcatLog(savedId.indexOf('alsa:') === 0
              ? '[JTCAT popout] The saved audio input "' + savedId + '" is a raw ALSA device — POTACAT cannot capture FT8 audio from raw ALSA through the browser path, and does not fall back to the default input. Pick the PulseAudio/PipeWire device for the same card in Settings > Radio, not the one under "ALSA hardware (raw)".'
              : '[JTCAT popout] Saved audio input device not found (' + [e && e.name, e && e.message].filter(Boolean).join(': ') + ') — NOT falling back to the default input (it is usually a microphone). '
                // DAX advice only for a Flex: a G90 owner was told about
                // SmartSDR 4.2.18 (W4DLG 2026-10-25). Elsewhere the usual cause
                // is the device coming back under a new ID ("2- USB Audio Device").
                + (popoutIsFlex
                  ? 'If you upgraded to SmartSDR 4.2.18+ (DAXv2), every DAX device changed: pick your rig audio devices again in Settings > Radio, Edit the rig, Audio Devices.'
                  : 'The device may have been unplugged or moved to another USB port (Windows then renames it, e.g. "2- USB Audio Device"): pick it again in Settings > Radio, Edit the rig, Audio Devices, RX audio in.'));
          }
          // NEVER substitute the default input: on a Mac it is the built-in
          // microphone — decodes only with the radio's speaker up, and the room
          // audible to anyone listening (KF0WWL 2026-10-23). Same rule as the
          // ECHOCAT bridge (remote-audio.html). No audio beats the wrong audio.
          throw new Error('The radio\'s audio input could not be opened, so nothing was captured (the microphone was NOT used). Pick the radio\'s input again in Settings > Radio, Edit the rig, Audio Devices, RX audio in.');
        }
      }
      _audioStartStage = 'capture-ctx (state pending)';
      popoutAudioCtx = new AudioContext();
      _audioStartStage = 'capture-ctx-resume (state=' + popoutAudioCtx.state + ')';
      if (popoutAudioCtx.state === 'suspended') await popoutAudioCtx.resume();
      _audioStartStage = 'capture-pipeline';
      var nativeRate = popoutAudioCtx.sampleRate;
      var dsRatio = nativeRate / 12000;
      var source = popoutAudioCtx.createMediaStreamSource(popoutAudioStream);

      // AnalyserNode for waterfall FFT (driven locally, no IPC needed)
      // RX gain node
      popoutRxGainNode = popoutAudioCtx.createGain();
      popoutRxGainNode.gain.value = popoutRxGainLevel;
      source.connect(popoutRxGainNode);

      popoutAnalyser = popoutAudioCtx.createAnalyser();
      popoutAnalyser.fftSize = window.JtcatWfBins.fftSizeFor(modeSelect.value, nativeRate); // #165
      popoutAnalyser.smoothingTimeConstant = 0.3;
      popoutRxGainNode.connect(popoutAnalyser);

      console.log('[JTCAT popout] AudioContext sample rate:', nativeRate, 'dsRatio:', dsRatio.toFixed(2));

      // Try AudioWorklet first (proper anti-alias FIR filter), fall back to ScriptProcessorNode
      try {
        await popoutAudioCtx.audioWorklet.addModule('jtcat-audio-worklet.js');
        var workletNode = new AudioWorkletNode(popoutAudioCtx, 'jtcat-processor', {
          processorOptions: { dsRatio: dsRatio },
        });
        workletNode.port.onmessage = function(e) {
          if (_popoutStallWatch) _popoutStallWatch.noteSamples(e.data, Date.now());
          popoutMicNote(e.data);
          window.api.jtcatAudio(e.data);
        };
        popoutRxGainNode.connect(workletNode);
        workletNode.connect(popoutAudioCtx.destination);
        popoutAudioProcessor = workletNode;
        console.log('[JTCAT popout] Using AudioWorkletNode for audio capture');
      } catch (workletErr) {
        console.warn('[JTCAT popout] AudioWorklet failed:', workletErr.message, '— falling back to ScriptProcessorNode');
        var bufSize = dsRatio > 1 ? 4096 * Math.ceil(dsRatio) : 4096;
        bufSize = Math.pow(2, Math.ceil(Math.log2(bufSize)));
        if (bufSize > 16384) bufSize = 16384;
        popoutAudioProcessor = popoutAudioCtx.createScriptProcessor(bufSize, 1, 1);
        // Build anti-alias FIR filter for proper downsampling
        var firCoeffs = null, firHistory = null, firIdx = 0, decCounter = 0;
        if (dsRatio > 1.01) {
          var cutoff = 0.45 / dsRatio;
          var taps = Math.max(31, Math.round(dsRatio * 16) | 1);
          firCoeffs = new Float32Array(taps);
          firHistory = new Float32Array(taps);
          var mid = (taps - 1) / 2, fsum = 0;
          for (var t = 0; t < taps; t++) {
            var n = t - mid;
            var h = Math.abs(n) < 1e-6 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * n) / (Math.PI * n);
            var w = 0.42 - 0.5 * Math.cos(2 * Math.PI * t / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * t / (taps - 1));
            firCoeffs[t] = h * w; fsum += firCoeffs[t];
          }
          for (var t = 0; t < taps; t++) firCoeffs[t] /= fsum;
        }
        popoutAudioProcessor.onaudioprocess = function(e) {
          try {
            var rawSamples = e.inputBuffer.getChannelData(0);
            var samples;
            if (dsRatio > 1.01) {
              var out = [];
              // Fractional phase, never Math.round(dsRatio): a 44.1k context
              // (dsRatio 3.675) decimated by 4 feeds the engine 11025 Hz as
              // 12000 Hz — zero decodes.
              for (var i = 0; i < rawSamples.length; i++) {
                firHistory[firIdx] = rawSamples[i];
                firIdx = (firIdx + 1) % firCoeffs.length;
                decCounter++;
                if (decCounter >= dsRatio) {
                  decCounter -= dsRatio;
                  var sum = 0, idx = firIdx;
                  for (var t = 0; t < firCoeffs.length; t++) {
                    sum += firHistory[idx] * firCoeffs[t];
                    idx = (idx + 1) % firCoeffs.length;
                  }
                  out.push(sum);
                }
              }
              samples = out;
            } else {
              samples = Array.from(rawSamples);
            }
            if (_popoutStallWatch) _popoutStallWatch.noteSamples(samples, Date.now());
            popoutMicNote(samples);
            window.api.jtcatAudio(samples);
          } catch (err) {
            console.error('[JTCAT popout] Audio processor error:', err.message || err);
          }
        };
        popoutRxGainNode.connect(popoutAudioProcessor);
        popoutAudioProcessor.connect(popoutAudioCtx.destination);
      }
      console.log('[JTCAT popout] Audio capture started, sample rate:', nativeRate);
      // Prime the RX-silent watchdog so it measures a fresh WF_SILENCE_MS window
      // from now — not from epoch 0, which would trip the overlay immediately.
      wfLastSignalTs = Date.now();
      wfSilentShown = false;
      setWfSilentOverlay(false);
      // Start local waterfall rendering loop
      popoutWaterfallLoop();
      // Capture-stall watchdog (kc8zp_ryan 2026-11-03, lib/capture-stall.js):
      // sound-card capture only; the SmartSDR / Icom-network feed is main's.
      if (window.CaptureStall && audioSource !== 'smartsdr' && audioSource !== 'icom-network' && audioSource !== 'yaesu-lan' && audioSource !== 'websdr' && audioSource !== 'tci') {
        popoutArmStallWatch(popoutAudioStream && popoutAudioStream.getAudioTracks()[0]);
      }
      // Start finished — disarm the stall watchdog and restore the overlay
      // to its normal RX-silent role.
      _audioStartStage = null;
      if (_audioStartWatchdog) { clearTimeout(_audioStartWatchdog); _audioStartWatchdog = null; }
      if (jpWfSilentEl) { jpWfSilentEl.style.pointerEvents = ''; jpWfSilentEl.style.cursor = ''; }
      // Surface the chosen source in the CAT log — K3SBP 2026-07-18: a
      // failed/wrong-branch audio start was invisible (console-only), which
      // turned "waterfall is blank" into a two-hour forensic hunt. One line
      // per start makes the next report a one-glance diagnosis.
      if (window.api.jtcatLog) {
        // Include the device label the capture actually landed on — after a
        // default-input fallback the configured and captured devices differ,
        // and the label is the only way a bug report shows which one fed the
        // decoder. KB2UXB 2026-08-03.
        var capLabel = '';
        if (audioSource !== 'smartsdr' && audioSource !== 'yaesu-lan' && audioSource !== 'tci' && audioSource !== 'icom-network') {
          try {
            var capTrack = popoutAudioStream && popoutAudioStream.getAudioTracks()[0];
            if (capTrack && capTrack.label) capLabel = ' [' + capTrack.label + ']';
          } catch (e) {}
        }
        window.api.jtcatLog('[JTCAT popout] Audio started: ' +
          (audioSource === 'smartsdr' ? 'SmartSDR Direct (VITA-49)' :
           audioSource === 'tci' ? 'TCI (Zeus / Thetis)' :
           audioSource === 'websdr' ? 'WebSDR' :
           audioSource === 'icom-network' ? 'Icom network' :
           audioSource === 'yaesu-lan' ? 'Yaesu LAN (SCU-LAN10)' : 'device capture') +
          capLabel + ' @ ' + nativeRate + ' Hz — waterfall live');
      }
    } catch (err) {
      if (_audioStartWatchdog) { clearTimeout(_audioStartWatchdog); _audioStartWatchdog = null; }
      console.error('[JTCAT popout] Audio capture failed:', err.message);
      // LOUD failure — the waterfall silently staying blank (while decode
      // keeps working off main's direct feed) is indistinguishable from a
      // DAX/radio fault to the operator. Say what failed and how to retry.
      if (window.api.jtcatLog) {
        window.api.jtcatLog('[JTCAT popout] AUDIO START FAILED (' + (audioSource || 'device') + '): ' +
          (err.message || err) + ' — the waterfall will be blank' + (popoutIsFlex ? ' (decode is unaffected on SmartSDR Direct)' : ' and nothing decodes') + '. ' +
          'Close and reopen the JTCAT window to retry.');
      }
      // On screen too: "no decodes" with nothing visible is the worst outcome.
      if (jpWfSilentEl) {
        jpWfSilentEl.classList.add('show');
        jpWfSilentEl.style.pointerEvents = 'auto';
        jpWfSilentEl.style.cursor = 'pointer';
        jpWfSilentEl.textContent = (err && err.message) || 'Audio not started — click to retry';
      }
    }
  }

  // --- Map toggle & popout ---
  var mapPane = document.querySelector('.jp-map-pane');
  var mapToggleBtn = document.getElementById('jp-map-toggle');
  var mapPopoutBtn = document.getElementById('jp-map-popout');
  var MAP_VISIBLE_LS_KEY = 'jtcat-popout-map-visible';
  var mapVisible = true;
  try {
    var savedMapVisible = localStorage.getItem(MAP_VISIBLE_LS_KEY);
    if (savedMapVisible !== null) mapVisible = savedMapVisible === 'true';
  } catch (e) {}

  function applyMapVisibility() {
    mapPane.classList.toggle('hidden', !mapVisible);
    mapToggleBtn.classList.toggle('active', mapVisible);
    if (splitterEl) splitterEl.style.display = mapVisible ? '' : 'none';
    if (mapVisible && map) setTimeout(function() { map.invalidateSize(); }, 100);
  }

  mapToggleBtn.addEventListener('click', function() {
    mapVisible = !mapVisible;
    try { localStorage.setItem(MAP_VISIBLE_LS_KEY, String(mapVisible)); } catch (e) {}
    applyMapVisibility();
  });
  // "Worked": the worked-states / countries box on the map. One preference
  // for every map window on this machine (lib/worked-overlay.js keeps it).
  var workedToggleBtn = document.getElementById('jp-worked-toggle');
  if (workedToggleBtn) {
    var syncWorkedBtn = function(on) { workedToggleBtn.classList.toggle('active', !!on); };
    syncWorkedBtn(!(window.WorkedOverlay && WorkedOverlay.legendHidden()));
    workedToggleBtn.addEventListener('click', function() {
      if (workedOverlayCtl && workedOverlayCtl.setLegendVisible) {
        workedOverlayCtl.setLegendVisible(!workedOverlayCtl.legendVisible);
        syncWorkedBtn(workedOverlayCtl.legendVisible);
      } else if (window.WorkedOverlay) {
        // no map yet: flip the stored preference, the map reads it when it opens
        var hide = !WorkedOverlay.legendHidden();
        try { localStorage.setItem(WorkedOverlay.LEGEND_HIDDEN_KEY, hide ? '1' : '0'); } catch (e) {}
        syncWorkedBtn(!hide);
      }
    });
    window.addEventListener('storage', function(ev) {
      if (ev && window.WorkedOverlay && ev.key === WorkedOverlay.LEGEND_HIDDEN_KEY) syncWorkedBtn(!WorkedOverlay.legendHidden());
    });
  }

  // --- Pane splitter (user report 2026-07-11: resize windows within JTCAT).
  // Drag the divider between Band Activity and the map; ratio persists per
  // machine; double-click resets 50/50. flex-grow ratios keep both panes
  // proportional on window resize (no fixed pixel widths to go stale).
  var splitterEl = document.getElementById('jp-splitter');
  var decodePaneEl = document.querySelector('.jp-decode-pane');
  var SPLIT_LS_KEY = 'jtcat-popout-split-pct';
  applyMapVisibility();
  // The left side is the FT8 decode pane OR, in PSK31/JTTY, that mode's own
  // pane (the decode pane is hidden then). Every one of them gets the split:
  // set on the decode pane alone, the map's 20-80 weight fought a keyboard
  // pane's CSS flex:1 and took ~98% of the window, and dragging only moved
  // the hidden pane (Chris / W7RTA 2026-10-17, PSK31 and JTTY).
  // WSPR's spot list was left off that list too, so in WSPR the map took 98%
  // of the window and dragging did nothing (user screenshots 2026-10-21:
  // "a small sliver of the table to the left"). Every pane left of the
  // splitter gets the split now, whatever mode it belongs to — a new mode's
  // pane cannot be forgotten again.
  var splitLeftPanes = Array.prototype.filter.call(
    (document.querySelector('.jp-main') || document.body).children,
    function(el) { return el !== splitterEl && el !== mapPane && !(mapPane && el.contains(mapPane)); });
  var splitCurrentPct = 50;
  function applySplitPct(pct) {
    if (!decodePaneEl || !mapPane) return;
    var p = Math.max(20, Math.min(80, pct));
    splitCurrentPct = p;
    splitLeftPanes.forEach(function(el) { el.style.flex = String(p) + ' 1 0'; });
    mapPane.style.flex = String(100 - p) + ' 1 0';
    if (map) setTimeout(function() { map.invalidateSize(); }, 50);
  }
  if (splitterEl && decodePaneEl && mapPane) {
    var savedPct = parseFloat(localStorage.getItem(SPLIT_LS_KEY));
    applySplitPct(isNaN(savedPct) ? 50 : savedPct); // always, so a keyboard pane never keeps flex:1 against the map
    var dragging = false;
    splitterEl.addEventListener('mousedown', function(e) {
      dragging = true;
      splitterEl.classList.add('dragging');
      e.preventDefault();
    });
    document.addEventListener('mousemove', function(e) {
      if (!dragging) return;
      var mainRect = document.querySelector('.jp-main').getBoundingClientRect();
      if (mainRect.width <= 0) return;
      var pct = ((e.clientX - mainRect.left) / mainRect.width) * 100;
      applySplitPct(pct);
    });
    document.addEventListener('mouseup', function() {
      if (!dragging) return;
      dragging = false;
      splitterEl.classList.remove('dragging');
      // Persist what's actually applied (post-clamp), whichever pane is showing.
      try { localStorage.setItem(SPLIT_LS_KEY, String(splitCurrentPct)); } catch (e) {}
    });
    splitterEl.addEventListener('dblclick', function() {
      applySplitPct(50);
      try { localStorage.setItem(SPLIT_LS_KEY, '50'); } catch (e) {}
    });
  }

  // --- Band Activity / My Activity splitter (LZ3AW item 12) — the vertical
  // twin of the map splitter: drag the divider, the share persists per
  // machine, double-click resets 50/50. flex-grow ratios, so both lists keep
  // their proportion when the window is resized. The FT8/FT4/FT2 decode pane
  // only; the keyboard modes have their own panes.
  var actSplitEl = document.getElementById('jp-activity-splitter');
  var actSections = decodePaneEl ? decodePaneEl.querySelectorAll(':scope > .jp-decode-section') : [];
  var ACT_SPLIT_LS_KEY = 'jtcat-popout-activity-split-pct';
  function applyActivitySplitPct(pct) {
    if (actSections.length !== 2) return;
    var p = Math.max(15, Math.min(85, pct));
    actSections[0].style.flex = String(p) + ' 1 0';
    actSections[1].style.flex = String(100 - p) + ' 1 0';
  }
  if (actSplitEl && actSections.length === 2) {
    var savedActPct = parseFloat(localStorage.getItem(ACT_SPLIT_LS_KEY));
    if (!isNaN(savedActPct)) applyActivitySplitPct(savedActPct);
    var actDragging = false;
    actSplitEl.addEventListener('mousedown', function(e) {
      actDragging = true;
      actSplitEl.classList.add('dragging');
      e.preventDefault();
    });
    document.addEventListener('mousemove', function(e) {
      if (!actDragging) return;
      var r = decodePaneEl.getBoundingClientRect();
      if (r.height <= 0) return;
      applyActivitySplitPct(((e.clientY - r.top) / r.height) * 100);
    });
    document.addEventListener('mouseup', function() {
      if (!actDragging) return;
      actDragging = false;
      actSplitEl.classList.remove('dragging');
      var applied = parseFloat(actSections[0].style.flex) || 50;
      try { localStorage.setItem(ACT_SPLIT_LS_KEY, String(applied)); } catch (e) {}
    });
    actSplitEl.addEventListener('dblclick', function() {
      applyActivitySplitPct(50);
      try { localStorage.setItem(ACT_SPLIT_LS_KEY, '50'); } catch (e) {}
    });
  }

  mapPopoutBtn.addEventListener('click', function() {
    window.api.jtcatMapPopout();
  });

  // Activation window (log + map), offered while an activation is running
  // (NO4D 2026-09-25: "a way to see the activation log while in FT8").
  var activationBtn = document.getElementById('jp-activation-btn');
  if (activationBtn && window.api.openActivationWindow) {
    activationBtn.addEventListener('click', function() { window.api.openActivationWindow(); });
    var showActivationBtn = function(active) { activationBtn.hidden = !active; };
    window.api.getSettings().then(function(s) { showActivationBtn(!!(s && s.activationActive)); }).catch(function() {});
    window.api.onActivationState(showActivationBtn);
  }

  // --- Waterfall ---
  var jpWaterfall = document.getElementById('jp-waterfall');
  var jpWfCtx = jpWaterfall.getContext('2d');

  function resizeWaterfall() {
    var rect = jpWaterfall.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    var newW = Math.round(rect.width * dpr);
    var newH = Math.round(rect.height * dpr);
    if (newW > 0 && newH > 0 && (jpWaterfall.width !== newW || jpWaterfall.height !== newH)) {
      // Save existing content before resize (setting width/height clears canvas)
      var oldData = null;
      try { oldData = jpWfCtx.getImageData(0, 0, jpWaterfall.width, jpWaterfall.height); } catch(e) {}
      jpWaterfall.width = newW;
      jpWaterfall.height = newH;
      if (oldData) {
        jpWfCtx.putImageData(oldData, 0, 0);
      }
    }
  }
  resizeWaterfall();
  window.addEventListener('resize', resizeWaterfall);

  // --- RX-silent watchdog (Flex only) ---
  // A dead DAX stream — the slice isn't routed to POTACAT's DAX RX channel, the
  // exact "DAX channel CONFLICT / no longer fighting for it" state main.js
  // warns about — reads as an all-zero passband here. On a Flex that's a
  // routing fault worth surfacing, and it's distinguishable from a quiet band:
  // a LIVE DAX carries band noise, so its passband is never zero. We warn only
  // after the passband stays flatline for WF_SILENCE_MS, and clear the instant
  // signal returns. Skipped while transmitting (RX is muted) or when RX gain is
  // zeroed (that silence is the operator's choice, not a fault).
  var jpWfSilentEl = document.getElementById('jp-wf-silent');
  // Click-to-retry when the stall watchdog armed the overlay (pointerEvents
  // is only enabled in that state, so normal RX-silent overlays stay inert).
  if (jpWfSilentEl) {
    jpWfSilentEl.addEventListener('click', function () {
      if (jpWfSilentEl.style.pointerEvents !== 'auto') return;
      jpWfSilentEl.classList.remove('show');
      jpWfSilentEl.style.pointerEvents = '';
      jpWfSilentEl.style.cursor = '';
      if (window.api.jtcatLog) window.api.jtcatLog('[JTCAT popout] Audio start retry (operator click)');
      if (_lastAudioArgs) startPopoutAudio(_lastAudioArgs.deviceId, _lastAudioArgs.audioSource);
    });
  }
  // Waterfall line pacing (see the "Waterfall speed" block above). Frames
  // between drawn lines are summed here and averaged into the line, so
  // slowing the scroll loses no signal — it integrates it, the way WSJT-X's
  // N-average does.
  var wfAccum = null;          // Float32Array sum of frames since the last line
  var wfAccumCount = 0;
  var wfLastLineTs = 0;
  function wfResetAccum() {
    if (wfAccum) wfAccum.fill(0);
    wfAccumCount = 0;
    wfLastLineTs = 0;          // draw the next frame immediately after a change
  }
  var WF_SILENCE_MS = 8000;    // flatline this long before the overlay shows
  var WF_SILENCE_FLOOR = 2;    // max byte magnitude still treated as silence
  var wfLastSignalTs = 0;      // last frame with passband energy above floor
  var wfSilentShown = false;   // overlay currently visible
  var wfSilentCause = '';      // 'gain' | 'silent' — which text the overlay carries
  function setWfSilentOverlay(on) {
    if (jpWfSilentEl) jpWfSilentEl.classList.toggle('show', !!on);
  }

  // Everything the loop does besides drawing: the RX-gain-at-0 notice, the
  // Flex silent-DAX watchdog and the JTTY Clear-spot levels. The loop runs
  // it every frame; with the waterfall off (#391) wfOffTick runs it twice a second.
  function wfWatchFrame(freqData, passbandBins) {
    // RX gain at 0 — the analyser (and, on device-audio paths, the capture
    // worklet feeding the decoder) sits DOWNSTREAM of popoutRxGainNode, so
    // a zeroed slider makes the waterfall deterministically black no matter
    // what the radio sends. This exact case used to be EXCUSED by the
    // watchdog below ("user muted on purpose") and cost a full night of
    // DAX-routing archaeology while the fault was the slider (K3SBP
    // 2026-07-18). Name the slider instead of staying quiet. Any source,
    // any TX state — the message is statically true.
    if (popoutRxGainLevel <= 0.001) {
      if (!wfSilentShown || wfSilentCause !== 'gain') {
        if (jpWfSilentEl) jpWfSilentEl.innerHTML = '<strong>Waterfall muted — RX gain is at 0</strong><span>drag the RX slider up to bring it back</span>';
        wfSilentCause = 'gain';
        setWfSilentOverlay(true); wfSilentShown = true;
      }
      wfLastSignalTs = Date.now(); // fresh window once the slider comes back up
    } else if (popoutIsFlex && !transmitting) {
      // RX-silent watchdog (Flex only) — see notes above popoutWaterfallLoop.
      var wfMax = 0;
      for (var pb = 0; pb < passbandBins; pb++) { if (freqData[pb] > wfMax) wfMax = freqData[pb]; }
      var wfNow = Date.now();
      if (wfMax > WF_SILENCE_FLOOR) {
        wfLastSignalTs = wfNow;
        if (wfSilentShown) { setWfSilentOverlay(false); wfSilentShown = false; }
      } else if ((!wfSilentShown || wfSilentCause !== 'silent') && (wfNow - wfLastSignalTs) > WF_SILENCE_MS) {
        // Restore the default DAX text — the overlay may carry gain/stall
        // wording from an earlier cause.
        if (jpWfSilentEl) jpWfSilentEl.innerHTML = '<strong>RX audio silent — check DAX routing</strong><span>slice may not be on POTACAT\'s DAX RX channel</span>';
        wfSilentCause = 'silent';
        setWfSilentOverlay(true); wfSilentShown = true;
      }
    } else {
      // Not applicable (non-Flex or transmitting): no verdict. Clear any
      // warning and reset the clock so a fresh window is measured when we
      // requalify (e.g. the moment TX ends).
      wfLastSignalTs = Date.now();
      if (wfSilentShown) { setWfSilentOverlay(false); wfSilentShown = false; }
    }

    // JTTY "Clear spot" listens to the raw levels too (never our own TX).
    if (modeSelect.value === 'JTTY' && !transmitting) jttyFeedLevels(freqData, passbandBins);
  }
  function wfOffTick() {
    if (wfShown || !popoutAnalyser) return;
    try {
      var freqData = new Uint8Array(popoutAnalyser.frequencyBinCount);
      popoutAnalyser.getByteFrequencyData(freqData);
      var nyquist = (popoutAudioCtx ? popoutAudioCtx.sampleRate : 12000) / 2;
      wfWatchFrame(freqData, Math.floor(3000 / nyquist * freqData.length));
    } catch (err) {
      console.error('[JTCAT popout] Waterfall-off watchdog error:', err.message || err);
    }
  }
  setInterval(wfOffTick, 500);

  // Waterfall rendering loop — driven by local AnalyserNode (no IPC)
  function popoutWaterfallLoop() {
    // "Show the audio waterfall" off (#391): no drawing and no next frame.
    // wfSetShown starts the loop again when it is turned back on.
    if (!wfShown) { popoutWaterfallAnim = null; return; }
    if (!popoutAnalyser) {
      // A transiently-null analyser (mid device-change stop/start) used to
      // RETURN here, skipping the re-arm at the bottom — the loop died
      // permanently and the waterfall froze while decodes kept working
      // (LZ3AW item 3). Stay armed and paint again when audio returns.
      popoutWaterfallAnim = requestAnimationFrame(popoutWaterfallLoop);
      return;
    }
    try {
      var freqData = new Uint8Array(popoutAnalyser.frequencyBinCount);
      popoutAnalyser.getByteFrequencyData(freqData);

      // AnalyserNode covers 0 to sampleRate/2. FT8 passband is 0–3000 Hz.
      var nyquist = (popoutAudioCtx ? popoutAudioCtx.sampleRate : 12000) / 2;
      var passbandBins = Math.floor(3000 / nyquist * freqData.length);

      // The warnings and JTTY levels, from the raw bins (before the floor).
      wfWatchFrame(freqData, passbandBins);

      // Display floor, after the watchdog has seen the raw levels.
      if (wfFloor > 0 && window.ScopeAxis) freqData = window.ScopeAxis.applyFloor(freqData, wfFloor);

      var w = jpWaterfall.width;
      var h = jpWaterfall.height;

      // Integrate this frame. At the default 60 lines/sec a line is drawn
      // every frame and the average is over a single frame, so the display is
      // bit-for-bit what it always was.
      if (!wfAccum || wfAccum.length !== freqData.length) {
        wfAccum = new Float32Array(freqData.length);
        wfAccumCount = 0;
      }
      for (var ai = 0; ai < freqData.length; ai++) wfAccum[ai] += freqData[ai];
      wfAccumCount++;

      var wfNowMs = Date.now();
      // >=60 means "every animation frame" — don't let timer jitter drop lines.
      var dueForLine = remoteShackMode ? remoteWfNewFrame
        : (wfLinesPerSec >= 60 || (wfNowMs - wfLastLineTs) >= (1000 / wfLinesPerSec));
      if (remoteShackMode) remoteWfNewFrame = false;
      if (dueForLine) {
        wfLastLineTs = wfNowMs;

        // Scroll existing image down by 1 pixel
        var imgData = jpWfCtx.getImageData(0, 0, w, h - 1);
        jpWfCtx.putImageData(imgData, 0, 1);

        // Draw new line at top row, from the integrated frames
        var lineData = jpWfCtx.createImageData(w, 1);
        var invCount = wfAccumCount > 0 ? 1 / wfAccumCount : 1;
        // #165: the loudest bin under each pixel, never just the first.
        var wfPx = window.JtcatWfBins.perPixel(wfAccum, passbandBins, w);
        for (var x = 0; x < w; x++) {
          var val = wfPx[x] * invCount;
          var norm = val / 255;
          var r, g, b;
          if (wfPalLut) { var li = (val <= 0 ? 0 : val >= 255 ? 255 : val | 0) * 3; r = wfPalLut[li]; g = wfPalLut[li + 1]; b = wfPalLut[li + 2]; }
          else if (norm < 0.2) { r = 0; g = 0; b = Math.floor(norm * 5 * 140); }
          else if (norm < 0.4) { var t = (norm - 0.2) * 5; r = 0; g = Math.floor(t * 255); b = 140 + Math.floor(t * 115); }
          else if (norm < 0.6) { var t = (norm - 0.4) * 5; r = Math.floor(t * 255); g = 255; b = Math.floor((1 - t) * 255); }
          else if (norm < 0.8) { var t = (norm - 0.6) * 5; r = 255; g = Math.floor((1 - t) * 255); b = 0; }
          else { var t = (norm - 0.8) * 5; r = 255; g = Math.floor(t * 255); b = Math.floor(t * 255); }
          var i = x * 4;
          lineData.data[i] = r; lineData.data[i + 1] = g; lineData.data[i + 2] = b; lineData.data[i + 3] = 255;
        }
        jpWfCtx.putImageData(lineData, 0, 0);
        wfAccum.fill(0);
        wfAccumCount = 0;
      }

      // Frequency marker. RX and TX are normally the same frequency, and then
      // there is ONE bar: green while receiving, red while transmitting. Two
      // bars only when they really differ — a Shift+click split, or Hold TX
      // Freq while answering a station elsewhere — green = where we listen,
      // red = where we transmit (K3SBP 2026-09-24: a CQ after a QSO left the
      // green bar parked on the last partner's frequency beside the red one).
      var rxX = Math.round(jpRxFreqHz / 3000 * w);
      var txX = Math.round(jpTxFreqHz / 3000 * w);
      var pulse = (Math.sin(Date.now() / 200) + 1) / 2; // 0-1 oscillation
      var glow = 2 + pulse * 4;
      var split = Math.abs(rxX - txX) > 3;
      if (split) {
        // RX line (green) — pulses when receiving
        if (!transmitting) { jpWfCtx.shadowColor = '#4ecca3'; jpWfCtx.shadowBlur = glow; }
        jpWfCtx.fillStyle = '#000';
        jpWfCtx.fillRect(rxX - 3, 0, 7, h);
        jpWfCtx.fillStyle = '#4ecca3';
        jpWfCtx.fillRect(rxX - 2, 0, 5, h);
        jpWfCtx.shadowBlur = 0;
        // TX line (red) — pulses when transmitting
        if (transmitting) { jpWfCtx.shadowColor = '#ff2222'; jpWfCtx.shadowBlur = glow; }
        jpWfCtx.fillStyle = '#000';
        jpWfCtx.fillRect(txX - 2, 0, 5, h);
        jpWfCtx.fillStyle = '#ff2222';
        jpWfCtx.fillRect(txX - 1, 0, 3, h);
        jpWfCtx.shadowBlur = 0;
      } else {
        var markColor = transmitting ? '#ff2222' : '#4ecca3';
        jpWfCtx.shadowColor = markColor;
        jpWfCtx.shadowBlur = glow;
        jpWfCtx.fillStyle = '#000';
        jpWfCtx.fillRect(txX - 3, 0, 7, h);
        jpWfCtx.fillStyle = markColor;
        jpWfCtx.fillRect(txX - 2, 0, 5, h);
        jpWfCtx.shadowBlur = 0;
      }
      // JTTY is 127 Hz wide — four tones at 31.25 Hz steps ABOVE the marked
      // lowest tone (the frequency WSJT-X and rjtty report) — so show the
      // signal's footprint, not just its lower edge.
      if (modeSelect.value === 'JTTY') {
        jpWfCtx.fillStyle = transmitting ? 'rgba(255, 34, 34, 0.22)' : 'rgba(78, 204, 163, 0.18)';
        jpWfCtx.fillRect(txX + 1, 0, Math.max(2, Math.round(127 / 3000 * w)), h);
      }

      // Auto-detect quietest TX frequency (~every 0.5s)
      popoutQuietFreqFrame++;
      if (!remoteShackMode && popoutQuietFreqFrame % 30 === 0) {
        // lib/jtcat-quiet-freq.js; main runs the same rule while this loop is paused.
        window.api.jtcatQuietFreq(window.JtcatQuietFreq.pickQuietFreq(freqData, nyquist / freqData.length));
      }

      // Send spectrum to main process for remote/ECHOCAT (~10fps)
      popoutSpectrumFrame++;
      if (!remoteShackMode && popoutSpectrumFrame % 6 === 0) {
        // #165: the loudest bin under each pixel, as main's own spectrum does.
        var specBins = window.JtcatWfBins.perPixel(freqData, passbandBins, w, new Array(w));
        window.api.jtcatSpectrum(specBins);
      }
    } catch (err) {
      console.error('[JTCAT popout] Waterfall error:', err.message || err);
    }
    popoutWaterfallAnim = requestAnimationFrame(popoutWaterfallLoop);
  }

  // #165: each mode's waterfall resolution (lib/jtcat-wf-bins.js). A mode
  // change resizes the live analysers; the remote shack's stand-in analyser
  // (no audio context) is left alone.
  function applyWfFftSize() {
    function fit(an) {
      if (!an || !an.context || typeof an.fftSize !== 'number') return;
      var want = window.JtcatWfBins.fftSizeFor(modeSelect.value, an.context.sampleRate);
      if (an.fftSize !== want) { try { an.fftSize = want; } catch (e) {} }
    }
    fit(popoutAnalyser);
    multiAudioStreams.forEach(function(entry) { fit(entry && entry.analyser); });
    multiWfPanes.forEach(function(p) { fit(p && p.analyser); });
  }
  modeSelect.addEventListener('change', applyWfFftSize);

  // TX marker is now drawn on the canvas by popoutWaterfallLoop — hide CSS overlay
  var txMarkerEl = document.getElementById('jp-wf-tx-marker');
  if (txMarkerEl) txMarkerEl.style.display = 'none';

  // Click the TX message to type a custom message (WSJT-X free-text / Tx-field
  // editing). Enter validates against the REAL codec in main — anything
  // accepted is guaranteed to encode (no silent no-TX at the cycle boundary);
  // rejects show a red border + reason tooltip. Esc or blur cancels. Setting
  // the message does NOT arm TX (mirrors WSJT-X: Enable TX stays a separate,
  // deliberate action). The next state-machine advance overwrites it, same as
  // WSJT-X regenerating standard messages.
  txMsgEl.style.cursor = 'pointer';
  txMsgEl.title = 'Click to type a custom TX message — standard exchange or free text ≤13 chars (A-Z 0-9 +-./?)';
  // The highlighted TX step stands in for the hidden duplicate: same editor.
  qsoSteps.addEventListener('click', function(e) {
    if (!e.target.closest || !e.target.closest('.step-current.step-tx')) return;
    txMsgEl.click();
  });
  txMsgEl.addEventListener('click', function() {
    if (txMsgEditing) return;
    txMsgEditing = true;
    syncTxMsgDup();
    var prev = txMsgEl.textContent;
    var input = document.createElement('input');
    input.type = 'text'; input.maxLength = 40; input.spellcheck = false;
    input.value = (prev === '—' || prev === '--' || prev === 'Error') ? '' : prev;
    input.style.cssText = 'width:210px;font-size:12px;font-weight:bold;background:var(--bg-primary);color:var(--text-primary);border:1px solid var(--border-primary);border-radius:3px;padding:1px 4px;font-family:monospace;text-transform:uppercase;';
    txMsgEl.textContent = '';
    txMsgEl.appendChild(input);
    input.focus(); input.select();
    var done = false;
    function cancel() {
      if (done) return;
      done = true; txMsgEditing = false;
      txMsgEl.textContent = prev;
      syncTxMsgDup();
    }
    input.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var v = (input.value || '').toUpperCase().trim().replace(/\s+/g, ' ');
      if (!v) { cancel(); return; }
      window.api.jtcatValidateTxMsg(v).then(function(res) {
        if (done) return;
        if (res && res.ok) {
          done = true; txMsgEditing = false;
          window.api.jtcatSetTxMsg(res.text);
          txMsgEl.textContent = res.text;
          syncTxMsgDup();
        } else {
          input.style.borderColor = 'var(--accent-red, #e94560)';
          input.title = (res && res.reason) || 'Not encodable as an FT8 message';
        }
      });
    });
    input.addEventListener('blur', function() { setTimeout(cancel, 100); });
  });

  // Click TX freq label to manually enter frequency
  txFreqLabel.addEventListener('click', function() {
    if (isMskMode()) { mskFixedFreqNotice(); return; }
    var input = document.createElement('input');
    input.type = 'number'; input.min = '100'; input.max = '3000'; input.step = '10';
    input.value = Math.round(jpTxFreqHz);
    input.style.cssText = 'width:60px;font-size:12px;font-weight:bold;color:#ff4444;background:var(--bg-primary);border:1px solid #ff4444;border-radius:3px;padding:1px 4px;font-family:monospace;';
    txFreqLabel.textContent = 'TX: ';
    txFreqLabel.appendChild(input);
    input.focus(); input.select();
    function apply() {
      var hz = Math.round(parseInt(input.value, 10) / 10) * 10;
      if (hz >= 100 && hz <= 3000) {
        jpTxFreqHz = hz;
        window.api.jtcatSetTxFreq(hz, true); // operator move — honored under Hold TX Freq, re-pins
        window.api.jtcatSetRxFreq(hz);
      }
      txFreqLabel.textContent = txFreqText(jpTxFreqHz);
    }
    input.addEventListener('blur', apply);
    input.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } if (e.key === 'Escape') { txFreqLabel.textContent = txFreqText(jpTxFreqHz); } });
  });

  jpWaterfall.addEventListener('click', function(e) {
    // MSK144 (#685) listens and sends at 1500 Hz, always: a click moves nothing.
    if (isMskMode()) { mskFixedFreqNotice(); return; }
    var rect = jpWaterfall.getBoundingClientRect();
    var x = e.clientX - rect.left;
    var hz = Math.round(x / rect.width * 3000 / 10) * 10;
    if (e.shiftKey && !isKeyboardMode()) {
      // Shift+click: set TX only (split TX/RX). PSK31 and JTTY are transceive
      // — the audio frequency IS both directions, so split makes no sense.
      jpTxFreqHz = hz;
      txFreqLabel.textContent = txFreqText(hz);
      window.api.jtcatSetTxFreq(hz, true); // operator move — honored under Hold TX Freq, re-pins
    } else {
      // Normal click: set both RX and TX
      jpTxFreqHz = hz;
      jpRxFreqHz = hz;
      txFreqLabel.textContent = txFreqText(hz);
      window.api.jtcatSetTxFreq(hz, true); // operator move — honored under Hold TX Freq, re-pins
      window.api.jtcatSetRxFreq(hz);
    }
  });

  // #857 Layout: Full or Compact. lib/jtcat-layout.js picks Compact by
  // itself on a short screen (a 1366x768 laptop): by the work area of the
  // display the window is on, in CSS px (over the zoom), never by the window's
  // own height, so a resize alone never switches it. An explicit Full or
  // Compact in Options always wins. Only the operator's
  // choice is saved (the select); the automatic pick never is, so it never
  // becomes a choice. This only toggles body.jp-compact: the window is never
  // moved or resized, and the zoom keys below stay the operator's own.
  var layoutSelect = document.getElementById('jp-layout');
  var layoutChoice = 'auto'; // the operator's choice: auto | full | compact
  var layoutNow = 'full';    // what the window shows
  var layoutReady = false;   // settings loaded (no pick before the saved choice is known)
  var layoutWorkArea = 0;    // the work-area height main.js last sent (0: none yet)
  // The work area of the display the window is on (device-independent px).
  // main.js sends it when the window moves or a display changes; until then
  // the page's own screen.availHeight, which is the same number.
  function layoutScreenHeight() {
    return layoutWorkArea > 0 ? layoutWorkArea : (window.screen && window.screen.availHeight) || 0;
  }
  function layoutZoom() {
    try { return window.api.getZoom(); } catch (e) { return 1; }
  }
  function applyJpLayout() {
    if (layoutSelect) layoutSelect.value = layoutChoice;
    var next = JtcatLayout.pick({ choice: layoutChoice, screenHeight: layoutScreenHeight(), zoom: layoutZoom(), current: layoutNow });
    if (next === layoutNow) return;
    layoutNow = next;
    document.body.classList.toggle('jp-compact', next === 'compact');
    resizeWaterfall(); // the canvas follows its new CSS height
    if (bandActivity && !stationsView) bandActivity.scrollTop = bandActivity.scrollHeight;
    if (next === 'compact' && layoutChoice === 'auto') tellCompactOnce();
  }
  function setJpLayoutChoice(v, persist) {
    layoutChoice = JtcatLayout.normalizeChoice(v);
    layoutReady = true;
    applyJpLayout();
    if (persist) window.api.saveSettings({ jtcatLayout: layoutChoice });
  }
  // Said once per computer, the first time Automatic goes compact.
  function tellCompactOnce() {
    try {
      if (localStorage.getItem('jtcat-compact-told')) return;
      localStorage.setItem('jtcat-compact-told', '1');
    } catch (e) { return; }
    if (qsoToastTimer) clearTimeout(qsoToastTimer);
    qsoToast.innerHTML = esc('Compact layout: this screen is short, so Band Activity gets more lines.') +
      '<div class="jp-toast-sub">' + esc('Options > Layout changes it. Ctrl and minus zooms out.') + '</div>';
    qsoToast.classList.add('visible');
    qsoToast.classList.add('info');
    qsoToast.dataset.errorToast = '1'; // a click only dismisses it
    qsoToastTimer = setTimeout(function() {
      qsoToast.classList.remove('visible');
      qsoToast.classList.remove('info');
      delete qsoToast.dataset.errorToast;
    }, 8000);
  }
  if (layoutSelect) layoutSelect.addEventListener('change', function() { setJpLayoutChoice(layoutSelect.value, true); });

  // --- Options > Sounds: the two JTCAT chimes -------------------------------
  // The sound lists are lib/chime-sounds.js (each chime has its own, so the two
  // can never be the same sound). main decides when (lib/jtcat-chimes.js) and
  // the MAIN window plays, on the computer's default output: this window makes
  // no sound, and Test takes the same road as the real thing.
  var chimeCallSelect = document.getElementById('jp-chime-call');
  var chimeStopSelect = document.getElementById('jp-chime-stop');
  function fillJpChimeSelect(sel, sounds) {
    if (!sel) return;
    sounds.forEach(function(s) {
      var o = document.createElement('option');
      o.value = s.id;
      o.textContent = s.label;
      sel.appendChild(o);
    });
  }
  fillJpChimeSelect(chimeCallSelect, ChimeSounds.CALL_SOUNDS);
  fillJpChimeSelect(chimeStopSelect, ChimeSounds.STOP_SOUNDS);
  function setJpChimeChoice(sel, v) {
    if (!sel) return;
    sel.value = v || 'off';
    if (sel.selectedIndex < 0) sel.value = 'off'; // a value this build does not know reads as Off
  }
  function setJpChimeChoices(call, stop) {
    setJpChimeChoice(chimeCallSelect, call);
    setJpChimeChoice(chimeStopSelect, stop);
  }
  if (chimeCallSelect) chimeCallSelect.addEventListener('change', function() { window.api.saveSettings({ jtcatChimeCall: chimeCallSelect.value }); });
  if (chimeStopSelect) chimeStopSelect.addEventListener('change', function() { window.api.saveSettings({ jtcatChimeStop: chimeStopSelect.value }); });
  [['jp-chime-call-test', chimeCallSelect], ['jp-chime-stop-test', chimeStopSelect]].forEach(function(pair) {
    var btn = document.getElementById(pair[0]);
    if (btn && pair[1]) btn.addEventListener('click', function(e) {
      e.preventDefault(); // the row is a label: a click must not also open the select
      window.api.jtcatChimeTest(pair[1].value);
    });
  });
  // Moved to another display, or a display's work area changed.
  window.api.onJtcatWorkArea(function(h) {
    var n = Number(h);
    if (!(n > 0) || n === layoutWorkArea) return;
    layoutWorkArea = n;
    if (layoutReady) applyJpLayout();
  });
  // Re-pick after a zoom key (a zoom change fires no resize, measured in
  // Electron 39) and on resize, which only matters when the window lands on a
  // display with another scale. A plain resize changes neither the screen nor
  // the zoom, so it never switches the layout. applyJpLayout is cheap and
  // returns at once when nothing changes, so no frame throttling is needed.
  function scheduleJpLayout() {
    if (layoutReady) applyJpLayout();
  }
  window.addEventListener('resize', scheduleJpLayout);
  // end #857

  // --- Zoom (Ctrl+/Ctrl-) ---
  // Remembered across restarts (#684) in localStorage, like the Logbook, log
  // and JS8 windows. lib/jtcat-zoom.js has the range and what a smaller window
  // gets of a zoom chosen in a larger one.
  function setJpZoom(z) {
    var now = window.api.getZoom() || 1;
    var w = window.innerWidth * now, h = window.innerHeight * now; // the window at 100 %
    z = JtcatZoom.clamp(z);
    window.api.setZoom(z);
    try { localStorage.setItem(JtcatZoom.KEY, JtcatZoom.toSaved(z, w, h)); } catch (e) { /* not remembered */ }
    scheduleJpLayout(); // #857: the work area in CSS px changed with the zoom
  }
  (function restoreJpZoom() {
    var saved = null;
    try { saved = localStorage.getItem(JtcatZoom.KEY); } catch (e) { /* nothing saved */ }
    if (!saved) return;
    var now = window.api.getZoom() || 1;
    window.api.setZoom(JtcatZoom.fromSaved(saved, window.innerWidth * now, window.innerHeight * now));
    scheduleJpLayout();
  })();
  document.addEventListener('keydown', function(e) {
    if (!e.ctrlKey) return;
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      setJpZoom(window.api.getZoom() + JtcatZoom.STEP);
    } else if (e.key === '-') {
      e.preventDefault();
      setJpZoom(window.api.getZoom() - JtcatZoom.STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      setJpZoom(1);
    }
  });

  // --- VFO Lock: tune-blocked toast ---
  window.api.onTuneBlocked((msg) => {
    let t = document.getElementById('tune-blocked-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'tune-blocked-toast';
      t.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:var(--accent-red, #e94560);color:#fff;padding:12px 24px;border-radius:8px;font-size:15px;font-weight:bold;z-index:9999;pointer-events:none;box-shadow:0 4px 20px rgba(233,69,96,0.5);opacity:0;transition:opacity 0.2s';
      document.body.appendChild(t);
    }
    t.textContent = msg || 'VFO Locked — Unlock VFO to change frequency';
    t.style.opacity = '1';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.opacity = '0'; }, 2000);
  });

  // ================== MSK144 (#685, meteor scatter) ==================
  // Pings appear the moment they decode (jtcat-msk144-ping) and the period's
  // batch (jtcat-decode, mode MSK144) fills them in; lib/msk144-pings.js keeps
  // one list per period so a ping is never shown twice. Rows come from
  // lib/decode-row.js like every decode (T, dB, DF, message, marks). Dials
  // are lib/msk144-dials.js for the region main says is in force.
  var MSK_FRESH_MS = 2500; // how long a new ping row glows
  var mskStripEl = document.getElementById('jp-msk');
  var mskStatusEl = document.getElementById('jp-msk-status');
  var mskCountEl = document.getElementById('jp-msk-count');
  var mskRegionSel = document.getElementById('jp-msk-region');
  var mskTrAutoBtn = document.getElementById('jp-msk-tr-auto');
  var mskShBtn = document.getElementById('jp-msk-sh');
  var mskTx73Btn = document.getElementById('jp-msk-tx73');
  var mskDecBtn = document.getElementById('jp-msk-decoder-btn');
  var mskDecEl = document.getElementById('jp-msk-decoder');
  var mskDecKindEl = document.getElementById('jp-msk-decoder-kind');
  var mskNoteEl = document.getElementById('jp-msk-note');
  var mskNoteOk = document.getElementById('jp-msk-note-ok');
  var MSK_NOTE_KEY = 'jtcat-msk144-note-seen';
  var MSK_REGION_NAME = { R1: 'Region 1', R2: 'Region 2', R3: 'Region 3' };
  var mskHintTimer = null;
  var mskCountPeriod = -1;

  function mskRegion() { return mskSt.region || (window.Msk144Dials ? Msk144Dials.normRegion(mskSt.regionSetting) : '') || 'R2'; }
  // band -> kHz for the dial table the band picker and the tune use.
  function mskBandTable() {
    var out = {};
    if (!window.Msk144Dials) return out;
    var t = Msk144Dials.dialsFor(mskRegion());
    Object.keys(t).forEach(function(b) { out[b] = Math.round(t[b] * 10000) / 10; });
    return out;
  }
  // The first MSK144 band this radio uses (6 m before 2 m before 70 cm), for a switch from a band MSK144 has no dial on.
  function mskFirstBand() {
    var t = mskBandTable(), pick = null, any = null;
    (window.Msk144Dials ? Msk144Dials.BANDS : []).forEach(function(b) {
      if (!t[b]) return;
      var o = document.querySelector('.jp-band-opt[data-band="' + b + '"]');
      if (!o) return;
      if (!any) any = o;
      if (!pick && !o.hidden) pick = o;
    });
    return pick || any;
  }
  function mskActiveBand() {
    var a = document.querySelector('.jp-band-opt.active');
    return a ? a.dataset.band : (mskSt.band || '');
  }

  function applyMskMode(on) {
    document.body.classList.toggle('jp-msk144', !!on);
    if (mskStripEl) mskStripEl.hidden = !on;
    if (jpWaterfallEl()) jpWaterfallEl().title = on ? 'MSK144 listens and sends at 1500 Hz; the waterfall shows the band, a click does not move the frequency' : '';
    if (on) {
      jpTxFreqHz = jpRxFreqHz = 1500;
      if (txFreqLabel) {
        txFreqLabel.textContent = txFreqText(1500);
        txFreqLabel.title = 'MSK144 always sends at 1500 Hz';
      }
      if (cycleEl) mskRenderCycle();
      mskRenderControls();
      mskRenderStatus();
      mskMaybeShowNote();
    } else {
      if (txFreqLabel) txFreqLabel.title = 'Click to set TX frequency';
      if (cycleEl && / s$/.test(cycleEl.textContent)) { cycleEl.textContent = '--'; cycleEl.title = ''; } // the next cycle fills it in
      if (mskDecEl) { mskDecEl.hidden = true; if (mskDecBtn) mskDecBtn.setAttribute('aria-expanded', 'false'); }
    }
  }
  function jpWaterfallEl() { return document.getElementById('jp-waterfall'); }

  // One short note, once per session: what MSK144 asks of the station.
  function mskMaybeShowNote() {
    if (!mskNoteEl) return;
    var seen = false;
    try { seen = sessionStorage.getItem(MSK_NOTE_KEY) === '1'; sessionStorage.setItem(MSK_NOTE_KEY, '1'); } catch (e) {}
    if (!seen) mskNoteEl.hidden = false;
  }
  if (mskNoteOk) mskNoteOk.addEventListener('click', function() { mskNoteEl.hidden = true; });

  function mskSetPressed(btn, on) {
    if (!btn) return;
    btn.classList.toggle('on', !!on);
    btn.setAttribute('aria-pressed', String(!!on));
  }
  function mskSetSeg(groupId, attr, value) {
    var g = document.getElementById(groupId);
    if (!g) return;
    g.querySelectorAll('button[' + attr + ']').forEach(function(b) {
      var on = String(b.getAttribute(attr)) === String(value);
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
  }
  function mskRenderControls() {
    var trAuto = mskSt.trSetting !== 15 && mskSt.trSetting !== 30 && mskSt.trSetting !== '15' && mskSt.trSetting !== '30';
    mskSetSeg('jp-msk-tr', 'data-tr', mskSt.trSec);
    mskSetPressed(mskTrAutoBtn, trAuto);
    if (mskTrAutoBtn) mskTrAutoBtn.title = trAuto
      ? 'Auto is on: ' + mskSt.trSec + ' s, the usual period on ' + (Msk144Pings.bandLabel(mskActiveBand()) || 'this band') + ' (15 s on 6 m and 4 m, 30 s on 2 m and up). Pick 15 s or 30 s to set your own.'
      : 'Go back to the usual period for the band: 15 s on 6 m and 4 m, 30 s on 2 m and up';
    if (mskRegionSel) {
      var eff = mskRegion();
      mskRegionSel.options[0].textContent = 'Auto (' + (MSK_REGION_NAME[eff] || eff) + ')';
      mskRegionSel.value = (mskSt.regionSetting === 'R1' || mskSt.regionSetting === 'R2' || mskSt.regionSetting === 'R3') ? mskSt.regionSetting : 'auto';
    }
    if (mskShBtn) { mskShBtn.hidden = !mskSt.shOffered; mskSetPressed(mskShBtn, mskSt.sh); }
    mskSetPressed(mskTx73Btn, mskSt.txUntil73);
    mskSetSeg('jp-msk-depth', 'data-depth', mskSt.depth);
    mskSetSeg('jp-msk-ntol', 'data-ntol', mskSt.ntol);
    if (mskDecKindEl) {
      mskDecKindEl.textContent = mskSt.decoder === 'native' ? 'Native decoder'
        : mskSt.decoder === 'wasm' ? 'Built-in decoder (slower; Deep steps down to Normal if it falls behind)' : '';
    }
  }
  function mskSend(opts) {
    Object.keys(opts).forEach(function(k) {
      if (k === 'trSec') mskSt.trSetting = opts.trSec;
      else if (k === 'region') mskSt.regionSetting = opts.region;
      else mskSt[k] = opts[k];
    });
    if (opts.trSec !== undefined && window.Msk144Dials) { mskSt.trSec = Msk144Dials.trSecFor(opts.trSec, mskActiveBand()); mskRenderCycle(); }
    mskRenderControls();
    mskRenderStatus();
    if (window.api.jtcatMsk144Options) window.api.jtcatMsk144Options(opts);
  }
  (function wireMskControls() {
    var tr = document.getElementById('jp-msk-tr');
    if (tr) tr.addEventListener('click', function(e) {
      var b = e.target.closest('button[data-tr]');
      if (b) mskSend({ trSec: Number(b.getAttribute('data-tr')) });
    });
    if (mskTrAutoBtn) mskTrAutoBtn.addEventListener('click', function() { mskSend({ trSec: 'auto' }); });
    if (mskRegionSel) mskRegionSel.addEventListener('change', function() { mskSend({ region: mskRegionSel.value }); });
    if (mskShBtn) mskShBtn.addEventListener('click', function() { mskSend({ sh: !mskSt.sh }); });
    if (mskTx73Btn) mskTx73Btn.addEventListener('click', function() { mskSend({ txUntil73: !mskSt.txUntil73 }); });
    var depth = document.getElementById('jp-msk-depth');
    if (depth) depth.addEventListener('click', function(e) {
      var b = e.target.closest('button[data-depth]');
      if (b) mskSend({ depth: Number(b.getAttribute('data-depth')) });
    });
    var ntol = document.getElementById('jp-msk-ntol');
    if (ntol) ntol.addEventListener('click', function(e) {
      var b = e.target.closest('button[data-ntol]');
      if (b) mskSend({ ntol: Number(b.getAttribute('data-ntol')) });
    });
    if (mskDecBtn) mskDecBtn.addEventListener('click', function() {
      var open = mskDecEl.hidden;
      mskDecEl.hidden = !open;
      mskDecBtn.setAttribute('aria-expanded', String(open));
    });
  })();

  // Main's state: effective period and region, Sh offered, decoder in use.
  // A region change moves the dials; the radio follows to the new one.
  function mskOnState(st) {
    if (!st) return;
    var before = JSON.stringify(mskBandTable());
    Object.keys(st).forEach(function(k) { if (st[k] !== undefined) mskSt[k] = st[k]; });
    if (isMskMode()) {
      var after = JSON.stringify(mskBandTable());
      if (after !== before) {
        updateBandFreqs();
        var act = document.querySelector('.jp-band-opt.active');
        if (act && !(parseFloat(act.dataset.freq) > 0)) act = mskFirstBand();
        if (act && !engineStopped) selectBand(act, true);
        syncBandMode();
      }
      mskRenderControls();
      mskRenderStatus();
      mskRenderCycle();
      if (pkIsOpen()) pkRender();
    }
  }
  if (window.api.onJtcatMsk144State) window.api.onJtcatMsk144State(mskOnState);

  function mskRenderStatus() {
    if (!mskStatusEl || mskHintTimer) return;
    mskStatusEl.textContent = Msk144Pings.statusText({ band: mskActiveBand(), trSec: mskSt.trSec, transmitting: transmitting, stopped: engineStopped });
    mskStatusEl.classList.toggle('tx', !!transmitting);
    mskStatusEl.classList.remove('hint');
  }
  function mskRenderCount(periodStart) {
    if (!mskCountEl || !mskPings) return;
    var p = periodStart != null ? periodStart : mskCountPeriod;
    mskCountEl.textContent = transmitting ? '' : Msk144Pings.countText(Msk144Pings.countIn(mskPings, p));
  }
  // Every 200 ms from the countdown: a new period starts the count again.
  function mskTickCount(periodStart) {
    if (periodStart === mskCountPeriod) return;
    mskCountPeriod = periodStart;
    mskRenderCount(periodStart);
    mskRenderStatus();
  }
  function mskFixedFreqNotice() {
    if (!mskStatusEl) return;
    if (mskHintTimer) clearTimeout(mskHintTimer);
    mskStatusEl.textContent = 'MSK144 always listens and sends at 1500 Hz';
    mskStatusEl.classList.add('hint');
    mskHintTimer = setTimeout(function() { mskHintTimer = null; mskRenderStatus(); }, 4000);
  }

  var mskLastSlot = null;
  function mskOnCycle(data) {
    if (data && Number(data.trSec) > 0) mskSt.trSec = Number(data.trSec);
    mskLastSlot = data && data.slot;
    mskRenderCycle();
  }
  // The cycle chip: the half (E / O) and the period, "O 15 s".
  function mskRenderCycle() {
    var slot = mskLastSlot;
    cycleEl.textContent = (slot === 'even' ? 'E ' : slot === 'odd' ? 'O ' : '') + mskSt.trSec + ' s';
    cycleEl.className = 'jtcat-cycle' + (slot === 'even' ? ' jtcat-slot-even' : slot === 'odd' ? ' jtcat-slot-odd' : '');
    cycleEl.title = 'MSK144 period: ' + mskSt.trSec + ' s' + (slot ? ', ' + (slot === 'even' ? 'first' : 'second') + ' half' : '');
    mskRenderStatus();
  }

  function mskOnPing(msg) {
    if (!isMskMode() || !mskPings || !msg || !msg.ping) return;
    if (Number(msg.trSec) > 0) mskSt.trSec = Number(msg.trSec);
    var r = Msk144Pings.addPing(mskPings, msg);
    if (r.period) mskShowPeriod(r.period, r.added);
  }
  function mskOnBatch(data) {
    if (!isMskMode() || !mskPings) return;
    var r = Msk144Pings.applyBatch(mskPings, data);
    if (r.period) mskShowPeriod(r.period, r.added);
  }
  if (window.api.onJtcatMsk144Ping) window.api.onJtcatMsk144Ping(mskOnPing);

  // Draw (or redraw in place) one period's rows; `added` are the pings seen
  // for the first time, which go to My Activity, the map and Stations once.
  function mskShowPeriod(period, added) {
    var key = period.periodStartMs;
    var time = Msk144Pings.utcLabel(key);
    var entry = null, idx = decodeLog.length;
    for (var i = 0; i < decodeLog.length; i++) {
      if (decodeLog[i].periodStartMs === key) { entry = decodeLog[i]; break; }
      if (decodeLog[i].periodStartMs > key && idx === decodeLog.length) idx = i;
    }
    if (!entry) {
      entry = { time: time, results: period.pings, periodStartMs: key };
      decodeLog.splice(idx, 0, entry);
      if (decodeLog.length > 50) decodeLog.shift();
    }
    entry.results = period.pings;
    var wasAtBottom = bandActivity.scrollTop + bandActivity.clientHeight >= bandActivity.scrollHeight - 40;
    var empty = bandActivity.querySelector('.jp-empty');
    if (empty) empty.remove();
    var old = bandActivity.querySelectorAll('[data-period="' + key + '"]');
    if (old.length) {
      var frag = document.createDocumentFragment();
      appendBandCycle(time, entry.results, key, frag);
      old[0].parentNode.insertBefore(frag, old[0]);
      Array.prototype.forEach.call(old, function(n) { n.remove(); });
    } else if (decodeLog[decodeLog.length - 1] === entry) {
      appendBandCycle(time, entry.results, key);
    } else {
      rebuildBandActivity();
    }
    updateHiddenNote();
    (added || []).forEach(function(d) {
      var c = classifyDecode(d);
      if (!decodeVisible(c)) return;
      if (c.isDirected) {
        var mEmpty = myActivity.querySelector('.jp-empty');
        if (mEmpty) mEmpty.remove();
        var myRow = buildBandRow(c);
        myRow.className = 'jp-row jp-directed'; // as the FT8 path: My Activity rows carry no other tint
        myRow.insertAdjacentHTML('afterbegin', '<span class="jp-time">' + time + '</span>');
        myActivity.appendChild(myRow);
        myActivity.scrollTop = myActivity.scrollHeight;
      }
      plotDecode(d);
    });
    if (added && added.length) {
      JtcatStations.addDecodes(jpStations, added, jpStationsContext());
      renderStations();
    }
    clearOld();
    if (wasAtBottom) bandActivity.scrollTop = bandActivity.scrollHeight;
    mskRenderCount();
  }
  // ================== end MSK144 ==================

  // --- Init map ---
  initMap();
})();

// My Activity clear — a VIEW action only. The log, the QSO state machine and
// Band Activity are untouched; the next directed decode repopulates the pane
// (LZ3AW 2026-08-29).
(function initMyActivityClear() {
  var btn = document.getElementById('jp-my-activity-clear');
  var list = document.getElementById('jp-my-activity');
  if (!btn || !list) return;
  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    list.innerHTML = '<div class="jp-empty">No activity yet</div>';
  });
})();
