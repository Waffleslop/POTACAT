'use strict';
// The main/ files on the way to a transmission or a sign-in follow values main.js replaces: the
// settings, the main window and the Winlink client. Each file here runs for real and is asked before
// and after a replacement: a stale copy would sign in to APRS-IS as the callsign before, tune SSTV to
// the sideband before, or ask a window or a Winlink client that is closed.
// Nothing is keyed and nothing leaves this computer: every connection and radio is a stand-in.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const own = (value) => { const o = ownedValue(); o.set(value); return o; };
const silent = () => {};
/** A main window that writes down what it is sent. */
const win = (name, sent) => ({ isDestroyed: () => false, webContents: { send: (...a) => { sent.push([name, ...a]); } } });

test('winlink-catalog: Winlink is asked through the client of now, for the settings of now', async () => {
  const settingsOwner = own({ myCallsign: '' }), patOwner = ownedValue(), asked = [], saved = [];
  const second = { myCallsign: 'N0CALL' };
  const catalog = require('../main/winlink-catalog')({
    settingsOwner, patOwner, app: { getPath: () => '' }, winlinkMailboxDir: () => 'box', fs: { readFileSync() { throw new Error('none'); } },
    _writeJsonAtomic: silent, _settingsWriteStatus: new Map(), saveSettings: (s) => saved.push(s), winlinkState: { list: () => [] },
    winlinkPopoutSend: silent, winlinkPush: silent, winlinkSend: async () => ({ ok: true }), winlinkLog: silent,
  });
  const client = (name) => ({ mailbox: async () => { asked.push(name); return []; }, message: async () => ({ body: '' }) });
  const why = async () => (await catalog.winlinkCatalogRequestList(false)).error;
  assert.equal(await why(), 'Pat is not running');
  patOwner.set(client('old'));
  assert.match(String(await why()), /callsign/i, 'none in these settings');
  settingsOwner.set(second);
  assert.equal(await why(), undefined);
  patOwner.set(client('new'));
  asked.splice(0, asked.length, ...new Set(asked));
  assert.equal(await why(), undefined);
  assert.deepEqual([...new Set(asked)], ['old', 'new']);
  assert.ok(saved.length > 0 && saved.every((s) => s === second), 'kept in the settings of now');
  patOwner.set(null);
  assert.equal(await why(), 'Pat is not running', 'stopped');
});

test('winlink-vara: the ports, the host and the program are those of the settings now', () => {
  const settingsOwner = own({ winlinkVaraPort: 8310, winlinkVaraFmPort: 8320, cwKeyPort: 'COM7', enableVaraHf: true });
  const vara = require('../main/winlink-vara')({
    settingsOwner, saveSettings: silent, winlinkActiveRig: () => null, _findBinary: silent, findArdop: silent, winlinkAutoAudio: silent,
    listArdopDevices: silent, winlinkLog: silent, winlinkVaraReady: silent, winlinkPush: silent,
  });
  const now = () => [vara._winlinkVaraPort(), vara._winlinkVaraFmPort(), vara._winlinkVaraHost('hf'), vara.winlinkPotacatComPorts().join(), vara._winlinkVaraEnabled('hf')];
  assert.deepEqual(now(), [8310, 8320, '127.0.0.1', 'COM7', true]);
  settingsOwner.set({ winlinkVaraPort: 8410, winlinkVaraFmPort: 8420, winlinkVaraHost: '127.0.0.2', cwKeyPort: 'COM9', enableVaraHf: false });
  assert.deepEqual(now(), [8410, 8420, '127.0.0.2', 'COM9', false]);
});

test('aprs-internet: the internet link signs in with the callsign set now, and the window open now is told', () => {
  const aprsIs = require('../lib/aprs-is'), real = aprsIs.AprsIsClient, links = [];
  aprsIs.AprsIsClient = /** @type {any} */ (class {
    constructor(o) { this.call = o.call; links.push('open ' + o.call); }
    on() {} removeAllListeners() {} connect() {}
    disconnect() { links.push('close ' + this.call); }
    status() { return { state: 'connecting' }; }
  });
  const sent = [], windows = ownedValues(['main']), settingsOwner = own({ myCallsign: 'W1AW' });
  const aprs = require('../main/aprs-internet')({
    windows, settingsOwner, app: { isPackaged: true, getVersion: () => '0.0.0' }, aprsListen: { on: false }, sendCatLog: silent, aprsWinSend: silent,
    js8PushStatus: silent, aprsMessagesRun: silent, aprsMessagesPush: silent, aprsGuestListening: () => false,
    currentPassEnforcement: () => null, currentAprsMessenger: () => null, currentAprsWindow: () => null,
  });
  const told = () => { sent.length = 0; aprs.aprsIgatePush(); return sent.map(([name, ch, s]) => `${name} ${ch} ${s.call} ${s.on}`).join(); };
  try {
    assert.equal(told(), '', 'no window yet');
    windows.set('main', win('old', sent));
    assert.equal(told(), 'old aprs-igate-status W1AW-10 false');
    aprs.aprsUplinkWant('beacon', true);
    settingsOwner.set({ myCallsign: 'K1ABC', aprsIgate: true });
    aprs.aprsUplinkWant(null, false); // what a change of settings asks for
    assert.deepEqual(links, ['open W1AW-10', 'close W1AW-10', 'open K1ABC-10']);
    windows.set('main', win('new', sent));
    assert.equal(told(), 'new aprs-igate-status K1ABC-10 true');
    windows.set('main', null);
    assert.equal(told(), '', 'closed');
  } finally { aprsIs.AprsIsClient = real; }
});

test('cw-macro-vars: the window open now is asked, and only its answer counts', async () => {
  const sent = [], windows = ownedValues(['main']), on = {}, handle = {};
  const cw = require('../main/cw-macro-vars')({
    windows, typedCalls: { current: () => 'W1AW' }, qrz: null, sendCatLog: silent, sendCwTextToRadio: silent, getTunedSpot: () => null,
  });
  cw.register({ on: (ch, fn) => { on[ch] = fn; }, handle: (ch, fn) => { handle[ch] = fn; } });
  const ask = () => handle['cw-macro-vars'](null, 'W1AW');
  const none = JSON.stringify(await ask());
  assert.deepEqual(sent, [], 'no window yet');
  const first = win('old', sent), second = win('new', sent);
  for (const [w, other] of [[first, second], [second, first]]) {
    windows.set('main', w);
    sent.length = 0;
    const answer = ask();
    assert.deepEqual(sent.map(([name]) => name), [w === first ? 'old' : 'new']);
    on['cw-macro-vars-answer']({ sender: other.webContents }, sent[0][2], { name: 'WRONG' });
    on['cw-macro-vars-answer']({ sender: w.webContents }, sent[0][2], { name: 'RIGHT' });
    assert.match(JSON.stringify(await answer), /RIGHT/);
  }
  windows.set('main', null);
  sent.length = 0;
  assert.equal(JSON.stringify(await ask()), none);
  assert.deepEqual(sent, [], 'closed');
});

test('sstv-sideband: a tune uses the sideband saved in the settings now, and a choice is saved there', () => {
  const first = { sstvSidebandByBand: { '40m': 'USB' } }, second = { sstvSidebandByBand: { '40m': 'LSB' } };
  const settingsOwner = own(first), saved = [], modes = [], handle = {};
  const sstv = require('../main/sstv-sideband')({
    settingsOwner, sendCatLog: silent, saveSettings: (s) => saved.push(s), isTransmitting: () => false, isPictureDue: () => false,
    isIdleSession: () => false, isMultiRunning: () => false, getWindow: () => null, getRadio: () => ({ freqHz: 7171000, mode: 'LSB' }),
    setRadioMode: (mode) => modes.push(mode),
  });
  sstv.register({ handle: (ch, fn) => { handle[ch] = fn; } });
  assert.equal(sstv.modeFromDevice(7171, 'LSB', true), 'USB');
  settingsOwner.set(second);
  assert.equal(sstv.modeFromDevice(7171, 'USB', true), 'LSB');
  handle['sstv-sideband-set'](null, { band: '40m', choice: 'USB', remember: true });
  assert.deepEqual(modes, ['USB']);
  assert.equal(saved.length, 1);
  assert.equal(saved[0], second);
  assert.equal(second.sstvSidebandByBand['40m'], 'USB');
});
