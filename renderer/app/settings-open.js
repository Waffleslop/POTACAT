// Opening Settings: every control is filled from the saved settings, then the dialog shows on the asked tab.
let _openSettingsTab = null;
async function openSettingsDialog(tab) {
  if (tab) _openSettingsTab = tab;
  const s = await window.api.getSettings();
  setGrid.value = s.grid || '';
  if (window.api.getFlexGps) window.api.getFlexGps().then((g) => { _flexGpsNow = g || null; renderGridGpsOffer(); }).catch(() => {});
  renderGridGpsOffer();
  // The owner already has the ECHOCAT app: no download badges.
  { const dl = document.getElementById('settings-echocat-download'); if (dl) dl.classList.toggle('hidden', s.echocatAppConnected === true); }
  homeCountyLoad(s);
  setDistUnit.value = s.distUnit || 'mi';
  setMaxAge.value = s.maxAgeMin || 5;
  if (setPotaAgeLimit) setPotaAgeLimit.checked = s.potaAgeLimit === true;
  setMaxDist.value = s.maxDist || 0;
  setMaxDistUnit.textContent = (s.distUnit || 'mi') === 'km' ? 'km' : 'miles';
  // DX distances are stored in MILES (main applies them to spot.distance);
  // shown and typed in the operator's unit.
  {
    const km = (s.distUnit || 'mi') === 'km';
    const show = (mi) => (Number(mi) > 0 ? String(Math.round(km ? mi * MI_TO_KM : mi)) : '');
    const hf = document.getElementById('set-dx-dist-hf');
    const vhf = document.getElementById('set-dx-dist-vhf');
    if (hf) hf.value = show(s.dxDistanceHf);
    if (vhf) vhf.value = show(s.dxDistanceVhf);
    document.querySelectorAll('.set-dx-dist-unit').forEach((el) => { el.textContent = km ? 'km' : 'miles'; });
  }
  setSotaMaxAge.value = s.sotaMaxAge || 30;
  setDxcMaxAge.value = s.dxcMaxAge || 15;
  setRefreshInterval.value = s.refreshInterval || 30;
  setScanDwell.value = s.scanDwell || 7;
  setCwXit.value = s.cwXit || 0;
  setCwXitShiftVfo.checked = !!s.cwXitShiftVfo;
  if (setMuteFlexCwSidetoneWk) setMuteFlexCwSidetoneWk.checked = !!s.muteFlexCwSidetoneOnWinKeyer;
  setCwFilter.value = s.cwFilterWidth || 0;
  setSsbFilter.value = s.ssbFilterWidth || 0;
  setDigitalFilter.value = s.digitalFilterWidth || 0;
  setWatchlist.value = s.watchlist || '';
  // Hydrate watchlist groups from settings — default colors + empty fields
  // when not yet configured. Updates the in-memory state, the form
  // controls, and the CSS color variables in one pass.
  hydrateWatchlistGroups(s);
  for (let i = 0; i < 3; i++) {
    const nameEl  = document.getElementById(`wl-name-${i}`);
    const colorEl = document.getElementById(`wl-color-${i}`);
    const emojiEl = document.getElementById(`wl-emoji-${i}`);
    const urlEl   = document.getElementById(`wl-url-${i}`);
    const callsEl = document.getElementById(`wl-calls-${i}`);
    if (nameEl)  nameEl.value  = watchlistGroups[i].name;
    if (colorEl) colorEl.value = watchlistGroups[i].color;
    if (emojiEl) emojiEl.value = watchlistGroups[i].emoji;
    if (urlEl)   urlEl.value   = watchlistGroups[i].url;
    if (callsEl) callsEl.value = watchlistGroups[i].callsigns;
    _renderWatchlistGroupStatus(i);
  }
  rebuildWatchlistGroupLookup();
  if (setRespotTemplate) setRespotTemplate.value = s.respotTemplate || '';
  if (setWwffRespotTemplate) setWwffRespotTemplate.value = s.wwffRespotTemplate || '';
  if (setLlotaRespotTemplate) setLlotaRespotTemplate.value = s.llotaRespotTemplate || '';
  if (setWwbotaRespotTemplate) setWwbotaRespotTemplate.value = s.wwbotaRespotTemplate || '';
  if (setDxRespotTemplate) setDxRespotTemplate.value = s.dxRespotTemplate || '';
  renderRespotPresetRows(Array.isArray(s.respotPresets) ? s.respotPresets : []);
  if (setLogCommentTags) setLogCommentTags.checked = s.logCommentTags !== false; // default ON
  if (setJtcatLogComment) setJtcatLogComment.checked = s.jtcatLogComment !== false; // default ON
  setNotifyPopup.checked = s.notifyPopup !== false;
  setNotifySound.checked = s.notifySound !== false;
  setNotifyTimeout.value = s.notifyTimeout || 10;
  setLicenseClass.value = s.licenseClass || 'none';
  updateLicenseClassNote();
  setHideOutOfBand.checked = s.hideOutOfBand === true;
  setHideWorked.checked = s.hideWorked === true;
  setTuneClick.checked = s.tuneClick === true;
  if (setQsoChime) setQsoChime.value = QsoSounds.contactSound(s.qsoChime); // the coin unless a chime was picked (#1041)
  fillSoundsPane(s);
  setEnableRotor.checked = s.enableRotor === true;
  if (s.enableRotor) rotorConfigured = true;
  if (setRotorType) setRotorType.value = s.rotorType || 'pstrotator';
  if (setRotorMode) setRotorMode.value = s.rotorMode || 'auto';
  if (setRotorBandsOnly) setRotorBandsOnly.checked = s.rotorBandsOnly === true; // default off: every band
  rotorBandsSelected = new Set(Array.isArray(s.rotorBands) ? s.rotorBands : []);
  applyRotorBandsVisibility();
  loadRotorBandChoices();
  setRotorHost.value = s.rotorHost || '127.0.0.1';
  setRotorPort.value = s.rotorPort || 12040;
  if (setRotorEzPort) setRotorEzPort.dataset.saved = s.rotorSerialPath || '';
  if (setRotorEzPortManual) setRotorEzPortManual.value = '';
  if (setRotctldLaunch) setRotctldLaunch.checked = s.rotctldLaunch !== false;
  if (setRotctldModel) setRotctldModel.dataset.saved = s.rotctldModel ? String(s.rotctldModel) : '';
  if (setRotctldDevice) setRotctldDevice.dataset.saved = s.rotctldDevice || '';
  if (setRotctldDeviceManual) setRotctldDeviceManual.value = '';
  if (setRotctldBaud) setRotctldBaud.value = String(s.rotctldBaud || 9600);
  if (setRotctldConf) setRotctldConf.value = s.rotctldConf || '';
  if (setRotctldHost) setRotctldHost.value = s.rotctldHost || '127.0.0.1';
  if (setRotctldPort) setRotctldPort.value = s.rotctldPort || 4533;
  rotorConfig.classList.toggle('hidden', !s.enableRotor);
  if (s.enableRotor) applyRotorTypeVisibility(); // populates the EZ port list from dataset.saved
  setEnableAg.checked = s.enableAntennaGenius === true;
  setAgHost.value = s.agHost || '';
  setAgRadioPort.value = s.agRadioPort || '1';
  buildAgBandMap(s.agBandMap || {});
  agConfig.classList.toggle('hidden', !s.enableAntennaGenius);
  setEnableTgxl.checked = s.enableTgxl === true;
  setTgxlHost.value = s.tgxlHost || '';
  setTgxlLabel1.value = (s.tgxlLabels && s.tgxlLabels[1]) || '';
  setTgxlLabel2.value = (s.tgxlLabels && s.tgxlLabels[2]) || '';
  setTgxlLabel3.value = (s.tgxlLabels && s.tgxlLabels[3]) || '';
  tgxlUpdateButtons(0);
  tgxlConfig.classList.toggle('hidden', !s.enableTgxl);
  // Rig-scoped UI: Flex-ecosystem accessory opt-ins (TunerGenius, Antenna
  // Genius) and the WinKeyer Flex-sidetone interaction only show when a Flex
  // rig is defined — OR when the feature is already on (never hide the off
  // switch of an enabled feature). Gated on "any rig", not the active one:
  // accessories stay configurable while a different rig is selected.
  {
    const hasFlexRig = (s.rigs || []).some(r => window.RigFamily.isFlex(r));
    const gateFlexRow = (id, enabled) => {
      const el = document.getElementById(id);
      if (el) el.style.display = (hasFlexRig || enabled) ? '' : 'none';
    };
    gateFlexRow('tgxl-row', s.enableTgxl === true);
    gateFlexRow('ag-row', s.enableAntennaGenius === true);
    gateFlexRow('mute-flex-cw-sidetone-row', s.muteFlexCwSidetoneOnWinKeyer === true);
  }
  setEnableN1mmUdp.checked = s.enableN1mmUdp === true;
  { const e = document.getElementById('set-enable-logger-cat'), c = document.getElementById('logger-cat-config'), p = document.getElementById('set-logger-cat-port');
    if (e) { e.checked = s.enableLoggerCat === true; if (c) c.classList.toggle('hidden', !e.checked); if (!e.dataset.wired) { e.addEventListener('change', () => c && c.classList.toggle('hidden', !e.checked)); e.dataset.wired = '1'; } }
    if (p) p.value = s.loggerCatPort || 4535;
    const lt = document.getElementById('set-logger-cat-lan-tx'); if (lt) lt.checked = s.loggerCatLanTx === true;
    // #770: keying by the program is a Yaesu SCU-LAN10 setting; shown only for that rig.
    const ltRow = document.getElementById('logger-cat-lan-tx-row');
    if (ltRow) ltRow.classList.toggle('hidden', window.RigFamily.rigFamily((s.rigs || []).find(r => r.id === s.activeRigId) || s.catTarget) !== 'yaesu-lan'); }
  setN1mmHost.value = s.n1mmHost || '127.0.0.1';
  setN1mmPort.value = s.n1mmPort || 12060;
  n1mmUdpConfig.classList.toggle('hidden', !s.enableN1mmUdp);
  setEnableSplit.checked = s.enableSplit === true;
  setEnableAtu.checked = s.enableAtu === true;
  setVerboseLog.checked = s.verboseLog === true;
  setLightIcon.checked = s.lightIcon === true;
  // #345: the system title bar is a Linux choice; Windows and macOS keep POTACAT's own.
  document.getElementById('linux-native-frame-row').classList.toggle('hidden', window.api.platform !== 'linux');
  setLinuxNativeFrame.checked = s.linuxNativeFrame === true;
  setEnablePota.checked = s.enablePota !== false;
  setEnableSota.checked = s.enableSota === true;
  setEnableWwff.checked = s.enableWwff === true;
  setEnableLlota.checked = s.enableLlota === true;
  if (setEnableWwbota) setEnableWwbota.checked = s.enableWwbota !== false;
  if (setEnableTiles) setEnableTiles.checked = s.enableTiles !== false;
  if (setEnableGma) setEnableGma.checked = s.enableGma === true;
  if (setEnableParc) setEnableParc.checked = s.enableParc === true;
  setEnableQrz.checked = s.enableQrz === true;
  setContactWeather.checked = s.contactWeather !== false;
  setQrzUsername.value = s.qrzUsername || '';
  setQrzPassword.value = s.qrzPassword || '';
  setQrzFullName.checked = s.qrzFullName === true;
  qrzConfig.classList.toggle('hidden', !s.enableQrz);
  // QRZ Logbook
  setQrzLogbook.checked = s.qrzLogbook === true;
  setQrzApiKey.value = s.qrzApiKey || '';
  qrzLogbookConfig.classList.toggle('hidden', !s.qrzLogbook);
  updateQrzLogbookVisibility();
  // Auto-check subscription status on load if QRZ is enabled with credentials
  if (s.enableQrz && s.qrzUsername && s.qrzPassword) {
    window.api.qrzCheckSub().then(showQrzLoginStatus).catch(() => {});
  }
  setEnableCluster.checked = s.enableCluster === true;
  setShowBeacons.checked = s.showBeacons === true;
  setShowDxBar.checked = s.showDxBar === true;
  showDxBar = s.showDxBar === true;
  updateDxCommandBar();
  setEnableCwSpots.checked = s.enableCwSpots === true;
  // CW Spots preset selector
  const cwSpotsPreset = document.getElementById('set-cwspots-preset');
  const cwSpotsCustom = document.getElementById('cwspots-custom-fields');
  const cwSpotsConfig = document.getElementById('cwspots-config');
  if (cwSpotsPreset) {
    const h = s.cwSpotsHost || 'rbn.telegraphy.de';
    const p = s.cwSpotsPort || 7000;
    const key = h + ':' + p;
    const match = [...cwSpotsPreset.options].find(o => o.value === key);
    cwSpotsPreset.value = match ? key : 'custom';
    if (!match) {
      document.getElementById('set-cwspots-host').value = h;
      document.getElementById('set-cwspots-port').value = p;
      cwSpotsCustom.classList.remove('hidden');
    }
  }
  if (cwSpotsConfig) cwSpotsConfig.classList.toggle('hidden', !s.enableCwSpots);
  // Restore max WPM
  const cwMaxWpmEl = document.getElementById('set-cwspots-max-wpm');
  if (cwMaxWpmEl) cwMaxWpmEl.value = s.cwSpotsMaxWpm || 0;
  // Show/hide club checkboxes based on preset (only for rbn.telegraphy.de)
  const cwClubsDiv = document.getElementById('cwspots-clubs');
  if (cwClubsDiv && cwSpotsPreset) {
    cwClubsDiv.style.display = cwSpotsPreset.value === 'rbn.telegraphy.de:7000' ? '' : 'none';
  }
  setMyCallsign.value = s.myCallsign || '';
  if (setOwnerCallsign) setOwnerCallsign.value = s.ownerCallsign || '';
  // Load cluster nodes (migrate legacy if needed)
  if (s.clusterNodes && s.clusterNodes.length > 0) {
    currentClusterNodes = JSON.parse(JSON.stringify(s.clusterNodes));
  } else if (s.clusterHost) {
    // Legacy migration: convert single host/port to node list
    const host = s.clusterHost;
    const port = s.clusterPort || 7373;
    const preset = CLUSTER_PRESETS.find(p => p.host === host && p.port === port);
    currentClusterNodes = [{ id: Date.now().toString(36), name: preset ? preset.name : host, host, port, enabled: true, preset: preset ? preset.name : null }];
  } else {
    // Nothing configured — leave the list EMPTY so the operator picks a node.
    // This used to default to w3lpl.net, which pointed every install that
    // never chose onto one volunteer's machine (KD4D 2026-08-04).
    currentClusterNodes = [];
  }
  renderClusterNodeList(currentClusterNodes);
  setEnableClusterTerminal.checked = s.enableClusterTerminal === true;
  clusterTerminalBtn.classList.toggle('hidden', !s.enableClusterTerminal);
  // Spotter origin filter — populate continent checkboxes + zone inputs.
  // Default (no saved setting): all continents checked, no zone filters.
  {
    const saved = Array.isArray(s.clusterSpotterContinents) ? s.clusterSpotterContinents : null;
    document.querySelectorAll('#set-cluster-spotter-continents input[data-spotter-cont]').forEach((cb) => {
      cb.checked = !saved || saved.includes(cb.dataset.spotterCont);
    });
    const cqEl = document.getElementById('set-cluster-spotter-cq-zones');
    if (cqEl) cqEl.value = s.clusterSpotterCqZones || '';
    const ituEl = document.getElementById('set-cluster-spotter-itu-zones');
    if (ituEl) ituEl.value = s.clusterSpotterItuZones || '';
  }
  // Load net reminders
  currentNetReminders = Array.isArray(s.netReminders) ? JSON.parse(JSON.stringify(s.netReminders)) : [];
  renderNetList(currentNetReminders);
  netEditor.classList.add('hidden');
  netAddBtn.classList.remove('hidden');
  updateDirectoryButton();
  if (dirBrowser) dirBrowser.classList.add('hidden');
  if (dirBrowseBtn) dirBrowseBtn.classList.remove('hidden');
  clusterConfig.classList.toggle('hidden', !s.enableCluster);
  setEnableWsjtx.checked = s.enableWsjtx === true;
  setWsjtxPort.value = s.wsjtxPort || 2237;
  setWsjtxHighlight.checked = s.wsjtxHighlight !== false;
  setWsjtxAutoLog.checked = s.wsjtxAutoLog === true;
  wsjtxConfig.classList.toggle('hidden', !s.enableWsjtx);
  setEnablePskr.checked = s.enablePskr === true;
  pskrConfig.classList.toggle('hidden', !s.enablePskr);
  if (setPskrUpload) {
    setPskrUpload.checked = s.pskrUpload === true;
    pskrUploadConfig.classList.toggle('hidden', !s.pskrUpload);
    if (setPskrAntenna) setPskrAntenna.value = s.pskrAntenna || '';
  }
  setEnableBannerLogger.checked = s.enableBannerLogger === true;
  setN1mmRst.checked = s.n1mmRst === true;
  if (s.adifLogPath) {
    setAdifLogPath.value = s.adifLogPath;
  } else {
    setAdifLogPath.value = await window.api.getDefaultLogPath();
  }
  // Blank = no default: an unknown power is logged empty (#523).
  { const dp = LogTxPower.operatorDefaultPower(s); setDefaultPower.value = dp ? String(dp) : ''; }
  // Blank = off: the radio's power is logged as before (#837).
  { const fx = LogTxPower.fixedLogPower(s); setLogFixedPower.value = fx ? String(fx) : ''; }
  setSendToLogbook.checked = s.sendToLogbook === true;
  setLogbookType.value = s.logbookType || '';
  setLogbookHost.value = s.logbookHost || '127.0.0.1';
  setLogbookPort.value = s.logbookPort || '';
  setLog4omWsjtxBinary.checked = s.log4omWsjtxBinary === true;
  if (setN3fjpPull) setN3fjpPull.checked = s.n3fjpPull === true;
  if (setN3fjpCallInProgress) setN3fjpCallInProgress.checked = s.n3fjpCallInProgress === true;
  setWavelogUrl.value = s.wavelogUrl || '';
  setWavelogApiKey.value = s.wavelogApiKey || '';
  setWavelogStationId.value = s.wavelogStationId || '';
  setExtraUdp.checked = s.extraUdpEnabled === true;
  if (setForwardSyncedQsos) setForwardSyncedQsos.checked = s.forwardSyncedQsos !== false;
  if (setExtraUdpDecodes) setExtraUdpDecodes.checked = s.extraUdpDecodes !== false;
  setExtraUdpHost.value = s.extraUdpHost || '127.0.0.1';
  setExtraUdpPort.value = s.extraUdpPort || 2237;
  setExtraUdpFormat.value = s.extraUdpFormat || 'wsjtx';
  extraUdpConfig.classList.toggle('hidden', !setExtraUdp.checked);
  logbookConfig.classList.toggle('hidden', !s.sendToLogbook);
  updateLogbookPortConfig();
  setColorblind.checked = s.colorblindMode === true;
  setWcagMode.checked = s.wcagMode === true;
  setColorRows.checked = s.colorRows !== false; // default true
  // Reconcile meter-box visibility: settings.json is authoritative (durable
  // across app updates). Fall back to localStorage only when settings.json
  // has no value yet (fresh install / pre-fix version).
  if (typeof s.showMeterBox === 'boolean') {
    meterBoxVisible = s.showMeterBox;
    localStorage.setItem('meterBoxVisible', meterBoxVisible);
    quickShowMeter.checked = meterBoxVisible;
    syncMeterBoxShown();
  }
  document.getElementById('set-show-meter').checked = meterBoxVisible;
  document.getElementById('set-show-qsos-today').checked = s.showQsosToday !== false; document.getElementById('set-show-header-ka').checked = s.showHeaderKA === true; streakPill.fillSettings(s);
  setEnableBandActivity.checked = s.enableBandActivity === true;
  setShowBearing.checked = s.showBearing === true;
  setEnableSplitView.checked = s.enableSplitView !== false;
  splitOrientationConfig.classList.toggle('hidden', !setEnableSplitView.checked);
  document.getElementById('set-split-orientation').value = s.splitOrientation || 'horizontal';
  setEnableDxcc.checked = s.enableDxcc === true;
  document.getElementById('set-cloud-announcements').checked = s.cloudAnnouncements !== false; // default on
  setEnableFreedv.checked = s.enableFreedv === true;
  document.getElementById('set-freedv-use-data-mode').checked = s.freedvUseDataMode !== false; // default true
  document.getElementById('set-jtcat-use-data-mode').checked = s.jtcatUseDataMode !== false; // default true
  // A Flex tunes through SmartSDR, where this setting never applies: hidden
  // there, shown for every other radio (phone parity, potacat-app c3c9e9e).
  const jtcatDataModeRow = document.getElementById('jtcat-use-data-mode-row');
  if (jtcatDataModeRow) jtcatDataModeRow.classList.toggle('hidden', window.RigFamily.isFlex((s.rigs || []).find(r => r.id === s.activeRigId)));
  document.getElementById('set-freedv-force-sideband').value = s.freedvForceSideband || '';
  document.getElementById('set-enable-auto-sstv').checked = s.enableAutoSstv === true;
  document.getElementById('set-auto-sstv-min').value = s.autoSstvInactivityMin || 90;
  // Idle-RX mode picker (WSPR or SSTV) + WSPR band options
  (function () {
    const enableEl = document.getElementById('set-enable-auto-sstv');
    const modeEl = document.getElementById('set-idle-rx-mode');
    if (!enableEl || !modeEl) return;
    modeEl.value = (['wspr', 'psk31', 'js8', 'jtty', 'aprs'].includes(s.idleRxMode)) ? s.idleRxMode : 'sstv';
    renderAprsIgateMarks(); // the iGate is set in the APRS window; Idle Mode shows its line
    document.getElementById('idle-wspr-band-hop').checked = s.idleWsprBandHop === true;
    document.getElementById('idle-wspr-band-single').checked = s.idleWsprBandHop !== true;
    document.getElementById('set-idle-wspr-band').value = s.idleWsprBand || '20m';
    document.getElementById('set-idle-psk-band').value = s.idlePskBand || '20m';
    const upd = function () {
      document.getElementById('idle-rx-opts').style.display = enableEl.checked ? '' : 'none';
      const wspr = modeEl.value === 'wspr';
      const psk = modeEl.value === 'psk31';
      document.getElementById('idle-wspr-opts').style.display = wspr ? 'flex' : 'none';
      document.getElementById('idle-psk-opts').style.display = psk ? 'flex' : 'none';
      document.getElementById('idle-sstv-note').style.display = modeEl.value === 'sstv' ? '' : 'none';
      document.getElementById('idle-jtty-note').style.display = modeEl.value === 'jtty' ? 'block' : 'none';
      document.getElementById('idle-aprs-opts').style.display = modeEl.value === 'aprs' ? 'block' : 'none';
    };
    if (!enableEl.dataset.idleWired) {
      enableEl.addEventListener('change', upd);
      modeEl.addEventListener('change', upd);
      enableEl.dataset.idleWired = '1';
    }
    upd();
  })();
  document.getElementById('set-sstv-post-process').checked = s.sstvPostProcess !== false; // default on
  document.getElementById('set-enable-idle-pause').checked = s.enableIdlePause !== false;
  document.getElementById('set-idle-pause-min').value = s.idlePauseMin || 20;
  document.getElementById('set-launch-at-startup').checked = s.launchAtStartup === true; // default off
  setSotaUpload.checked = s.sotaUpload === true;
  setSotaUsername.value = s.sotaUsername || '';
  setSotaPassword.value = s.sotaPassword || '';
  sotaUploadConfig.classList.toggle('hidden', !s.sotaUpload);
  setLotwEnable.checked = s.lotwEnable === true;
  setLotwAutoUpload.checked = s.lotwAutoUpload === true;
  setLotwPassword.value = s.lotwCertPassword || '';
  setLotwTqslPath.value = s.tqslPath || '';
  setLotwLogin.value = s.lotwLogin || '';
  setLotwWebPassword.value = s.lotwPassword || '';
  lotwConfig.classList.toggle('hidden', !s.lotwEnable);
  if (s.lotwEnable) refreshLotwLocations(s.lotwStationLocation);
  setClublogEnable.checked = s.clublogEnable === true;
  setClublogEmail.value = s.clublogEmail || '';
  setClublogPassword.value = s.clublogPassword || '';
  setClublogCallsign.value = s.clublogCallsign || s.myCallsign || '';
  clublogConfig.classList.toggle('hidden', !s.clublogEnable);
  setPotaParksPath.value = s.potaParksPath || '';
  potaParksClearBtn.style.display = s.potaParksPath ? '' : 'none';
  if (setPotaActivationsPath) {
    setPotaActivationsPath.value = s.potaActivationsPath || '';
    potaActivationsClearBtn.style.display = s.potaActivationsPath ? '' : 'none';
  }
  setHideWorkedParks.checked = s.hideWorkedParks === true;
  // Panadapter & Bandscope source-set: sync defaults true (matches today's
  // behavior). Per-source picks default false (only consulted when sync is off).
  setPanadapterSyncTable.checked = s.panadapterSyncTable !== false;
  setPanadapterPota.checked      = s.panadapterPota === true;
  setPanadapterSota.checked      = s.panadapterSota === true;
  setPanadapterWwff.checked      = s.panadapterWwff === true;
  setPanadapterLlota.checked     = s.panadapterLlota === true;
  if (setPanadapterWwbota) setPanadapterWwbota.checked = s.panadapterWwbota === true;
  setPanadapterCluster.checked   = s.panadapterCluster === true;
  setPanadapterRbn.checked       = s.panadapterRbn === true;
  setPanadapterCwSpots.checked   = s.panadapterCwSpots === true;
  setPanadapterPskr.checked      = s.panadapterPskr === true;
  setPanadapterWsjtx.checked     = s.panadapterWsjtx === true;
  updatePanadapterSourcesVisibility();
  setSmartSdrSpots.checked = s.smartSdrSpots === true;
  setSmartSdrMaxAge.value = s.smartSdrMaxAge != null ? s.smartSdrMaxAge : 15;
  setSmartSdrMaxSpots.value = s.smartSdrMaxSpots != null ? s.smartSdrMaxSpots : 0;
  smartSdrConfig.classList.toggle('hidden', !s.smartSdrSpots);
  setTciSpots.checked = s.tciSpots === true;
  if (setKiwiHost1) setKiwiHost1.value = s.kiwiSdrHost1 || s.kiwiSdrHost || '';
  if (setKiwiHost2) setKiwiHost2.value = s.kiwiSdrHost2 || '';
  if (setKiwiHost3) setKiwiHost3.value = s.kiwiSdrHost3 || '';
  if (setKiwiLabel1) setKiwiLabel1.value = s.kiwiSdrLabel1 || '';
  if (setKiwiLabel2) setKiwiLabel2.value = s.kiwiSdrLabel2 || '';
  if (setKiwiLabel3) setKiwiLabel3.value = s.kiwiSdrLabel3 || '';
  // The list is the source of truth (the slot keys are a view onto rows 0-2).
  if (Array.isArray(s.kiwiSdrList) && s.kiwiSdrList.length) {
    [[setKiwiLabel1, setKiwiHost1], [setKiwiLabel2, setKiwiHost2], [setKiwiLabel3, setKiwiHost3]].forEach(([l, h], i) => {
      const e = s.kiwiSdrList[i] || {};
      if (l) l.value = e.label || '';
      if (h) h.value = e.host || '';
    });
  }
  renderKiwiExtraRows(Array.isArray(s.kiwiSdrList) ? s.kiwiSdrList.slice(3) : []);
  setTciHost.value = s.tciHost || '127.0.0.1';
  setTciPort.value = s.tciPort || 50001;
  setTciMaxAge.value = s.tciMaxAge != null ? s.tciMaxAge : 15;
  tciConfig.classList.toggle('hidden', !s.tciSpots);
  if (setWinlinkEnable) {
    setWinlinkEnable.checked = true;
    winlinkConfig.classList.remove('hidden');
    if (window.refreshWinlinkAudioRow) window.refreshWinlinkAudioRow();
    setWinlinkPassword.value = s.winlinkPassword || '';
    setWinlinkAutoCheck.checked = s.winlinkTelnetAutoCheck === true;
    setWinlinkAutoCheckMin.value = s.winlinkTelnetAutoCheckMin || 30;
    setWinlinkArdopBw.value = String(s.winlinkArdopBw || 500);
    // #425: 120 s unless set; 90 (Pat's own) to 180. main.js holds it to the same range (lib/winlink-pat.js).
    if (setWinlinkArdopArqTimeout) setWinlinkArdopArqTimeout.value = Math.max(90, Math.min(180, parseInt(s.winlinkArdopArqTimeout, 10) || 120));
    setWinlinkVaraBw.value = String(s.winlinkVaraBw || 2300);
    setWinlinkPacketModem.value = String(s.winlinkPacketModem || 1200);
    if (setWinlinkPacketTxDelay) setWinlinkPacketTxDelay.value = packetTimingMs(s.winlinkPacketTxDelayMs, 500, 50, 1000);
    if (setWinlinkPacketTxTail) setWinlinkPacketTxTail.value = packetTimingMs(s.winlinkPacketTxTailMs, 200, 10, 500);
    setWinlinkVaraPort.value = s.winlinkVaraPort || 8300;
    if (winlinkVaraSection) {
      // Every system (#287): Windows gets the program, "Set up VARA for me" and
      // auto-start; Linux and macOS get the host, port and Test, and open on them.
      const onWindows = window.api.platform === 'win32';
      winlinkVaraSection.classList.remove('hidden');
      winlinkVaraSection.querySelectorAll('.vara-win-only').forEach((el) => el.classList.toggle('hidden', !onWindows));
      winlinkVaraSection.querySelectorAll('.vara-other-only').forEach((el) => el.classList.toggle('hidden', onWindows));
      // macOS: a link to the website's VARA-on-a-Mac guide beside Use VARA HF.
      winlinkVaraSection.querySelectorAll('.vara-mac-only').forEach((el) => el.classList.toggle('hidden', window.api.platform !== 'darwin'));
      const varaDetails = document.getElementById('vara-details');
      if (varaDetails && !onWindows) varaDetails.open = true;
      if (setVaraHfHost) setVaraHfHost.value = s.winlinkVaraHost || '';
      if (setVaraFmHost) setVaraFmHost.value = s.winlinkVaraFmHost || '';
      setVaraHfEnable.checked = s.enableVaraHf === true || (s.enableVaraHf == null && s.winlinkShowVara === true);
      setVaraFmEnable.checked = s.enableVaraFm === true;
      setVaraHfPath.value = s.winlinkVaraHfPath || '';
      setVaraFmPath.value = s.winlinkVaraFmPath || '';
      setVaraFmPort.value = s.winlinkVaraFmPort || 8310;
      setVaraAutoLaunch.checked = s.winlinkVaraAutoLaunch !== false;
      if (setVaraHfMercury) setVaraHfMercury.checked = s.winlinkVaraIsMercury === true;
      const cab = ((s.rigs || []).find((x) => x.id === s.activeRigId) || {}).modemCable || {};
      if (window.fillVaraCableDevices) window.fillVaraCableDevices(cab.inputId || '', cab.outputId || '');
    }
    setWinlinkCap.value = s.winlinkSessionCapMin || 30;
    if (setWinlinkPrediction) setWinlinkPrediction.checked = s.winlinkPrediction !== false;
    if (setWinlinkServiceCodes) setWinlinkServiceCodes.value = s.winlinkServiceCodes || '';
    if (setWinlinkDeletedDays) setWinlinkDeletedDays.value = String([7, 30, 90, 0].includes(Number(s.winlinkDeletedDays)) && s.winlinkDeletedDays !== '' && s.winlinkDeletedDays != null ? Number(s.winlinkDeletedDays) : 30);
    if (setWinlinkAutoRetry) setWinlinkAutoRetry.checked = s.winlinkAutoRetry !== false;
    if (setWinlinkRecordAudio) setWinlinkRecordAudio.checked = !!s.winlinkRecordModemAudio;
    setWinlinkPatPath.value = s.winlinkPatPath || '';
    const rig = (s.rigs || []).find((x) => x.id === s.activeRigId) || {};
    const wa = rig.winlinkAudio || {};
    setWinlinkArdopDrive.value = wa.driveLevel || 90;
    // Show the saved picks without running ardopcf; Find refreshes the lists.
    setWinlinkArdopIn.innerHTML = wa.captureLabel ? `<option value="${_esc(wa.captureLabel)}">${_esc(wa.captureLabel)}</option>` : '';
    setWinlinkArdopOut.innerHTML = wa.playbackLabel ? `<option value="${_esc(wa.playbackLabel)}">${_esc(wa.playbackLabel)}</option>` : '';
    document.getElementById('winlink-ardop-devices').classList.toggle('hidden', !wa.captureLabel && !wa.playbackLabel);
  }
  if (setMercuryEnable) {
    setMercuryEnable.checked = s.enableMercury === true;
    setMercuryPath.value = s.mercuryPath || '';
    setMercurySound.value = s.mercurySoundSystem || 'auto';
    setMercuryIn.value = s.mercuryInputDevice || '';
    setMercuryOut.value = s.mercuryOutputDevice || '';
    setMercuryBw.value = String(window.MercuryOffer.bandwidthChoice(s.mercuryBw));
    setMercuryTxGain.value = (s.mercuryTxGainDb != null ? s.mercuryTxGainDb : 0);
    setMercuryListen.checked = s.mercuryListen === true;
    mercurySavedPort = window.MercuryOffer.portChoice(s.mercuryBasePort);
    mercuryBroadcastPort = s.mercuryBroadcastPort || 8100;
    setMercuryPort.value = mercurySavedPort;
    paintMercuryPortNote();
    mercuryConfig.classList.toggle('hidden', !s.enableMercury);
  }
  // CW Keyer
  setEnableCwKeyer.checked = s.enableCwKeyer === true;
  // 'keyboard' (before #1117) is the same paddle choice as 'midi' now.
  setCwKeyerType.value = s.cwKeyerType === 'winkeyer' ? 'winkeyer' : 'midi';
  setCwKeyerMode.value = s.cwKeyerMode || 'iambicB';
  setCwWpm.value = s.cwWpm || 20;
  setCwSwapPaddles.checked = s.cwSwapPaddles === true;
  setCwMidiDitNote.value = s.cwMidiDitNote != null ? s.cwMidiDitNote : 20;
  setCwMidiDahNote.value = s.cwMidiDahNote != null ? s.cwMidiDahNote : 21;
  setWkPttLeadIn.value = s.wkPttLeadIn || 0;
  setWkPttTail.value = s.wkPttTail || 0;
  setCwSidetone.checked = s.cwSidetone === true;
  setCwSidetonePitch.value = s.cwSidetonePitch || 600;
  setCwSidetoneVolume.value = s.cwSidetoneVolume != null ? s.cwSidetoneVolume : 30;
  cwSidetoneVolumeLabel.textContent = setCwSidetoneVolume.value + '%';
  cwKeyerConfig.classList.toggle('hidden', !s.enableCwKeyer);
  updateCwKeyerTypeVisibility();
  loadCwMacroEditor(s);
  renderVoiceMacroEditor();
  if (s.hotkeys && s.hotkeys.length) hotkeyBindings = s.hotkeys;
  renderHotkeyEditor();
  if (s.enableCwKeyer) {
    if (s.cwKeyerType === 'winkeyer') {
      populateWinKeyerPorts().then(() => {
        if (s.winKeyerPort) setWinKeyerPort.value = s.winKeyerPort;
      });
    } else {
      populateMidiDevices().then(() => {
        if (s.cwMidiDevice) setCwMidiDevice.value = s.cwMidiDevice;
        connectMidiDevice(setCwMidiDevice.value);
      });
    }
  }
  // ECHOCAT access (lib/remote-access.js): lan (default) | cloud | off. The
  // connection chip follows it; the three-way control replaced the always-on
  // comment 2026-11-03.
  const remoteAccess = ['off', 'cloud', 'lan'].includes(s.remoteAccess) ? s.remoteAccess : (s.enableRemote === false ? 'off' : 'lan');
  enableRemote = remoteAccess !== 'off';
  if (setRemoteAccess) { setRemoteAccess.value = remoteAccess; updateRemoteAccessHelp(); }
  setRemotePort.value = s.remotePort || 7300;
  // Unset = NO token, the same default the server has always used. Settings
  // used to read unset as "required", so the first Settings save on a fresh
  // install ticked it on and ECHOCAT Web started asking for a token nobody had
  // set up (Casey 2026-09-25: "too confusing for people"). An operator who
  // turned it on has an explicit true and keeps it. The Cloud Tunnel needs a
  // paired device or Guest Pass either way.
  const requireToken = s.remoteRequireToken === true;
  setRemoteRequireToken.checked = requireToken;
  remoteTokenRow.classList.toggle('hidden', !requireToken);
  if (setAllowPairRequests) setAllowPairRequests.checked = s.allowPairRequests !== false;
  if (setEchocatMultiClient) setEchocatMultiClient.checked = s.echocatMultiClient === true;
  setRemoteToken.value = s.remoteToken || '';
  setRemotePttTimeout.value = s.remotePttTimeout || 180;
  if (setEchocatPairHost) setEchocatPairHost.value = s.echocatPairHost || '';
  if (setEchocatTlsCertPath) setEchocatTlsCertPath.value = s.echocatTlsCertPath || '';
  if (setEchocatTlsKeyPath) setEchocatTlsKeyPath.value = s.echocatTlsKeyPath || '';
  // Default SSB-over-DATA to ON for non-Flex rigs (prevents local mic bleed)
  if (s.ssbOverData != null) {
    setSsbOverData.checked = !!s.ssbOverData;
  } else {
    const activeRigForSsb = (s.rigs || []).find(r => r.id === s.activeRigId);
    setSsbOverData.checked = !window.RigFamily.isFlex(activeRigForSsb);
  }
  setRemoteCwEnabled.checked = !!s.remoteCwEnabled;
  setRemoteStun.checked = s.remoteStun !== false; // default ON (needed for cloud/WebRTC audio)
  // (audio source is per-rig — openRigEditor loads it; nothing to do here)
  if (setFlexMultiflex) setFlexMultiflex.checked = s.flexMultiflex !== false; // default on
  if (setFlexOnboardSpeaker) {
    setFlexOnboardSpeaker.checked = s.flexOnboardSpeaker === true; // default off: quiet radio, listen on the PC (DAX still flows)
  }
  if (setSwrGuard) setSwrGuard.checked = s.swrGuard !== false; // default on
  if (setSwrGuardMax) setSwrGuardMax.value = (typeof s.swrGuardMax === 'number' && s.swrGuardMax >= 1.5) ? s.swrGuardMax : 3;
  // TX EQ — load saved state into the Settings dialog. Live updates go
  // through window.api.setTxEq() so toggling the checkbox / dropdown
  // doesn't require reopening Settings or clicking Save.
  if (setTxEqEnabled) {
    setTxEqEnabled.checked = !!s.txEqEnabled;
    if (setTxEqPresetRow) setTxEqPresetRow.style.opacity = s.txEqEnabled ? '1' : '0.5';
  }
  if (setTxEqPreset) {
    const preset = (s.txEqPreset === 'pileup' || s.txEqPreset === 'dx') ? s.txEqPreset : 'ragchew';
    setTxEqPreset.value = preset;
  }
  // Populate CW Key Port datalist
  try {
    const cwPorts = await window.api.listPorts();
    const cwDl = document.getElementById('cw-key-port-list');
    const pttDl = document.getElementById('nocat-ptt-port-list');
    cwDl.innerHTML = '';
    if (pttDl) pttDl.innerHTML = '';
    // #1206: "None" first. Main saves it (or "off", or a blank box) as no key port.
    { const none = document.createElement('option'); none.value = 'None'; none.label = 'None — no separate key port'; cwDl.appendChild(none); }
    for (const p of cwPorts) {
      const opt = document.createElement('option');
      opt.value = p.path;
      opt.label = `${p.path} — ${p.friendlyName}`;
      cwDl.appendChild(opt);
      if (pttDl) pttDl.appendChild(opt.cloneNode(true));
    }
    setCwKeyPort.value = s.cwKeyPort || '';
  } catch { /* ports unavailable */ }
  updateRemoteAudioSummary(s.remoteAudioInput, s.remoteAudioOutput);
  // Remote Launcher
  if (setEnableLauncher) {
    setEnableLauncher.checked = s.enableLauncher === true;
    if (launcherConfig) launcherConfig.classList.toggle('hidden', !s.enableLauncher);
    if (s.enableLauncher) {
      try {
        const ips = await window.api.getLocalIPs();
        const tsIp = ips.find(ip => ip.tailscale);
        const lanIp = ips.find(ip => !ip.tailscale);
        const ip = tsIp || lanIp;
        if (ip && launcherUrlDisplay) launcherUrlDisplay.textContent = 'https://' + ip.address + ':7301/';
      } catch {}
      if (launcherStatus) { launcherStatus.textContent = 'Installed'; launcherStatus.style.color = '#4ecca3'; }
    }
  }
  updateSettingsConnBar();
  setDisableAutoUpdate.checked = s.disableAutoUpdate === true;
  setEnableTelemetry.checked = s.enableTelemetry === true;
  { const _wp = document.getElementById('set-waterfall-palette'); if (_wp && window.WaterfallPalettes) _wp.value = window.WaterfallPalettes.normalize(s.waterfallPalette); }
  _themeState = _themeStateFrom(s);
  renderLookPickers();
  hamlibTestResult.textContent = '';
  hamlibTestResult.className = '';
  renderRigList(s.rigs || [], s.activeRigId || null);
  _keyPortBeforeRigEditor = null; // #1247: the box was just loaded from settings; keep it
  closeRigEditor();
  // Update connection status pills
  updateSettingsConnBar();
  // Populate events list
  populateSettingsEvents();
  renderEventWatchlistCards();
  // App mode radio
  const modeRadio = document.querySelector(`input[name="set-app-mode"][value="${appMode}"]`);
  if (modeRadio) modeRadio.checked = true;
  // Pi access (The Net easter egg) — unlock gated features if previously authorized
  if (typeof applyPiAccess === 'function') applyPiAccess(!!s.piAccess);
  // ULTRACAT mode (tier-2 easter egg) — reveal Full Auto CQ controls if unlocked
  if (typeof applyUltracat === 'function') applyUltracat(!!s.ultracat);
  // Restore settings tab (or navigate to specified tab)
  if (settingsSearch) settingsSearch.value = '';
  const targetTab = _openSettingsTab || localStorage.getItem('settings-active-tab') || 'summary';
  _openSettingsTab = null;
  switchSettingsTab(targetTab);
  settingsDialog.showModal();
}
