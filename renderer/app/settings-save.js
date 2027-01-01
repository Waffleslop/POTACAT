// The Save button in Settings: every control is read, saved in one go, and applied to this window.
async function saveSettingsDialog() {
  // A rig being edited is part of what the operator is saving. Settings Save
  // used to ignore the open rig editor, write the rig list WITHOUT the edit
  // and close the dialog — typing a status label ("FLEX") and pressing Save
  // silently lost it (K3SBP 2026-09-25). Commit it first; if the operator
  // backs out of the editor's own confirm, stay open with the edit intact.
  if (rigEditorMode) {
    const committed = await saveRigEditor();
    if (!committed) return;
  }
  // Assigns the module global (no `const`) so the right-click watchlist
  // buttons see the newly saved list without a reload.
  watchlistRaw = setWatchlist.value.trim();
  // Read the three watchlist groups out of their form controls. The
  // runtime cache fields (remoteEntries / lastFetchedAt / lastFetchError)
  // are owned by main and preserved across saves — re-attach the
  // existing values so we don't blow away a fresh fetch.
  const watchlistGroupsSave = [];
  for (let i = 0; i < 3; i++) {
    const nameEl  = document.getElementById(`wl-name-${i}`);
    const colorEl = document.getElementById(`wl-color-${i}`);
    const emojiEl = document.getElementById(`wl-emoji-${i}`);
    const urlEl   = document.getElementById(`wl-url-${i}`);
    const callsEl = document.getElementById(`wl-calls-${i}`);
    const existing = watchlistGroups[i] || {};
    watchlistGroupsSave.push({
      name:      nameEl  ? nameEl.value.trim()  : '',
      color:     colorEl ? colorEl.value         : '',
      emoji:     emojiEl ? emojiEl.value.trim() : '',
      url:       urlEl   ? urlEl.value.trim()    : '',
      callsigns: callsEl ? callsEl.value.trim()  : '',
      remoteEntries:  Array.isArray(existing.remoteEntries) ? existing.remoteEntries : [],
      lastFetchedAt:  typeof existing.lastFetchedAt === 'number' ? existing.lastFetchedAt : 0,
      lastFetchError: typeof existing.lastFetchError === 'string' ? existing.lastFetchError : '',
    });
  }
  const respotTemplateVal = setRespotTemplate ? setRespotTemplate.value.trim() : '';
  const wwffRespotTemplateVal = setWwffRespotTemplate ? setWwffRespotTemplate.value.trim() : '';
  const llotaRespotTemplateVal = setLlotaRespotTemplate ? setLlotaRespotTemplate.value.trim() : '';
  const wwbotaRespotTemplateVal = setWwbotaRespotTemplate ? setWwbotaRespotTemplate.value.trim() : '';
  const dxRespotTemplateVal = setDxRespotTemplate ? setDxRespotTemplate.value.trim() : '';
  const respotPresetsVal = collectRespotPresets();
  const maxAgeVal = parseInt(setMaxAge.value, 10) || 5;
  const maxDistVal = parseInt(setMaxDist.value, 10) || 0;
  const dxDistMi = (id) => {
    const el = document.getElementById(id);
    const n = el ? parseFloat(el.value) : NaN;
    if (!(n > 0)) return 0;
    return Math.round(setDistUnit.value === 'km' ? n / MI_TO_KM : n);
  };
  const dxDistanceHfVal = dxDistMi('set-dx-dist-hf');
  const dxDistanceVhfVal = dxDistMi('set-dx-dist-vhf');
  const sotaMaxAgeVal = parseInt(setSotaMaxAge.value, 10) || 30;
  const dxcMaxAgeVal = parseInt(setDxcMaxAge.value, 10) || 15;
  const refreshIntervalVal = Math.max(15, parseInt(setRefreshInterval.value, 10) || 30);
  const dwellVal = parseInt(setScanDwell.value, 10) || 7;
  const cwXitVal = parseInt(setCwXit.value, 10) || 0;
  const cwXitShiftVfoVal = setCwXitShiftVfo.checked;
  const muteFlexCwSidetoneWkVal = setMuteFlexCwSidetoneWk ? setMuteFlexCwSidetoneWk.checked : false;
  const cwFilterVal = parseInt(setCwFilter.value, 10) || 0;
  const ssbFilterVal = parseInt(setSsbFilter.value, 10) || 0;
  const digitalFilterVal = parseInt(setDigitalFilter.value, 10) || 0;
  const notifyPopupEnabled = setNotifyPopup.checked;
  const notifySoundEnabled = setNotifySound.checked;
  const notifyTimeoutVal = parseInt(setNotifyTimeout.value, 10) || 10;
  const potaEnabled = setEnablePota.checked;
  const sotaEnabled = setEnableSota.checked;
  const wwffEnabled = setEnableWwff.checked;
  const llotaEnabled = setEnableLlota.checked;
  const wwbotaEnabled = setEnableWwbota ? setEnableWwbota.checked : enableWwbota;
  const tilesEnabled = setEnableTiles ? setEnableTiles.checked : enableTiles;
  const gmaEnabled = setEnableGma ? setEnableGma.checked : enableGma;
  const parcEnabled = setEnableParc ? setEnableParc.checked : enableParc;
  const qrzEnabled = setEnableQrz.checked;
  const qrzUsername = setQrzUsername.value.trim().toUpperCase();
  const qrzPassword = setQrzPassword.value;
  const qrzFullNameEnabled = setQrzFullName.checked;
  const qrzLogbookEnabled = setQrzLogbook.checked;
  const qrzApiKeyVal = setQrzApiKey.value.trim();
  // Reassign the module-scoped myCallsign directly (no `const` shadow), so
  // updateSettingsConnBar() picks up the new value when it runs further
  // down. The chip bar's RBN/PSKR visibility now keys off myCallsign.
  myCallsign = setMyCallsign.value.trim().toUpperCase();
  // Hot-update the in-memory re-spot template + preset vars so the log dialog's
  // auto-fill and ⟳ flick reflect the change immediately, without a reload.
  respotTemplate = respotTemplateVal || respotTemplate;
  wwffRespotTemplate = wwffRespotTemplateVal;
  llotaRespotTemplate = llotaRespotTemplateVal;
  wwbotaRespotTemplate = wwbotaRespotTemplateVal;
  dxRespotTemplate = dxRespotTemplateVal || dxRespotTemplate;
  respotPresets = respotPresetsVal.slice();
  let clusterEnabled = setEnableCluster.checked;
  let cwSpotsEnabled = setEnableCwSpots.checked;
  // RBN spots in the spot list: the Spots menu's RBN toggle (Propagation
  // itself is always on and has no setting).
  let rbnEnabled = enableRbn;
  const pskrEnabled = setEnablePskr.checked;

  // DX Cluster and RBN require a callsign
  if (clusterEnabled && !myCallsign) {
    clusterEnabled = false;
    setEnableCluster.checked = false;
    alert('DX Cluster requires a callsign. Please enter your callsign above.');
  }
  if (cwSpotsEnabled && !myCallsign) {
    cwSpotsEnabled = false;
    setEnableCwSpots.checked = false;
    alert('CW Spots requires a callsign. Please enter your callsign above.');
  }
  if (rbnEnabled && !myCallsign) rbnEnabled = false;
  const pskrMapEnabledVal = true; // always on; kept in settings for older readers
  const clusterNodes = currentClusterNodes;
  const showBeaconsEnabled = setShowBeacons.checked;
  const showDxBarEnabled = setShowDxBar.checked;
  showDxBar = showDxBarEnabled;
  updateDxCommandBar();
  // Collect spotter-origin filter state — array of checked continents,
  // plus the two zone strings verbatim (the parser handles ranges).
  const clusterSpotterContinents = Array.from(
    document.querySelectorAll('#set-cluster-spotter-continents input[data-spotter-cont]:checked')
  ).map((cb) => cb.dataset.spotterCont);
  const clusterSpotterCqZonesStr = (document.getElementById('set-cluster-spotter-cq-zones')?.value || '').trim();
  const clusterSpotterItuZonesStr = (document.getElementById('set-cluster-spotter-itu-zones')?.value || '').trim();
  const clusterTerminalEnabled = setEnableClusterTerminal.checked;
  clusterTerminalBtn.classList.toggle('hidden', !clusterTerminalEnabled);
  const wsjtxEnabled = setEnableWsjtx.checked;
  const wsjtxPortVal = parseInt(setWsjtxPort.value, 10) || 2237;
  const wsjtxHighlightEnabled = setWsjtxHighlight.checked;
  const wsjtxAutoLogEnabled = setWsjtxAutoLog.checked;
  const colorblindEnabled = setColorblind.checked;
  const wcagEnabled = setWcagMode.checked;
  const colorRowsEnabled = setColorRows.checked;
  const solarEnabled = true; // always on (lib/install-defaults.js ALWAYS_ON)
  // Sync meter visibility from Settings Display checkbox — persist to both
  // localStorage (fast path on next start) and settings.json (durable across
  // app updates; localStorage can reset when Electron bumps session partition).
  meterBoxVisible = document.getElementById('set-show-meter').checked;
  localStorage.setItem('meterBoxVisible', meterBoxVisible);
  quickShowMeter.checked = meterBoxVisible;
  syncMeterBoxShown();
  const showQsosTodayVal = document.getElementById('set-show-qsos-today').checked, showHeaderKA = document.getElementById('set-show-header-ka').checked;
  setQsosTodayEnabled(showQsosTodayVal); headerKA.show(showHeaderKA);
  const bandActivityEnabled = setEnableBandActivity.checked;
  const showBearingEnabled = setShowBearing.checked;
  const enableSplitViewVal = setEnableSplitView.checked;
  const splitOrientationVal = document.getElementById('set-split-orientation').value;
  const dxccEnabled = setEnableDxcc.checked;
  const freedvEnabled = setEnableFreedv.checked;
  const freedvUseDataModeVal = document.getElementById('set-freedv-use-data-mode').checked;
  const jtcatUseDataModeVal = document.getElementById('set-jtcat-use-data-mode').checked;
  const freedvForceSidebandVal = document.getElementById('set-freedv-force-sideband').value || '';
  const sotaUploadEnabled = setSotaUpload.checked;
  const sotaUsernameVal = setSotaUsername.value.trim();
  const sotaPasswordVal = setSotaPassword.value;
  const licenseClassVal = setLicenseClass.value;
  const hideOob = setHideOutOfBand.checked;
  const hideWorkedEnabled = setHideWorked.checked;
  const tuneClickEnabled = setTuneClick.checked;
  const rotorEnabledVal = setEnableRotor.checked;
  const rotorTypeVal = setRotorType ? setRotorType.value : 'pstrotator';
  const rotorModeVal = setRotorMode ? setRotorMode.value : 'auto';
  const rotorHostVal = setRotorHost.value.trim() || '127.0.0.1';
  const rotorPortVal = parseInt(setRotorPort.value, 10) || 12040;
  // Manual path wins over the dropdown (same precedence as the rig
  // editor). Falls back to the loaded value (dataset.saved) so saving
  // while the PstRotator type is selected — dropdown never populated —
  // doesn't wipe a previously configured serial path.
  const rotorSerialPathVal = (setRotorEzPortManual && setRotorEzPortManual.value.trim())
    || (setRotorEzPort && setRotorEzPort.value)
    || (setRotorEzPort && setRotorEzPort.dataset.saved)
    || '';
  // rotctld: fall back to the loaded values so saving while another rotor
  // type is showing (lists never populated) doesn't wipe the rotctld setup.
  const rotctldModelVal = parseInt((setRotctldModel && setRotctldModel.value) || (setRotctldModel && setRotctldModel.dataset.saved), 10) || 0;
  const rotctldDeviceVal = (setRotctldDeviceManual && setRotctldDeviceManual.value.trim())
    || (setRotctldDevice && setRotctldDevice.value)
    || (setRotctldDevice && setRotctldDevice.dataset.saved)
    || '';
  const agEnabled = setEnableAg.checked;
  const agHostVal = setAgHost.value.trim();
  const agRadioPortVal = parseInt(setAgRadioPort.value, 10) || 1;
  const agBandMapVal = getAgBandMap();
  const tgxlEnabled = setEnableTgxl.checked;
  const tgxlHostVal = setTgxlHost.value.trim();
  const tgxlLabelsVal = { 1: setTgxlLabel1.value.trim(), 2: setTgxlLabel2.value.trim(), 3: setTgxlLabel3.value.trim() };
  const n1mmUdpEnabled = setEnableN1mmUdp.checked;
  const n1mmHostVal = setN1mmHost.value.trim() || '127.0.0.1';
  const n1mmPortVal = parseInt(setN1mmPort.value, 10) || 12060;
  const enableSplitEnabled = setEnableSplit.checked;
  const atuEnabled = setEnableAtu.checked;
  const verboseLogEnabled = setVerboseLog.checked;
  const lightIconEnabled = setLightIcon.checked;
  const disableAutoUpdate = setDisableAutoUpdate.checked;
  const telemetryEnabled = setEnableTelemetry.checked;
  const smartSdrSpotsEnabled = setSmartSdrSpots.checked;
  const smartSdrMaxAgeVal = parseInt(setSmartSdrMaxAge.value, 10) || 0;
  const smartSdrMaxSpotsVal = parseInt(setSmartSdrMaxSpots.value, 10) || 0;
  const tciSpotsEnabled = setTciSpots.checked;
  const tciHostVal = setTciHost.value.trim() || '127.0.0.1';
  const tciPortVal = parseInt(setTciPort.value, 10) || 50001;
  const tciMaxAgeVal = parseInt(setTciMaxAge.value, 10) || 0;
  // ECHOCAT access (lib/remote-access.js): remoteAccess is the setting;
  // enableRemote is saved as the derived boolean for its legacy readers.
  const remoteAccessVal = (setRemoteAccess && ['off', 'cloud', 'lan'].includes(setRemoteAccess.value)) ? setRemoteAccess.value : 'lan';
  const remoteEnabled = remoteAccessVal !== 'off';
  const remotePortVal = parseInt(setRemotePort.value, 10) || 7300;
  const remoteRequireTokenVal = setRemoteRequireToken.checked;
  const allowPairRequestsVal = setAllowPairRequests ? setAllowPairRequests.checked : true;
  const echocatMultiClientVal = setEchocatMultiClient ? setEchocatMultiClient.checked : false;
  const remoteTokenVal = setRemoteToken.value;
  const remotePttTimeoutVal = parseInt(setRemotePttTimeout.value, 10) || 180;
  const ssbOverDataVal = setSsbOverData.checked;
  const remoteCwEnabledVal = setRemoteCwEnabled.checked;
  const remoteStunVal = setRemoteStun.checked;
  // audioSourceVal is derived from the selected rig below (per-rig field) —
  // the select can't be trusted here: it reflects the last rig opened in the
  // editor (or the static default), not necessarily the active rig.
  const flexOnboardSpeakerVal = setFlexOnboardSpeaker ? setFlexOnboardSpeaker.checked : false;
  const swrGuardVal = setSwrGuard ? setSwrGuard.checked : true;
  const swrGuardMaxVal = setSwrGuardMax ? Math.min(10, Math.max(1.5, parseFloat(setSwrGuardMax.value) || 3)) : 3;
  const flexMultiflexVal = setFlexMultiflex ? setFlexMultiflex.checked : true;
  const cwKeyPortVal = setCwKeyPort.value || '';
  // Audio comes from the active rig (resolved after selectedRig below)
  // CW Keyer
  const cwKeyerEnabled = setEnableCwKeyer.checked;
  const cwKeyerTypeVal = setCwKeyerType.value;
  const cwKeyerModeVal = setCwKeyerMode.value;
  const cwWpmVal = parseInt(setCwWpm.value, 10) || 20;
  const cwSwapPaddlesVal = setCwSwapPaddles.checked;
  const cwMidiDeviceVal = setCwMidiDevice.value;
  const cwMidiDitNoteVal = parseInt(setCwMidiDitNote.value, 10);
  const cwMidiDahNoteVal = parseInt(setCwMidiDahNote.value, 10);
  const winKeyerPortVal = setWinKeyerPort.value || '';
  const wkPttLeadInVal = parseInt(setWkPttLeadIn.value, 10) || 0;
  const wkPttTailVal = parseInt(setWkPttTail.value, 10) || 0;
  const cwSidetoneVal = setCwSidetone.checked;
  const cwSidetonePitchVal = parseInt(setCwSidetonePitch.value, 10) || 600;
  const cwSidetoneVolumeVal = parseInt(setCwSidetoneVolume.value, 10);
  const cwBanksVal = readCwMacroEditor();
  const cwEsmEl = document.getElementById('set-cw-esm');
  const potaParksPath = setPotaParksPath.value.trim() || '';
  const hideWorkedParksEnabled = setHideWorkedParks.checked;
  const loggingEnabled = true; // always on; cloud sync is the choice
  const n1mmRstEnabled = setN1mmRst.checked;
  const adifLogPath = setAdifLogPath.value.trim() || '';
  const defaultPowerVal = LogTxPower.positiveWatts(setDefaultPower.value.trim()); // 0 = none (#523)
  const logFixedPowerVal = LogTxPower.positiveWatts(setLogFixedPower.value.trim()); // 0 = off (#837)
  const sendToLogbook = setSendToLogbook.checked;
  const logCommentTagsEnabled = setLogCommentTags ? setLogCommentTags.checked : true;
  const logbookTypeVal = setLogbookType.value;
  const logbookHostVal = setLogbookHost.value.trim() || '127.0.0.1';
  const logbookPortVal = parseInt(setLogbookPort.value, 10) || 0;

  // Apply rig selection from list
  const selectedRigRadio = document.querySelector('input[name="active-rig"]:checked');
  const selectedRigId = selectedRigRadio ? selectedRigRadio.value : '';
  const selectedRig = selectedRigId ? currentRigs.find(r => r.id === selectedRigId) : null;
  const rigTarget = selectedRig ? selectedRig.catTarget : null;
  // Mirror the selected rig's audio source into the global runtime value.
  // No rig selected → omit the key so the stored value is left untouched.
  const audioSourceVal = selectedRig ? rigAudioSourceOf(selectedRig) : undefined;
  // NO direct connectCat here (K3SBP storm, 2026-08-16): this full save also
  // triggers main's catRelevantChanged → connectCatSafe, and the two connect
  // paths RACED — duplicate SmartSDR clients fighting over the GUI-client
  // registration, plus an orphaned controller whose serial retry loop kept
  // hammering a dead COM port. Main's gate is the single reconnect
  // authority: it reconnects when the rig/target/rigs actually changed and
  // stays quiet otherwise (the same discipline that fixed the N4RDX
  // spot-toggle respawn crash on the main side — this was the renderer half).

  await window.api.saveSettings({
    rigs: winlinkStampRigAudio(currentRigs),
    activeRigId: selectedRigId || null,
    // The connection target rides with the selected rig. This save used to
    // send only activeRigId, so an edited rig (new id, same port) left the
    // global catTarget pointing at the old entry: "None" in the editor, COM15
    // still connecting (SP5GB, 1.11.7). None selected → the target is left
    // alone; the CAT pill's None is the explicit disconnect.
    ...(rigTarget ? { catTarget: rigTarget } : {}),
    grid: setGrid.value.trim(), // blank stays blank: no made-up location (a shorter first run)
    homeState: (document.getElementById('set-home-state') || {}).value || '',
    homeCounty: (document.getElementById('set-home-county') || {}).value || '',
    distUnit: setDistUnit.value,
    maxAgeMin: maxAgeVal,
    potaAgeLimit: !!(setPotaAgeLimit && setPotaAgeLimit.checked),
    maxDist: maxDistVal,
    dxDistanceHf: dxDistanceHfVal,
    dxDistanceVhf: dxDistanceVhfVal,
    sotaMaxAge: sotaMaxAgeVal,
    dxcMaxAge: dxcMaxAgeVal,
    refreshInterval: refreshIntervalVal,
    scanDwell: dwellVal,
    cwXit: cwXitVal,
    cwXitShiftVfo: cwXitShiftVfoVal,
    muteFlexCwSidetoneOnWinKeyer: muteFlexCwSidetoneWkVal,
    cwFilterWidth: cwFilterVal,
    ssbFilterWidth: ssbFilterVal,
    digitalFilterWidth: digitalFilterVal,
    watchlist: watchlistRaw,
    watchlistGroups: watchlistGroupsSave,
    respotTemplate: respotTemplateVal,
    wwffRespotTemplate: wwffRespotTemplateVal,
    llotaRespotTemplate: llotaRespotTemplateVal,
    wwbotaRespotTemplate: wwbotaRespotTemplateVal,
    dxRespotTemplate: dxRespotTemplateVal,
    respotPresets: respotPresetsVal,
    notifyPopup: notifyPopupEnabled,
    notifySound: notifySoundEnabled,
    notifyTimeout: notifyTimeoutVal,
    enablePota: potaEnabled,
    enableSota: sotaEnabled,
    enableWwff: wwffEnabled,
    enableLlota: llotaEnabled,
    enableWwbota: wwbotaEnabled,
    enableTiles: tilesEnabled,
    enableGma: gmaEnabled,
    enableParc: parcEnabled,
    enableQrz: qrzEnabled,
    contactWeather: setContactWeather.checked,
    qrzUsername: qrzUsername,
    qrzPassword: qrzPassword,
    qrzFullName: qrzFullNameEnabled,
    qrzLogbook: qrzLogbookEnabled,
    qrzApiKey: qrzApiKeyVal,
    enableCluster: clusterEnabled,
    enableCwSpots: cwSpotsEnabled,
    cwSpotsHost: (() => { const p = document.getElementById('set-cwspots-preset'); if (!p || p.value === 'custom') return (document.getElementById('set-cwspots-host') || {}).value || 'rbn.telegraphy.de'; return p.value.split(':')[0]; })(),
    cwSpotsPort: (() => { const p = document.getElementById('set-cwspots-preset'); if (!p || p.value === 'custom') return parseInt((document.getElementById('set-cwspots-port') || {}).value, 10) || 7000; return parseInt(p.value.split(':')[1], 10) || 7000; })(),
    cwSpotsMaxWpm: parseInt((document.getElementById('set-cwspots-max-wpm') || {}).value, 10) || 0,
    enableRbn: rbnEnabled,
    enableWsjtx: wsjtxEnabled,
    enablePskr: pskrEnabled,
    enablePskrMap: pskrMapEnabledVal,
    pskrUpload: setPskrUpload ? setPskrUpload.checked : false,
    pskrAntenna: setPskrAntenna ? setPskrAntenna.value.trim() : '',
    wsjtxPort: wsjtxPortVal,
    wsjtxHighlight: wsjtxHighlightEnabled,
    wsjtxAutoLog: wsjtxAutoLogEnabled,
    myCallsign: myCallsign,
    ownerCallsign: setOwnerCallsign ? setOwnerCallsign.value.trim().toUpperCase() : '',
    clusterNodes: clusterNodes,
    clusterSpotterContinents,
    clusterSpotterCqZones: clusterSpotterCqZonesStr,
    clusterSpotterItuZones: clusterSpotterItuZonesStr,
    netReminders: currentNetReminders,
    showBeacons: showBeaconsEnabled,
    showDxBar: showDxBarEnabled,
    enableClusterTerminal: clusterTerminalEnabled,
    colorblindMode: colorblindEnabled,
    wcagMode: wcagEnabled,
    colorRows: colorRowsEnabled,
    enableSolar: solarEnabled,
    showMeterBox: meterBoxVisible,
    showQsosToday: showQsosTodayVal, showHeaderKA, ...streakPill.readSettings(),
    enableBandActivity: bandActivityEnabled,
    showBearing: showBearingEnabled,
    enableSplitView: enableSplitViewVal,
    splitOrientation: splitOrientationVal,
    enableDxcc: dxccEnabled,
    cloudAnnouncements: document.getElementById('set-cloud-announcements').checked,
    enableFreedv: freedvEnabled,
    freedvUseDataMode: freedvUseDataModeVal,
    jtcatUseDataMode: jtcatUseDataModeVal,
    freedvForceSideband: freedvForceSidebandVal,
    enableAutoSstv: document.getElementById('set-enable-auto-sstv').checked,
    autoSstvInactivityMin: Math.max(5, Math.min(1440, parseInt(document.getElementById('set-auto-sstv-min').value) || 90)),
    idleRxMode: ['wspr', 'psk31', 'js8', 'jtty', 'aprs'].includes(document.getElementById('set-idle-rx-mode').value) ? document.getElementById('set-idle-rx-mode').value : 'sstv',
    idleWsprBandHop: document.getElementById('idle-wspr-band-hop').checked,
    idleWsprBand: document.getElementById('set-idle-wspr-band').value || '20m',
    idlePskBand: document.getElementById('set-idle-psk-band').value || '20m',
    sstvPostProcess: document.getElementById('set-sstv-post-process').checked,
    enableIdlePause: document.getElementById('set-enable-idle-pause').checked,
    idlePauseMin: parseInt(document.getElementById('set-idle-pause-min').value) || 20,
    launchAtStartup: document.getElementById('set-launch-at-startup').checked,
    sotaUpload: sotaUploadEnabled,
    sotaUsername: sotaUsernameVal,
    sotaPassword: sotaPasswordVal,
    lotwEnable: setLotwEnable.checked,
    lotwAutoUpload: setLotwAutoUpload.checked,
    lotwStationLocation: setLotwLocation.value || '',
    lotwCertPassword: setLotwPassword.value || '',
    tqslPath: setLotwTqslPath.value.trim(),
    lotwLogin: setLotwLogin.value.trim(),
    lotwPassword: setLotwWebPassword.value || '',
    clublogEnable: setClublogEnable.checked,
    clublogEmail: setClublogEmail.value.trim(),
    clublogPassword: setClublogPassword.value || '',
    clublogCallsign: setClublogCallsign.value.trim().toUpperCase(),
    licenseClass: licenseClassVal,
    hideOutOfBand: hideOob,
    hideWorked: hideWorkedEnabled,
    tuneClick: tuneClickEnabled,
    qsoChime: setQsoChime ? setQsoChime.value : 'off',
    ...readSoundsPane(), // #1041 Settings > Sounds
    enableRotor: rotorEnabledVal,
    rotorType: rotorTypeVal,
    rotorMode: rotorModeVal,
    rotorBandsOnly: setRotorBandsOnly ? setRotorBandsOnly.checked : false,
    rotorBands: rotorBandsToSave(),
    rotorHost: rotorHostVal,
    rotorPort: rotorPortVal,
    rotorSerialPath: rotorSerialPathVal,
    rotctldLaunch: setRotctldLaunch ? setRotctldLaunch.checked : true,
    rotctldModel: rotctldModelVal,
    rotctldDevice: rotctldDeviceVal,
    rotctldBaud: parseInt(setRotctldBaud && setRotctldBaud.value, 10) || 9600,
    rotctldConf: setRotctldConf ? setRotctldConf.value.trim() : '',
    rotctldHost: (setRotctldHost && setRotctldHost.value.trim()) || '127.0.0.1',
    rotctldPort: parseInt(setRotctldPort && setRotctldPort.value, 10) || 4533,
    enableAntennaGenius: agEnabled,
    agHost: agHostVal,
    agRadioPort: agRadioPortVal,
    agBandMap: agBandMapVal,
    enableTgxl: tgxlEnabled,
    tgxlHost: tgxlHostVal,
    tgxlLabels: tgxlLabelsVal,
    enableN1mmUdp: n1mmUdpEnabled,
    ...(document.getElementById('set-enable-logger-cat') ? { enableLoggerCat: document.getElementById('set-enable-logger-cat').checked, loggerCatPort: parseInt(document.getElementById('set-logger-cat-port').value, 10) || 4535 } : {}),
    ...(document.getElementById('set-logger-cat-lan-tx') ? { loggerCatLanTx: document.getElementById('set-logger-cat-lan-tx').checked } : {}),
    n1mmHost: n1mmHostVal,
    n1mmPort: n1mmPortVal,
    enableSplit: enableSplitEnabled,
    enableAtu: atuEnabled,
    verboseLog: verboseLogEnabled,
    lightIcon: lightIconEnabled,
    linuxNativeFrame: setLinuxNativeFrame.checked,
    potaParksPath: potaParksPath,
    potaActivationsPath: setPotaActivationsPath ? (setPotaActivationsPath.value.trim() || '') : '',
    hideWorkedParks: hideWorkedParksEnabled,
    enableLogging: loggingEnabled,
    enableBannerLogger: setEnableBannerLogger.checked,
    n1mmRst: n1mmRstEnabled,
    logCommentTags: logCommentTagsEnabled,
    jtcatLogComment: setJtcatLogComment ? setJtcatLogComment.checked : true,
    adifLogPath: adifLogPath,
    defaultPower: defaultPowerVal || null,
    defaultPowerSet: defaultPowerVal > 0, // a typed 100 is the operator's, not the old untouched default
    logFixedPower: logFixedPowerVal || null,
    sendToLogbook: sendToLogbook,
    logbookType: logbookTypeVal,
    logbookHost: logbookHostVal,
    logbookPort: logbookPortVal,
    log4omWsjtxBinary: setLog4omWsjtxBinary.checked,
    n3fjpPull: !!(setN3fjpPull && setN3fjpPull.checked),
    n3fjpCallInProgress: !!(setN3fjpCallInProgress && setN3fjpCallInProgress.checked),
    wavelogUrl: setWavelogUrl.value.trim(),
    wavelogApiKey: setWavelogApiKey.value.trim(),
    wavelogStationId: setWavelogStationId.value.trim(),
    extraUdpEnabled: setExtraUdp.checked,
    forwardSyncedQsos: setForwardSyncedQsos ? setForwardSyncedQsos.checked : true,
    extraUdpDecodes: setExtraUdpDecodes ? setExtraUdpDecodes.checked : true,
    extraUdpHost: setExtraUdpHost.value.trim() || '127.0.0.1',
    extraUdpPort: parseInt(setExtraUdpPort.value, 10) || 2237,
    extraUdpFormat: setExtraUdpFormat.value || 'wsjtx',
    disableAutoUpdate: disableAutoUpdate,
    enableTelemetry: telemetryEnabled,
    // The look picker saves as it is picked; Save writes the same (#376).
    ...(window.AppTheme ? window.AppTheme.settingsFor(_themeState, _systemDark()) : {}),
    panadapterSyncTable: setPanadapterSyncTable.checked,
    panadapterPota:      setPanadapterPota.checked,
    panadapterSota:      setPanadapterSota.checked,
    panadapterWwff:      setPanadapterWwff.checked,
    panadapterLlota:     setPanadapterLlota.checked,
    panadapterWwbota:    setPanadapterWwbota ? setPanadapterWwbota.checked : undefined,
    panadapterCluster:   setPanadapterCluster.checked,
    panadapterRbn:       setPanadapterRbn.checked,
    panadapterCwSpots:   setPanadapterCwSpots.checked,
    panadapterPskr:      setPanadapterPskr.checked,
    panadapterWsjtx:     setPanadapterWsjtx.checked,
    smartSdrSpots: smartSdrSpotsEnabled,
    smartSdrMaxAge: smartSdrMaxAgeVal,
    smartSdrMaxSpots: smartSdrMaxSpotsVal,
    // The whole list, rows 4+ included (main derives the 3 legacy slot
    // keys from it). Sending only the slots could never add a fourth SDR.
    kiwiSdrList: collectKiwiSdrRows(),
    tciSpots: tciSpotsEnabled,
    tciHost: tciHostVal,
    tciPort: tciPortVal,
    tciMaxAge: tciMaxAgeVal,
    ...(setWinlinkEnable ? {
      enableWinlink: setWinlinkEnable.checked,
      winlinkPassword: setWinlinkPassword.value,
      winlinkTelnetAutoCheck: setWinlinkAutoCheck.checked,
      winlinkTelnetAutoCheckMin: Math.max(10, Math.min(240, parseInt(setWinlinkAutoCheckMin.value, 10) || 30)),
      winlinkArdopBw: parseInt(setWinlinkArdopBw.value, 10) || 500,
      ...(setWinlinkArdopArqTimeout ? { winlinkArdopArqTimeout: Math.max(90, Math.min(180, parseInt(setWinlinkArdopArqTimeout.value, 10) || 120)) } : {}),
      winlinkVaraBw: parseInt(setWinlinkVaraBw.value, 10) || 2300,
      winlinkPacketModem: parseInt(setWinlinkPacketModem.value, 10) === 9600 ? 9600 : 1200,
      ...(setWinlinkPacketTxDelay ? { winlinkPacketTxDelayMs: packetTimingMs(setWinlinkPacketTxDelay.value, 500, 50, 1000) } : {}),
      ...(setWinlinkPacketTxTail ? { winlinkPacketTxTailMs: packetTimingMs(setWinlinkPacketTxTail.value, 200, 10, 500) } : {}),
      winlinkVaraPort: parseInt(setWinlinkVaraPort.value, 10) || 8300,
      ...(winlinkVaraSection ? {
        enableVaraHf: setVaraHfEnable.checked,
        enableVaraFm: setVaraFmEnable.checked,
        winlinkVaraHfPath: setVaraHfPath.value.trim(),
        winlinkVaraFmPath: setVaraFmPath.value.trim(),
        winlinkVaraFmPort: parseInt(setVaraFmPort.value, 10) || 8310,
        ...(setVaraHfHost ? { winlinkVaraHost: setVaraHfHost.value.trim() } : {}),
        ...(setVaraFmHost ? { winlinkVaraFmHost: setVaraFmHost.value.trim() } : {}),
        winlinkVaraAutoLaunch: setVaraAutoLaunch.checked,
        ...(setVaraHfMercury ? { winlinkVaraIsMercury: setVaraHfMercury.checked } : {}),
      } : {}),
      winlinkSessionCapMin: Math.max(10, Math.min(60, parseInt(setWinlinkCap.value, 10) || 30)),
      winlinkPrediction: setWinlinkPrediction ? setWinlinkPrediction.checked : true,
      ...(setWinlinkServiceCodes ? { winlinkServiceCodes: setWinlinkServiceCodes.value } : {}),
      ...(setWinlinkDeletedDays ? { winlinkDeletedDays: Number(setWinlinkDeletedDays.value) } : {}),
      winlinkAutoRetry: setWinlinkAutoRetry ? setWinlinkAutoRetry.checked : true,
      winlinkRecordModemAudio: setWinlinkRecordAudio ? setWinlinkRecordAudio.checked : false,
      winlinkPatPath: setWinlinkPatPath.value.trim(),
    } : {}),
    ...(setMercuryEnable ? {
      enableMercury: setMercuryEnable.checked,
      mercuryPath: setMercuryPath.value.trim(),
      mercurySoundSystem: setMercurySound.value,
      mercuryInputDevice: setMercuryIn.value.trim(),
      mercuryOutputDevice: setMercuryOut.value.trim(),
      mercuryBw: window.MercuryOffer.bandwidthChoice(setMercuryBw.value),
      mercuryTxGainDb: parseFloat(setMercuryTxGain.value) || 0,
      mercuryListen: setMercuryListen.checked,
      mercuryBasePort: window.MercuryOffer.portChoice(setMercuryPort.value, mercurySavedPort),
    } : {}),
    enableCwKeyer: cwKeyerEnabled,
    cwKeyerType: cwKeyerTypeVal,
    cwKeyerMode: cwKeyerModeVal,
    cwWpm: cwWpmVal,
    cwSwapPaddles: cwSwapPaddlesVal,
    cwMidiDevice: cwMidiDeviceVal,
    cwMidiDitNote: cwMidiDitNoteVal,
    cwMidiDahNote: cwMidiDahNoteVal,
    winKeyerPort: winKeyerPortVal,
    wkPttLeadIn: wkPttLeadInVal,
    wkPttTail: wkPttTailVal,
    cwSidetone: cwSidetoneVal,
    cwSidetonePitch: cwSidetonePitchVal,
    cwSidetoneVolume: cwSidetoneVolumeVal,
    cwMacros: cwBanksVal.sp,      // the Hunter (S&P) bank; phones read it as remoteCwMacros
    cwMacrosRun: cwBanksVal.run,  // the Activator (Run) bank (#741)
    cwEsmEnabled: !!(cwEsmEl && cwEsmEl.checked), // Enter Sends Message: off unless the operator turns it on
    hotkeys: hotkeyBindings,
    enableRemote: remoteEnabled,
    remoteAccess: remoteAccessVal,
    remotePort: remotePortVal,
    remoteRequireToken: remoteRequireTokenVal,
    allowPairRequests: allowPairRequestsVal,
    echocatMultiClient: echocatMultiClientVal,
    remoteToken: remoteTokenVal,
    remotePttTimeout: remotePttTimeoutVal,
    echocatPairHost: setEchocatPairHost ? setEchocatPairHost.value.trim() : '',
    echocatTlsCertPath: setEchocatTlsCertPath ? setEchocatTlsCertPath.value.trim() : '',
    echocatTlsKeyPath: setEchocatTlsKeyPath ? setEchocatTlsKeyPath.value.trim() : '',
    ssbOverData: ssbOverDataVal,
    remoteCwEnabled: remoteCwEnabledVal,
    remoteStun: remoteStunVal,
    ...(audioSourceVal !== undefined ? { audioSource: audioSourceVal } : {}),
    flexOnboardSpeaker: flexOnboardSpeakerVal,
    flexMultiflex: flexMultiflexVal,
    swrGuard: swrGuardVal,
    swrGuardMax: swrGuardMaxVal,
    cwKeyPort: cwKeyPortVal,
    // No rig selected → leave the stored devices alone (as audioSource does):
    // writing '' here made every capture path open the system default input.
    ...(selectedRig ? { remoteAudioInput: selectedRig.remoteAudioInput || '', remoteAudioOutput: selectedRig.remoteAudioOutput || '' } : {}),
    appMode: document.querySelector('input[name="set-app-mode"]:checked')?.value || 'hunter',
  });
  // Reflect the Mercury enable state in the More ▾ menu without a reload.
  var mercuryViewBtn = document.getElementById('view-mercury-btn');
  // mercuryChatWindow has no switch in Settings: read it back from main.
  if (mercuryViewBtn && setMercuryEnable) mercuryViewBtn.classList.toggle('hidden', !window.MercuryOffer.chatWindowOffered(await window.api.getSettings()));
  var winlinkViewBtn = document.getElementById('view-winlink-btn');
  if (winlinkViewBtn) winlinkViewBtn.classList.remove('hidden');
  grid = setGrid.value.trim();
  distUnit = setDistUnit.value;
  maxAgeMin = maxAgeVal;
  potaAgeLimit = !!(setPotaAgeLimit && setPotaAgeLimit.checked);
  maxDistMi = maxDistVal;
  dxDistanceHf = dxDistanceHfVal;
  dxDistanceVhf = dxDistanceVhfVal;
  sotaMaxAgeMin = sotaMaxAgeVal;
  dxcMaxAgeMin = dxcMaxAgeVal;
  scanDwell = dwellVal;
  watchlist = parseWatchlist(watchlistRaw);
  // Hot-update the in-memory groups + lookup so the table reflects the
  // change immediately, without needing a reload. Main's response push
  // (watchlist-groups-updated) will reconcile remoteEntries when the
  // refetch completes if any URL changed.
  watchlistGroups = watchlistGroupsSave.map((g, i) => ({
    name: g.name,
    color: /^#[0-9a-f]{6}$/i.test(g.color) ? g.color : ['#ffa726','#82b1ff','#b388ff'][i],
    emoji: g.emoji,
    url: g.url,
    callsigns: g.callsigns,
    remoteEntries: g.remoteEntries || [],
    lastFetchedAt: g.lastFetchedAt || 0,
    lastFetchError: g.lastFetchError || '',
  }));
  rebuildWatchlistGroupLookup();
  enablePota = potaEnabled;
  enableSota = sotaEnabled;
  enableWwff = wwffEnabled;
  enableLlota = llotaEnabled;
  enableTiles = tilesEnabled;
  enableGma = gmaEnabled;
  enableParc = parcEnabled;
  enableCluster = clusterEnabled;
  enableRbn = rbnEnabled;
  enablePskr = pskrEnabled;
  enablePskrMap = pskrMapEnabledVal;
  // Refresh cluster spotter-origin filter cache from the values we just saved
  // so the new filter applies on the next getFiltered() pass without waiting
  // for the next settings broadcast.
  applyClusterSpotterFilters({
    clusterSpotterContinents,
    clusterSpotterCqZones: clusterSpotterCqZonesStr,
    clusterSpotterItuZones: clusterSpotterItuZonesStr,
  });
  enableRemote = remoteEnabled;
  enableWsjtx = wsjtxEnabled;
  updateWsjtxStatusVisibility();
  updateRbnButton();
  updateSettingsConnBar(); // myCallsign change can flip RBN/PSKR chip visibility
  updateDirectoryButton();
  invalidateCwMacroCache();
  updateCwMacroBar();
  // Sync rotor quick-toggle visibility
  rotorConfigured = !!rotorEnabledVal;
  quickRotorLabel.classList.toggle('hidden', !rotorConfigured);
  quickRotorDivider.classList.toggle('hidden', !rotorConfigured);
  // When enabling rotor config, default rotorActive to on
  if (rotorEnabledVal) quickRotor.checked = true;
  spotsTable.classList.toggle('no-source-tint', !colorRowsEnabled);
  applyColorblindMode(colorblindEnabled);
  applyWcagMode(wcagEnabled);
  window.api.sendColorblindMode(colorblindEnabled);
  window.api.sendWcagMode(wcagEnabled);
  enableSolar = solarEnabled;
  enableBandActivity = bandActivityEnabled;
  updateBandActivityVisibility();
  showBearing = showBearingEnabled;
  updateBearingVisibility();
  enableSplitView = enableSplitViewVal;
  splitOrientation = splitOrientationVal;
  // If split view was just disabled and both are showing, switch to table only
  if (!enableSplitView && showTable && showMap) {
    showMap = false;
    currentView = 'table';
  }
  if (showTable || showMap) updateViewLayout();
  qrzFullName = qrzFullNameEnabled;
  enableLogging = loggingEnabled;
  enableBannerLogger = setEnableBannerLogger.checked;
  n1mmRst = n1mmRstEnabled;
  applyRstMode();
  defaultPower = defaultPowerVal;
  fixedLogPower = logFixedPowerVal;
  updateLoggingVisibility();
  updateBannerLoggerVisibility();
  applyTheme();
  broadcastPopoutTheme(_popoutThemePayload());
  enableDxcc = dxccEnabled;
  licenseClass = licenseClassVal;
  hideOutOfBand = hideOob;
  hideWorked = hideWorkedEnabled;
  hideWorkedParks = hideWorkedParksEnabled;
  tuneClick = tuneClickEnabled;
  enableSplit = enableSplitEnabled;
  updateSplitIndicator();
  catLogToggleBtn.classList.toggle('hidden', !verboseLogEnabled);
  if (!verboseLogEnabled) {
    catLogPanel.classList.add('hidden');
    catLogToggleBtn.classList.remove('active');
    document.body.classList.remove('cat-log-open');
  }
  activeRigName = selectedRig ? selectedRig.name : '';
  activeRigCatLabel = selectedRig ? (selectedRig.catLabel || '') : '';
  refreshCatPillLabel();
  updateDxccButton();
  updateHeaders();
  saveFilters();
  syncSpotsPanel();
  // App mode switch
  const newAppMode = document.querySelector('input[name="set-app-mode"]:checked')?.value || 'hunter';
  if (newAppMode !== appMode) {
    setAppMode(newAppMode);
  }
  settingsDialog.close();
  render();
  // Update home marker if map is initialized
  if (map) updateHomeMarker();
  if (rbnMap) updateRbnHomeMarker();
  // Update pop-out map home marker
  if (popoutOpen) window.api.sendPopoutHome({ grid: document.getElementById('set-grid').value });
}
