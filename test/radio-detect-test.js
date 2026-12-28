#!/usr/bin/env node
'use strict';
// Find my radio, looking only (lib/radio-detect.js): what each port name and
// FlexRadio announcement is taken for, the words shown, and the watch loop.
// "Found" is said only for a device that gave its own model name. The names
// here are of three kinds:
//   seen    from a real computer (serial numbers changed)
//   manual  as the maker's manual prints them
//   shaped  the same form for a case nobody has sent us yet
// Run: node test/radio-detect-test.js
const assert = require('assert');
const RD = require('../lib/radio-detect');
const groups = require('../lib/rig-models').getModelList();

let pass = 0, fail = 0;
const queue = [];
function t(name, fn) { queue.push([name, fn]); }

const look = (ports, extra) => RD.detect({ ports, groups, ...(extra || {}) });
const one = (ports, extra) => {
  const r = look(ports, extra).findings;
  assert.strictEqual(r.length, 1, JSON.stringify(r.map((f) => f.id)));
  return r[0];
};
const brief = (f) => [f.kind, f.model || f.name, f.port];

// --- Windows ------------------------------------------------------------------
const CP2102 = (com, serial) => ({ // seen (the friendly name); the IC-7300 serial number is the one Linux shows for it
  path: com, manufacturer: 'Silicon Labs', friendlyName: `Silicon Labs CP210x USB to UART Bridge (${com})`,
  serialNumber: serial, pnpId: `USB\\VID_10C4&PID_EA60\\${serial}`, vendorId: '10C4', productId: 'EA60',
});
const CP2105 = (com, which, inst, chip) => ({ // seen (the friendly name)
  path: com, manufacturer: 'Silicon Labs', friendlyName: `Silicon Labs Dual ${chip || 'CP2105'} USB to UART Bridge: ${which} COM Port (${com})`,
  serialNumber: '', pnpId: inst ? `USB\\VID_10C4&PID_EA70&MI_0${which === 'Enhanced' ? 0 : 1}\\${inst}&0&000${which === 'Enhanced' ? 0 : 1}` : '',
  vendorId: '10C4', productId: 'EA70',
});
const CH340 = { path: 'COM24', manufacturer: 'wch.cn', serialNumber: '7&32C54C9D&0&2', pnpId: 'USB\\VID_1A86&PID_7523\\7&32C54C9D&0&2', friendlyName: 'USB-SERIAL CH340 (COM24)', vendorId: '1A86', productId: '7523' }; // seen
const COM1 = { path: 'COM1', manufacturer: '(Standard port types)', pnpId: 'ACPI\\PNP0501\\0', friendlyName: 'Communications Port (COM1)' }; // seen
const AMT = { path: 'COM3', manufacturer: 'Intel', pnpId: 'PCI\\VEN_8086&DEV_A13D\\3&11583659&0&B3', friendlyName: 'Intel(R) Active Management Technology - SOL (COM3)' }; // seen (the friendly name)
const FLEXVSP = { path: 'COM105', manufacturer: 'FlexRadio Systems', pnpId: 'FABULATECH\\VSP\\1&79F5D87&0&DEVICE002', friendlyName: 'FlexRadio Virtual Serial Port (COM105)' }; // seen
const BT = { path: 'COM14', manufacturer: 'Microsoft', pnpId: 'BTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0000\\7&1&0&000000000000_00000000', friendlyName: 'Standard Serial over Bluetooth link (COM14)' }; // seen (the friendly name)

t('Windows: an IC-7300 gives its model in the USB serial number', () => {
  for (const serial of ['IC-7300_03001234', 'IC-7300 03001234']) {
    const f = one([CP2102('COM5', serial)]);
    assert.deepStrictEqual(brief(f), ['found', 'IC-7300', 'COM5']);
    assert.strictEqual(RD.describe(f).title, 'Found: Icom IC-7300');
    assert.strictEqual(RD.describe(f).where, 'Plugged in by USB (COM5).');
    assert.strictEqual(RD.describe(f).action, 'connect');
  }
});

const MK2 = (com, name, mi) => ({ // manual (the port names)
  path: com, manufacturer: 'Icom Inc.', friendlyName: `IC-7300MK2 Serial Port ${name} (${com})`, serialNumber: 'IC-7300MK2_12003113',
  pnpId: `USB\\VID_0C26&PID_0000&MI_0${mi}\\7&1A2B3C4D&0&000${mi}`, vendorId: '0C26', productId: '0000',
});
t('Windows: an IC-7300 MK II is one radio, on Port A (CI-V), and never taken for an IC-7300', () => {
  for (const ports of [[MK2('COM7', 'A (CI-V)', 0), MK2('COM6', 'B', 2)], [MK2('COM6', 'B', 2), MK2('COM7', 'A (CI-V)', 0)]]) {
    assert.deepStrictEqual(brief(one(ports)), ['found', 'IC-7300 MK II', 'COM7']);
    // The same when Windows has no serial number for the pair.
    assert.deepStrictEqual(brief(one(ports.map((p) => ({ ...p, serialNumber: '' })))), ['found', 'IC-7300 MK II', 'COM7']);
  }
  const b = one([MK2('COM6', 'B', 2)]);
  assert.deepStrictEqual(brief(b), ['found', 'IC-7300 MK II', '']);
  assert.strictEqual(RD.describe(b).action, 'choose-port', 'Port B alone is not connected to');
});

t('two Icom ports whose names do not say which is CI-V: the radio is found, the port is asked', () => {
  const p = (path) => ({ path, manufacturer: 'Icom Inc.', serialNumber: 'IC-705 12001234', vendorId: '0c26', productId: '0036', friendlyName: path }); // shaped (macOS)
  const f = one([p('/dev/tty.usbmodem14101'), p('/dev/cu.usbmodem14101'), p('/dev/tty.usbmodem14103'), p('/dev/cu.usbmodem14103')]);
  assert.deepStrictEqual(brief(f), ['found', 'IC-705', '']);
  assert.deepStrictEqual(f.ports, ['/dev/cu.usbmodem14101', '/dev/cu.usbmodem14103'], 'the cu. ports, once each');
  assert.strictEqual(RD.describe(f).action, 'choose-port');
  assert.ok(/names do not say which one/.test(RD.describe(f).note));
});

t('two USB chips in one Icom, told apart by the letter at the end of the device instance path', () => { // Icom, Tips for the USB port settings, 3-1
  for (const gap of [' ', '_', '']) {
    const f = one([CP2102('COM9', `IC-7100${gap || ' '}02001234${gap}B`), CP2102('COM8', `IC-7100${gap || ' '}02001234${gap}A`)]);
    assert.deepStrictEqual(brief(f), ['found', 'IC-7100', 'COM8']);
  }
});

t('two radios of the same model are two radios', () => {
  const r = look([CP2102('COM5', 'IC-7300 03001234'), CP2102('COM6', 'IC-7300 03005678')]).findings;
  assert.deepStrictEqual(r.map(brief), [['found', 'IC-7300', 'COM5'], ['found', 'IC-7300', 'COM6']]);
  assert.strictEqual(new Set(r.map((f) => f.id)).size, 2);
});

t('an Icom that is not in the model list is not called found', () => {
  const f = one([CP2102('COM5', 'IC-905 12001234')]);
  assert.strictEqual(f.kind, 'looks');
  assert.strictEqual(RD.describe(f).title, 'This looks like an Icom IC-905');
  assert.strictEqual(RD.describe(f).action, 'pick');
});

t('Windows: the two-port Yaesu: one radio, the Enhanced port, the model not claimed', () => {
  for (const ports of [
    [CP2105('COM9', 'Standard', '7&2A6C1B3&0'), CP2105('COM8', 'Enhanced', '7&2A6C1B3&0')],
    [CP2105('COM9', 'Standard'), CP2105('COM8', 'Enhanced')], // no device ids at all
    [CP2105('COM9', 'Standard', '7&2A6C1B3&0', 'CP210x'), CP2105('COM8', 'Enhanced', '7&2A6C1B3&0', 'CP210x')], // manual (FTDX10)
  ]) {
    const f = one(ports);
    assert.deepStrictEqual([f.kind, f.model, f.port], ['looks', '', 'COM8']);
    const d = RD.describe(f);
    assert.strictEqual(d.title, 'This looks like a Yaesu radio');
    assert.ok(/COM8 is the one that controls the radio/.test(d.note));
    assert.strictEqual(d.action, 'pick');
  }
  assert.strictEqual(one([CP2105('COM9', 'Standard', '7&2A6C1B3&0')]).port, '', 'the Standard port alone is not offered for control');
});

t('two Yaesus are two', () => {
  const r = look([CP2105('COM8', 'Enhanced', '7&AAAA&0'), CP2105('COM9', 'Standard', '7&AAAA&0'), CP2105('COM11', 'Enhanced', '7&BBBB&0'), CP2105('COM12', 'Standard', '7&BBBB&0')]).findings;
  assert.deepStrictEqual(r.map((f) => f.port), ['COM8', 'COM11']);
});

t('a cable whose name says nothing is only something that could be a radio', () => {
  const f = one([CH340]);
  assert.deepStrictEqual(brief(f), ['maybe', '', 'COM24']);
  const d = RD.describe(f);
  assert.strictEqual(d.title, 'Something that could be a radio is on COM24');
  assert.strictEqual(d.where, 'The computer calls it "USB-SERIAL CH340".');
  assert.strictEqual(d.action, 'pick');
  assert.strictEqual(one([CP2102('COM5', '0001')]).kind, 'maybe');
});

t('two cables with the chip\'s default serial number are two', () => {
  const lx = (n) => ({ path: '/dev/ttyUSB' + n, serialNumber: '0001', vendorId: '10c4', productId: 'ea60' });
  assert.strictEqual(look([lx(0), lx(1)]).findings.length, 2);
});

t('never offered: built-in ports, management ports, SmartSDR\'s virtual ports, Bluetooth', () => {
  assert.deepStrictEqual(look([COM1, AMT, FLEXVSP, BT]).findings, []);
  assert.deepStrictEqual(look([{ path: '/dev/ttyS0' }, { path: '/dev/ttyAMA0' }, { path: '/dev/rfcomm0' }, { path: '/dev/tty.Bluetooth-Incoming-Port' }, { path: '/dev/cu.debug-console' }]).findings, []);
  // An IC-705 paired over Bluetooth is a Bluetooth port, whatever it is called.
  assert.deepStrictEqual(look([{ ...BT, friendlyName: 'IC-705 Bluetooth (COM14)' }]).findings, []);
  // One COM number listed twice, a USB device and a virtual port: seen on a real PC.
  const usb = { path: 'COM5', manufacturer: 'Microsoft', serialNumber: '9&210D4810&0&0000', pnpId: 'USB\\VID_303A&PID_1001&MI_00\\9&210D4810&0&0000', friendlyName: 'USB Serial Device (COM5)', vendorId: '303A', productId: '1001' };
  assert.strictEqual(one([{ ...FLEXVSP, path: 'COM5' }, usb]).port, 'COM5');
});

// --- Linux ---------------------------------------------------------------------
const linux = (node, name, more) => [ // as lib/cat.js listSerialPorts gives them
  { path: '/dev/' + node, friendlyName: '/dev/' + node, pnpId: name, ...more },
  { path: '/dev/serial/by-id/' + name, friendlyName: `${name} (${node})`, manufacturer: 'Stable by-id alias' },
];
const BYID = '/dev/serial/by-id/';

t('Linux: the by-id names give the model and the first port', () => {
  const a = 'usb-Icom_Inc._IC-705_IC-705_12001234-if00', b = 'usb-Icom_Inc._IC-705_IC-705_12001234-if02'; // seen (if00)
  const more = { manufacturer: 'Icom Inc.', serialNumber: 'IC-705_12001234', vendorId: '0c26', productId: '0036' };
  assert.deepStrictEqual(brief(one([...linux('ttyACM1', b, more), ...linux('ttyACM0', a, more)])), ['found', 'IC-705', BYID + a]);
  assert.deepStrictEqual(brief(one([...linux('ttyACM1', b), ...linux('ttyACM0', a)])), ['found', 'IC-705', BYID + a], 'from the name alone');
  assert.strictEqual(RD.describe(one(linux('ttyACM0', a, more))).where, 'Plugged in by USB (/dev/ttyACM0).', 'said short, opened by the lasting name');
  const mk2 = 'usb-Icom_Inc._IC-7300MK2_IC-7300MK2_12003113-if00'; // lib/cat.js
  assert.deepStrictEqual(brief(one(linux('ttyACM0', mk2))), ['found', 'IC-7300 MK II', BYID + mk2]);
  const old = 'usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_IC-7300_03001234-if00-port0';
  assert.deepStrictEqual(brief(one(linux('ttyUSB0', old))), ['found', 'IC-7300', BYID + old]);
});

t('Linux: a two-port Yaesu (interface 0 controls), a QMX, and a node with no by-id name', () => {
  const y = (n) => `usb-Silicon_Labs_CP2105_Dual_USB_to_UART_Bridge_Controller_01234567-if0${n}-port0`;
  assert.deepStrictEqual(brief(one([...linux('ttyUSB1', y(1)), ...linux('ttyUSB0', y(0))])), ['looks', 'Yaesu radio', BYID + y(0)]);
  const q = (n) => `usb-QRP_Labs_QMX_Transceiver-if0${n}`; // test/cw-key-port-route-test.js
  const f = one([...linux('ttyACM0', q(0)), ...linux('ttyACM2', q(5))]);
  assert.deepStrictEqual(brief(f), ['looks', 'QRP Labs QMX', BYID + q(0)]);
  assert.strictEqual(RD.describe(f).title, 'This looks like a QRP Labs QMX');
  assert.deepStrictEqual(brief(one([{ path: '/dev/ttyUSB0', vendorId: '1a86', productId: '7523' }])), ['maybe', '', '/dev/ttyUSB0']);
});

// --- macOS ---------------------------------------------------------------------
t('macOS: cu. ports only, and the two-port Yaesu\'s 0 is the control port', () => {
  const y = (n) => ['tty', 'cu'].map((k) => ({ path: `/dev/${k}.usbserial-018B235A${n}`, manufacturer: 'Silicon Labs', serialNumber: '018B235A', vendorId: '10c4', productId: 'ea70', friendlyName: 'x' })); // seen (the path)
  assert.deepStrictEqual(brief(one([...y(1), ...y(0)])), ['looks', 'Yaesu radio', '/dev/cu.usbserial-018B235A0']);
  const i = ['tty', 'cu'].map((k) => ({ path: `/dev/${k}.usbserial-1110`, manufacturer: 'Silicon Labs', serialNumber: 'IC-7300 03001234', vendorId: '10c4', productId: 'ea60' })); // seen (the path)
  assert.deepStrictEqual(brief(one(i)), ['found', 'IC-7300', '/dev/cu.usbserial-1110']);
  // The Silicon Labs driver's own names say nothing about which port is which.
  const s = ['SLAB_USBtoUART', 'SLAB_USBtoUART1'].map((n) => ({ path: '/dev/cu.' + n, serialNumber: '018B235A', vendorId: '10c4', productId: 'ea70' }));
  assert.strictEqual(one(s).port, '');
  assert.ok(!/is the one that controls/.test(RD.describe(one(s)).note));
});

// --- FlexRadio -----------------------------------------------------------------
t('FlexRadio: the model it announces, by POTACAT\'s names', () => {
  const flex = (model, more) => RD.detect({ ports: [], groups, flex: [{ ip: '192.168.1.50', model, nickname: '', serial: '1234', ...more }] }).findings[0];
  const names = { 'FLEX-6300': 'FLEX-6300', 'FLEX-6400': 'FLEX-6400/6400M', 'FLEX-6400M': 'FLEX-6400/6400M', 'FLEX-6600M': 'FLEX-6600/6600M', 'FLEX-6700': 'FLEX-6700', 'FLEX-8400': 'FLEX-8400/8600', 'FLEX-8600': 'FLEX-8400/8600', 'AU-520': 'FLEX Aurora' };
  for (const [said, model] of Object.entries(names)) assert.strictEqual(flex(said).model, model, said);
  const f = flex('FLEX-6600', { nickname: 'Shack' });
  const d = RD.describe(f);
  assert.deepStrictEqual([d.title, d.where, d.action], ['Found: FlexRadio FLEX-6600', 'On your network, named "Shack" (192.168.1.50).', 'connect']);
  for (const said of ['FLEX-9999', 'FlexRadio']) {
    assert.strictEqual(flex(said).model, '');
    assert.strictEqual(RD.describe(flex(said)).action, 'pick', 'a model POTACAT does not know is not connected to by guess');
  }
});

// --- Already set up ----------------------------------------------------------------
t('a saved radio\'s ports are left out, the whole radio with them; the one being set up again is not', () => {
  const s = {
    winKeyerPort: 'COM24',
    rigs: [
      { id: 'a', catTarget: { type: 'icom', path: 'COM5' } },
      { id: 'b', catTarget: { type: 'rigctld', serialPort: '\\\\.\\COM8' }, cwKeyPort: '' },
      { id: 'c', catTarget: { type: 'tcp', host: '127.0.0.1', port: 5002 }, flexApiHost: '192.168.1.50' },
    ],
  };
  const ports = [CP2102('COM5', 'IC-7300 03001234'), CP2105('COM8', 'Enhanced', '7&AAAA&0'), CP2105('COM9', 'Standard', '7&AAAA&0'), CH340];
  const flex = [{ ip: '192.168.1.50', model: 'FLEX-6600', serial: '1' }];
  const r = look(ports, { flex, saved: RD.savedFrom(s) });
  assert.deepStrictEqual(r.findings, []);
  assert.deepStrictEqual(r.savedPorts, ['COM5', 'COM8', 'COM24']);
  assert.deepStrictEqual(look(ports, { flex, saved: RD.savedFrom(s, 'a') }).findings.map((f) => f.port), ['COM5']);
  const a = 'usb-Icom_Inc._IC-705_IC-705_12001234-if00';
  for (const path of ['/dev/ttyACM0', BYID + a]) {
    assert.deepStrictEqual(look(linux('ttyACM0', a), { saved: RD.savedFrom({ rigs: [{ id: 'x', catTarget: { path } }] }) }).findings, [], path);
  }
  const mac = [{ path: '/dev/cu.usbserial-1110', vendorId: '10c4' }];
  assert.deepStrictEqual(look(mac, { saved: { ports: ['/dev/tty.usbserial-1110'] } }).findings, [], 'the tty. name of the same port');
  assert.deepStrictEqual(RD.savedFrom(null), { ports: [], hosts: [] });
});

// --- What is shown --------------------------------------------------------------------
t('the screen: a cable that only might be a radio is left out while a real one shows', () => {
  const r = look([CH340, CP2102('COM5', 'IC-7300 03001234')]).findings;
  assert.deepStrictEqual(RD.view(r).map((f) => f.kind), ['found']);
  assert.deepStrictEqual(RD.view(r, new Set([r[0].id])).map((f) => f.kind), ['maybe'], 'Not this one: the next best');
});

t('the sentence for each state', () => {
  const r = look([CP2102('COM5', 'IC-7300 03001234'), CP2105('COM8', 'Enhanced', '7&AAAA&0')]).findings;
  assert.strictEqual(RD.summary([], { ready: false }), 'Looking for your radio...');
  assert.strictEqual(RD.summary([], { ready: true }), 'No radio found yet. Plug in the USB cable and turn the radio on.');
  assert.strictEqual(RD.summary([], { ready: true, savedPorts: ['COM5'] }), 'No other radio found yet. The one on COM5 is already set up.');
  assert.strictEqual(RD.summary([r[0]], { ready: true }), 'Found: Icom IC-7300. Plugged in by USB (COM5).');
  assert.strictEqual(RD.summary(r, { ready: true }), '2 possible radios. Which one is yours?');
  assert.strictEqual(RD.summary([r[0], r[0]], { ready: true }), '2 radios found. Which one is yours?');
});

t('only "found" findings say Found, for every kind', () => {
  const all = [...look([CP2105('COM8', 'Enhanced', '7&A&0'), CH340, CP2102('COM6', 'IC-905 12001234')]).findings];
  assert.strictEqual(all.length, 3);
  for (const f of all) assert.ok(!/found/i.test(Object.values(RD.describe(f)).join(' ')), f.kind);
});

t('a device\'s own name is cut to size and loses control and direction characters', () => {
  assert.strictEqual(RD.clean('a\u0000b\u202ec\n d'), 'a b c d');
  const f = one([{ ...CH340, friendlyName: '\u202e<img src=x onerror=1>' + 'x'.repeat(300) }]);
  assert.ok(f.device.length <= 60 && !/\u202e/.test(f.device));
  assert.deepStrictEqual(look([null, {}, { path: 5 }, { path: 'COM9' }]).findings, [], 'damaged entries');
  assert.deepStrictEqual(RD.detect(null).findings, []);
});

t('every model it can name is one the connection can be filled in for', () => {
  const Q = require('../lib/rig-quick-setup');
  const p = Q.planForModel(groups, one([CP2102('COM5', 'IC-7300 03001234')]).model);
  assert.deepStrictEqual([p.radioType, p.baudRate, p.civAddress], ['icom', 115200, 0x94]);
  for (const g of groups.filter((x) => ['Icom', 'FlexRadio'].includes(x.brand))) {
    for (const m of g.models) assert.ok(Q.planForModel(groups, m).quick, m);
  }
});

// --- The watch loop, on a clock of its own ---------------------------------------------
function clock() {
  let now = 0, n = 0;
  const due = new Map();
  return {
    setTimer: (fn, ms) => { due.set(++n, { at: now + ms, fn }); return n; },
    clearTimer: (id) => due.delete(id),
    waiting: () => due.size,
    async run(ms) {
      const end = now + ms;
      for (;;) {
        await new Promise((r) => setImmediate(r));
        const next = [...due].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

t('it looks about every 2 seconds, reports only changes, and one look never overlaps another', async () => {
  const c = clock();
  let ports = [], busy = 0, most = 0, calls = 0;
  const got = [];
  const w = RD.createWatcher({
    ...c, groups, saved: {}, discoverFlex: async () => [], onChange: (r) => got.push(r.findings.map((f) => f.model || f.kind)),
    listPorts: async () => { calls++; busy++; most = Math.max(most, busy); await new Promise((r) => c.setTimer(r, 5000)); busy--; return ports; },
  });
  w.start(); w.start();
  await c.run(6000);
  assert.deepStrictEqual(got, [[]], 'the first look reports even when nothing is there');
  await c.run(20000);
  assert.strictEqual(got.length, 1, 'no change, no report');
  ports = [CP2102('COM5', 'IC-7300 03001234')];
  await c.run(14000);
  ports = [];
  await c.run(14000);
  assert.deepStrictEqual(got, [[], ['IC-7300'], []], 'plugged in, unplugged');
  assert.strictEqual(most, 1);
  assert.ok(calls <= 9, calls + ' looks in 54 s at 5 s each');
  assert.strictEqual(RD.PORT_POLL_MS, 2000);
});

t('stop: nothing more is asked and an answer still on its way is dropped', async () => {
  const c = clock();
  let calls = 0, answer;
  const got = [];
  const w = RD.createWatcher({ ...c, groups, saved: {}, discoverFlex: async () => { calls++; return []; }, listPorts: () => { calls++; return new Promise((r) => { answer = r; }); }, onChange: (r) => got.push(r) });
  w.start();
  await c.run(10);
  assert.ok(w.running());
  w.stop();
  const before = calls;
  answer([CP2102('COM5', 'IC-7300 03001234')]);
  await c.run(60000);
  assert.deepStrictEqual([got.length, calls, c.waiting(), w.running()], [0, before, 0, false]);
});

t('a list that fails keeps what was there; a Flex must miss two listens to go', async () => {
  const c = clock();
  let listing = async () => [CP2102('COM5', 'IC-7300 03001234')];
  let heard = [{ ip: '192.168.1.50', model: 'FLEX-6600', serial: '1' }];
  const got = [];
  const w = RD.createWatcher({ ...c, groups, saved: {}, listPorts: () => listing(), discoverFlex: async () => { await new Promise((r) => c.setTimer(r, 3000)); return heard; }, onChange: (r) => got.push(r.findings.length) });
  w.start();
  await c.run(4000);
  assert.deepStrictEqual(got, [1, 2]);
  listing = async () => { throw new Error('no'); };
  heard = [];
  await c.run(5000);
  assert.deepStrictEqual(got, [1, 2], 'one missed listen');
  await c.run(6000);
  assert.deepStrictEqual(got, [1, 2, 1], 'the Flex went, the port stayed');
  w.stop();
});

(async () => {
  console.log('Find my radio: names only');
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log('  ok ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
