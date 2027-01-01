#!/usr/bin/env node
'use strict';
// #1394: "Recheck QRZ Subscription" signed in with the saved details, not the
// ones typed, and for 5 minutes after a refusal it repeated that refusal
// without asking QRZ. The real client runs here against a stand-in for QRZ;
// nothing leaves this computer.
// Run: node test/qrz-recheck-typed-test.js
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { readSrc } = require('./_src');
const { QrzClient } = require('../lib/qrz');
const { ownedValue } = require('../lib/owned-value');
const startQrz = require('../main/qrz');

let asked = []; // "user/password" of each sign-in that reached "QRZ"
let down = false;
const GOOD = 'right-one';
https.get = (url, _opts, done) => {
  const q = new URL(url).searchParams;
  asked.push(`${q.get('username')}/${q.get('password')}`);
  const req = new EventEmitter();
  setImmediate(() => {
    if (down) return req.emit('error', new Error('getaddrinfo ENOTFOUND xmldata.qrz.com'));
    const res = new EventEmitter();
    done(res);
    res.emit('data', q.get('password') === GOOD ? '<Key>k1</Key><SubExp>2099-01-01</SubExp>' : '<Error>Username/password incorrect</Error>');
    res.emit('end');
  });
  return req;
};
const output = [];
for (const k of ['log', 'error', 'warn']) {
  const real = console[k];
  console[k] = (...a) => { output.push(a.join(' ')); real(...a); };
}
beforeEach(() => { asked = []; down = false; });

function shack(settings) {
  const routes = new Map();
  const qrz = new QrzClient();
  qrz.setLogger((m) => output.push(m));
  if (settings.enableQrz) qrz.configure(settings.qrzUsername, settings.qrzPassword);
  const settingsOwner = ownedValue();
  settingsOwner.set(settings);
  const h = startQrz({ settingsOwner, ctyOwner: ownedValue(), ipcMain: { handle: (n, f) => routes.set(n, f) }, qrz, QrzClient, sendCatLog: (m) => output.push(m) });
  h.register();
  const check = routes.get('qrz-check-sub');
  return { qrz, onOpen: () => check({}), recheck: (username, password) => check({}, true, { username, password }) };
}
const SAVED_BAD = { enableQrz: true, qrzUsername: 'K1ABC', qrzPassword: 'old-one' };

test('a corrected password is tested as typed, right after the old one was refused', async () => {
  const s = shack(SAVED_BAD);
  assert.match((await s.onOpen()).text, /did not accept/);
  const r = await s.recheck('k1abc ', GOOD);
  assert.deepStrictEqual(asked, ['K1ABC/old-one', `K1ABC/${GOOD}`]);
  assert.strictEqual(r.subscriber, true);
  assert.strictEqual(r.error, undefined);
  assert.match(r.text, /Signed in to QRZ as K1ABC.*Press Save to use these details\./);
});

test('testing unsaved details changes nothing about the saved ones', async () => {
  const s = shack({ ...SAVED_BAD, qrzPassword: GOOD });
  assert.strictEqual((await s.onOpen()).subscriber, true);
  assert.match((await s.recheck('K1ABC', 'typo')).text, /did not accept/);
  assert.strictEqual(s.qrz._password, GOOD);
  assert.strictEqual(s.qrz._sessionKey, 'k1');
  assert.strictEqual(s.qrz._loginFailed, false, 'lookups go on');
});

test('Recheck with the saved details asks QRZ again at once, whatever it said before', async () => {
  const s = shack(SAVED_BAD);
  await s.onOpen();
  const r = await s.recheck('K1ABC', 'old-one');
  assert.strictEqual(asked.length, 2);
  assert.match(r.text, /did not accept/);
  assert.doesNotMatch(r.error, /suppressed/);
  assert.doesNotMatch(r.text, /Press Save/);
});

test('automatic checks still wait 5 minutes after a refusal', async () => {
  const s = shack(SAVED_BAD);
  await s.onOpen();
  await s.onOpen();
  await assert.rejects(s.qrz.login(), /suppressed/);
  assert.strictEqual(asked.length, 1);
});

test('details typed before QRZ lookup was ever saved are tested too; empty boxes are not sent', async () => {
  const s = shack({ enableQrz: false });
  assert.strictEqual((await s.recheck('K1ABC', GOOD)).subscriber, true);
  asked = [];
  for (const [u, p] of [['', GOOD], ['K1ABC', ''], [undefined, undefined]]) {
    assert.match((await s.recheck(u, p)).text, /Enter your QRZ username and password first/);
  }
  assert.deepStrictEqual(asked, []);
});

test('no internet is said as that, and is not taken for a refusal', async () => {
  const s = shack({ enableQrz: false });
  down = true;
  assert.match((await s.recheck('K1ABC', GOOD)).text, /Could not reach QRZ/);
});

test('the button sends what is in the two boxes', () => {
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
  const at = app.indexOf("qrzRecheckBtn.addEventListener('click'");
  assert.match(app.slice(at, at + 500), /qrzCheckSub\(true, \{ username: setQrzUsername\.value, password: setQrzPassword\.value \}\)/);
  assert.match(readSrc(path.join(__dirname, '..', 'preload.js')), /invoke\('qrz-check-sub', force, typed\)/);
});

test('no password was printed or logged', () => {
  for (const line of output) assert.ok(!/old-one|right-one|typo/.test(line), line);
});
