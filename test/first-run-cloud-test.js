// A shorter first run, the Cloud step (lib/first-run.js + renderer/first-run-cloud.js):
// offered after the radio check whichever way it ended, only for a radio
// here; the form rules; plain-words errors with a way on; the price from the
// billing code; the password never kept; both exits to the pairing screen;
// the events counted only for a new install; and GitHub #314 for this flow:
// creating or switching an operator profile during sign-up keeps the rig list.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readSrc } = require('./_src');
const FR = require('../lib/first-run');
const CloudBillingUi = require('../lib/cloud-billing-ui');
const SF = require('../lib/settings-file');
const { globalWithPointer } = require('../lib/profile-switch-guard');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok ' + name); }
  catch (err) { fail++; console.log('  FAIL ' + name + '\n    ' + (err && err.stack || err)); }
}
const R = (f) => readSrc(path.join(__dirname, '..', f)).replace(/\r\n/g, '\n');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');

console.log('The first run\'s Cloud step');

const atCheck = (extra) => Object.assign({ step: 'check', where: 'here', rigId: 'rig_1' }, extra || {});

t('reached after the radio check, passed, failed or skipped; only for a radio here', () => {
  for (const res of FR.RADIO_CHECK_RESULTS) assert.strictEqual(FR.finishCheck(atCheck(), res, 5).state.step, 'cloud', res);
  for (const where of ['remote', 'none']) {
    assert.strictEqual(FR.offersCloud({ where }), false, where);
    assert.strictEqual(FR.finishCheck(atCheck({ where }), 'skipped', 5).state.step, 'done', where);
  }
  assert.strictEqual(FR.nextStep('check'), 'cloud');
  assert.strictEqual(FR.backStep('cloud'), 'check', 'Back works');
  assert.strictEqual(FR.stepLabel('cloud'), 'Step 5 of 5');
});

t('closing part-way resumes at this step from the card, never at launch', () => {
  const st = FR.finishCheck(atCheck(), 'passed', 5).state;
  const s = { firstRun: false, firstRunState: st };
  assert.strictEqual(FR.openAt(s), null, 'an install past the station step sees nothing unasked');
  assert.strictEqual(FR.resumeStep(s), 'cloud');
  assert.strictEqual(FR.atStep(st, 'check').state.step, 'check');
});

t('existing installs see nothing: firstRun false and no flow', () => {
  assert.strictEqual(FR.openAt({ firstRun: false, myCallsign: 'W1AW', rigs: [{ id: 'a' }] }), null);
  assert.strictEqual(FR.openAt({ firstRun: false, firstRunState: { step: 'cloud' } }), null);
});

t('Esc keeps the email and the mode, never the password', () => {
  const r = FR.keepCloudDraft(atCheck({ step: 'cloud' }), { email: ' a@b.org ', mode: 'signin', password: 'hunter22' });
  assert.deepStrictEqual(r.state.cloudDraft, { email: 'a@b.org', mode: 'signin' });
  assert.deepStrictEqual(Object.keys(r.patch), ['firstRunState']);
  assert.ok(!/hunter22/.test(JSON.stringify(r.patch)), 'no password in the save');
  // A password put into the state by anything else is dropped on read.
  const n = FR.normalize({ step: 'cloud', cloudDraft: { email: 'a@b.org', password: 'hunter22' }, password: 'x' });
  assert.ok(!/hunter22|"password"/.test(JSON.stringify(n)));
  const f = FR.cloudFields({ myCallsign: 'k1abc', firstRunState: r.state });
  assert.deepStrictEqual(f, { email: 'a@b.org', mode: 'signin', callsign: 'K1ABC', needCallsign: false });
  assert.strictEqual(FR.cloudFields({ myCallsign: '' }).needCallsign, true, 'asked here only when the station step left it blank');
});

t('the form: email and password for a new account, the known callsign', () => {
  assert.strictEqual(FR.readCloudForm({ mode: 'trial', email: 'x', password: 'longenough', callsign: 'K1ABC' }).field, 'email');
  assert.strictEqual(FR.readCloudForm({ mode: 'trial', email: 'a@b.org', password: 'short', callsign: 'K1ABC' }).field, 'password');
  assert.strictEqual(FR.readCloudForm({ mode: 'trial', email: 'a@b.org', password: 'longenough', callsign: '' }).field, 'callsign');
  assert.deepStrictEqual(FR.readCloudForm({ mode: 'trial', email: ' a@b.org ', password: 'longenough', callsign: 'k1abc' }), { email: 'a@b.org', password: 'longenough', callsign: 'K1ABC' });
  // Sign-in takes an email or a callsign, as Settings > Cloud does.
  assert.ok(!FR.readCloudForm({ mode: 'signin', email: 'K1ABC', password: 'x' }).error);
  assert.strictEqual(FR.readCloudForm({ mode: 'signin', email: 'K1ABC', password: '' }).field, 'password');
});

t('errors in plain words, each with a way on', () => {
  const taken = FR.cloudErrorText({ error: 'Email already registered', code: 'Email already registered', status: 409 }, 'trial', 'K1ABC');
  assert.strictEqual(taken.kind, 'email-taken');
  assert.strictEqual(taken.action, 'signin');
  const call = FR.cloudErrorText({ error: 'Callsign already registered', code: 'Callsign already registered', status: 409 }, 'trial', 'k1abc');
  assert.strictEqual(call.kind, 'callsign-taken');
  assert.ok(/K1ABC already has a POTACAT Cloud account/.test(call.text));
  assert.strictEqual(call.action, 'signin');
  for (const r of [{ error: 'getaddrinfo ENOTFOUND api.potacat.com', code: 'ENOTFOUND' }, { error: 'Request timeout' }, { error: 'connect ECONNREFUSED' }]) {
    const e = FR.cloudErrorText(r, 'trial');
    assert.strictEqual(e.kind, 'offline', r.error);
    assert.ok(/Home network only/.test(e.text), 'offline offers the other way on');
  }
  const bad = FR.cloudErrorText({ error: 'Invalid credentials' }, 'signin');
  assert.strictEqual(bad.kind, 'bad-login');
  assert.strictEqual(bad.action, 'reset');
  const srv = FR.cloudErrorText({ error: 'POTACAT cloud is gateway error (HTTP 502). Please try again' }, 'trial');
  assert.strictEqual(srv.action, 'retry');
  const other = FR.cloudErrorText({ error: 'POTACAT cloud error (HTTP 400): That is not a valid callsign.' }, 'trial');
  assert.strictEqual(other.text, 'That is not a valid callsign.');
});

t('no card, and the price after the trial, from the billing code', () => {
  const line = FR.cloudPriceLine(CloudBillingUi.PLANS);
  assert.ok(line.includes('No card needed'));
  assert.ok(line.includes(CloudBillingUi.PLANS.monthly.price) && line.includes(CloudBillingUi.PLANS.yearly.price));
  assert.strictEqual(FR.cloudPriceLine(null), 'No card needed for the 30 days.');
  const lib = R('lib/first-run.js');
  assert.ok(!/\$\d/.test(lib), 'no price written in lib/first-run.js');
});

t('starting the trial or signing in is the cloudOn marker; every exit goes to pairing', () => {
  const st = FR.finishCheck(atCheck({ fresh: true }), 'passed', 5).state;
  for (const choice of ['trial', 'signin', 'already']) {
    const r = FR.finishCloud(st, choice, 100);
    assert.strictEqual(r.state.milestones.cloudOn, 100, choice);
    assert.strictEqual(r.lanOnly, false);
    assert.strictEqual(r.state.step, 'done');
    assert.deepStrictEqual(Object.keys(r.patch), ['firstRunState']);
  }
  const home = FR.finishCloud(st, 'home', 100);
  assert.ok(!home.state.milestones.cloudOn);
  assert.strictEqual(home.lanOnly, true, 'Home network only pairs on the LAN');
  assert.deepStrictEqual(home.state.cloud, { choice: 'home', at: 100 });
  assert.ok(FR.finishCloud(st, 'later').error);
});

t('events: shown, skipped, accepted, signed in; only for a new install\'s own first run', () => {
  const fresh = FR.finishStation(null, { callsign: 'K1ABC', grid: '', telemetry: true, fresh: true }).state;
  assert.strictEqual(fresh.fresh, true);
  assert.strictEqual(FR.cloudShownEvent(fresh), 'cloud-shown');
  assert.strictEqual(FR.finishCloud(fresh, 'trial').event, 'cloud-accepted');
  assert.strictEqual(FR.finishCloud(fresh, 'signin').event, 'cloud-signin');
  assert.strictEqual(FR.finishCloud(fresh, 'home').event, 'cloud-skipped');
  assert.strictEqual(FR.finishCloud(fresh, 'already').event, null, 'nothing was asked');
  const f11 = FR.finishStation(null, { callsign: 'K1ABC', grid: '', telemetry: true }).state;
  assert.strictEqual(FR.cloudShownEvent(f11), null, 'F11 on an old install is not counted');
  assert.strictEqual(FR.finishCloud(f11, 'trial').event, null);
});

console.log('GitHub #314 in this flow: the rig list survives a profile made or switched during sign-up');

// main.js keeps the operator split; this reproduces it from main.js's own key list.
const main = R('main.js');
const gBlock = main.slice(main.indexOf('const GLOBAL_KEYS = new Set(['), main.indexOf(']);', main.indexOf('const GLOBAL_KEYS = new Set([')));
const GLOBAL_KEYS = new Set([...gBlock.matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
function split(s) {
  const g = {}, p = {};
  for (const [k, v] of Object.entries(s)) (GLOBAL_KEYS.has(k) ? g : p)[k] = v;
  return { global: g, profile: p };
}
// main.js saveSettings: a callsign and no profile yet makes the profile.
function saveLikeMain(s, files) {
  if (!s.activeProfile && s.myCallsign) s.activeProfile = String(s.myCallsign).toUpperCase();
  if (!s.activeProfile) { files.global = JSON.parse(JSON.stringify(s)); return; }
  const { global, profile } = split(s);
  files.global = JSON.parse(JSON.stringify(global));
  files.profiles[global.activeProfile] = JSON.parse(JSON.stringify(profile));
}
const FT710 = { id: 'rig_ft710', name: 'FT-710', model: 'FT-710', catTarget: { type: 'serial', path: 'COM4', baudRate: 38400 } };

t('main.js still makes the profile the way this test copies', () => {
  const i = main.indexOf('function saveSettings(s, entered) {');
  const fn = main.slice(i, main.indexOf('\n}\n', i));
  assert.ok(/if \(!s\.activeProfile && s\.myCallsign\) \{/.test(fn));
  assert.ok(/_splitSettings\(s\)/.test(fn));
  for (const k of ['rigs', 'activeRigId', 'activeProfile', 'firstRunState', 'onboardingEventsSent']) assert.ok(GLOBAL_KEYS.has(k), k + ' is a machine key');
});

t('a blank callsign at the station step, typed on the Cloud step: the new profile keeps the radio', () => {
  const files = { global: null, profiles: {} };
  // After the radio step: no callsign yet, so no profile; one flat file.
  const mem = { firstRun: false, myCallsign: '', rigs: [FT710], activeRigId: FT710.id, catTarget: FT710.catTarget, firstRunState: FR.finishCheck(atCheck({ rigId: FT710.id }), 'passed', 5).state };
  saveLikeMain(mem, files);
  assert.deepStrictEqual(files.global.rigs, [FT710]);
  // Sign-up: cloud-ipc saves the tokens (the whole settings object) ...
  Object.assign(mem, { cloudAccessToken: 'tok', cloudRefreshToken: 'ref', cloudUser: { id: 'u1' } });
  saveLikeMain(mem, files);
  // ... the Cloud step saves the callsign it asked for, which makes the profile ...
  const form = FR.readCloudForm({ mode: 'trial', email: 'a@b.org', password: 'longenough', callsign: 'k1abc' });
  Object.assign(mem, { myCallsign: form.callsign });
  saveLikeMain(mem, files);
  // ... and the end of the step.
  const done = FR.finishCloud(mem.firstRunState, 'trial', 9);
  Object.assign(mem, done.patch);
  saveLikeMain(mem, files);
  assert.strictEqual(files.global.activeProfile, 'K1ABC', 'the profile was made during sign-up');
  assert.deepStrictEqual(files.global.rigs, [FT710], 'the rig list is in the machine file');
  assert.strictEqual(files.global.activeRigId, FT710.id);
  assert.strictEqual(files.global.firstRunState.milestones.cloudOn, 9);
  assert.ok(!('rigs' in files.profiles.K1ABC), 'not in the operator file, where a switch would leave it behind');
  assert.ok(!JSON.stringify(files).includes('longenough'), 'no password in any file');
});

t('switching profile during sign-up with settings.json unreadable: the rig list is written back', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-fr-cloud-314-'));
  try {
    SF._resetForTests();
    const SETTINGS_PATH = path.join(root, 'settings.json');
    fs.writeFileSync(SETTINGS_PATH, '{"activeProfile": "K1AB'); // another program had it half-written
    const mem = { activeProfile: 'K1ABC', myCallsign: 'K1ABC', rigs: [FT710], activeRigId: FT710.id, firstRunState: { step: 'cloud', where: 'here' } };
    const r = SF.readSettingsFile(SETTINGS_PATH, { keepCorrupt: false });
    assert.strictEqual(r.data, null);
    SF.writeSettingsFile(SETTINGS_PATH, globalWithPointer(r.data, split(mem).global, 'w2xyz'));
    const back = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    assert.strictEqual(back.activeProfile, 'W2XYZ');
    assert.deepStrictEqual(back.rigs, [FT710]);
    assert.strictEqual(back.activeRigId, FT710.id);
    assert.strictEqual(back.firstRunState.step, 'cloud', 'the flow resumes where it was');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

t('the Cloud step never saves the rig list or moves the operator itself', () => {
  const code = stripComments(R('renderer/first-run-cloud.js'));
  assert.ok(!/rigs|activeRigId|activeProfile/.test(code), 'no rig or profile keys');
  assert.ok(!/[Pp]rofile(Switch|Add|Create)|switchProfile|addProfile/.test(code), 'no profile switch from here');
  const saves = [...code.matchAll(/saveSettings\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.deepStrictEqual(saves.sort(), ['r.patch', 'r.patch', '{ myCallsign: form.callsign }'].sort());
});

console.log('The screen');
const html = R('renderer/index.html');
const ui = R('renderer/first-run-cloud.js');
const app = R('renderer/app.js');
const radio = R('renderer/first-run-radio.js');

t('the screen: two equal ways on, sign-in, price line, Back', () => {
  const sec = html.slice(html.indexOf('id="welcome-screen-cloud"'), html.indexOf('</section>', html.indexOf('id="welcome-screen-cloud"')));
  assert.ok(/data-step="cloud"/.test(html));
  assert.ok(/<button type="button" id="wcl-start" class="wcl-choice wcl-primary">Start 30 days free<\/button>/.test(sec));
  assert.ok(/<button type="button" id="wcl-home" class="wcl-choice wcl-home">Home network only<\/button>/.test(sec), 'same class and size as the primary');
  assert.ok(/id="wcl-mode"[^>]*>I already have a POTACAT Cloud account</.test(sec));
  assert.ok(/id="wcl-back"/.test(sec) && /id="wcl-price"/.test(sec));
  assert.ok(/<input type="password" id="wcl-password"/.test(sec));
  assert.ok(/<input type="text" id="wcl-email"/.test(sec), 'a text box: sign-in takes a callsign too');
  assert.ok(/<script src="first-run-cloud\.js"><\/script>/.test(html));
});

t('no offer, extension or discount wording, and no emoji, on the screen or in its code', () => {
  const sec = html.slice(html.indexOf('id="welcome-screen-cloud"'), html.indexOf('</section>', html.indexOf('id="welcome-screen-cloud"')));
  const lib = R('lib/first-run.js');
  const cloudLib = lib.slice(lib.indexOf('// --- The Cloud step'), lib.indexOf('function cloudShownEvent'));
  for (const [name, src] of [['screen', sec], ['first-run-cloud.js', ui], ['lib Cloud step', cloudLib]]) {
    assert.ok(!/\b(offer|discount|extension|extend|deal|save \d|% off|months? free|limited time)\b/i.test(src), name + ': no offer wording');
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(src), name + ': no emoji');
  }
});

t('the renderer: entry welcome, price from CloudBillingUi, the auto tunnel path, the pairing hook', () => {
  assert.ok(/window\.api\.cloudRegister\(form\.email, form\.password, form\.callsign, \{ entry: 'welcome' \}\)/.test(ui));
  assert.ok(/window\.api\.cloudLogin\(form\.email, form\.password\)/.test(ui));
  assert.ok(/FR\.cloudPriceLine\(window\.CloudBillingUi && window\.CloudBillingUi\.PLANS\)/.test(ui));
  assert.ok(/window\.api\.cloudRefreshSubscription\(\)/.test(ui), 'a sign-in reads the access, so the tunnel rule runs');
  assert.ok(/passwordEl\.value = '';/.test(ui), 'the password box is cleared once Cloud says yes');
  assert.ok(/flow\(\)\.openPairing\(\{/.test(ui));
  assert.ok(/openPairing: \(opts\) => _pairDeviceOpen\(opts\),/.test(app));
  assert.ok(/function _pairDeviceOpen\(opts\) \{/.test(app) && /pair-screen-route-note/.test(app));
  assert.ok(/id="pair-screen-route-note"/.test(html));
  assert.ok(/if \(r\.state\.step === 'cloud'\) \{ flow\(\)\.showStep\('cloud'\); return; \}/.test(radio), 'the check goes on to Cloud');
  assert.ok(/if \(_welcomeStep === 'cloud' && window\.FirstRunCloud\) \{ window\.FirstRunCloud\.keepDraft\(\); return; \}/.test(app), 'Esc keeps the email');
  assert.ok(/fresh: s\.firstRun === true/.test(app), 'only a new install is counted');
  assert.ok(/if \(st && st\.loggedIn\) \{ await finish\('already'\); return; \}/.test(ui), 'already signed in: nothing asked');
  assert.ok(!/localStorage|sessionStorage/.test(stripComments(ui)), 'the password goes nowhere but its box');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
