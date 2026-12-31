#!/usr/bin/env node
'use strict';
/**
 * A custom CAT button that sends the radio's own transmit command is asked
 * what a PTT is asked (POTACAT closing, the SWR guard, the licence class, a
 * Guest Pass) and arms the stuck-transmit limit; its un-key clears that limit.
 * A command that does not key is sent as before, with no checks.
 *
 * lib/custom-cat-keying.js recognises the command. What counts as keying is
 * read here from each codec's own "PTT On" / "PTT Off" table entries, so the
 * list follows the codecs.
 *
 * The handler in main.js is run as it stands, against a fake radio.
 *
 * Run: node test/custom-cat-keying-test.js
 */
const assert = require('assert');
const path = require('path');
const vm = require('vm');
const { readSrc } = require('./_src');
const K = require('../lib/custom-cat-keying');
const { TxLimit, tripMessage, limitMsFor, TX_LIMITS_MS } = require('../lib/tx-limit');
const { getModel, RIG_MODELS } = require('../lib/rig-models');
const { KenwoodCodec } = require('../lib/codecs/kenwood-codec');
const { CivCodec } = require('../lib/codecs/civ-codec');
const { RigctldCodec } = require('../lib/codecs/rigctld-codec');
const { YaesuLegacyCodec } = require('../lib/codecs/yaesu-legacy-codec');
const { SmartSdrClient } = require('../lib/smartsdr');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message || e)); }
}
const KEY = { keys: true, leaves: 'keyed' };
const UNKEY = { keys: false, leaves: 'unkeyed' };
const NOTHING = { keys: false, leaves: null };
const entry = (table, key) => (table.find((e) => e.key === key) || {}).value;

// --- the list follows the codecs -------------------------------------------------
test('every text and CI-V radio in the model list: its own PTT On keys, its own PTT Off un-keys', () => {
  let seen = 0;
  for (const name of Object.keys(RIG_MODELS)) {
    const model = getModel(name, null);
    if (!model) continue;
    let codec = null;
    if (model.protocol === 'civ') codec = new CivCodec(model, () => {});
    else if (model.protocol === 'kenwood' || model.protocol === 'yaesu') codec = new KenwoodCodec(model, () => {});
    else if (model.protocol === 'yaesu-legacy') codec = new YaesuLegacyCodec(model, () => {});
    if (!codec) continue;
    const table = codec.getCommandTable();
    const on = entry(table, 'setTransmitOn'), off = entry(table, 'setTransmitOff');
    if (!on || !off) continue;
    seen++;
    const link = { rigType: model.protocol, table, brand: model.brand };
    assert.deepStrictEqual(K.classify(on, link), KEY, `${name}: PTT On ${on}`);
    assert.deepStrictEqual(K.classify(off, link), UNKEY, `${name}: PTT Off ${off}`);
  }
  assert.ok(seen >= 30, 'radios checked: ' + seen);
});

test('a Flex over the SmartSDR API: xmit 1 keys, xmit 0 un-keys (its own table)', () => {
  const table = new SmartSdrClient().getCommandTable();
  assert.deepStrictEqual(K.classify(entry(table, 'setTransmitOn'), { flex: true }), KEY);
  assert.deepStrictEqual(K.classify(entry(table, 'setTransmitOff'), { flex: true }), UNKEY);
  for (const other of table.filter((e) => !/^setTransmit/.test(e.key))) {
    assert.deepStrictEqual(K.classify(other.value, { flex: true }), NOTHING, other.value);
  }
});

test('rigctld: its own PTT lines key when sent as rigctld commands; a radio command is read as that radio\'s', () => {
  const link = (brand) => ({ rigType: 'rigctld', brand, table: new RigctldCodec({ brand, caps: {}, commands: {} }, () => {}).getCommandTable() });
  assert.deepStrictEqual(K.classify('+T 1', link('Yaesu')), KEY);
  assert.deepStrictEqual(K.classify('+T 3', link('Kenwood')), KEY, 'the data-send PTT');
  assert.deepStrictEqual(K.classify('\\set_ptt 1', link('Icom')), KEY);
  assert.deepStrictEqual(K.classify('+T 0', link('Yaesu')), UNKEY);
  assert.deepStrictEqual(K.classify('\\set_ptt 0', link('Icom')), UNKEY);
  assert.deepStrictEqual(K.classify('+V VFOB', link('Yaesu')), NOTHING);
  // Sent to the radio through `w`:
  assert.deepStrictEqual(K.classify('TX1;', link('Yaesu')), KEY);
  assert.deepStrictEqual(K.classify('TX0;', link('Yaesu')), UNKEY);
  assert.deepStrictEqual(K.classify('TX;', link('Kenwood')), KEY);
  assert.deepStrictEqual(K.classify('RX;', link('Kenwood')), UNKEY);
  assert.deepStrictEqual(K.classify('FE FE 94 E0 1C 00 01 FD', link('Icom')), KEY);
  assert.deepStrictEqual(K.classify('T 1', link('Yaesu')), NOTHING, 'plain "T 1" goes to the radio as text, where it is not a command');
});

test('DXLab Commander: CmdTX keys, CmdRX un-keys', () => {
  const link = { rigType: 'commander' };
  assert.deepStrictEqual(K.classify('<command:5>CmdTX<parameters:0>', link), KEY);
  assert.deepStrictEqual(K.classify('<command:5>CmdRX<parameters:0>', link), UNKEY);
  assert.deepStrictEqual(K.classify('<command:10>CmdSetFreq<parameters:17><xcvrfreq:5>21230', link), NOTHING);
});

test('flrig sends no custom commands: nothing keys', () => {
  assert.deepStrictEqual(K.classify('TX1;', { rigType: 'flrig' }), NOTHING);
});

// --- the forms an operator types ---------------------------------------------------
test('CI-V: any radio address, spaced or unbroken, upper or lower case; only 1C 00 is PTT', () => {
  const l = { rigType: 'icom' };
  assert.deepStrictEqual(K.classify('FE FE A4 E0 1C 00 01 FD', l), KEY);
  assert.deepStrictEqual(K.classify('fefe94e01c0001fd', l), KEY);
  assert.deepStrictEqual(K.classify('FE FE 94 E0 1C 00 00 FD', l), UNKEY);
  assert.deepStrictEqual(K.classify('FE FE 94 E0 1C 00 FD', l), NOTHING, 'a read of the PTT state');
  assert.deepStrictEqual(K.classify('FE FE 94 E0 1C 01 02 FD', l), NOTHING, 'the tuner start is not the PTT command');
  assert.deepStrictEqual(K.classify('FE FE 94 E0 16 22 01 FD', l), NOTHING, 'NB on');
  assert.deepStrictEqual(K.classify('FE FE 94 E0 05 00 00 1C 00 01 FD', l), NOTHING, 'a frequency whose digits read 1C 00 01');
});

test('Yaesu text: TX1; and TX2; key, TX0; un-keys, TX; is a read', () => {
  const l = { rigType: 'yaesu', table: [{ key: 'setTransmitOff', value: 'TX0;' }] };
  assert.deepStrictEqual(K.classify('TX1;', l), KEY);
  assert.deepStrictEqual(K.classify('tx1', l), KEY);
  assert.deepStrictEqual(K.classify('TX2;', l), KEY);
  assert.deepStrictEqual(K.classify('TX0;', l), UNKEY);
  assert.deepStrictEqual(K.classify('TX;', l), NOTHING);
  assert.deepStrictEqual(K.classify('MD0C;TX1;', l), KEY, 'after another command');
  assert.deepStrictEqual(K.classify('TX1;TX0;', l), { keys: true, leaves: 'unkeyed' }, 'keys, and leaves the radio on receive');
  for (const c of ['FA014074000;', 'NB01;', 'TXW1;', 'EX030101;', 'KY CQ;', 'AC002;']) assert.deepStrictEqual(K.classify(c, l), NOTHING, c);
});

test('Kenwood text: TX; TX0; TX1; TX2; key, RX; un-keys', () => {
  const l = { rigType: 'kenwood', table: [{ key: 'setTransmitOff', value: 'RX;' }] };
  for (const c of ['TX;', 'TX0;', 'TX1;', 'TX2;', 'tx;']) assert.deepStrictEqual(K.classify(c, l), KEY, c);
  assert.deepStrictEqual(K.classify('RX;', l), UNKEY);
  for (const c of ['FA00014074000;', 'KY CQ TEST;', 'RXW;', 'TXA;']) assert.deepStrictEqual(K.classify(c, l), NOTHING, c);
});

test('where the style is not known, a command that could be the un-key is never called keying', () => {
  const l = { rigType: 'rigctld', brand: 'Hamlib' };
  assert.strictEqual(K.textStyle(l), null);
  assert.deepStrictEqual(K.classify('TX0;', l), NOTHING);
  assert.deepStrictEqual(K.classify('TX;', l), NOTHING);
  assert.deepStrictEqual(K.classify('TX1;', l), KEY);
  assert.deepStrictEqual(K.classify('RX;', l), UNKEY);
});

test('a network Kenwood-style link with no table goes by the make', () => {
  assert.deepStrictEqual(K.classify('TX;', { rigType: 'kenwood', brand: 'Elecraft' }), KEY);
  assert.deepStrictEqual(K.classify('TX0;', { rigType: 'yaesu', brand: 'Yaesu' }), UNKEY);
});

test('empty and odd input never throws and never keys', () => {
  for (const c of ['', null, undefined, ';', ';;', '  ', 'FE FE', 'ZZ', 42]) assert.deepStrictEqual(K.classify(c, {}), NOTHING, String(c));
  assert.deepStrictEqual(K.classify('TX1;', null), KEY);
});

// --- the limit ---------------------------------------------------------------------
function fakeLimit(isKeyed = () => false) {
  const trips = [];
  let timer = null;
  const limit = new TxLimit({ onTrip: (t) => trips.push(t), isKeyed, setTimer: (fn, ms) => { timer = { fn, ms }; return timer; }, clearTimer: () => { timer = null; } });
  return { limit, trips, fire: () => { const t = timer; timer = null; if (t) t.fn(); }, timer: () => timer };
}

test('a key-down arms the limit as a custom button; the un-key clears it', () => {
  const f = fakeLimit();
  assert.strictEqual(K.noteLimit(f.limit, 'keyed'), 'armed');
  assert.strictEqual(f.limit.armed.kind, K.LIMIT_KIND);
  assert.strictEqual(f.timer().ms, TX_LIMITS_MS.voice, 'the voice limit');
  assert.strictEqual(limitMsFor(K.LIMIT_KIND), TX_LIMITS_MS.voice);
  assert.strictEqual(K.noteLimit(f.limit, 'unkeyed'), 'cleared');
  assert.strictEqual(f.limit.armed, null);
  assert.strictEqual(f.timer(), null);
});

test('left keyed, the limit trips and names the custom button', () => {
  const f = fakeLimit();
  K.noteLimit(f.limit, 'keyed');
  f.fire();
  assert.strictEqual(f.trips.length, 1);
  assert.strictEqual(f.trips[0].kind, 'custom');
  assert.ok(/custom CAT button had kept the radio keyed for 10 min/.test(tripMessage('custom', TX_LIMITS_MS.voice)));
});

test('a second key-down does not restart the clock', () => {
  const f = fakeLimit();
  K.noteLimit(f.limit, 'keyed');
  const first = f.limit.armed;
  assert.strictEqual(K.noteLimit(f.limit, 'keyed'), null);
  assert.strictEqual(f.limit.armed, first);
});

test('a PTT in progress keeps its own limit: a custom key-down does not replace it, a custom un-key does not clear it', () => {
  const f = fakeLimit(() => true);
  f.limit.arm('ft8');
  assert.strictEqual(K.noteLimit(f.limit, 'keyed'), null);
  assert.strictEqual(f.limit.armed.kind, 'ft8');
  assert.strictEqual(K.noteLimit(f.limit, 'unkeyed'), null);
  assert.strictEqual(f.limit.armed.kind, 'ft8');
});

test('a command with no PTT in it leaves the limit alone', () => {
  const f = fakeLimit();
  assert.strictEqual(K.noteLimit(f.limit, null), null);
  assert.strictEqual(f.limit.armed, null);
});

// --- the handler in main.js, run as it stands ----------------------------------------
const MAIN = readSrc(path.join(__dirname, '..', 'main.js'));
function fnBody(header) {
  const i = MAIN.indexOf('\n' + header);
  assert.ok(i >= 0, 'missing: ' + header);
  let depth = 0;
  for (let k = MAIN.indexOf(') {', i) + 2; k < MAIN.length; k++) {
    if (MAIN[k] === '{') depth++;
    else if (MAIN[k] === '}') { depth--; if (depth === 0) return MAIN.slice(i + 1, k + 1); }
  }
  throw new Error('unbalanced: ' + header);
}
function caseBody() {
  const at = MAIN.indexOf("      case 'send-custom-cat': {");
  assert.ok(at > 0);
  const end = MAIN.indexOf("\n      case 'custom-cat-read': {", at);
  return MAIN.slice(at, end);
}

function shack(o = {}) {
  const model = getModel(o.model || 'FT-710', null);
  const sent = [], logs = [], notices = [], asked = [];
  const codec = model.protocol === 'civ' ? new CivCodec(model, () => {}) : new KenwoodCodec(model, () => {});
  const f = fakeLimit();
  const ctx = {
    sent, logs, notices, asked, limitTimer: f.timer, console: { log() {} },
    CustomCatKeying: K,
    txAtQuit: { closing: !!o.closing }, _swrTripped: !!o.swr, _currentMode: 'USB',
    passTxAllowed: (mode) => { asked.push(mode); return !o.refusedByLicenceOrPass; },
    yaesuLanTxRefusal: () => null,
    sendCatLog: (m) => logs.push(m),
    vfoPopoutWin: null, remoteServer: { running: true, sendToClient: (m) => notices.push(m) },
    win: { isDestroyed: () => false, webContents: { send: (ch, m) => notices.push({ ch, ...m }) } },
    smartSdr: o.flex ? { connected: true, _send: (c) => sent.push(c) } : null,
    cat: o.flex ? null : { connected: o.connected !== false, sendRaw: (c) => sent.push(c), getCommandTable: () => codec.getCommandTable() },
    customCatReader: { afterPress: () => {} },
    getActiveRigModel: () => model,
    txLimit: () => f.limit,
  };
  vm.createContext(ctx);
  vm.runInContext([
    'const RAW_CAT_KEYDOWN_RE = /(^|;)\\s*TX[12]\\s*(;|$)/i;',
    fnBody('function customCatKeyRefused('),
    'function handleRig(data, meta) {',
    '  const flexSdr = () => smartSdr && smartSdr.connected;',
    `  const rigType = ${JSON.stringify(o.flex ? 'flex' : model.protocol === 'civ' ? 'icom' : model.brand === 'Yaesu' ? 'yaesu' : 'kenwood')};`,
    '  switch (data.action) {',
    caseBody(),
    '  }',
    '}',
    'this.press = (command, meta) => handleRig({ action: "send-custom-cat", command }, meta || null);',
  ].join('\n'), ctx);
  ctx.armed = () => (f.limit.armed ? f.limit.armed.kind : null);
  return ctx;
}

test('a keying button with nothing in the way: sent as typed, the checks asked, the limit armed', () => {
  const s = shack();
  s.press('TX1;');
  assert.deepStrictEqual(s.sent, ['TX1;']);
  assert.deepStrictEqual(s.asked, ['USB'], 'the licence class and a Guest Pass are asked, for the radio\'s mode');
  assert.strictEqual(s.armed(), 'custom');
});

test('its un-key is sent and clears the limit; nothing is asked', () => {
  const s = shack();
  s.press('TX1;'); s.press('TX0;');
  assert.deepStrictEqual(s.sent, ['TX1;', 'TX0;']);
  assert.deepStrictEqual(s.asked, ['USB']);
  assert.strictEqual(s.armed(), null);
});

test('refused by the licence class or a Guest Pass: not sent, no limit', () => {
  const s = shack({ refusedByLicenceOrPass: true });
  s.press('TX1;');
  assert.deepStrictEqual(s.sent, []);
  assert.strictEqual(s.armed(), null);
});

test('refused while the SWR guard holds transmit: not sent, said why, no limit', () => {
  const s = shack({ swr: true });
  s.press('TX1;');
  assert.deepStrictEqual(s.sent, []);
  assert.strictEqual(s.armed(), null);
  assert.ok(s.logs.some((l) => /^\[SWR GUARD\] Custom CAT button not sent/.test(l)), s.logs.join(' | '));
  assert.ok(s.notices.some((n) => n.type === 'tune-blocked') && s.notices.some((n) => n.ch === 'app-notice'), 'said on the phone and in the main window');
});

test('refused once POTACAT has begun closing: not sent, no limit', () => {
  const s = shack({ closing: true });
  s.press('TX1;');
  assert.deepStrictEqual(s.sent, []);
  assert.strictEqual(s.armed(), null);
});

test('the un-key is never refused: SWR guard tripped, closing, licence refusing', () => {
  for (const o of [{ swr: true }, { closing: true }, { refusedByLicenceOrPass: true }]) {
    const s = shack(o);
    s.press('TX0;');
    assert.deepStrictEqual(s.sent, ['TX0;'], JSON.stringify(o));
    assert.deepStrictEqual(s.asked, []);
  }
});

test('a button that does not key is unchanged: sent, nothing asked, no limit, whatever the guard says', () => {
  for (const o of [{}, { swr: true }, { closing: true }, { refusedByLicenceOrPass: true }]) {
    const s = shack(o);
    s.press('NB01;'); s.press('FA014074000;');
    assert.deepStrictEqual(s.sent, ['NB01;', 'FA014074000;'], JSON.stringify(o));
    assert.deepStrictEqual(s.asked, []);
    assert.strictEqual(s.armed(), null);
    assert.deepStrictEqual(s.logs, []);
  }
});

test('an Icom: 1C 00 01 is checked and timed, 1C 00 00 clears', () => {
  const s = shack({ model: 'IC-7300', swr: true });
  s.press('FE FE 94 E0 1C 00 01 FD');
  assert.deepStrictEqual(s.sent, []);
  const ok = shack({ model: 'IC-7300' });
  ok.press('FE FE 94 E0 1C 00 01 FD');
  assert.strictEqual(ok.armed(), 'custom');
  ok.press('FE FE 94 E0 1C 00 00 FD');
  assert.strictEqual(ok.armed(), null);
  assert.strictEqual(ok.sent.length, 2);
});

test('a Flex over the API: xmit 1 is checked and timed, xmit 0 clears', () => {
  const s = shack({ flex: true, swr: true });
  s.press('xmit 1');
  assert.deepStrictEqual(s.sent, []);
  const ok = shack({ flex: true });
  ok.press('xmit 1');
  assert.strictEqual(ok.armed(), 'custom');
  ok.press('xmit 0');
  assert.strictEqual(ok.armed(), null);
  assert.deepStrictEqual(ok.sent, ['xmit 1', 'xmit 0']);
});

test('not connected: nothing is sent, so no limit is armed', () => {
  const s = shack({ connected: false });
  s.press('TX1;');
  assert.deepStrictEqual(s.sent, []);
  assert.strictEqual(s.armed(), null);
});

test('a guest device is still refused before any of this', () => {
  const s = shack();
  s.press('TX1;', { guest: true });
  assert.deepStrictEqual(s.sent, []);
  assert.deepStrictEqual(s.asked, []);
});

// --- review follow-up -------------------------------------------------------------
test('Yaesu MOX: MX1; keys and MX0; un-keys on a Yaesu, and only there', () => {
  const y = { rigType: 'yaesu', table: [{ key: 'setTransmitOff', value: 'TX0;' }] };
  assert.deepStrictEqual(K.classify('MX1;', y), KEY);
  assert.deepStrictEqual(K.classify('mx1', y), KEY);
  assert.deepStrictEqual(K.classify('MX0;', y), UNKEY);
  assert.deepStrictEqual(K.classify('MX;', y), NOTHING, 'a read');
  assert.deepStrictEqual(K.classify('MX1;MX0;', y), { keys: true, leaves: 'unkeyed' });
  assert.deepStrictEqual(K.classify('MX1;', { rigType: 'rigctld', brand: 'Yaesu' }), KEY, 'a Yaesu behind rigctld');
  // MX is not a transmit command in the Kenwood-style command sets.
  const k = { rigType: 'kenwood', table: [{ key: 'setTransmitOff', value: 'RX;' }] };
  assert.deepStrictEqual(K.classify('MX1;', k), NOTHING);
  assert.deepStrictEqual(K.classify('MX1;', { rigType: 'rigctld', brand: 'Hamlib' }), NOTHING, 'make not known');
});

test('text typed as hex bytes is read as the text the radio gets', () => {
  const hex = (t) => Array.from(Buffer.from(t, 'ascii')).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  assert.strictEqual(hex('TX1;'), '54 58 31 3B');
  const rigctldYaesu = { rigType: 'rigctld', brand: 'Yaesu' };
  assert.deepStrictEqual(K.classify('54 58 31 3B', rigctldYaesu), KEY, 'TX1; on rigctld');
  assert.deepStrictEqual(K.classify('54 58 30 3B', rigctldYaesu), UNKEY, 'TX0; on a Yaesu');
  assert.deepStrictEqual(K.classify('54 58 31 3B', { rigType: 'rigctld', brand: 'Hamlib' }), KEY, 'TX1; keys whatever the make');
  assert.deepStrictEqual(K.classify('54 58 30 3B', { rigType: 'rigctld', brand: 'Hamlib' }), NOTHING, 'TX0; with the make not known is left alone');
  const kenwood = { rigType: 'kenwood', table: [{ key: 'setTransmitOff', value: 'RX;' }] };
  assert.deepStrictEqual(K.classify(hex('TX;'), kenwood), KEY);
  assert.deepStrictEqual(K.classify(hex('RX;'), kenwood), UNKEY);
  assert.deepStrictEqual(K.classify(hex('FA00014074000;'), kenwood), NOTHING);
  assert.deepStrictEqual(K.classify(hex('MX1;'), { rigType: 'yaesu', brand: 'Yaesu' }), KEY);
  // A CI-V frame is still a CI-V frame, and bytes that are not text are not read as text.
  assert.deepStrictEqual(K.classify('FE FE 94 E0 1C 00 01 FD', { rigType: 'icom' }), KEY);
  assert.deepStrictEqual(K.classify('54 58 31 3B 00', rigctldYaesu), NOTHING);
});

test('rigctld lines that send a CW message or a voice memory are not the PTT command', () => {
  const l = { rigType: 'rigctld', brand: 'Yaesu' };
  for (const c of ['+b CQ TEST', '\\send_morse CQ', '\\send_voice_mem 1']) assert.deepStrictEqual(K.classify(c, l), NOTHING, c);
});

/** A radio link as main.js sees it: 'ptt' and 'status' events, and `connected`. */
function fakeLink() {
  const { EventEmitter } = require('events');
  const c = new EventEmitter();
  c.connected = true;
  return c;
}

test('the radio reporting receive on a live link clears a custom button\'s limit', () => {
  const f = fakeLimit(), c = fakeLink();
  K.watchLink(c, () => f.limit);
  K.noteLimit(f.limit, 'keyed');
  c.emit('ptt', true);
  assert.ok(f.limit.armed, 'a transmit report changes nothing');
  c.emit('ptt', false);
  assert.strictEqual(f.limit.armed, null);
});

test('a dropped link does not clear it: the radio may still be keyed', () => {
  const f = fakeLimit(), c = fakeLink();
  K.watchLink(c, () => f.limit);
  K.noteLimit(f.limit, 'keyed');
  // What a link that closes says: not connected, then "not transmitting"
  // about POTACAT's own record, then the status.
  c.connected = false;
  c.emit('ptt', false);
  c.emit('status', { connected: false });
  assert.ok(f.limit.armed && f.limit.armed.kind === K.LIMIT_KIND, 'still armed while the link is down');
  assert.ok(f.timer(), 'and still counting');
});

test('the reconnect, which sends receive, clears it', () => {
  const f = fakeLimit(), c = fakeLink();
  K.watchLink(c, () => f.limit);
  K.noteLimit(f.limit, 'keyed');
  c.connected = false; c.emit('ptt', false); c.emit('status', { connected: false });
  c.connected = true; c.emit('status', { connected: true });
  assert.strictEqual(f.limit.armed, null);
  // The controller does send receive on every connect.
  const rc = readSrc(path.join(__dirname, '..', 'lib', 'rig-controller.js'));
  const at = rc.indexOf("this._transport.on('connect', () => {");
  const body = rc.slice(at, rc.indexOf("this._transport.on('close'", at));
  assert.ok(body.indexOf("this.emit('status', { connected: true") > 0 && body.indexOf('this._codec.setTransmit(false);') > 0);
});

test('a link the no-reply watchdog called down and that answers again was sent nothing: the limit stays until a report', () => {
  const f = fakeLimit(), c = fakeLink();
  K.watchLink(c, () => f.limit);
  K.noteLimit(f.limit, 'keyed');
  c.connected = false; c.emit('status', { connected: false, stale: true });
  c.connected = true; c.emit('status', { connected: true });
  assert.ok(f.limit.armed, 'still armed');
  c.emit('ptt', false);
  assert.strictEqual(f.limit.armed, null, 'the radio said receive');
});

test('left keyed across a link drop with no reconnect, the limit still trips', () => {
  const f = fakeLimit(() => true), c = fakeLink();
  K.watchLink(c, () => f.limit);
  K.noteLimit(f.limit, 'keyed');
  c.connected = false; c.emit('ptt', false); c.emit('status', { connected: false });
  assert.ok(f.timer());
  f.fire();
  assert.strictEqual(f.trips.length, 1);
  assert.strictEqual(f.trips[0].kind, K.LIMIT_KIND);
});

test('a PTT\'s own limit is never cleared by the link, and another radio\'s link clears nothing', () => {
  const f = fakeLimit(), c = fakeLink();
  K.watchLink(c, () => f.limit);
  f.limit.arm('voice');
  c.emit('ptt', false); c.emit('status', { connected: true });
  assert.strictEqual(f.limit.armed.kind, 'voice');
  const g = fakeLimit(), other = fakeLink();
  K.watchLink(other, () => null); // not the radio in use
  K.noteLimit(g.limit, 'keyed');
  other.emit('ptt', false); other.emit('status', { connected: true });
  assert.ok(g.limit.armed);
});

test('main.js hands every radio link to that watch', () => {
  assert.ok(MAIN.includes('CustomCatKeying.watchLink(controller, () => (controller === cat ? txLimit() : null));'));
});

console.log(`\nCustom CAT keying: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
