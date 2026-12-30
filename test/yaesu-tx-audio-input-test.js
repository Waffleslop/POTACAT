#!/usr/bin/env node
'use strict';
// FT-991/991A transmit audio input per rig (#602's rule, extended): front
// microphone jack, rear RTTY/DATA jack, or the rear USB jack (the radio's own
// sound card, which ECHOCAT voice plays into). POTACAT sets the radio's
// MIC SELECT / PORT SELECT menus while it is connected and puts the operator's
// values back when it disconnects or closes. The FT-891 half is checked in
// test/ft891-tx-audio-input-test.js.
//
// Commands from the FT-991A CAT Operation Reference Book rev 1711-D:
//   printed p. 7 (PDF p. 8): EX P1 P1 P1 P2 ; read EX P1 P1 P1 ; (P1 001-153)
//   printed p. 8 (PDF p. 9), P2 one digit each:
//     045 AM MIC SELECT 0 MIC 1 REAR      048 AM PORT SELECT 0 DATA 1 USB
//     070 DATA IN SELECT 0 MIC 1 REAR     072 DATA PORT SELECT 0 DATA 1 USB (*)
//     074 FM MIC SELECT 0 MIC 1 REAR      077 FM PKT PORT SELECT 0 DATA 1 USB (*)
//     106 SSB MIC SELECT 0 MIC 1 REAR     109 SSB PORT SELECT 0 DATA 1 USB
// (*) the book prints 1 DATA 2 USB; a radio on DATA answers neither (#1412).
// Factory values: FT-991A Operating Manual EH067M205 2111A, printed p. 125-127.
// The model check: the FT-991A reference p. 7 gives P1 001-153 and p. 9 (PDF
// p. 10) lists 152 SEARCH SETUP (one digit, 0/1); the original FT-991 CAT
// manual 1612-D0 gives P1 001-151 (printed p. 7, PDF p. 8) and its table ends
// at 151 (printed p. 9, PDF p. 10). Its SSB MIC SELECT is 108 and SSB PORT
// SELECT 111 (printed p. 8, PDF p. 9), where the FT-991A has 106/109; 045, 048,
// 070, 072, 074 and 077 are the same item and codes on both (printed p. 8).
// Run: node test/yaesu-tx-audio-input-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { readSrc } = require('./_src');
const Y = require('../lib/yaesu-tx-audio-input');
const F = Y.forModel('FT-991/991A');

let pass = 0, fail = 0;
const pending = [];
function test(name, fn) {
  const done = (e) => { if (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); } else { pass++; console.log('  ok  ' + name); } };
  try { const r = fn(); if (r && r.then) pending.push(r.then(() => done(), done)); else done(); } catch (e) { done(e); }
}

/**
 * A radio that answers EXmmm; reads from its menu table, and the bytes POTACAT wrote.
 * probe: how it answers the model check EX152; ('a' = an FT-991A, 152 SEARCH
 * SETUP is 0; 'q' = '?;' as an FT-991 does, whose menus end at 151; 'timeout'
 * = no answer at all).
 */
function fakeRadio(menus, { choice = 'usb', silent = [], probe = 'a' } = {}) {
  const radio = { menus: Object.assign({}, menus), sent: [], logs: [], notices: [] };
  const guard = F.createGuard({
    choice: () => choice,
    query: async (cmd) => {
      radio.sent.push(cmd);
      if (cmd === 'EX152;') {
        if (probe === 'a') return 'EX1520;';
        if (probe === 'q') return '?;';
        throw new Error('no reply to EX152; within 1500 ms');
      }
      const m = /^EX(\d{3});$/.exec(cmd);
      if (!m || silent.includes(m[1]) || !(m[1] in radio.menus)) return null;
      return 'EX' + m[1] + radio.menus[m[1]] + ';';
    },
    send: (cmd) => {
      radio.sent.push(cmd);
      const m = /^EX(\d{3})(\d);$/.exec(cmd);
      if (m) radio.menus[m[1]] = m[2];
    },
    log: (l) => radio.logs.push(l),
    notice: (m) => radio.notices.push(m),
  });
  return { radio, guard };
}
const writes = (radio) => radio.sent.filter((c) => /^EX\d{4};$/.test(c));

// Factory (operating manual printed p. 125-127): 045 MIC, 048 DATA, 070 REAR,
// 072 DATA, 074 MIC, 077 DATA, 106 MIC, 109 DATA, in CAT codes.
const FACTORY = { '045': '0', '048': '0', '070': '1', '072': '0', '074': '0', '077': '0', '106': '0', '109': '0' };

console.log('FT-991/991A transmit audio input per rig');

test('the exact bytes, against the CAT reference (printed p. 7-8)', () => {
  assert.deepStrictEqual(F.MENUS.map((m) => m.menu), ['045', '048', '070', '072', '074', '077', '106', '109']);
  assert.deepStrictEqual(F.CHOICES.slice().sort(), ['front', 'rear', 'usb']);
  assert.strictEqual(F.readCommand('074'), 'EX074;');
  assert.strictEqual(F.readCommand('109'), 'EX109;');
  // MIC SELECT: 0 MIC, 1 REAR.
  for (const m of ['045', '070', '074', '106']) {
    assert.strictEqual(F.writeCommand(m, '0'), 'EX' + m + '0;');
    assert.strictEqual(F.writeCommand(m, '1'), 'EX' + m + '1;');
    assert.throws(() => F.writeCommand(m, '2'), m);
  }
  // AM / SSB PORT SELECT: 0 DATA, 1 USB.
  for (const m of ['048', '109']) {
    assert.strictEqual(F.writeCommand(m, '0'), 'EX' + m + '0;');
    assert.strictEqual(F.writeCommand(m, '1'), 'EX' + m + '1;');
    assert.throws(() => F.writeCommand(m, '2'), m);
  }
  // DATA / FM PKT PORT SELECT: 0 DATA, 1 USB, not the printed 1/2 (#1412).
  for (const m of ['072', '077']) {
    assert.strictEqual(F.writeCommand(m, '0'), 'EX' + m + '0;');
    assert.strictEqual(F.writeCommand(m, '1'), 'EX' + m + '1;');
    assert.throws(() => F.writeCommand(m, '2'), m);
  }
  assert.throws(() => F.writeCommand('040', '1'), 'only the eight menus can be written');
  assert.throws(() => F.writeCommand('0401', '1'));
  assert.throws(() => F.readCommand('076'), 'not the PTT SELECT menus');
});

test('replies: this menu, a listed value, nothing else', () => {
  assert.strictEqual(F.parseReply('074', 'EX0741;'), '1');
  assert.strictEqual(F.parseReply('074', 'EX0740'), '0');
  assert.strictEqual(F.parseReply('077', 'EX0771;'), '1');
  assert.strictEqual(F.parseReply('077', 'EX0770;'), '0');
  assert.strictEqual(F.parseReply('074', 'EX0743;'), null);
  assert.strictEqual(F.parseReply('074', 'EX1061;'), null, 'another menu\'s answer is not this one');
  assert.strictEqual(F.parseReply('074', 'EX07412;'), null);
  assert.strictEqual(F.parseReply('074', '?;'), null);
  assert.strictEqual(F.parseReply('074', null), null);
});

test('Rear USB on a factory radio: MIC SELECTs to REAR, PORT SELECTs to USB, byte-exact; the operator is told', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'usb' });
  const r = await guard.apply();
  assert.strictEqual(r.action, 'set');
  assert.deepStrictEqual(radio.sent, [
    'EX152;', 'EX045;', 'EX0451;', 'EX048;', 'EX0481;', 'EX070;', 'EX072;', 'EX0721;',
    'EX074;', 'EX0741;', 'EX077;', 'EX0771;', 'EX106;', 'EX1061;', 'EX109;', 'EX1091;',
  ]);
  assert.deepStrictEqual(radio.menus, { '045': '1', '048': '1', '070': '1', '072': '1', '074': '1', '077': '1', '106': '1', '109': '1' });
  assert.strictEqual(radio.notices.length, 1);
  const n = radio.notices[0];
  assert.ok(/FT-991A/.test(n) && /rear USB jack/.test(n) && /FM MIC SELECT \(074\)/.test(n) && /SSB PORT SELECT \(109\)/.test(n) && /go back/.test(n), n);
  assert.ok(!/\(070\)/.test(n), 'an unchanged menu is not named');
  assert.ok(radio.logs.some((l) => /^074 FM MIC SELECT was MIC; set to REAR/.test(l)), radio.logs.join('\n'));
  assert.ok(radio.logs.some((l) => /^077 FM PKT PORT SELECT was DATA; set to USB/.test(l)), radio.logs.join('\n'));
});

test('a radio already set up for FT8 over USB (070 REAR, 072 USB): only the voice menus move', async () => {
  const { radio, guard } = fakeRadio(Object.assign({}, FACTORY, { '072': '1' }), { choice: 'usb' });
  await guard.apply();
  assert.deepStrictEqual(writes(radio), ['EX0451;', 'EX0481;', 'EX0741;', 'EX0771;', 'EX1061;', 'EX1091;']);
});

test('the restore writes back exactly what was there, and only what POTACAT changed', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'usb' });
  await guard.apply();
  radio.sent.length = 0;
  const r = guard.restore('disconnect');
  assert.strictEqual(r.action, 'restored');
  assert.deepStrictEqual(radio.sent, ['EX0450;', 'EX0480;', 'EX0720;', 'EX0740;', 'EX0770;', 'EX1060;', 'EX1090;']);
  assert.deepStrictEqual(radio.menus, FACTORY);
  assert.ok(radio.logs.some((l) => /^074 FM MIC SELECT put back to MIC \(disconnect\)/.test(l)));
  radio.sent.length = 0;
  assert.strictEqual(guard.restore('app quit').action, 'none', 'a second restore sends nothing');
  await guard.apply(); // a late reconnect after the restore sets nothing more
  assert.strictEqual(radio.sent.length, 0);
});

test('a reconnect of the same link does not set twice or lose the operator\'s values', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'usb' });
  await guard.apply();
  const first = writes(radio).length;
  await guard.apply();
  assert.strictEqual(writes(radio).length, first);
  assert.strictEqual(radio.notices.length, 1);
  guard.restore('disconnect');
  assert.deepStrictEqual(radio.menus, FACTORY);
});

test('#1412: an FT-991A with 072 and 077 on DATA (0) is set to USB, and put back', async () => {
  // 106/109 already right, as on the radio that showed it: FT8 keyed with no audio.
  const { radio, guard } = fakeRadio(Object.assign({}, FACTORY, { '106': '1', '109': '1' }), { choice: 'usb' });
  await guard.apply();
  assert.deepStrictEqual(writes(radio).filter((c) => /^EX07[27]/.test(c)), ['EX0721;', 'EX0771;']);
  assert.ok(radio.logs.some((l) => /^072 DATA PORT SELECT was DATA; set to USB/.test(l)), radio.logs.join('\n'));
  assert.ok(!radio.logs.some((l) => /could not be read/.test(l)));
  guard.restore('disconnect');
  assert.strictEqual(radio.menus['072'], '0');
  assert.strictEqual(radio.menus['077'], '0');
});

test('a menu that could not be read says what the radio answered', async () => {
  const { radio, guard } = fakeRadio(Object.assign({}, FACTORY, { '072': '3' }), { choice: 'usb', silent: ['106'] });
  await guard.apply();
  assert.ok(radio.logs.some((l) => /^072 .*could not be read \(the radio answered EX0723;\)/.test(l)), radio.logs.join('\n'));
  assert.ok(radio.logs.some((l) => /^106 .*could not be read \(no answer\)/.test(l)), radio.logs.join('\n'));
});

test('Rear (RTTY/DATA jack): MIC SELECTs to REAR, PORT SELECTs to DATA', async () => {
  const { radio, guard } = fakeRadio(Object.assign({}, FACTORY, { '048': '1', '072': '1', '077': '1', '109': '1' }), { choice: 'rear' });
  await guard.apply();
  assert.deepStrictEqual(writes(radio), ['EX0451;', 'EX0480;', 'EX0720;', 'EX0741;', 'EX0770;', 'EX1061;', 'EX1090;']);
  assert.ok(/rear RTTY\/DATA jack/.test(radio.notices[0]), radio.notices[0]);
});

test('Front: only the MIC SELECTs; the PORT SELECTs are not read or written', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'front' });
  await guard.apply();
  assert.deepStrictEqual(radio.sent, ['EX152;', 'EX045;', 'EX070;', 'EX0700;', 'EX074;', 'EX106;']);
  assert.ok(/front microphone jack/.test(radio.notices[0]) && /\(070\)/.test(radio.notices[0]));
});

test('a menu that does not answer, or answers a value the reference does not list, is never written', async () => {
  const { radio, guard } = fakeRadio(Object.assign({}, FACTORY, { '077': '2' }), { choice: 'usb', silent: ['106'] });
  await guard.apply();
  assert.ok(!radio.sent.some((c) => /^EX077\d;$/.test(c)), '077 answered 2, not a value it takes: left alone');
  assert.ok(!radio.sent.some((c) => /^EX106\d;$/.test(c)), '106 did not answer: left alone');
  assert.ok(radio.logs.some((l) => /^077 /.test(l) && /could not be read/.test(l)));
  assert.ok(radio.logs.some((l) => /^106 /.test(l) && /could not be read/.test(l)));
  radio.sent.length = 0;
  guard.restore('disconnect');
  assert.ok(!radio.sent.some((c) => /^EX(077|106)/.test(c)), 'and nothing is "restored" there');
});

test('already right: nothing written, nothing said', async () => {
  const { radio, guard } = fakeRadio({ '045': '1', '048': '1', '070': '1', '072': '1', '074': '1', '077': '1', '106': '1', '109': '1' }, { choice: 'usb' });
  const r = await guard.apply();
  assert.strictEqual(r.action, 'already');
  assert.strictEqual(writes(radio).length, 0);
  assert.strictEqual(radio.notices.length, 0);
  assert.strictEqual(guard.restore('disconnect').action, 'none');
});

test('"As set on the radio": not a byte sent, not even the model check', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: null });
  assert.strictEqual((await guard.apply()).action, 'none');
  assert.strictEqual(radio.sent.length, 0);
  assert.strictEqual(F.choiceFor({ model: 'FT-991/991A', txAudioInput: 'radio' }), null);
  assert.strictEqual(F.choiceFor({ model: 'FT-991/991A', txAudioInput: 'side' }), null);
  for (const c of ['usb', 'rear', 'front']) assert.strictEqual(F.choiceFor({ model: 'FT-991/991A', txAudioInput: c }), c);
});

test('default on for the FT-991/991A: nothing saved means the rear USB jack; the FT-891 stays opt-in', () => {
  assert.strictEqual(F.DEFAULT_CHOICE, 'usb');
  assert.strictEqual(F.choiceFor({ model: 'FT-991/991A' }), 'usb');
  assert.strictEqual(F.choiceFor({ model: 'FT-991/991A', txAudioInput: '' }), 'usb');
  assert.strictEqual(Y.choiceFor({ model: 'FT-991/991A' }), 'usb');
  assert.strictEqual(Y.choiceFor({ model: 'FT-991/991A', txAudioInput: 'radio' }), null, 'the operator can still say leave it alone');
  const G = Y.forModel('FT-891');
  assert.strictEqual(G.DEFAULT_CHOICE, null);
  assert.strictEqual(G.choiceFor({ model: 'FT-891' }), null);
  assert.strictEqual(G.choiceFor({ model: 'FT-891', txAudioInput: '' }), null);
  assert.strictEqual(Y.choiceFor({ model: 'FT-891', txAudioInput: 'radio' }), null);
  // What the rig editor may save for each model.
  assert.strictEqual(Y.savedValueOk('FT-991/991A', 'radio'), true);
  assert.strictEqual(Y.savedValueOk('FT-991/991A', 'usb'), true);
  assert.strictEqual(Y.savedValueOk('FT-891', 'radio'), false, 'blank already means leave it alone on the FT-891');
  assert.strictEqual(Y.savedValueOk('FT-891', 'usb'), false);
  assert.strictEqual(Y.savedValueOk('FT-891', 'rear'), true);
  assert.strictEqual(Y.savedValueOk('TS-590', 'radio'), false);
});

test('the model check (EX152;, a read): a proper answer is an FT-991A, anything else is treated as an FT-991', () => {
  assert.strictEqual(F.PROBE_COMMAND, 'EX152;');
  assert.strictEqual(F.variantFromProbe('EX1520;'), 'FT-991A');
  assert.strictEqual(F.variantFromProbe('EX1521;'), 'FT-991A');
  assert.strictEqual(F.variantFromProbe('EX1521'), 'FT-991A');
  for (const r of ['?;', '?', null, undefined, '', 'EX1522;', 'EX15201;', 'EX152;', 'EX1510;', 'EX0741;', 'FA014074000;']) {
    assert.strictEqual(F.variantFromProbe(r), 'FT-991', String(r));
  }
  assert.throws(() => F.writeCommand('152', '0'), 'menu 152 is never written');
  assert.throws(() => F.writeCommand('152', '1'));
});

test('an FT-991 (EX152; answers ?;): SSB menus skipped, FM/AM/DATA set, one line says which radio', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'usb', probe: 'q' });
  const r = await guard.apply();
  assert.strictEqual(r.action, 'set');
  assert.strictEqual(r.variant, 'FT-991');
  assert.deepStrictEqual(radio.sent, [
    'EX152;', 'EX045;', 'EX0451;', 'EX048;', 'EX0481;', 'EX070;', 'EX072;', 'EX0721;',
    'EX074;', 'EX0741;', 'EX077;', 'EX0771;',
  ]);
  assert.ok(!radio.sent.some((c) => /^EX(106|108|109|111)/.test(c)), 'no SSB menu read or written on an FT-991');
  const line = radio.logs.filter((l) => /^FT-991 /.test(l) || /^FT-991A /.test(l));
  assert.strictEqual(line.length, 1, radio.logs.join('\n'));
  assert.ok(/^FT-991 /.test(line[0]) && /SSB/.test(line[0]) && /skipped/.test(line[0]) && /074/.test(line[0]), line[0]);
  assert.ok(/FT-991 /.test(radio.notices[0]) && !/FT-991A/.test(radio.notices[0]) && !/SSB/.test(radio.notices[0]), radio.notices[0]);
  // The restore list is exactly what was set.
  const set = writes(radio).map((c) => c.slice(2, 5));
  assert.deepStrictEqual(Object.keys(guard.held).sort(), set.slice().sort());
  radio.sent.length = 0;
  guard.restore('disconnect');
  assert.deepStrictEqual(radio.sent.map((c) => c.slice(2, 5)), set);
  assert.deepStrictEqual(radio.menus, FACTORY);
});

test('no answer to EX152; at all: treated as an FT-991, SSB skipped', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'rear', probe: 'timeout' });
  const r = await guard.apply();
  assert.strictEqual(r.variant, 'FT-991');
  assert.ok(!radio.sent.some((c) => /^EX(106|109)/.test(c)), radio.sent.join(' '));
  assert.ok(radio.sent.includes('EX0741;'));
  assert.ok(radio.logs.some((l) => /^FT-991 /.test(l) && /no answer/.test(l)), radio.logs.join('\n'));
});

test('an FT-991A: the SSB menus are set too, and the line says so', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'usb', probe: 'a' });
  const r = await guard.apply();
  assert.strictEqual(r.variant, 'FT-991A');
  assert.ok(radio.sent.includes('EX1061;') && radio.sent.includes('EX1091;'));
  assert.ok(radio.logs.some((l) => /^FT-991A /.test(l) && /106/.test(l) && /109/.test(l)), radio.logs.join('\n'));
  assert.deepStrictEqual(Object.keys(guard.held).sort(), writes(radio).map((c) => c.slice(2, 5)).sort());
});

test('the model check runs once per connection, and the menus are never re-probed on a reconnect', async () => {
  const { radio, guard } = fakeRadio(FACTORY, { choice: 'usb', probe: 'q' });
  await guard.apply();
  await guard.apply();
  assert.strictEqual(radio.sent.filter((c) => c === 'EX152;').length, 1);
});

test('which models: FT-891 and FT-991/991A only; Rear USB only on the FT-991A; serial link only', () => {
  assert.deepStrictEqual(Y.MODELS.slice().sort(), ['FT-891', 'FT-991/991A']);
  for (const m of ['FT-991/991A', 'FT-891']) assert.strictEqual(Y.hasChoice(m), true, m);
  for (const m of ['FT-991A', 'FT-710', 'FTDX10', 'FTDX101D', 'FT-818', 'TS-480', 'IC-7300', '', null]) {
    assert.strictEqual(Y.hasChoice(m), false, String(m));
    assert.strictEqual(Y.forModel(m), null, String(m));
    assert.strictEqual(Y.choiceFor({ model: m, txAudioInput: 'usb' }), null, String(m));
  }
  assert.strictEqual(Y.choiceFor({ model: 'FT-891', txAudioInput: 'usb' }), null, 'the FT-891 has no USB audio socket');
  assert.strictEqual(Y.forModel('FT-891').LABELS.usb, undefined);
  assert.strictEqual(F.hasChoice('FT-891'), false);
  assert.strictEqual(F.choiceFor({ model: 'FT-891', txAudioInput: 'rear' }), null);
  assert.strictEqual(F.appliesToLink('serial'), true);
  for (const t of ['rigctld', 'rigctldnet', 'flrig', 'tcp', 'yaesu-lan', 'icom', 'none', undefined]) assert.strictEqual(F.appliesToLink(t), false, String(t));
  // The Kenwood rule (#596) leaves the FT-991A alone: the shared rig field
  // cannot make it refuse a key-down or change its TX command.
  const K = require('../lib/tx-audio-input');
  assert.strictEqual(K.hasChoice('FT-991/991A'), false);
  assert.strictEqual(K.needsAnswer({ model: 'FT-991/991A', txAudioInput: 'usb' }, { catType: 'serial' }), false);
  // The model key is the one lib/rig-models.js uses.
  assert.ok(require('../lib/rig-models').RIG_MODELS['FT-991/991A']);
});

test('never a menu outside the eight, never EX040 / EX0401 (standing Yaesu rule)', async () => {
  const starts = [FACTORY, { '045': '1', '048': '1', '070': '0', '072': '1', '074': '1', '077': '1', '106': '1', '109': '1' }];
  for (const choice of ['front', 'rear', 'usb']) {
    for (const start of starts) for (const probe of ['a', 'q', 'timeout']) {
      const { radio, guard } = fakeRadio(start, { choice, probe });
      await guard.apply();
      guard.restore('disconnect');
      for (const c of radio.sent) {
        assert.ok(/^EX(045|048|070|072|074|077|106|109)\d?;$/.test(c) || c === 'EX152;', c);
        assert.ok(!c.startsWith('EX040'), c);
      }
      assert.deepStrictEqual(radio.menus, start, 'every change put back');
    }
  }
});

test('the rig editor offers Rear USB jack for the FT-991A, and the choice is saved and loaded', () => {
  const ROOT = path.join(__dirname, '..');
  const APP = readSrc(path.join(ROOT, 'renderer', 'app.js'));
  const HTML = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  const row = HTML.slice(HTML.indexOf('<select id="set-tx-audio-input"'), HTML.indexOf('</select>', HTML.indexOf('<select id="set-tx-audio-input"')));
  assert.ok(/<option value="usb" hidden disabled>/.test(row), 'the USB option is there, hidden until a model offers it');
  const sync = APP.slice(APP.indexOf('function syncTxAudioInputRow('), APP.indexOf('function syncTxAudioInputRow(') + 2600);
  assert.ok(/for \(const v of \['radio', 'usb', 'rear', 'front'\]\)/.test(sync) && /o\.hidden = !offered/.test(sync), 'each option shown only where the model offers it');
  assert.ok(/rig\.txAudioInput === 'usb'/.test(APP), 'a saved usb is loaded back into the editor');
  assert.ok(/<option value="radio" hidden disabled>/.test(row), 'an explicit "As set on the radio" for a model whose blank is not that');
  assert.ok(/rig\.txAudioInput === 'radio'/.test(APP), 'a saved radio is loaded back');
  assert.ok(/YaesuTxAudioInput\.savedValueOk\(model, txAudioInputEl\.value\)/.test(APP), 'the save keeps what the model offers');
  assert.ok(/DEFAULT_CHOICE/.test(sync), 'a blank FT-991/991A rig shows its default');
  assert.ok(/\.\.\.\(v\.txAudioInput \? \{ txAudioInput: v\.txAudioInput \} : \{\}\)/.test(fs.readFileSync(path.join(ROOT, 'lib', 'rig-record.js'), 'utf8')), 'the rig record keeps any saved value');
  assert.ok(/yaesu-tx-audio-input-test\.js/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'run-tests.js'), 'utf8')));
  assert.ok(F.HELP.includes('Rear USB jack') && /hand mic is silent/.test(F.HELP) && /Serial CAT link only\.$/.test(F.HELP), F.HELP);
  assert.ok(/FT-991A/.test(F.HELP) && /original FT-991/.test(F.HELP) && /default/.test(F.HELP), F.HELP);
  assert.ok(/Rear USB jack/.test(F.LABELS.usb) && /USB Audio CODEC/.test(F.LABELS.usb));
});

test('the voice-transmit hint names the FT-991A and FT-991 SSB menus and the setting', () => {
  const { yaesuModSourceStep } = require('../lib/rig-setup-notes');
  const s = yaesuModSourceStep('FT-991/991A', false);
  assert.ok(/FT-991A: MENU > 106 SSB MIC SELECT = REAR, then 109 SSB PORT SELECT = USB/.test(s), s);
  // FT-991 CAT manual 1612-D0, printed p. 8: SSB MIC SELECT is 108, SSB PORT SELECT 111.
  assert.ok(/FT-991: MENU > 108 SSB MIC SELECT = REAR, then 111 SSB PORT SELECT = USB/.test(s), s);
  assert.ok(/074 FM MIC SELECT = REAR/.test(s) && /077 FM PKT PORT SELECT = USB/.test(s), s);
  assert.ok(/Transmit audio input = Rear USB jack/.test(s), s);
  assert.ok(!/106|108|109|111/.test(yaesuModSourceStep('FT-991/991A', true)), 'DATA keeps the plain step');
});

Promise.all(pending).then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
