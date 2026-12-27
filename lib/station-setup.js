'use strict';

// Station Setup — one checklist per radio, with LIVE status per step
// (Casey 2026-09-24: "so an 80-year-old who is not confident with computers
// can get set up quickly and effectively ... if this is deployed correctly I
// won't hear any support tickets of people who can't get things to work").
//
// This module is the whole policy and holds no state: main.js gathers what is
// true right now (is the radio answering, did the listen test hear audio, is
// FTDI's library on disk ...) and evaluateChecklist() turns it into steps.
//
// Rules, all load-bearing:
//   - A step is ticked only because POTACAT CHECKED it. The single exception
//     is a radio-menu setting nothing can read back (CW PC KEYING, say): the
//     operator may confirm it, and the step then says "You confirmed this" —
//     never the same green tick as a measured one.
//   - Plain words. Every "needs you" step says what to do next in a sentence
//     an operator can follow without knowing what a COM port is, and offers a
//     button wherever POTACAT can do the work itself.
//   - Radio-menu instructions come ONLY from lib/rig-setup-notes.js, whose
//     entries each come from a real station. A wrong instruction manufactures
//     the support ticket this exists to prevent, so nothing here invents a
//     menu path.
//   - Scope tightly. An IC-7300 owner never sees a Flex step (rig-scoped UI).
//   - Only unfinished REQUIRED steps ever bring the checklist back at launch.
//     Recommended and optional steps are listed, never nagged about.
//
// Pure: no Electron, no I/O. test/station-setup-test.js checks every rule.

const Ft4222Lib = require('./ft4222-library');
const WsjtxModeNotice = require('./wsjtx-mode-notice');
const { icomScopeBaudAction, icomModInputStep, yaesuModSourceStep } = require('./rig-setup-notes');

const LEVELS = ['required', 'recommended', 'optional'];
// ok       POTACAT checked it and it works
// confirmed the operator says a radio-menu setting is done (unverifiable)
// needs    something is wrong or missing; `instructions` say what to do
// unknown  not checked yet; an action runs the check
// blocked  an earlier step has to work first
// optional an optional feature that is not set up (not a problem)
// skipped  the operator chose not to use this feature
const STATES = ['ok', 'confirmed', 'needs', 'unknown', 'blocked', 'optional', 'skipped'];

// The version that introduced each step, for the "new for your radio" card
// shown once after an update. A step with no `since` predates the checklist.
const STEP_SINCE = {
  'band-scope': '1.10.23',
  'icom-band-scope': '1.13.7',
  'atu-memories': '1.13.9',
};

// Radio families whose audio travels over the radio's own network link, not
// a sound card the operator picks.
function audioIsNetwork(rig) {
  return rig.audioSource === 'smartsdr' || rig.audioSource === 'icom-network' || rig.audioSource === 'yaesu-lan';
}

function cmpVersion(a, b) {
  const pa = String(a || '0').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function fmtDbfs(v) { return Number.isFinite(v) ? `${Math.round(v)} dBFS` : ''; }

// Notes from lib/rig-setup-notes.js for one feature, as instruction lines.
function noteLines(notes, feature) {
  const out = [];
  for (const n of notes || []) {
    if (n.feature !== feature) continue;
    out.push({ title: n.title, steps: n.steps || [], why: n.why || '', noteId: n.id, level: n.level });
  }
  return out;
}

/**
 * What a test transmit proved (#544). "Keyed" needs evidence, never only the
 * PTT call: W5PLC's FTDX10 was told "the radio was keyed in USB" when PTT had
 * failed and the radio never transmitted.
 *
 * Evidence, in order: the PTT call was accepted and no line error came back
 * within the test window (a setTransmitLine error arrives later, by callback);
 * then, where the radio reports it, forward power, its own TX state, or ALC.
 *
 * @param {object} m
 *   pttAccepted  the key-down was not refused (gatedSetTransmit / Tune started)
 *   lineError    {line, port, message} of a PTT line error inside the window, or null
 *   txSeen       the radio reported TX during the window
 *   fwdEvents    forward-power readings during the window
 *   peakW        the highest of them (W)
 *   alcEvents    ALC readings during the window
 *   peakAlc      the highest of them
 *   peakSwr      the highest SWR seen
 * @returns {{result, keyed, evidence, watts, swr, reason?, lineError?}}
 *   result   'not-keyed' | 'ok' | 'swr-high' | 'no-power' | 'unmeasured' | 'unconfirmed'
 *   keyed    true only with evidence; false when POTACAT could not confirm it
 *   evidence 'power' | 'tx-state' | 'alc' | null
 */
function judgeTxTest(m = {}) {
  const watts = Math.round((Number(m.peakW) || 0) * 10) / 10;
  const swr = Number(m.peakSwr) > 0 ? Math.round(m.peakSwr * 10) / 10 : 0;
  const base = { watts, swr };
  if (!m.pttAccepted) return { ...base, result: 'not-keyed', keyed: false, evidence: null, reason: 'refused' };
  if (m.lineError) return { ...base, result: 'not-keyed', keyed: false, evidence: null, reason: 'line-error', lineError: m.lineError };
  const fwd = Number(m.fwdEvents) || 0;
  if (fwd > 0 && watts >= 0.5) return { ...base, result: swr >= 3 ? 'swr-high' : 'ok', keyed: true, evidence: 'power' };
  const alcSeen = (Number(m.alcEvents) || 0) > 0 && Number(m.peakAlc) > 0;
  const evidence = m.txSeen ? 'tx-state' : alcSeen ? 'alc' : null;
  // Readings of 0 W: "keyed with no power out" only when the radio says it keyed.
  if (fwd > 0) return { ...base, result: 'no-power', keyed: !!evidence, evidence };
  if (evidence) return { ...base, result: 'unmeasured', keyed: true, evidence };
  return { ...base, result: 'unconfirmed', keyed: false, evidence: null };
}

// The plain sentence for a key-down that failed.
function notKeyedDetail(t) {
  if (t.reason === 'line-error' && t.lineError) {
    const le = t.lineError;
    return `The radio was not keyed: POTACAT could not switch ${le.line || 'the PTT line'} on ${le.port || 'the port'}${le.message ? ` (${le.message})` : ''}.`;
  }
  return t.message || 'The radio was not keyed: POTACAT refused to transmit. The log panel says why.';
}
const PTT_CHECK_STEP = 'Check Transmit (PTT) in the radio settings. "Over CAT" works for most radios. RTS or DTR keys the radio only if that line is wired to its PTT on the port chosen there.';

/**
 * @param {object} ctx
 *   rig       {id, name, model, radioType, family, audioSource,
 *              inputDeviceId, outputDeviceId}
 *   modelInfo RIG_MODELS entry or null (maxPower, brand, caps.nativeScope)
 *   platform  process.platform
 *   notes     resolveSetupNotes() output for this rig (menu instructions)
 *   live      what is true right now — see main.js stationSetupLive()
 *   prefs     {skipped:[ids], confirmed:[noteIds], passed:{stepId: ms}} stored
 *             on the rig. `passed` = when a step last WORKED (any session):
 *             a test with no result this session shows "Worked on <date>",
 *             and only a step that has NEVER passed brings the checklist back
 *             at launch — a radio that is simply switched off must not nag.
 * @returns {{steps: object[], summary: object}}
 */
function evaluateChecklist(ctx) {
  const rig = ctx.rig || {};
  const info = ctx.modelInfo || {};
  const live = ctx.live || {};
  const prefs = ctx.prefs || {};
  const skipped = new Set(prefs.skipped || []);
  const confirmed = new Set(prefs.confirmed || []);
  const notes = ctx.notes || [];
  const passed = prefs.passed || {};
  const passedOn = (id) => (passed[id] ? new Date(passed[id]).toISOString().slice(0, 10) : '');
  const steps = [];
  const netAudio = audioIsNetwork(rig);
  const radioName = rig.model || rig.name || 'your radio';
  // WSJT-X Mode (#547): WSJT-X has the radio, so POTACAT does not check it.
  // A top line says so with a Turn off button; the control step says why.
  const wsjtxMode = !!live.wsjtxMode;

  // 1. Callsign and grid — logs, spots and FT8 all need them.
  {
    const ok = !!(live.callsign && live.grid);
    steps.push({
      id: 'station-identity', group: 'Basics', level: 'required',
      title: 'Your callsign and location',
      state: ok ? 'ok' : 'needs',
      detail: ok ? `${live.callsign}, grid ${live.grid}` : (!live.callsign ? 'POTACAT does not know your callsign yet.' : 'POTACAT does not know your grid square yet.'),
      instructions: ok ? [] : [{ steps: ['Open Settings and fill in your callsign and grid square (for example FN20). If you do not know your grid, type your town into the grid box and POTACAT will look it up.'] }],
      actions: ok ? [] : [{ id: 'open-settings', label: 'Open Settings' }],
    });
  }

  // 2. Radio control — everything else depends on it.
  const catOk = !!live.catConnected;
  // "No CAT control (VOX)" is a choice, not a missing cable: the control step
  // is satisfied, and the steps that need a readback say so instead of "blocked".
  const noCat = rig.radioType === 'nocat';
  {
    const lines = [];
    if (!catOk) {
      lines.push({ steps: [
        `Make sure ${radioName} is switched on and its USB cable is plugged into this computer.`,
        'Close any other program that talks to the radio (WSJT-X, flrig, N1MM, Log4OM, the radio maker\'s own software). Only one program at a time can control the radio.',
        'Then press Check again.',
      ] });
      for (const n of noteLines(notes, 'CAT')) lines.push(n);
    }
    const inactive = rig.active === false;
    steps.push({
      id: 'radio-control', group: 'Basics', level: 'required',
      title: 'POTACAT can control your radio',
      state: noCat ? 'ok' : catOk ? 'ok' : inactive ? 'unknown' : wsjtxMode ? 'skipped' : 'needs',
      detail: wsjtxMode && !catOk && !inactive && !noCat
        ? 'WSJT-X Mode is on: WSJT-X has the radio, so POTACAT does not connect to it.'
        : noCat
        ? 'No CAT control: you tune this radio by hand (spot clicks and band buttons show the frequency to set) and its VOX keys it on POTACAT\'s audio.'
        : catOk
        ? (live.freqHz ? `Connected. The radio is on ${(live.freqHz / 1e6).toFixed(3)} MHz.` : 'Connected.')
        : inactive ? 'This is not the radio in use right now. Switch to it (the radio menu at the top of the main window) to check it.'
        : (live.catError ? `Not connected: ${live.catError}` : 'POTACAT is not connected to the radio.'),
      instructions: inactive || noCat || (wsjtxMode && !catOk) ? [] : lines,
      actions: catOk || inactive || noCat ? [] : wsjtxMode ? [WsjtxModeNotice.stationSetupNotice().action] : [{ id: 'recheck', label: 'Check again' }, { id: 'open-rig-editor', label: 'Open radio settings' }],
    });
  }

  // 2b. PTT on RTS with RTS/CTS flow control on the same port (#544, W5PLC
  // FTDX10): the radio can never be keyed that way, and the transmit tests
  // below would only fail. Shown only while the conflict exists; main finds it
  // with lib/ptt-flow-conflict.js. The fixes change a setting only when pressed.
  const pttConflict = !noCat && live.pttConflict ? live.pttConflict : null;
  if (pttConflict) {
    steps.push({
      id: 'ptt-line', group: 'Basics', level: 'required',
      title: 'Transmit (PTT) setting',
      state: 'needs',
      detail: pttConflict.message,
      instructions: [{ steps: [
        'Hold RTS low if the radio keys on RTS (its PTT menu names RTS). Key over CAT if the radio needs RTS/CTS flow control to answer.',
      ] }],
      actions: [
        ...(pttConflict.fixes || []).map((f) => ({ id: 'ptt-flow-fix', label: f.label, step: f.id })),
        { id: 'open-rig-editor', label: 'Open radio settings' },
      ],
    });
  }

  // 3. Hearing the radio.
  {
    let state, detail, instructions = [], actions = [];
    if (netAudio) {
      state = catOk ? 'ok' : 'blocked';
      detail = catOk ? 'Audio comes straight from the radio over its network connection.' : 'Needs radio control first.';
    } else if (!rig.inputDeviceId) {
      state = 'needs';
      detail = 'No audio input is chosen for this radio.';
      instructions.push({ steps: [
        'Open radio settings and, under Audio, choose the input that belongs to the radio. It is usually called "USB Audio CODEC" or has the radio\'s name in it.',
      ] });
      for (const n of noteLines(notes, 'Audio')) instructions.push(n);
      actions.push({ id: 'open-rig-editor', label: 'Open radio settings' });
    } else if (!live.rxTest && passed['rx-audio']) {
      state = 'ok';
      detail = `Worked on ${passedOn('rx-audio')}.`;
      actions.push({ id: 'rx-test', label: 'Listen again' });
    } else if (!live.rxTest) {
      state = 'unknown';
      detail = 'Not checked yet.';
      actions.push({ id: 'rx-test', label: 'Listen for 3 seconds' });
    } else if (live.rxTest.result === 'unsupported') {
      state = 'unknown';
      detail = live.rxTest.error || 'POTACAT cannot test this input here; it is checked when FT8 runs.';
    } else if (live.rxTest.result === 'ok') {
      state = 'ok';
      detail = `Audio is coming in (${fmtDbfs(live.rxTest.dbfs)}).`;
      actions.push({ id: 'rx-test', label: 'Listen again' });
    } else if (live.rxTest.result === 'low') {
      state = 'ok';
      detail = `Audio is coming in, but quietly (${fmtDbfs(live.rxTest.dbfs)}). FT8 still decodes; if signals look faint, turn up the radio's USB audio output level.`;
      actions.push({ id: 'rx-test', label: 'Listen again' });
    } else if (live.rxTest.result === 'silent') {
      state = 'needs';
      detail = 'The audio input opened, but nothing is coming in.';
      instructions.push({ steps: [
        'Make sure the radio is on a band with some noise or signals, and the volume is not the problem: the USB audio from the radio does not depend on the radio\'s speaker volume on most radios.',
        'Check you picked the right input under Audio in the radio settings. A computer often has several inputs with similar names.',
        'Then press Listen again.',
      ] });
      actions.push({ id: 'rx-test', label: 'Listen again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else {
      state = 'needs';
      detail = `The audio input could not be opened${live.rxTest.error ? ': ' + live.rxTest.error : ''}.`;
      instructions.push({ steps: [
        'The input chosen for this radio is not available. If the radio was unplugged, plug it back in. Otherwise choose the input again under Audio in the radio settings.',
      ] });
      // The rig's Audio notes too: a device that is present but will not
      // start (FT-710 on a Mac at 48 kHz, #1226) fails here, not at no-power.
      for (const n of noteLines(notes, 'Audio')) instructions.push(n);
      actions.push({ id: 'rx-test', label: 'Listen again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    }
    steps.push({ id: 'rx-audio', group: 'Basics', level: 'required', title: 'Hearing the radio', state, detail, instructions, actions });
  }

  // 4. Audio to the radio (the output device can be opened).
  const txDevOk = netAudio ? catOk
    : !!(live.txDeviceTest ? live.txDeviceTest.ok : (rig.outputDeviceId && passed['tx-audio']));
  {
    let state, detail, instructions = [], actions = [];
    if (netAudio) {
      state = catOk ? 'ok' : 'blocked';
      detail = catOk ? 'Transmit audio goes straight to the radio over its network connection.' : 'Needs radio control first.';
    } else if (!rig.outputDeviceId) {
      state = 'needs';
      detail = 'No audio output is chosen for this radio.';
      instructions.push({ steps: [
        'Open radio settings and, under Audio, choose the output that belongs to the radio (usually "USB Audio CODEC" or the radio\'s name). Do not choose your speakers.',
      ] });
      actions.push({ id: 'open-rig-editor', label: 'Open radio settings' });
    } else if (!live.txDeviceTest && passed['tx-audio']) {
      state = 'ok';
      detail = `Worked on ${passedOn('tx-audio')}.`;
      actions.push({ id: 'tx-device-test', label: 'Check again' });
    } else if (!live.txDeviceTest) {
      state = 'unknown';
      detail = 'Not checked yet.';
      actions.push({ id: 'tx-device-test', label: 'Check' });
    } else if (live.txDeviceTest.result === 'unsupported') {
      state = 'unknown';
      detail = live.txDeviceTest.error || 'POTACAT cannot test this output here.';
    } else if (live.txDeviceTest.ok) {
      state = 'ok';
      detail = 'The radio\'s audio output is ready.';
    } else {
      state = 'needs';
      detail = `The audio output chosen for this radio could not be opened${live.txDeviceTest.error ? ': ' + live.txDeviceTest.error : ''}.`;
      instructions.push({ steps: [
        'If the radio was unplugged, plug it back in. Otherwise choose the output again under Audio in the radio settings.',
      ] });
      actions.push({ id: 'tx-device-test', label: 'Check again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    }
    steps.push({ id: 'tx-audio', group: 'Basics', level: 'required', title: 'Sending audio to the radio', state, detail, instructions, actions });
  }

  // 5. Test transmit at low power.
  {
    const maxW = Number(info.maxPower) || 100;
    const testW = Math.min(5, maxW);
    let state, detail, instructions = [], actions = [];
    const t = live.txTest;
    if (!t && passed['tx-test']) {
      state = 'ok';
      detail = `Worked on ${passedOn('tx-test')}.`;
      if (catOk && txDevOk) actions.push({ id: 'tx-test', label: `Test again at ${testW} W` });
    } else if (noCat && t && t.byOperator) {
      // No readback exists on this radio; the operator watched it key.
      state = 'confirmed';
      detail = `You confirmed the radio keyed on the tune tone${t.at ? ` (${new Date(t.at).toISOString().slice(0, 10)})` : ''}.`;
      actions.push({ id: 'tune-tone', label: 'Send the tune tone again' });
    } else if (noCat) {
      state = 'unknown';
      detail = 'POTACAT cannot read power or SWR from this radio. Send a 3-second tune tone and watch for the radio\'s transmit light — its VOX should key it.';
      instructions.push({ steps: [
        'Make sure the radio is on an antenna or dummy load and switched to the band you are using.',
        'Press "Send a 3-second tune tone". If the radio keys, press "The radio keyed". If it does not, turn the sound card\'s output up a notch and try again — the VOX needs enough audio to trip, but no more.',
      ] });
      actions.push({ id: 'tune-tone', label: 'Send a 3-second tune tone' }, { id: 'tx-test-confirm', label: 'The radio keyed' });
    } else if (pttConflict) {
      state = 'blocked';
      detail = 'Fix the Transmit (PTT) setting above first: the radio cannot be keyed as it is set.';
    } else if (!catOk || !txDevOk) {
      state = 'blocked';
      detail = 'Needs radio control and the audio output working first.';
    } else if (!t) {
      state = 'unknown';
      detail = `Not tested yet. POTACAT turns the power down to ${testW} W, sends a steady tone for 3 seconds, then puts your power back.`;
      actions.push({ id: 'tx-test', label: `Test transmit at ${testW} W` });
    } else if (t.result === 'ok') {
      state = 'ok';
      detail = `The radio transmitted${t.watts ? ` ${t.watts} W` : ''}${t.swr ? `, SWR ${t.swr.toFixed(1)}` : ''}.${t.restored === false ? ' ' + t.restoreNote : ''}`;
      actions.push({ id: 'tx-test', label: 'Test again' });
    } else if (t.result === 'not-keyed') {
      state = 'needs';
      detail = notKeyedDetail(t);
      instructions.push({ steps: [PTT_CHECK_STEP, 'Then test again.'] });
      actions.push({ id: 'tx-test', label: 'Test again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else if (t.result === 'unmeasured') {
      state = 'needs';
      detail = 'The radio reported that it transmitted, but POTACAT cannot measure power on this radio.';
      instructions.push({ steps: ['Did the radio\'s power meter move during the test? If it did, transmitting works.'] });
      actions.push({ id: 'tx-test-confirm', label: 'Yes, the meter moved' }, { id: 'tx-test', label: 'Test again' });
    } else if (t.result === 'unconfirmed') {
      state = 'needs';
      detail = 'POTACAT could not confirm that the radio transmitted: no power, transmit or ALC reading came back from it during the test.';
      instructions.push({ steps: [
        'Did the radio\'s transmit light come on and its power meter move during the test? If it did, transmitting works.',
        `If it did not: ${PTT_CHECK_STEP}`,
      ] });
      actions.push({ id: 'tx-test-confirm', label: 'Yes, the meter moved' }, { id: 'tx-test', label: 'Test again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else if (t.result === 'swr-high') {
      state = 'needs';
      detail = `The radio transmitted, but the SWR was ${t.swr ? t.swr.toFixed(1) : 'high'}. The antenna is not matched on this band.`;
      instructions.push({ steps: ['Run the antenna tuner, or check the antenna and its cable, then test again.'] });
      actions.push({ id: 'tx-test', label: 'Test again' });
    } else if (t.result === 'no-power') {
      state = 'needs';
      detail = t.keyed === false
        ? 'No power came out, and the radio did not report that it transmitted. Either it was not keyed, or the audio is not reaching it.'
        : 'The radio was keyed but no power came out.';
      instructions.push({ steps: [
        'This almost always means the audio is not reaching the radio.',
        'Check the output chosen under Audio in the radio settings is the radio, not your speakers.',
        // #221: an Icom Network rig takes its transmit audio over the LAN.
        `The radio must also be set to take its transmit audio from ${rig.audioSource === 'icom-network' ? 'LAN' : 'USB'}. Your radio's manual covers this setting.`,
        'Then test again.',
      ] });
      for (const n of noteLines(notes, 'Audio')) instructions.push(n);
      if (t.keyed === false) instructions.push({ steps: [PTT_CHECK_STEP] });
      actions.push({ id: 'tx-test', label: 'Test again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else {
      state = 'needs';
      detail = t.message || 'The test could not run.';
      actions.push({ id: 'tx-test', label: 'Try again' });
      if (t.needsManualPower) actions.push({ id: 'tx-test-current-power', label: 'Test at the radio\'s current power' });
    }
    if (t && t.restored === false && t.result !== 'ok') detail += ' ' + t.restoreNote;
    // What the test changed for itself and put back: the DATA mode FT8 uses (#755).
    if (t && t.modeNote) detail += ' ' + t.modeNote;
    steps.push({ id: 'tx-test', group: 'Basics', level: 'required', title: 'Transmitting', state, detail, instructions, actions });
  }

  // 5b. Voice transmit: the same tone through the radio's VOICE input (plain
  // USB/LSB, no DATA swap). FT8 working says nothing about voice: that is a
  // different radio menu (KD9OUT, KD9WJY, thecoffeepotcodger FT-710 SSB MOD
  // SOURCE; KJ5CHK IC-7300 MK II DATA MOD). A Flex takes voice over DAX and
  // its own path; a no-CAT radio cannot be measured.
  if (!noCat && !netAudio) {
    const maxW = Number(info.maxPower) || 100;
    const testW = Math.min(5, maxW);
    const v = live.voiceTest;
    // Where POTACAT cannot measure power the operator answers (#1402); a meter
    // that stayed still is nearly always the radio's voice input menu.
    const voiceInputStep = info.brand === 'Yaesu' ? yaesuModSourceStep(rig.model, false)
      : info.brand === 'Icom' ? icomModInputStep(rig.model, false)
        : 'set the radio to take its voice (SSB) transmit audio from USB';
    const txPassed = !!passed['tx-test'] || !!(live.txTest && live.txTest.result === 'ok');
    let state, detail, instructions = [], actions = [];
    if (!v && passed['voice-tx']) {
      state = 'ok';
      detail = `Worked on ${passedOn('voice-tx')}.`;
      if (catOk && txDevOk) actions.push({ id: 'voice-test', label: 'Test voice again' });
    } else if (pttConflict) {
      state = 'blocked';
      detail = 'Fix the Transmit (PTT) setting above first: the radio cannot be keyed as it is set.';
    } else if (!catOk || !txDevOk || !txPassed) {
      state = 'blocked';
      detail = 'Needs the transmit test above to work first.';
    } else if (!v) {
      state = 'unknown';
      detail = `Checks voice the way your microphone audio goes out: with the radio in USB or LSB, POTACAT sends a ${testW} W tone through the radio's voice input for 3 seconds.`;
      actions.push({ id: 'voice-test', label: `Test voice transmit at ${testW} W` });
    } else if (v.result === 'ok' && v.byOperator) {
      state = 'ok';
      detail = 'You confirmed the power meter moved: voice audio reaches the transmitter.';
      actions.push({ id: 'voice-test', label: 'Test voice again' });
    } else if (v.result === 'ok') {
      state = 'ok';
      detail = `Voice audio reaches the transmitter${v.watts ? ` (${v.watts} W)` : ''}.`;
      actions.push({ id: 'voice-test', label: 'Test voice again' });
    } else if (v.result === 'not-keyed') {
      state = 'needs';
      detail = notKeyedDetail(v);
      instructions.push({ steps: [PTT_CHECK_STEP, 'Then test voice again.'] });
      actions.push({ id: 'voice-test', label: 'Test voice again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else if (v.result === 'unmeasured') {
      state = 'needs';
      detail = 'The radio reported that it transmitted in USB, but POTACAT cannot measure power on this radio.';
      instructions.push({ steps: ["Did the radio's power meter move during the test? If it did, voice transmit works.", `If it did not: ${voiceInputStep}.`] });
      actions.push({ id: 'voice-test-confirm', label: 'Yes, the meter moved' }, { id: 'voice-test', label: 'Test voice again' });
    } else if (v.result === 'unconfirmed') {
      state = 'needs';
      detail = 'POTACAT could not confirm that the radio transmitted: no power, transmit or ALC reading came back from it during the voice test.';
      instructions.push({ steps: [
        "Did the radio's transmit light come on and its power meter move during the test? If it did, voice transmit works.",
        `If the light did not come on: ${PTT_CHECK_STEP}`,
        `If the light came on but the meter did not move: ${voiceInputStep}.`,
      ] });
      actions.push({ id: 'voice-test-confirm', label: 'Yes, the meter moved' }, { id: 'voice-test', label: 'Test voice again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else if (v.result === 'no-power') {
      state = 'needs';
      detail = v.keyed === false
        ? 'No power came out in USB, and the radio did not report that it transmitted. Either it was not keyed, or voice audio is not reaching the transmitter.'
        : 'The radio keyed in USB with no power out: voice audio is not reaching the transmitter, although data modes work.';
      instructions.push({ steps: [v.hint || 'Set the radio to take its voice (SSB) transmit audio from USB, then test again.', 'Then test again.'] });
      if (v.keyed === false) instructions.push({ steps: [PTT_CHECK_STEP] });
      actions.push({ id: 'voice-test', label: 'Test voice again' }, { id: 'open-rig-editor', label: 'Open radio settings' });
    } else {
      state = 'needs';
      detail = v.message || 'The voice test could not run.';
      actions.push({ id: 'voice-test', label: 'Try again' });
    }
    steps.push({ id: 'voice-tx', group: 'Basics', level: 'recommended', title: 'Voice transmit', state, detail, instructions, actions });
  }

  // 6. PC clock (FT8 and the other timed digital modes).
  {
    const c = live.clock;
    let state, detail, instructions = [], actions = [];
    if (!c || c.level === 'unknown') {
      state = 'unknown';
      detail = c && c.error ? `Could not check the clock: ${c.error}` : 'Not checked yet.';
      actions.push({ id: 'check-clock', label: 'Check the clock' });
    } else if (c.level === 'ok') {
      state = 'ok';
      detail = `Your clock is right (off by ${Math.abs(Math.round(c.offsetMs))} ms).`;
    } else {
      state = 'needs';
      detail = `Your clock is off by ${(Math.abs(c.offsetMs) / 1000).toFixed(1)} seconds. FT8 needs it within a second.`;
      // Only Windows has an automatic fix (lib/ntp.js clockFixSupported; NJ2DX 2026-11-21).
      if (ctx.platform === 'win32' || !ctx.platform) {
        instructions.push({ steps: ['Press Fix the clock. If Windows asks for permission, say yes.'] });
        actions.push({ id: 'sync-clock', label: 'Fix the clock' }, { id: 'check-clock', label: 'Check again' });
      } else if (ctx.platform === 'darwin') {
        instructions.push({ steps: ['Press Time settings.', 'Turn "Set time and date automatically" off, then on again, so the Mac asks the time server now.', 'Press Check again.'] });
        actions.push({ id: 'open-time-settings', label: 'Time settings' }, { id: 'check-clock', label: 'Check again' });
      } else {
        instructions.push({ steps: ['Turn on network time in your system settings (on most systems: timedatectl set-ntp true).', 'Press Check again.'] });
        actions.push({ id: 'check-clock', label: 'Check again' });
      }
    }
    steps.push({ id: 'clock', group: 'For FT8 and digital modes', level: 'recommended', title: 'Computer clock', state, detail, instructions, actions });
  }

  // 7. CW keying — only for radios with a confirmed menu note.
  {
    const cw = noteLines(notes, 'CW');
    if (cw.length) {
      const allConfirmed = cw.every(n => confirmed.has(n.noteId));
      const id = 'cw-keying';
      steps.push({
        id, group: 'Optional', level: 'optional',
        title: 'Sending CW from POTACAT',
        state: skipped.has(id) ? 'skipped' : allConfirmed ? 'confirmed' : 'optional',
        detail: allConfirmed ? 'You confirmed the radio\'s CW settings.' : 'Only needed if you send CW from POTACAT. One radio menu setting.',
        instructions: cw,
        actions: allConfirmed ? [] : [{ id: 'confirm-notes', label: 'I have done this', noteIds: cw.map(n => n.noteId) }],
      });
    }
  }

  // 7b. ATU memories on a Flex (lib/atu-wizard.js; Casey 2026-10-31: "a setup
  // step when someone adds their flex as a rig"). The radio keeps tuner
  // matches in its own memory; one wizard run fills them for every band and
  // mode the operator uses, so a QSY recalls a match instead of running a
  // tune cycle. Recommended, never nagged about: the launch card is for
  // required steps only. Shown only for a Flex with an internal ATU; the
  // live gate (Flex Direct, radio reporting an ATU) is main's and arrives in
  // live.atu = { available, reason, lastRun: {at, total, green, problems} }.
  if (info.protocol === 'smartsdr' && info.caps && info.caps.atu) {
    const id = 'atu-memories';
    const atu = live.atu || {};
    const last = atu.lastRun || null;
    let state, detail, instructions = [], actions = [];
    if (skipped.has(id)) {
      state = 'skipped';
      detail = 'You chose not to fill the tuner memories.';
      actions.push({ id: 'unskip', label: 'Set it up after all', step: id });
    } else if (last && last.total > 0) {
      state = 'ok';
      const when = new Date(last.at).toISOString().slice(0, 10);
      detail = `Tuner memories filled on ${when}: ${last.green} of ${last.total} points match` + (last.problems ? `, ${last.problems} need a look` : '') + '.';
      actions.push({ id: 'open-atu-wizard', label: last.problems ? 'Open the results' : 'Run it again' });
    } else if (atu.available === false) {
      state = 'optional';
      detail = atu.reason || 'The radio has to be connected in Flex Direct mode first.';
      actions.push({ id: 'recheck', label: 'Check again' });
    } else {
      state = 'optional';
      detail = 'Fill the radio\'s antenna tuner memories once, and every band change recalls a match instead of running a tune cycle. About 11 minutes at 10 W with the antenna connected.';
      instructions.push({ steps: [
        'Connect the antenna you use to the radio\'s antenna port.',
        'Press Set up tuner memories. Pick the bands and modes you use; POTACAT does the rest and shows every reading.',
      ] });
      actions.push({ id: 'open-atu-wizard', label: 'Set up tuner memories' });
    }
    if (state !== 'skipped' && state !== 'ok') actions.push({ id: 'skip', label: 'I don\'t need this', step: id });
    steps.push({ id, group: 'Recommended', level: 'recommended', title: 'Antenna tuner memories', since: STEP_SINCE[id], state, detail, instructions, actions });
  }

  // 8. FT-710 band scope (FTDI FT4222 bridge; see lib/yaesu-scope.js).
  // nativeScope lives in the model's caps (lib/rig-models.js).
  if (((info.caps && info.caps.nativeScope) || info.nativeScope) === 'yaesu-ft4222') {
    const id = 'band-scope';
    const sc = live.scope || {};
    let state, detail, instructions = [], actions = [];
    if (skipped.has(id)) {
      state = 'skipped';
      detail = 'You chose not to use the band scope.';
      actions.push({ id: 'unskip', label: 'Set it up after all', step: id });
    } else if (sc.status === 'live') {
      state = 'ok';
      detail = 'The band scope is working.';
    } else if (!sc.d2xxFound && ctx.platform === 'win32') {
      state = 'needs';
      detail = 'The driver for the radio\'s scope chip is not installed on this computer.';
      instructions.push({ steps: [
        'Press Open FTDI\'s driver page and download the "setup executable" for Windows (the D2XX driver).',
        'Run it and follow its steps, then restart POTACAT.',
      ] });
      actions.push({ id: 'open-ftdi-driver', label: 'Open FTDI\'s driver page' }, { id: 'recheck', label: 'Check again' });
    } else if (!sc.libraryFound) {
      state = 'needs';
      detail = ctx.platform === 'darwin'
        ? 'POTACAT needs two small files from FTDI, the company that makes the radio\'s USB chip. You pick one; POTACAT copies both.'
        : 'POTACAT needs one small file from FTDI, the company that makes the radio\'s USB chip.';
      instructions.push({ steps: Ft4222Lib.downloadSteps(ctx.platform) });
      actions.push({ id: 'open-ftdi-download', label: 'Open FTDI\'s download page' }, { id: 'locate-ft4222', label: 'Find the file for me' });
    } else if (!sc.d2xxFound && ctx.platform === 'darwin') {
      // FTDI's Mac library loads libftd2xx.dylib from beside it (#360).
      state = 'needs';
      detail = 'The FTDI library is here, but libftd2xx.dylib, which it needs beside it, is not.';
      instructions.push({ steps: [
        'Open FTDI\'s LibFT4222 download for Mac again and find the folder named "build".',
        'Press Find the file for me and choose the file there whose name starts with libft4222. POTACAT copies it and libftd2xx.dylib together.',
      ] });
      actions.push({ id: 'locate-ft4222', label: 'Find the file for me' }, { id: 'open-ftdi-download', label: 'Open FTDI\'s download page' });
    } else if (sc.diagKey && sc.diagKey !== 'no-library') {
      state = 'needs';
      detail = sc.diagHeadline || 'The band scope could not start.';
      instructions.push({ steps: [sc.diagAction || sc.diagDetail || 'Open the Band Scope window for details.'].filter(Boolean) });
      actions.push({ id: 'open-scope', label: 'Open the Band Scope' });
    } else if (sc.diagKey === 'no-library') {
      // The file is on disk and the helper still could not load it.
      state = 'needs';
      detail = sc.diagHeadline || 'The FTDI library is on this computer, but the band scope could not load it.';
      instructions.push({ steps: [
        sc.diagAction || (ctx.platform === 'win32'
          ? 'Press Find the file for me and choose LibFT4222-64.dll from the folder named "amd64".'
          : ctx.platform === 'darwin'
            ? 'Press Find the file for me and choose the libft4222 file in the "build" folder of FTDI\'s download.'
            : 'Press Find the file for me and choose the libft4222 file from FTDI\'s Linux package.'),
        'If your antivirus flagged anything from POTACAT or FTDI, restore it from quarantine and add an exception.',
        // The loader's own reason (#360), so a screenshot of this step says why.
        /^The computer said: /.test(sc.diagDetail || '') ? sc.diagDetail : null,
      ].filter(Boolean) });
      actions.push({ id: 'locate-ft4222', label: 'Find the file for me' }, { id: 'open-scope', label: 'Open the Band Scope' });
    } else {
      state = 'unknown';
      detail = 'The file is installed. Open the Band Scope to finish: POTACAT turns on the radio\'s scope output for you (menu 03-01-26 SCU-LAN10) and puts it back when you close it.';
      actions.push({ id: 'open-scope', label: 'Open the Band Scope' });
    }
    if (state !== 'skipped' && state !== 'ok') actions.push({ id: 'skip', label: 'I don\'t need this', step: id });
    steps.push({ id, group: 'Optional', level: 'optional', title: 'Band scope', since: STEP_SINCE[id], state, detail, instructions, actions });
  }

  // 9. An Icom's own band scope over CI-V (lib/icom-scope.js). Every rule here
  // came from an owner's radio (2026-10-28): the 7300 sends its scope over
  // USB only at 115200, and Hamlib in between does not pass it through.
  if (live.scope && live.scope.icom) {
    const id = 'icom-band-scope';
    const sc = live.scope;
    let state, detail, instructions = [], actions = [];
    if (skipped.has(id)) {
      state = 'skipped';
      detail = 'You chose not to use the band scope.';
      actions.push({ id: 'unskip', label: 'Set it up after all', step: id });
    } else if (!sc.overCiv) {
      state = 'needs';
      const through = { hamlib: 'Hamlib ("Other Rig (Hamlib)")', rigctldnet: 'Hamlib ("rigctld Network")', flrig: 'FLRig', 'dxlab-commander': 'DXLab Commander' }[rig.radioType] || 'another program';
      detail = `The ${sc.model}'s scope comes only over a direct Icom link. This radio is set up through ${through}, which does not pass the scope through.`;
      instructions.push({ steps: ['In Settings > Radio, Edit the rig and choose the radio type "Icom (CI-V)", with the radio\'s own COM port.'] });
    } else if (sc.baudTooSlow) {
      state = 'needs';
      detail = `POTACAT talks to the radio at ${sc.baud} baud. Over USB the radio sends its scope only at 115200.`;
      // Per model (#1194): the IC-7300 MK II has no USB baud item (IC-7300MK2
      // Basic Manual rev 2c PDF p.58, p.77); the IC-7610 unlinks first.
      instructions.push({ steps: [icomScopeBaudAction(sc.model)] });
    } else if (sc.status === 'live') {
      state = 'ok';
      detail = 'The band scope is working.';
    } else if (sc.diagKey) {
      state = 'needs';
      detail = sc.diagHeadline || 'The band scope could not start.';
      instructions.push({ steps: [sc.diagAction || sc.diagDetail].filter(Boolean) });
      actions.push({ id: 'open-scope', label: 'Open the Band Scope' });
    } else {
      state = 'unknown';
      detail = 'Open the Band Scope to try it. POTACAT turns the radio\'s scope output on and puts it back when you close it.';
      actions.push({ id: 'open-scope', label: 'Open the Band Scope' });
    }
    if (state !== 'skipped' && state !== 'ok') actions.push({ id: 'skip', label: 'I don\'t need this', step: id });
    steps.push({ id, group: 'Optional', level: 'optional', title: 'Band scope', since: STEP_SINCE[id], state, detail, instructions, actions });
  }

  // Skip handling for required/recommended steps is deliberately absent:
  // the operator cannot skip "the radio can transmit" — they can hide the
  // whole checklist instead.
  const summary = summarize(steps, passed);
  const notice = wsjtxMode ? WsjtxModeNotice.stationSetupNotice() : null;
  return { steps, summary, notice };
}

function summarize(steps, passed = {}) {
  const done = (s) => s.state === 'ok' || s.state === 'confirmed';
  const req = steps.filter(s => s.level === 'required');
  const requiredLeft = req.filter(s => !done(s)).length;
  const nextStep = req.find(s => !done(s) && s.state !== 'blocked')
    || steps.find(s => s.level === 'recommended' && s.state === 'needs')
    || null;
  return {
    total: steps.length,
    ok: steps.filter(done).length,
    requiredTotal: req.length,
    requiredLeft,
    // Required steps that have never worked in any session — the only thing
    // that brings the checklist back at launch.
    requiredNeverDone: req.filter(s => !done(s) && !passed[s.id]).length,
    complete: requiredLeft === 0,
    next: nextStep ? nextStep.id : null,
  };
}

/**
 * Should the "finish setting up" card show at launch? Only for unfinished
 * REQUIRED steps, never once the operator hid the checklist for this rig.
 */
function shouldPromptAtLaunch(result, rigPrefs) {
  if (!result || !result.summary) return false;
  if (rigPrefs && rigPrefs.hidden) return false;
  // WSJT-X Mode has its own start notice; the radio checks are skipped (#547).
  if (result.notice) return false;
  return result.summary.requiredNeverDone > 0;
}

/**
 * Steps that are new since `lastVersion` and not already working, for the
 * once-per-update "New for your radio" card. Skipped or hidden = nothing.
 */
function newStepsSince(result, lastVersion, rigPrefs) {
  if (!result || !lastVersion) return [];
  if (rigPrefs && rigPrefs.hidden) return [];
  const seen = new Set((rigPrefs && rigPrefs.announced) || []);
  return result.steps.filter(s => s.since
    && cmpVersion(s.since, lastVersion) > 0
    && !seen.has(s.id)
    && s.state !== 'ok' && s.state !== 'confirmed' && s.state !== 'skipped');
}

/** Is this file a 64-bit Windows DLL? (PE header machine = AMD64.) */
function peMachine(buf) {
  if (!buf || buf.length < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) return null; // "MZ"
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 6 > buf.length) return null;
  if (buf.readUInt32LE(peOff) !== 0x00004550) return null; // "PE\0\0"
  const m = buf.readUInt16LE(peOff + 4);
  return m === 0x8664 ? 'x64' : m === 0x14c ? 'x86' : m === 0xaa64 ? 'arm64' : 'other';
}

module.exports = {
  LEVELS, STATES, STEP_SINCE,
  evaluateChecklist, summarize, shouldPromptAtLaunch, newStepsSince, cmpVersion, peMachine, audioIsNetwork, judgeTxTest,
};
