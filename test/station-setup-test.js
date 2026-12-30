// Station Setup checklist (lib/station-setup.js) — the policy for every radio
// in the first set, every step state, the launch prompt and the "new for your
// radio" card — plus guards on the main/renderer wiring that fails silently.
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SS = require('../lib/station-setup');
const { resolveSetupNotes } = require('../lib/rig-setup-notes');
const { RIG_MODELS } = require('../lib/rig-models');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok ' + name); }
  catch (err) { fail++; console.log('  FAIL ' + name + '\n    ' + (err && err.stack || err)); }
}

const LIVE_OK = {
  callsign: 'K3SBP', grid: 'FN20', catConnected: true, freqHz: 14074000,
  clock: { level: 'ok', offsetMs: 40 },
  rxTest: { result: 'ok', dbfs: -30 }, txDeviceTest: { ok: true },
  txTest: { result: 'ok', watts: 5, swr: 1.2 },
};

function evalRig({ model, radioType = 'serialcat', audioSource = '', platform = 'win32', live = {}, prefs = {}, input = 'in1', output = 'out1', active = true }) {
  const notes = resolveSetupNotes({ model, modelInfo: RIG_MODELS[model] || null, radioType, platform, done: prefs.confirmed || [] });
  return SS.evaluateChecklist({
    rig: { id: 'r1', name: model, model, radioType, audioSource, inputDeviceId: input, outputDeviceId: output, active },
    modelInfo: RIG_MODELS[model] || null,
    platform, notes,
    live: { ...LIVE_OK, ...live },
    prefs,
  });
}
const step = (res, id) => res.steps.find(s => s.id === id);
const ids = (res) => res.steps.map(s => s.id);

console.log('Station Setup');

// --- the six radios ---
t('every phase-1 radio exists in RIG_MODELS under the name the checklist is keyed on', () => {
  for (const m of ['FT-710', 'IC-7300', 'FT-891', 'FTDX10', 'IC-705', 'QMX']) assert.ok(RIG_MODELS[m], m);
});

t('IC-7300 (Icom CI-V): basics + clock + CW keying from the confirmed Icom note; no band scope', () => {
  const r = evalRig({ model: 'IC-7300', radioType: 'icom' });
  assert.deepStrictEqual(ids(r), ['station-identity', 'radio-control', 'rx-audio', 'tx-audio', 'tx-test', 'voice-tx', 'clock', 'cw-keying']);
  assert.ok(step(r, 'cw-keying').instructions.some(b => /USB Keying \(CW\)/.test(b.steps.join(' '))));
  assert.strictEqual(r.summary.complete, true);
});

t('FT-710: band scope step, marked new in 1.10.23', () => {
  const r = evalRig({ model: 'FT-710', live: { scope: { libraryFound: false, d2xxFound: true } } });
  const sc = step(r, 'band-scope');
  assert.ok(sc);
  assert.strictEqual(sc.since, '1.10.23');
  assert.strictEqual(sc.level, 'optional');
});

t('FT-891 and FTDX10: CW keying step carries their PC KEYING note', () => {
  for (const m of ['FT-891', 'FTDX10']) {
    const r = evalRig({ model: m });
    assert.ok(step(r, 'cw-keying'), m);
    assert.ok(step(r, 'cw-keying').instructions.some(b => /PC KEYING/.test(b.title + b.steps.join(' '))), m);
    assert.ok(!step(r, 'band-scope'), m);
  }
});

t('IC-705: basics and the Icom CW note', () => {
  const r = evalRig({ model: 'IC-705', radioType: 'icom' });
  assert.ok(step(r, 'cw-keying'));
  assert.ok(!step(r, 'band-scope'));
});

t('QMX: the test transmit never exceeds the radio\'s 5 W', () => {
  const r = evalRig({ model: 'QMX', live: { txTest: null } });
  const tx = step(r, 'tx-test');
  assert.strictEqual(tx.state, 'unknown');
  assert.ok(tx.actions.some(a => a.label === 'Test transmit at 5 W'), JSON.stringify(tx.actions));
});

t('100 W radio tests at 5 W', () => {
  const r = evalRig({ model: 'FT-710', live: { txTest: null } });
  assert.ok(step(r, 'tx-test').actions.some(a => a.label === 'Test transmit at 5 W'));
});

t('Flex (network audio): audio steps follow radio control, no device pickers', () => {
  const r = evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', live: { rxTest: null, txDeviceTest: null } });
  assert.strictEqual(step(r, 'rx-audio').state, 'ok');
  assert.strictEqual(step(r, 'tx-audio').state, 'ok');
  assert.ok(!step(r, 'cw-keying'));
  const off = evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', live: { catConnected: false, rxTest: null, txDeviceTest: null, txTest: null } });
  assert.strictEqual(step(off, 'rx-audio').state, 'blocked');
  assert.strictEqual(step(off, 'tx-test').state, 'blocked');
});

// --- antenna tuner memories (a Flex with an internal ATU; lib/atu-wizard.js) ---
t('a Flex gets the tuner-memories step: recommended, optional until run, opens the wizard', () => {
  const r = evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', live: { atu: { available: true, reason: '', lastRun: null } } });
  const s = step(r, 'atu-memories');
  assert.ok(s, 'step present');
  assert.strictEqual(s.level, 'recommended');
  assert.strictEqual(s.state, 'optional');
  assert.ok(s.actions.some(a => a.id === 'open-atu-wizard'));
  assert.ok(s.actions.some(a => a.id === 'skip' && a.step === 'atu-memories'));
  assert.strictEqual(s.since, '1.13.9');
  assert.ok(!ids(evalRig({ model: 'IC-7300' })).includes('atu-memories'), 'an Icom never sees it');
});
t('tuner memories: a finished run ticks it with the numbers; unavailable says why; skipped stays skipped', () => {
  const done = step(evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', live: { atu: { available: true, lastRun: { at: Date.parse('2026-10-31T15:00:00Z'), total: 56, green: 54, problems: 2 } } } }), 'atu-memories');
  assert.strictEqual(done.state, 'ok');
  assert.ok(/2026-10-31/.test(done.detail) && /54 of 56/.test(done.detail) && /2 need a look/.test(done.detail));
  assert.ok(done.actions.some(a => a.id === 'open-atu-wizard' && /results/i.test(a.label)));
  const bound = step(evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', live: { atu: { available: false, reason: 'POTACAT is sharing the radio with SmartSDR (bound mode).' } } }), 'atu-memories');
  assert.strictEqual(bound.state, 'optional');
  assert.ok(/bound mode/.test(bound.detail));
  const sk = step(evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', prefs: { skipped: ['atu-memories'] } }), 'atu-memories');
  assert.strictEqual(sk.state, 'skipped');
  // Recommended, never nagged: the launch prompt ignores it.
  const r = evalRig({ model: 'FLEX-8400/8600', radioType: 'flex', audioSource: 'smartsdr', input: '', output: '', live: { atu: { available: true } } });
  assert.strictEqual(r.summary.requiredNeverDone, r.steps.filter(s => s.level === 'required' && s.state !== 'ok' && s.state !== 'confirmed').length);
});

// --- step states ---
t('identity: missing callsign or grid needs the operator, with an Open Settings button', () => {
  const r = evalRig({ model: 'IC-7300', live: { grid: '' } });
  const s = step(r, 'station-identity');
  assert.strictEqual(s.state, 'needs');
  assert.ok(s.actions.some(a => a.id === 'open-settings'));
});

t('radio control: disconnected = plain-language steps + CAT notes; inactive rig = "switch to it", not a fault', () => {
  const r = evalRig({ model: 'FT-891', live: { catConnected: false } });
  const s = step(r, 'radio-control');
  assert.strictEqual(s.state, 'needs');
  assert.match(s.instructions[0].steps.join(' '), /switched on and its USB cable/);
  assert.ok(s.instructions.some(b => b.noteId === 'cat-rate-matches'));
  const i = evalRig({ model: 'FT-891', active: false, live: { catConnected: false } });
  assert.strictEqual(step(i, 'radio-control').state, 'unknown');
  assert.match(step(i, 'radio-control').detail, /not the radio in use/);
});

t('listen test: ok / low (still ok) / silent / error / unsupported / none yet', () => {
  const st = (rx) => step(evalRig({ model: 'IC-7300', live: { rxTest: rx } }), 'rx-audio');
  assert.strictEqual(st({ result: 'ok', dbfs: -30 }).state, 'ok');
  const low = st({ result: 'low', dbfs: -60 });
  assert.strictEqual(low.state, 'ok');
  assert.match(low.detail, /quietly/);
  assert.strictEqual(st({ result: 'silent', dbfs: -95 }).state, 'needs');
  assert.strictEqual(st({ result: 'error', error: 'NotFoundError' }).state, 'needs');
  assert.strictEqual(st({ result: 'unsupported' }).state, 'unknown');
  const none = st(null);
  assert.strictEqual(none.state, 'unknown');
  assert.ok(none.actions.some(a => a.id === 'rx-test'));
});

t('FT-710 on a Mac: listen failure and no-power both show the 44,100 Hz note (#1226)', () => {
  const rx = (platform) => step(evalRig({ model: 'FT-710', platform, live: { rxTest: { result: 'error', error: 'NotReadableError' } } }), 'rx-audio');
  const mac = JSON.stringify(rx('darwin').instructions);
  assert.match(mac, /Audio MIDI Setup/, 'listen failure on a Mac names Audio MIDI Setup');
  assert.match(mac, /44,100 Hz/);
  assert.doesNotMatch(JSON.stringify(rx('win32').instructions), /Audio MIDI Setup/, 'not on Windows');
  const tx = step(evalRig({ model: 'FT-710', platform: 'darwin', live: { txTest: { result: 'no-power', keyed: true } } }), 'tx-test');
  assert.match(JSON.stringify(tx.instructions), /Audio MIDI Setup/, 'no-power card on a Mac names it too');
});

t('no audio device chosen: rx and tx need the operator, and the TX test waits', () => {
  const r = evalRig({ model: 'IC-7300', input: '', output: '', live: { rxTest: null, txDeviceTest: null, txTest: null } });
  assert.strictEqual(step(r, 'rx-audio').state, 'needs');
  assert.strictEqual(step(r, 'tx-audio').state, 'needs');
  assert.strictEqual(step(r, 'tx-test').state, 'blocked');
});

t('test transmit outcomes map to plain next steps', () => {
  const tx = (txTest) => step(evalRig({ model: 'FT-710', live: { txTest } }), 'tx-test');
  assert.strictEqual(tx({ result: 'ok', watts: 5 }).state, 'ok');
  const un = tx({ result: 'unmeasured' });
  assert.strictEqual(un.state, 'needs');
  assert.ok(un.actions.some(a => a.id === 'tx-test-confirm'));
  const np = tx({ result: 'no-power' });
  assert.strictEqual(np.state, 'needs');
  assert.match(np.instructions[0].steps.join(' '), /audio is not reaching the radio/);
  // #221: an Icom Network rig takes transmit audio over the LAN, not USB.
  const npNet = step(evalRig({ model: 'IC-7300 MK II', radioType: 'icom-network', audioSource: 'icom-network', live: { txTest: { result: 'no-power' } } }), 'tx-test');
  const netText = JSON.stringify(npNet.instructions);
  assert.ok(/from LAN/.test(netText) && !/from USB/.test(netText), netText);
  assert.ok(netText.includes('DATA MOD → LAN'), 'the LAN setup note is shown: ' + netText);
  assert.ok(/from USB/.test(np.instructions[0].steps.join(' ')), 'a USB rig still says USB');
  assert.match(tx({ result: 'swr-high', swr: 4.2 }).detail, /SWR was 4\.2/);
  const man = tx({ result: 'error', message: 'cannot read', needsManualPower: true });
  assert.ok(man.actions.some(a => a.id === 'tx-test-current-power'));
  const unrestored = tx({ result: 'ok', watts: 5, restored: false, restoreNote: 'Check the power on the radio.' });
  assert.match(unrestored.detail, /Check the power on the radio/);
});

t('clock: unknown offers a check, bad offers the fix', () => {
  assert.strictEqual(step(evalRig({ model: 'IC-7300', live: { clock: null } }), 'clock').state, 'unknown');
  const bad = step(evalRig({ model: 'IC-7300', live: { clock: { level: 'bad', offsetMs: 2400 } } }), 'clock');
  assert.strictEqual(bad.state, 'needs');
  assert.ok(bad.actions.some(a => a.id === 'sync-clock'));
  assert.strictEqual(bad.level, 'recommended', 'the clock never counts toward the launch prompt');
});

t('CW: an operator-confirmed menu note shows "confirmed", never the measured tick', () => {
  const cw = step(evalRig({ model: 'FT-891', prefs: { confirmed: ['ft891-pc-keying'] } }), 'cw-keying');
  assert.strictEqual(cw.state, 'confirmed');
  assert.strictEqual(step(evalRig({ model: 'FT-891' }), 'cw-keying').state, 'optional');
});

t('band scope: driver missing (Windows) -> driver page; library missing -> download + "Find the file for me"', () => {
  const drv = step(evalRig({ model: 'FT-710', live: { scope: { libraryFound: false, d2xxFound: false } } }), 'band-scope');
  assert.strictEqual(drv.state, 'needs');
  assert.ok(drv.actions.some(a => a.id === 'open-ftdi-driver'));
  const lib = step(evalRig({ model: 'FT-710', live: { scope: { libraryFound: false, d2xxFound: true } } }), 'band-scope');
  assert.strictEqual(lib.state, 'needs');
  assert.deepStrictEqual(lib.actions.map(a => a.id), ['open-ftdi-download', 'locate-ft4222', 'skip']);
  assert.match(lib.instructions[0].steps.join(' '), /amd64/);
});

t('band scope: installed but never run -> open the scope; live -> ok; helper diagnosis shown; skip/unskip', () => {
  const ready = step(evalRig({ model: 'FT-710', live: { scope: { libraryFound: true, d2xxFound: true, status: 'stopped' } } }), 'band-scope');
  assert.strictEqual(ready.state, 'unknown');
  assert.ok(ready.actions.some(a => a.id === 'open-scope'));
  assert.match(ready.detail, /03-01-26 SCU-LAN10/);
  assert.strictEqual(step(evalRig({ model: 'FT-710', live: { scope: { libraryFound: true, d2xxFound: true, status: 'live' } } }), 'band-scope').state, 'ok');
  // W0TLP: the file is on disk, the helper could not load it. Never "installed, open the scope".
  const noLoad = step(evalRig({ model: 'FT-710', live: { scope: { libraryFound: true, d2xxFound: true, status: 'blocked', diagKey: 'no-library', diagHeadline: 'LibFT4222 is on this computer but would not load' } } }), 'band-scope');
  assert.strictEqual(noLoad.state, 'needs');
  assert.ok(/would not load/.test(noLoad.detail));
  assert.ok(noLoad.actions.some(a => a.id === 'locate-ft4222'));
  const diag = step(evalRig({ model: 'FT-710', live: { scope: { libraryFound: true, d2xxFound: true, status: 'blocked', diagKey: 'no-device', diagHeadline: 'No FT4222 device found on USB', diagAction: 'Turn the radio on.' } } }), 'band-scope');
  assert.strictEqual(diag.state, 'needs');
  assert.strictEqual(diag.detail, 'No FT4222 device found on USB');
  const sk = step(evalRig({ model: 'FT-710', prefs: { skipped: ['band-scope'] }, live: { scope: { libraryFound: false, d2xxFound: true } } }), 'band-scope');
  assert.strictEqual(sk.state, 'skipped');
  assert.ok(sk.actions.some(a => a.id === 'unskip'));
});

t('band scope on a Mac (#360): Mac download steps, libftd2xx beside the library, the loader reason shown', () => {
  const lib = step(evalRig({ model: 'FT-710', platform: 'darwin', live: { scope: { libraryFound: false, d2xxFound: true } } }), 'band-scope');
  const words = lib.instructions[0].steps.join(' ');
  assert.match(words, /\.dmg/);
  assert.match(words, /"build"/);
  assert.doesNotMatch(words + lib.detail, /amd64|\.dll|zip file\.$/);
  const noD2 = step(evalRig({ model: 'FT-710', platform: 'darwin', live: { scope: { libraryFound: true, d2xxFound: false } } }), 'band-scope');
  assert.strictEqual(noD2.state, 'needs');
  assert.match(noD2.detail, /libftd2xx\.dylib/);
  assert.ok(noD2.actions.some(a => a.id === 'locate-ft4222'));
  const noLoad = step(evalRig({ model: 'FT-710', platform: 'darwin', live: { scope: { libraryFound: true, d2xxFound: true, status: 'blocked', diagKey: 'no-library',
    diagHeadline: 'LibFT4222 is on this computer but would not load', diagDetail: 'The computer said: Library not loaded: libftd2xx.dylib' } } }), 'band-scope');
  const s = noLoad.instructions[0].steps.join(' ');
  assert.match(s, /The computer said: Library not loaded/);
  assert.doesNotMatch(s, /amd64|\.dll/);
});

// --- summary, remembered passes, the launch prompt ---
t('summary: next = first unfinished required step that is not waiting on another', () => {
  const r = evalRig({ model: 'IC-7300', live: { rxTest: null, txTest: null } });
  assert.strictEqual(r.summary.next, 'rx-audio');
  assert.strictEqual(r.summary.requiredLeft, 2);
});

t('a test that passed in an earlier session shows "Worked on <date>" and is not asked about again', () => {
  const at = Date.parse('2026-09-20T12:00:00Z');
  const r = evalRig({ model: 'IC-7300', live: { rxTest: null, txDeviceTest: null, txTest: null }, prefs: { passed: { 'rx-audio': at, 'tx-audio': at, 'tx-test': at } } });
  assert.strictEqual(step(r, 'rx-audio').state, 'ok');
  assert.match(step(r, 'rx-audio').detail, /Worked on 2026-09-20/);
  assert.strictEqual(step(r, 'tx-test').state, 'ok');
  assert.strictEqual(r.summary.requiredLeft, 0);
});

t('launch prompt: only required steps that have NEVER worked; a radio that is just switched off does not nag', () => {
  const at = Date.now();
  const allPassed = { 'station-identity': at, 'radio-control': at, 'rx-audio': at, 'tx-audio': at, 'tx-test': at };
  const off = evalRig({ model: 'FT-710', live: { catConnected: false, rxTest: null, txDeviceTest: null, txTest: null }, prefs: { passed: allPassed } });
  assert.ok(off.summary.requiredLeft > 0, 'the checklist itself shows the live truth');
  assert.strictEqual(SS.shouldPromptAtLaunch(off, {}), false);
  const fresh = evalRig({ model: 'FT-710', live: { txTest: null } });
  assert.strictEqual(SS.shouldPromptAtLaunch(fresh, {}), true);
  assert.strictEqual(SS.shouldPromptAtLaunch(fresh, { hidden: true }), false, '"Don\'t ask again" is final');
  const optionalOnly = evalRig({ model: 'FT-710', live: { scope: { libraryFound: false, d2xxFound: true } } });
  assert.strictEqual(SS.shouldPromptAtLaunch(optionalOnly, {}), false, 'optional features never nag');
});

t('"new for your radio": once, after the update that added it, only while not working', () => {
  const r = evalRig({ model: 'FT-710', live: { scope: { libraryFound: false, d2xxFound: true } } });
  assert.deepStrictEqual(SS.newStepsSince(r, '1.10.22', {}).map(s => s.id), ['band-scope']);
  assert.deepStrictEqual(SS.newStepsSince(r, '1.10.23', {}), [], 'already on the version that added it');
  assert.deepStrictEqual(SS.newStepsSince(r, null, {}), [], 'fresh install: the checklist itself covers it');
  assert.deepStrictEqual(SS.newStepsSince(r, '1.10.22', { announced: ['band-scope'] }), [], 'shown once');
  assert.deepStrictEqual(SS.newStepsSince(r, '1.10.22', { hidden: true }), []);
  const live = evalRig({ model: 'FT-710', live: { scope: { libraryFound: true, d2xxFound: true, status: 'live' } } });
  assert.deepStrictEqual(SS.newStepsSince(live, '1.10.22', {}), [], 'already working: nothing to announce');
  const other = evalRig({ model: 'IC-7300' });
  assert.deepStrictEqual(SS.newStepsSince(other, '1.10.22', {}), [], 'an IC-7300 owner never hears about the FT-710 scope');
});

t('cmpVersion', () => {
  assert.strictEqual(SS.cmpVersion('1.10.23', '1.10.22'), 1);
  assert.strictEqual(SS.cmpVersion('1.10.9', '1.10.10'), -1);
  assert.strictEqual(SS.cmpVersion('1.10.22', '1.10.22'), 0);
});

t('peMachine tells the 64-bit LibFT4222 from the 32-bit one', () => {
  const pe = (machine) => {
    const b = Buffer.alloc(0x100);
    b.write('MZ', 0, 'latin1');
    b.writeUInt32LE(0x80, 0x3c);
    b.writeUInt32LE(0x00004550, 0x80);
    b.writeUInt16LE(machine, 0x84);
    return b;
  };
  assert.strictEqual(SS.peMachine(pe(0x8664)), 'x64');
  assert.strictEqual(SS.peMachine(pe(0x14c)), 'x86');
  assert.strictEqual(SS.peMachine(Buffer.from('not a dll')), null);
  const real = path.join(__dirname, '..', 'assets', 'hamlib', 'libhamlib-4.dll');
  if (fs.existsSync(real)) assert.strictEqual(SS.peMachine(fs.readFileSync(real)), 'x64');
});

// --- wiring guards ---
t('main.js: settings saves keep setup progress; test-transmit restore trusts only a readback; scope finds our FTDI copy', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\s+/g, ' ');
  const has = (snip) => assert.ok(main.includes(snip.replace(/\s+/g, ' ')), 'main.js missing: ' + snip);
  has("const SETUP_KEYS = ['setupPassed', 'setupSkipped', 'setupChecklistHidden', 'setupAnnounced', 'setupShareId', 'setupShared', 'setupMeasured', 'metersSeen', 'winlinkAudio', 'modemCable', 'atuBands'];");
  has('_lastPowerReadback = { watts: Number(watts) || 0, at: Date.now() }; if (!isRemoteMode()) stationSetupReconcilePower(Number(watts) || 0);');
  has('const back = await waitForPowerReadback(sentAt, (w) => w > testW + 0.5, 6000);');
  has("if (process.platform === 'win32') pre('PATH', ';');");
  has('env.POTACAT_FTDI_DIR = ftdiDir;');
  has("const plan = Ft4222Lib.installPlan({ platform: plat, chosenName: path.basename(src), siblings });");
  // The "would not load" card is the platform's (#360): no amd64 advice hard-coded in main.js.
  assert.ok(!main.includes("choose LibFT4222-64.dll from the amd64 folder.' };"), 'main.js still hard-codes the Windows wording for every platform');
  has("proc = spawn(helperPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env });");
  has("_stationSetupLaunchLastVersion = settings.lastVersion || null;");
  for (const ch of ['station-setup-get', 'station-setup-report', 'station-setup-action']) has(`ipcMain.handle('${ch}'`);
  // The only transmit paths are operator actions: never an automatic check.
  assert.ok(!/autoChecks[^}]*tx-test/.test(readSrc(path.join(__dirname, '..', 'renderer', 'station-setup.js'))), 'tx-test must never be an automatic check');
});

t('renderer: window, entry points, launch card, bug-report line', () => {
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'index.html'));
  for (const id of ['station-setup-dialog', 'station-setup-card', 'view-station-setup-btn', 'settings-station-setup-btn']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('<script src="station-setup.js"></script>'));
  const pre = readSrc(path.join(__dirname, '..', 'preload.js'));
  for (const fn of ['stationSetupGet', 'stationSetupReport', 'stationSetupAction', 'onStationSetupChanged']) assert.ok(pre.includes(fn + ':'), fn);
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
  assert.ok(app.includes("'**Station Setup:** ' + md.stationSetup"));
  assert.ok(app.includes('window.openStationSetup(newId)'), 'Add Rig opens the checklist');
});

// K3SBP's 8600, 2026-09-25: the restore safety saw the 5 W readback 80 ms
// after the drop and set the radio back to 100 W mid-test.
t('the power-restore safety stays out of a test that is still running', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const rec = main.slice(main.indexOf('function stationSetupReconcilePower('), main.indexOf('function stationSetupReconcilePower(') + 900);
  assert.ok(/carrierRunning: !!\(_stationSetupTxTest \|\| _stationSetupTxBusy \|\| _externalAtuActive\)/.test(rec));
  const run = main.slice(main.indexOf('async function runStationSetupTxTest('), main.indexOf('async function _runStationSetupTxTest('));
  assert.ok(/_stationSetupTxBusy = true;\s*try \{ return await _runStationSetupTxTest\(rigId, opts\); \}\s*finally \{ _stationSetupTxBusy = false;( releaseRadio\('setup-test'\);)? \}/.test(run),
    'held from before the power drop until the restore is confirmed');
});

// An audio tone cannot modulate a radio in CW: it keys and radiates nothing.
t('the test transmit refuses in CW mode, before touching power or PTT, and logs the mode', () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const run = main.slice(main.indexOf('async function _runStationSetupTxTest('), main.indexOf('async function _runStationSetupTxTest(') + 9000);
  const cw = run.indexOf("if (/^CW/.test(modeNow))");
  assert.ok(cw > 0 && cw < run.indexOf("action: 'set-tx-power'") && cw < run.indexOf('startJtcatTune('));
  assert.ok(run.includes("sendCatLog(`[Setup] test transmit${voice ? ' (voice)' : ''}: radio mode"), 'logs the mode');
});

// K3SBP 2026-09-25: typed a status label (FLEX) in the rig editor, pressed
// the main Settings Save, and the edit was dropped without a word.
t('Settings Save commits an open rig editor first', () => {
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js')).replace(/\r\n/g, '\n');
  assert.ok(app.includes("settingsSave.addEventListener('click', saveSettingsDialog);"));
  const save = app.slice(app.indexOf('async function saveSettingsDialog()'), app.indexOf('async function saveSettingsDialog()') + 700);
  assert.ok(/if \(rigEditorMode\) \{\s*const committed = await saveRigEditor\(\);\s*if \(!committed\) return;/.test(save));
  assert.ok(/rigSaveBtn\.addEventListener\('click', \(\) => \{ saveRigEditor\(\); \}\);/.test(app));
});

// Voice transmit (1.13.11): "FT8 works, voice is silent" is a radio menu the
// data test never touches (KD9OUT, KD9WJY, thecoffeepotcodger, KJ5CHK).
t('voice transmit: waits for the data test, then offers the voice tone; 0 W names the radio menu', () => {
  assert.strictEqual(step(evalRig({ model: 'FT-710', live: { txTest: null } }), 'voice-tx').state, 'blocked', 'before the transmit test passes');
  const ready = step(evalRig({ model: 'FT-710', live: { txTest: { result: 'ok', watts: 5 } } }), 'voice-tx');
  assert.strictEqual(ready.state, 'unknown');
  assert.deepStrictEqual(ready.actions.map(a => a.id), ['voice-test']);
  assert.strictEqual(ready.level, 'recommended');
  const silent = step(evalRig({ model: 'FT-710', live: { txTest: { result: 'ok' }, voiceTest: { result: 'no-power', hint: 'On the radio set SSB MOD SOURCE to REAR' } } }), 'voice-tx');
  assert.strictEqual(silent.state, 'needs');
  assert.ok(silent.instructions[0].steps[0].includes('SSB MOD SOURCE'));
  assert.strictEqual(step(evalRig({ model: 'FT-710', live: { txTest: { result: 'ok' }, voiceTest: { result: 'ok', watts: 5 } } }), 'voice-tx').state, 'ok');
  assert.strictEqual(step(evalRig({ model: 'FLEX-6600', audioSource: 'smartsdr' }), 'voice-tx'), undefined, 'a Flex is not offered it');
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  assert.ok(main.includes("case 'voice-test': await runStationSetupTxTest(rigId, { voice: true }); break;"));
  assert.ok(main.includes("noDataSwap: voice, ...dataSwap });"), 'the voice tone never swaps to DATA');
  assert.ok(main.includes('&& !opts.noDataSwap && !yaesuVoice'), 'handleRemotePtt honours it');
});

// #1402: a radio POTACAT cannot read power from (FT-991A) could never pass this
// step: it asked "did the power meter move?" with no way to say yes.
t('voice transmit: where power cannot be read, the operator can say the meter moved, and is told what to check if it did not', () => {
  const voice = (model, voiceTest, brand) => step(evalRig({ model, brand, live: { txTest: { result: 'ok' }, voiceTest } }), 'voice-tx');
  for (const result of ['unmeasured', 'unconfirmed']) {
    const v = voice('FT-991/991A', { result });
    assert.strictEqual(v.state, 'needs');
    const yes = v.actions.find((a) => a.id === 'voice-test-confirm');
    assert.ok(yes && yes.label === 'Yes, the meter moved', result + ' offers the answer');
    const words = v.instructions.map((i) => i.steps.join(' ')).join(' ');
    assert.ok(/(If it did not|the meter did not move): [^]*106 SSB MIC SELECT = REAR[^]*109 SSB PORT SELECT = USB/.test(words), result + ' names the radio menus');
  }
  const ok = voice('FT-991/991A', { result: 'ok', watts: 0, byOperator: true });
  assert.strictEqual(ok.state, 'ok');
  assert.match(ok.detail, /You confirmed/);
  // A measured result is not the operator's to overrule.
  for (const result of ['no-power', 'not-keyed']) assert.ok(!voice('FT-710', { result }).actions.some((a) => a.id === 'voice-test-confirm'), result);
  const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
  const c = main.slice(main.indexOf("case 'voice-test-confirm': {"), main.indexOf("case 'check-clock'"));
  assert.ok(/r\.voiceTest = \{ result: 'ok', watts: 0, swr: 0, byOperator: true, at: Date\.now\(\) \};/.test(c), 'main records the answer');
});

// #755: the transmit test keys in the DATA mode FT8 uses and says so in one line.
t('the transmit step shows what the test switched and put back', () => {
  const note = 'For the test POTACAT switched the radio from USB to its DATA mode, the one FT8 uses, and put it back to USB.';
  const ok = step(evalRig({ model: 'FT-710', live: { txTest: { result: 'ok', watts: 5, modeNote: note } } }), 'tx-test');
  assert.strictEqual(ok.state, 'ok');
  assert.ok(ok.detail.endsWith(note), ok.detail);
  const none = step(evalRig({ model: 'FT-710', live: { txTest: { result: 'no-power', keyed: true, modeNote: note } } }), 'tx-test');
  assert.ok(none.detail.endsWith(note));
  const plain = step(evalRig({ model: 'FT-710', live: { txTest: { result: 'ok', watts: 5 } } }), 'tx-test');
  assert.ok(!/DATA mode/.test(plain.detail), 'no note when nothing was switched');
});

console.log(`Station Setup: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
