// VARA's settings: its ports, the PC it runs on, where the program is, and writing its sound devices. Starting VARA for a session stays in main.js.
const fs = require('fs');
const path = require('path');
const ArdopProcess = require('../lib/ardop-process');
const VaraProcess = require('../lib/vara-process');
const VaraSetup = require('../lib/vara-setup');
const WinlinkPat = require('../lib/winlink-pat');

module.exports = function startWinlinkVara({
  ipcMain, settingsOwner, saveSettings, winlinkActiveRig, _findBinary, findArdop, winlinkAutoAudio, listArdopDevices, winlinkLog,
  winlinkVaraReady, winlinkPush,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

function _winlinkVaraPort() {
  const n = parseInt(settings.winlinkVaraPort, 10);
  return n > 0 && n < 65536 ? n : WinlinkPat.PAT_DEFAULTS.varaPort;
}
/** Where the operator's VARA runs (#287): 127.0.0.1 unless they named another computer. */
function _winlinkVaraHost(kind) { return VaraProcess.varaHostFor(settings, kind); }
/** A typed host that is not a computer name or address ('' when fine). */
function _winlinkVaraHostBad(kind) {
  const raw = kind === 'fm' ? settings.winlinkVaraFmHost : settings.winlinkVaraHost;
  return raw != null && String(raw).trim() && !VaraProcess.normalizeVaraHost(raw) ? String(raw).slice(0, 60) : '';
}
/** POTACAT starts VARA only on Windows, for a copy on this PC (#287). */
function _winlinkVaraLaunches(kind) { return VaraProcess.canLaunchVara({ platform: process.platform, host: _winlinkVaraHost(kind) }); }
function _winlinkVaraFmPort() {
  const n = parseInt(settings.winlinkVaraFmPort, 10);
  return n > 0 && n < 65536 ? n : WinlinkPat.PAT_DEFAULTS.varaFmPort;
}
/** POTACAT's own serial ports (CAT, separate PTT, CW key): VARA must never name one. */
function winlinkPotacatComPorts() {
  const rig = winlinkActiveRig();
  const out = [];
  for (const t of [settings.catTarget, rig && rig.catTarget]) {
    if (!t) continue;
    for (const k of ['path', 'serialPort', 'pttPort']) if (t[k]) out.push(String(t[k]));
  }
  if (settings.cwKeyPort) out.push(String(settings.cwKeyPort));
  return [...new Set(out.map((p) => VaraSetup.comPortName(p)).filter(Boolean))];
}

/** The operator turned this VARA on (the old hidden `winlinkShowVara` switch counts as VARA HF on). */
function _winlinkVaraEnabled(kind) {
  if (kind === 'fm') return settings.enableVaraFm === true;
  if (settings.enableVaraHf != null) return settings.enableVaraHf === true;
  return settings.winlinkShowVara === true;
}
function _turnVaraOn(kind) { if (kind === 'fm') settings.enableVaraFm = true; else settings.enableVaraHf = true; }
/** The program path in Settings, '' when it is left to POTACAT. */
function _winlinkVaraPath(kind) { return String((kind === 'fm' ? settings.winlinkVaraFmPath : settings.winlinkVaraHfPath) || ''); }
function _setVaraPath(kind, p) { if (kind === 'fm') settings.winlinkVaraFmPath = p; else settings.winlinkVaraHfPath = p; }
function findVara(kind) {
  return _findBinary(VaraProcess.varaPathCandidates({ settings, kind }), VaraProcess.varaBinaryName(kind));
}

/**
 * VARA configured FROM THE RADIO (lib/vara-setup.js has the rules; Casey
 * 2026-10-23: "part of the rig control layer, all VARA settings
 * pre-configured based on the radio"). The rig's audio source decides the
 * route: a network-audio rig (Flex Direct, Icom Network) gets the two
 * virtual cables; every other rig has VARA open its own sound card, the
 * devices POTACAT's ARDOP pick already resolved. PTT is VOX always. VARA's
 * ini is written only while VARA is closed (it rewrites the file at exit),
 * after a backup, on named lines only. Runs from the Settings button (with
 * the renderer's device list and the rig's device labels), before a session
 * starts VARA, and on a rig switch — so VARA matches the radio in use.
 * @returns {Promise<{ok, route?, plan?, iniChanged?, bin?, port?, kept?, error?, step?}>} kept: what was saved on which radio, and in Settings
 */
async function winlinkVaraConfigure({ kind: k, devices, inputLabel, outputLabel, quiet } = {}) {
  const kind = k === 'fm' ? 'fm' : 'hf';
  const name = VaraProcess.varaName(kind);
  if (process.platform !== 'win32') return { ok: false, error: `${name} runs on Windows only` };
  const bin = findVara(kind);
  if (!bin.found) return { ok: false, step: 'program', error: `${name} is not installed (looked for ${VaraProcess.varaBinaryName(kind)} in the usual places). Install it from rosmodem.wordpress.com, or set its path below, then click again.` };
  let rig = winlinkActiveRig();
  const before = (rig && rig.modemCable) || null;
  const wasOn = _winlinkVaraEnabled(kind), pathBefore = _winlinkVaraPath(kind);
  const { route, why } = VaraSetup.varaRouteFor({ audioSource: settings.audioSource });
  let plan;
  if (route === 'direct') {
    const a = await winlinkAutoAudio({ inputLabel, outputLabel });
    plan = VaraSetup.planDirect({ capture: a && a.ok && a.capture, playback: a && a.ok && a.playback });
    if (!plan.ok) return { ok: false, step: 'devices', error: (a && a.error ? a.error + '. ' : '') + plan.advice };
    // VARA's names come from a LIVE MME listing, saved labels included: a
    // renderer label is not the name VARA compares (n5xhi 2026-11-04).
    let mme = null;
    try { if (findArdop().found) { const l = await listArdopDevices(); if (l && l.ok) mme = l.devices; } } catch { mme = null; }
    const avoid = (rig && rig.varaMissingNames && rig.varaMissingNames[kind]) || null;
    const names = VaraSetup.resolveDirectNames({ capture: plan.capture, playback: plan.playback, mme, avoid });
    if (!names.ok) { winlinkLog(`${name}: sound devices not written — ${names.advice}`); return { ok: false, step: 'devices', error: names.advice }; }
    for (const s of names.substituted) winlinkLog(`${name}: VARA reported "${s.from}" missing last time — using the next closest ${s.side === 'input' ? 'recording' : 'playback'} device it lists, "${s.to}"`);
    plan.vara = { inputName: names.inputName, outputName: names.outputName, fromListing: true };
  } else {
    if (Array.isArray(devices) && devices.length) {
      // VARA's names come from the same kind of listing VARA uses (MME, via
      // ardopcf); the renderer's labels only identify the cables.
      let mme = null;
      try { if (findArdop().found) { const l = await listArdopDevices(); if (l && l.ok) mme = l.devices; } } catch { mme = null; }
      plan = VaraSetup.planCables(devices, { mme });
      if (plan.ok && !plan.vara.fromListing) winlinkLog(`${name}: no MME device listing — VARA's device names are the Windows labels cut to 31 characters (check VARA's SoundCard menu if it says a device is missing)`);
    } else {
      plan = VaraSetup.planCablesFromSaved(rig && rig.modemCable);
    }
    if (!plan.ok) return { ok: false, step: 'cables', found: plan.found, error: plan.advice };
  }
  const port = kind === 'fm' ? _winlinkVaraFmPort() : _winlinkVaraPort();
  const probe = await VaraProcess.probeVaraPort(port, { timeoutMs: 1500 });
  if (probe.ok) return { ok: false, step: 'running', route, plan, error: `${name} is running. Close it (its settings file is written only while it is closed), then click Set up again.` };
  // Settings may have been saved during the waits above: from here on, the radio as it is saved now.
  if (rig) {
    const now = VaraSetup.radioForCables({ name, rigs: settings.rigs, id: rig.id, before, cable: route === 'cable' ? plan.potacat : null });
    if (!now.rig) return { ok: false, step: 'radio', error: now.error };
    rig = now.rig;
  }
  // VARA's own settings file, beside the program.
  const iniPath = path.join(path.dirname(bin.path), kind === 'fm' ? 'VARAFM.ini' : 'VARA.ini');
  let iniText = '';
  try { iniText = fs.readFileSync(iniPath, 'utf8'); } catch { iniText = ''; }
  // Port lines are never rewritten: VARA FM read a blanked one as COM0 and
  // put up a box nobody can click from ECHOCAT (#183). A line naming one of
  // POTACAT's own ports is reported here and the launch is refused with
  // advice (winlinkVaraReady); VARA FM's PTT option is the operator's.
  const patched = VaraSetup.planVaraIniPatch(iniText, { inputName: plan.vara.inputName, outputName: plan.vara.outputName, port, ownPorts: winlinkPotacatComPorts(), pttVia: VaraSetup.varaPttViaFor(kind), kind });
  const portClash = VaraSetup.describePortConflicts(name, patched.conflicts);
  if (portClash) winlinkLog(portClash.replace(/^.*? was not started: /, `${name}: `));
  const noPort = VaraSetup.describeNoPort(name, VaraSetup.varaIniNoPortValues(patched.text));
  if (noPort) winlinkLog(noPort);
  if (patched.changes.length) {
    try {
      if (iniText) fs.copyFileSync(iniPath, iniPath + '.potacat-' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak');
      fs.writeFileSync(iniPath, patched.text);
    } catch (e) {
      return { ok: false, step: 'ini', error: `Could not write ${iniPath}: ${e.message}. Set VARA's SoundCard to ${plan.vara.inputName} / ${plan.vara.outputName} and PTT to VOX by hand.` };
    }
    winlinkLog(`${name} configured for ${rig && rig.name ? rig.name : 'the radio'} (${route}: ${why}) — wrote ${iniPath}: ${patched.changes.map((c) => c.section + '.' + c.key + '=' + c.to).join(', ')}`);
  } else if (!quiet) {
    winlinkLog(`${name} already matches ${rig && rig.name ? rig.name : 'the radio'} (${route})`);
  }
  // POTACAT's side, saved on the rig: the cable ends it opens (cable route) or none (direct).
  if (rig) {
    if (route === 'cable') {
      rig.modemCable = { inputId: plan.potacat.inputId, outputId: plan.potacat.outputId, inputLabel: plan.potacat.inputLabel, outputLabel: plan.potacat.outputLabel, varaInputName: plan.vara.inputName, varaOutputName: plan.vara.outputName };
    } else {
      rig.modemCable = null;
    }
  }
  // Turned off or emptied by hand during the waits above: that stays.
  const turnOn = !wasOn || _winlinkVaraEnabled(kind);
  const fillPath = !pathBefore && !_winlinkVaraPath(kind) ? bin.path || '' : '';
  if (turnOn) _turnVaraOn(kind);
  if (fillPath) _setVaraPath(kind, fillPath);
  saveSettings(settings);
  if (route === 'cable') winlinkLog(`${name} cables — radio→VARA ${plan.toVara.name} (POTACAT plays ${plan.potacat.outputLabel}; VARA records "${plan.vara.inputName}"), VARA→radio ${plan.fromVara.name} (VARA plays "${plan.vara.outputName}"; POTACAT records ${plan.potacat.inputLabel})`);
  return { ok: true, route, plan, iniChanged: !!patched.changes.length, bin, port, kept: { radio: rig && { id: rig.id, before, cable: rig.modemCable }, turnedOn: !wasOn, filledPath: fillPath } };
}

/** The Settings button: configure for this radio, start VARA, read its log for the verdict. */
async function winlinkVaraSetup({ kind: k, devices, inputLabel, outputLabel } = {}) {
  const kind = k === 'fm' ? 'fm' : 'hf';
  const name = VaraProcess.varaName(kind);
  // A VARA on another computer (#287) is set up there, by its operator: this
  // button writes the settings of a VARA on this PC only.
  if (!_winlinkVaraLaunches(kind)) {
    return { ok: false, step: 'remote', error: `${name} is set to run on another computer (${_winlinkVaraHost(kind)}). Set it up on that computer: its TCP port, and PTT set to VOX. To use ${name} on this PC instead, clear the Host box and save.` };
  }
  const c = await winlinkVaraConfigure({ kind, devices, inputLabel, outputLabel });
  if (!c.ok) return c;
  const { plan, bin, port } = c;
  const { radio, turnedOn, filledPath } = c.kept;
  // Settings saved while VARA started put back what it showed: the cables found, the box and the program path go in again. '' or why not.
  const keepAgain = () => {
    let notKept = '';
    if (radio) {
      const now = VaraSetup.radioForCables({ name, rigs: settings.rigs, ...radio, running: true });
      if (!now.rig) notKept = now.error;
      else if (JSON.stringify(now.rig.modemCable) !== JSON.stringify(radio.cable)) { now.rig.modemCable = radio.cable; saveSettings(settings); }
    }
    if (turnedOn && !_winlinkVaraEnabled(kind)) { _turnVaraOn(kind); saveSettings(settings); }
    if (filledPath && !_winlinkVaraPath(kind)) { _setVaraPath(kind, filledPath); saveSettings(settings); }
    return notKept;
  };
  // What is saved now, for the Settings page to show and keep: its next Save sends its own copy.
  const saved = () => {
    const rig = radio && (settings.rigs || []).find((r) => r && r.id === radio.id);
    return { cable: radio ? (rig && rig.modemCable) || null : plan.potacat || null, rigId: radio ? radio.id : null, on: _winlinkVaraEnabled(kind), path: _winlinkVaraPath(kind) };
  };
  const failed = (step, ...why) => ({ ok: false, step, error: why.filter(Boolean).join(' '), ...saved() });
  let version = '';
  const launchedAt = Date.now();
  try {
    await winlinkVaraReady(VaraProcess.varaModeId(kind), { configured: true });
    const p2 = await VaraProcess.probeVaraPort(port, { timeoutMs: 1500 });
    version = (p2 && p2.version) || '';
  } catch (e) {
    return failed('start', e.message, keepAgain());
  }
  // VARA checks its devices within ~10 s of starting and complains in its log
  // (older builds every 10 s). Only lines written after THIS launch count.
  await new Promise((r) => setTimeout(r, 12000));
  const notKept = keepAgain();
  let problem = '';
  try {
    const logPath = path.join(path.dirname(bin.path), kind === 'fm' ? 'VARAFM.log' : 'VARAHF.log');
    const st = fs.statSync(logPath);
    if (st.mtimeMs >= launchedAt - 2000) {
      const fd = fs.openSync(logPath, 'r');
      const len = Math.min(st.size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      const tail = buf.toString('utf8');
      problem = VaraSetup.varaLogDeviceProblem(tail, launchedAt);
      const portProblem = VaraSetup.varaLogPortProblem(tail, launchedAt);
      if (portProblem) problem = problem ? problem + ' ' + portProblem : portProblem;
      // Direct route: remember the names VARA refused, so the next setup (with
      // VARA closed) writes the next closest name it lists — one retry, logged.
      const miss = VaraSetup.varaLogMissingSides(tail, launchedAt);
      const rig = winlinkActiveRig();
      if (c.route === 'direct' && rig && (miss.input || miss.output)) {
        const prev = (rig.varaMissingNames && rig.varaMissingNames[kind]) || { input: [], output: [] };
        const tried = (prev.input || []).length + (prev.output || []).length;
        const next = {
          input: miss.input ? [...new Set([...(prev.input || []), plan.vara.inputName])] : (prev.input || []),
          output: miss.output ? [...new Set([...(prev.output || []), plan.vara.outputName])] : (prev.output || []),
        };
        if (!tried) {
          rig.varaMissingNames = { ...(rig.varaMissingNames || {}), [kind]: next };
          saveSettings(settings);
          problem += ` POTACAT will try the next closest device name ${name} lists: close ${name}, then click Set up again.`;
        }
      } else if (rig && rig.varaMissingNames && rig.varaMissingNames[kind] && !problem) {
        delete rig.varaMissingNames[kind];
        saveSettings(settings);
      }
    }
  } catch { /* no log yet: nothing to report */ }
  if (problem || notKept) {
    const r = failed(problem ? 'devices' : 'radio', problem, notKept);
    winlinkLog(`${name} setup: ${r.error}`);
    return r;
  }
  const text = VaraSetup.describeSetup({ kind, plan, path: bin.path, port, version, iniChanged: c.iniChanged });
  winlinkLog(`${name} setup: ${text}`);
  winlinkPush();
  return { ok: true, route: c.route, text, ...saved(), version };
}

// The mail window's own messages, answered here. Called by main.js at start.
function register() {
  // The operator's own VARA: where it is, and whether it answers (Settings "Find" / "Test").
  ipcMain.handle('winlink-vara-find', async (_e, /** @type {any} */ o = {}) => {
    const kind = o.kind === 'fm' ? 'fm' : 'hf';
    // The fields as typed (Settings "Test" before Save), else the saved ones.
    const typedPort = parseInt(o.port, 10);
    const port = typedPort > 0 && typedPort < 65536 ? typedPort : (kind === 'fm' ? _winlinkVaraFmPort() : _winlinkVaraPort());
    const host = o.host != null ? VaraProcess.normalizeVaraHost(o.host) : _winlinkVaraHost(kind);
    if (!host) return { kind, ok: false, text: VaraProcess.varaHostProblem(o.host) };
    const launches = VaraProcess.canLaunchVara({ platform: process.platform, host });
    const bin = launches ? findVara(kind) : { found: false, path: '' };
    const probe = await VaraProcess.probeVaraPort(port, { host, timeoutMs: 1500 });
    const text = launches
      ? VaraProcess.describeVara(kind, /** @type {any} */ ({ enabled: true, found: bin.found, path: bin.found ? bin.path : '', probe, host, port, launches }))
      : VaraProcess.varaTestText(kind, { probe, host, port });
    return { kind, found: bin.found, path: bin.found ? bin.path : '', host, port, launches, running: probe.ok, version: probe.version || '', text };
  });
  ipcMain.handle('winlink-vara-setup', (_e, /** @type {any} */ o = {}) => winlinkVaraSetup({ kind: o.kind, devices: Array.isArray(o.devices) ? o.devices.slice(0, 200) : [], inputLabel: String(o.inputLabel || ''), outputLabel: String(o.outputLabel || '') }));
  ipcMain.handle('winlink-list-ardop-devices', async () => {
    if (!ArdopProcess.ardopSupported(process.platform)) return { ok: false, error: 'ARDOP (ardopcf) is not available on this system' };
    return listArdopDevices();
  });
}

return {
  register,
  _winlinkVaraPort, _winlinkVaraHost, _winlinkVaraHostBad, _winlinkVaraLaunches, _winlinkVaraFmPort, winlinkPotacatComPorts,
  _winlinkVaraEnabled, findVara, winlinkVaraConfigure, winlinkVaraSetup,
};
};
