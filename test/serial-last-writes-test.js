// test/serial-last-writes-test.js: #1412. Commands written just before a serial
// port closes (a radio's own menus going back) must leave the PC. The close used
// to cancel every write but the first, so the log said "put back" and the radio
// kept POTACAT's values. The real serialport stream on its own mock binding: no
// real port is ever opened.
'use strict';
const assert = require('assert');
const { createRequire } = require('module');
const spPath = require.resolve('serialport');
const real = require(spPath);
const { MockBinding } = createRequire(spPath)('@serialport/binding-mock');
const { SerialPortStream } = createRequire(spPath)('@serialport/stream');

let writeMs = 4;
const wire = [];
const binding = {
  list: () => MockBinding.list(),
  open: async (o) => {
    const p = await MockBinding.open(o);
    const write = p.write.bind(p);
    // A write takes time on the wire, and a close in the middle loses it.
    p.write = async (buf) => {
      await new Promise((r) => setTimeout(r, writeMs));
      if (!p.isOpen) throw Object.assign(new Error('Canceled'), { canceled: true });
      wire.push(buf.toString());
      return write(buf);
    };
    return p;
  },
};
class SerialPort extends SerialPortStream {
  constructor(o, cb) { super({ ...o, binding }, cb); }
}
SerialPort.binding = binding;
SerialPort.list = binding.list;
require.cache[spPath].exports = { ...real, SerialPort };
const SerialQuit = require('../lib/serial-quit');
SerialQuit.install(require('serialport'));
const { SerialTransport } = require('../lib/transport');

const MENUS = ['EX0450;', 'EX0480;', 'EX0720;', 'EX0740;', 'EX0770;', 'EX1060;', 'EX1090;'];
let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
async function open(name, serialHandshake) {
  wire.length = 0;
  MockBinding.createPort(name, { echo: false, record: true });
  const tr = new SerialTransport();
  tr.on('error', () => {}); tr.on('log', () => {});
  tr.connect({ path: name, baudRate: 38400, serialHandshake });
  for (let i = 0; i < 100 && !tr.connected; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(tr.connected, 'mock port open');
  return tr;
}

(async () => {
  console.log('last writes before a serial close (#1412):');
  await t('a reconnect or rig change: every menu written before the close goes out', async () => {
    const tr = await open('MOCK1');
    for (const m of MENUS) tr.write(m);
    assert.strictEqual(await tr.disconnect(), true);
    assert.strictEqual(wire.join(''), MENUS.join(''));
  });
  await t('quit: the exit waits for them too', async () => {
    const tr = await open('MOCK2');
    for (const m of MENUS) tr.write(m);
    tr.disconnect();
    assert.strictEqual(SerialQuit.busy(), true);
    assert.strictEqual(await SerialQuit.settle({ timeoutMs: 1500 }), true);
    assert.strictEqual(wire.join(''), MENUS.join(''));
  });
  await t('a rig on RTS/CTS: the same, on a reconnect and at quit', async () => {
    const a = await open('MOCK5', 'hardware');
    assert.ok(a._hardwareHandshake);
    for (const m of MENUS) a.write(m);
    await a.disconnect();
    assert.strictEqual(wire.join(''), MENUS.join(''));
    const b = await open('MOCK6', 'hardware');
    for (const m of MENUS) b.write(m);
    b.disconnect();
    assert.strictEqual(await SerialQuit.settle({ timeoutMs: 1500 }), true);
    assert.strictEqual(wire.join(''), MENUS.join(''));
  });
  await t('a write that never finishes holds the close for half a second at most', async () => {
    writeMs = 5000;
    const tr = await open('MOCK3');
    tr.write('EX0450;');
    const t0 = Date.now();
    await tr.disconnect();
    assert.ok(Date.now() - t0 < 2500, 'took ' + (Date.now() - t0) + ' ms');
    writeMs = 4;
  });
  await t('nothing waiting: closed at once', async () => {
    const tr = await open('MOCK4');
    const t0 = Date.now();
    assert.strictEqual(await tr.disconnect(), true);
    assert.ok(Date.now() - t0 < 200);
  });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
