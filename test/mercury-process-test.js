// Unit tests for lib/mercury-process.js — pure Mercury launch helpers.
// Run: node test/mercury-process-test.js
'use strict';

const assert = require('assert');
const {
  MERCURY_DEFAULTS,
  mercuryBinaryName,
  mercuryPathCandidates,
  mercuryConfig,
  mercuryPorts,
  buildMercuryArgs,
  buildMercuryIni,
  parseSoundcardList,
  mercuryDiscoverySoundSystem,
  findMissingMercuryDevices,
} = require('../lib/mercury-process');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

// ---- binary name ----
test('binary name is platform-correct', () => {
  assert.strictEqual(mercuryBinaryName('win32'), 'mercury.exe');
  assert.strictEqual(mercuryBinaryName('linux'), 'mercury');
  assert.strictEqual(mercuryBinaryName('darwin'), 'mercury');
});

// ---- path candidates ----
test('override path is first candidate', () => {
  const c = mercuryPathCandidates({ settings: { mercuryPath: '/custom/mercury' }, appDir: '/app', platform: 'linux' });
  assert.strictEqual(c[0], '/custom/mercury');
});

test('dev bundled path uses appDir/third_party/mercury', () => {
  const c = mercuryPathCandidates({ appDir: '/app', isPackaged: false, platform: 'linux' });
  assert.strictEqual(c[0], '/app/third_party/mercury/mercury');
});

test('packaged bundled path uses resourcesPath', () => {
  const c = mercuryPathCandidates({ isPackaged: true, resourcesPath: '/res', platform: 'linux' });
  assert.strictEqual(c[0], '/res/third_party/mercury/mercury');
});

test('windows bundled path + common dirs use backslashes and .exe', () => {
  const c = mercuryPathCandidates({ appDir: 'C:\\app', platform: 'win32' });
  assert.strictEqual(c[0], 'C:\\app\\third_party\\mercury\\mercury.exe');
  assert.ok(c.includes('C:\\Program Files\\Mercury\\mercury.exe'));
  assert.ok(c.every((p) => p.endsWith('.exe')));
});

test('bare name is NOT in the candidate list (PATH fallback handled by caller)', () => {
  const c = mercuryPathCandidates({ appDir: '/app', platform: 'linux' });
  assert.ok(!c.includes('mercury'));
});

// ---- config defaulting ----
test('config falls back to defaults on empty settings', () => {
  const c = mercuryConfig({});
  assert.strictEqual(c.basePort, MERCURY_DEFAULTS.basePort);
  assert.strictEqual(c.soundSystem, 'auto');
  assert.strictEqual(c.captureChannel, 'left');
  assert.strictEqual(c.txGainDb, 0);
});

test('tx gain is clamped to +/-20 dB', () => {
  assert.strictEqual(mercuryConfig({ mercuryTxGainDb: 99 }).txGainDb, 20);
  assert.strictEqual(mercuryConfig({ mercuryTxGainDb: -99 }).txGainDb, -20);
  assert.strictEqual(mercuryConfig({ mercuryTxGainDb: 3.5 }).txGainDb, 3.5);
});

test('invalid ports fall back to defaults', () => {
  assert.strictEqual(mercuryConfig({ mercuryBasePort: 'nope' }).basePort, 8300);
  assert.strictEqual(mercuryConfig({ mercuryBasePort: 0 }).basePort, 8300);
  assert.strictEqual(mercuryConfig({ mercuryBasePort: 99999 }).basePort, 8300);
});

test('ports derive control/data/broadcast correctly', () => {
  const p = mercuryPorts({ mercuryBasePort: 8400 });
  assert.deepStrictEqual(p, { control: 8400, data: 8401, broadcast: 8100 });
});

test('one port setting reaches the launch, the ini and the connection (#1057)', () => {
  const s = { mercuryBasePort: 8400 };
  assert.ok(buildMercuryArgs(s, 'm.ini').join(' ').includes('-p 8400'));
  assert.ok(/arq_tcp_base_port = 8400/.test(buildMercuryIni(s)));
  assert.strictEqual(mercuryPorts(s).control, 8400);
  // The data port is one up, so 65535 cannot be the base.
  assert.deepStrictEqual(mercuryPorts({ mercuryBasePort: 65535 }), { control: 8300, data: 8301, broadcast: 8100 });
  assert.strictEqual(mercuryPorts({ mercuryBasePort: 65534 }).data, 65535);
});

// ---- CLI args ----
test('args omit radio-control flags entirely (POTACAT keeps PTT)', () => {
  const args = buildMercuryArgs({ mercurySoundSystem: 'wasapi', mercuryInputDevice: 'IN', mercuryOutputDevice: 'OUT' }, '/tmp/m.ini');
  assert.ok(!args.includes('-R'));
  assert.ok(!args.includes('-A'));
  assert.ok(!args.includes('-S'));
});

test('args carry ini path, base/broadcast ports, sound system, devices', () => {
  const args = buildMercuryArgs({ mercuryBasePort: 8300, mercurySoundSystem: 'wasapi', mercuryInputDevice: 'IN', mercuryOutputDevice: 'OUT' }, '/tmp/m.ini');
  const joined = args.join(' ');
  assert.ok(joined.includes('-C /tmp/m.ini'));
  assert.ok(joined.includes('-p 8300'));
  assert.ok(joined.includes('-b 8100'));
  assert.ok(joined.includes('-x wasapi'));
  assert.ok(joined.includes('-i IN'));
  assert.ok(joined.includes('-o OUT'));
});

test('auto sound system and empty devices are omitted', () => {
  const args = buildMercuryArgs({}, '/tmp/m.ini');
  assert.ok(!args.includes('-x'));
  assert.ok(!args.includes('-i'));
  assert.ok(!args.includes('-o'));
  assert.ok(!args.includes('-k')); // left = default, omitted
});

// ---- ini generation ----
test('ini pins radio_model=-1 and disables the mercury UI', () => {
  const ini = buildMercuryIni({});
  assert.ok(/radio_model = -1/.test(ini), 'radio_model must be -1 so Mercury never keys the rig');
  assert.ok(/ui_enabled = false/.test(ini));
  assert.ok(/\[audio\][\s\S]*tx_gain_db = 0\.0/.test(ini));
});

test('ini reflects configured ports and gain', () => {
  const ini = buildMercuryIni({ mercuryBasePort: 8500, mercuryTxGainDb: -6 });
  assert.ok(/arq_tcp_base_port = 8500/.test(ini));
  assert.ok(/tx_gain_db = -6\.0/.test(ini));
});

test('args/ini honor a resolved FIFO audio config (-x fifo + fifo paths)', () => {
  const audio = { soundSystem: 'fifo', inputDevice: '/ud/mercury-rx.fifo', outputDevice: '/ud/mercury-tx.fifo' };
  const args = buildMercuryArgs({}, '/tmp/m.ini', audio).join(' ');
  assert.ok(args.includes('-x fifo'));
  assert.ok(args.includes('-i /ud/mercury-rx.fifo'));
  assert.ok(args.includes('-o /ud/mercury-tx.fifo'));
  const ini = buildMercuryIni({}, audio);
  assert.ok(/sound_system = fifo/.test(ini));
  assert.ok(/input_device = \/ud\/mercury-rx\.fifo/.test(ini));
  assert.ok(/output_device = \/ud\/mercury-tx\.fifo/.test(ini));
});

// ---- mercury -z parsing ----
const SAMPLE_Z = [
  "playback devices:",
  "device: name: 'Speakers (Realtek(R) Audio)'  id: '{0.0.0.00000000}.{aaaa}'  default: 1",
  "device: name: 'DAX Audio TX'  id: '{0.0.0.00000000}.{bbbb}'  default: 0",
  "capture devices:",
  "device: name: 'Microphone (USB Audio)'  id: '{0.0.1.00000000}.{cccc}'  default: 1",
  "device: name: 'DAX Audio RX 1'  id: '{0.0.1.00000000}.{dddd}'  default: 0",
  "",
].join("\n");

test('parseSoundcardList splits capture vs playback with name/id/default', () => {
  const r = parseSoundcardList(SAMPLE_Z);
  assert.strictEqual(r.playback.length, 2);
  assert.strictEqual(r.capture.length, 2);
  assert.deepStrictEqual(r.playback[1], { name: 'DAX Audio TX', id: '{0.0.0.00000000}.{bbbb}', isDefault: false });
  assert.deepStrictEqual(r.capture[0], { name: 'Microphone (USB Audio)', id: '{0.0.1.00000000}.{cccc}', isDefault: true });
  const dax = r.capture.find((d) => /DAX Audio RX/.test(d.name));
  assert.strictEqual(dax.id, '{0.0.1.00000000}.{dddd}');
});

test('parseSoundcardList tolerates CRLF and empty/garbage input', () => {
  assert.deepStrictEqual(parseSoundcardList(''), { capture: [], playback: [] });
  assert.deepStrictEqual(parseSoundcardList('no devices here'), { capture: [], playback: [] });
  const crlf = parseSoundcardList("capture devices:\r\ndevice: name: 'X'  id: 'y'  default: 0\r\n");
  assert.strictEqual(crlf.capture[0].name, 'X');
});

test('discovery sound system resolves auto/no-device backends to the platform default', () => {
  assert.strictEqual(mercuryDiscoverySoundSystem({}, 'win32'), 'wasapi');
  assert.strictEqual(mercuryDiscoverySoundSystem({ mercurySoundSystem: 'auto' }, 'linux'), 'alsa');
  assert.strictEqual(mercuryDiscoverySoundSystem({ mercurySoundSystem: 'fifo' }, 'darwin'), 'coreaudio');
  assert.strictEqual(mercuryDiscoverySoundSystem({ mercurySoundSystem: 'dsound' }, 'win32'), 'dsound');
});

// Why Mercury's TNC never came up. K3SBP's station, 2026-08-05: mercury.exe
// alive, only the broadcast port open, and BOTH configured device ids absent
// from Mercury's own list of 37 — while the launch line in the log looked
// perfectly normal. This is the check that turns that into one clear sentence.
const DEVS = {
  capture: [{ name: 'DAX Audio RX 1', id: 'cap-1' }, { name: 'USB Audio CODEC', id: 'cap-2' }],
  playback: [{ name: 'DAX Audio TX', id: 'play-1' }],
};

test('findMissingMercuryDevices: both present -> nothing missing', () => {
  const r = findMissingMercuryDevices({ inputDevice: 'cap-1', outputDevice: 'play-1', devices: DEVS });
  assert.deepStrictEqual(r, { missing: [], checked: true });
});

test('findMissingMercuryDevices: a vanished capture device is named', () => {
  const r = findMissingMercuryDevices({ inputDevice: 'gone', outputDevice: 'play-1', devices: DEVS });
  assert.strictEqual(r.checked, true);
  assert.deepStrictEqual(r.missing, [{ role: 'input', id: 'gone' }]);
});

test('findMissingMercuryDevices: both vanished (the real K3SBP case)', () => {
  const r = findMissingMercuryDevices({ inputDevice: 'gone-in', outputDevice: 'gone-out', devices: DEVS });
  assert.deepStrictEqual(r.missing, [{ role: 'input', id: 'gone-in' }, { role: 'output', id: 'gone-out' }]);
});

test('findMissingMercuryDevices: blank settings mean "Mercury chooses", never missing', () => {
  const r = findMissingMercuryDevices({ inputDevice: '', outputDevice: '', devices: DEVS });
  assert.deepStrictEqual(r.missing, []);
});

test('findMissingMercuryDevices: an empty enumeration reports checked=false, not "missing"', () => {
  // A failed `mercury -z` must never be reported to the user as a dead device.
  const r = findMissingMercuryDevices({ inputDevice: 'cap-1', devices: { capture: [], playback: [] } });
  assert.deepStrictEqual(r, { missing: [], checked: false });
  assert.deepStrictEqual(findMissingMercuryDevices({ inputDevice: 'x' }), { missing: [], checked: false });
});

test('findMissingMercuryDevices: one-sided enumeration only judges the side it has', () => {
  const halfway = { capture: DEVS.capture, playback: [] };
  const r = findMissingMercuryDevices({ inputDevice: 'cap-1', outputDevice: 'unknowable', devices: halfway });
  assert.deepStrictEqual(r.missing, [], 'no playback list means no playback verdict');
});

test('findMissingMercuryDevices: real parseSoundcardList output feeds straight in', () => {
  const parsed = parseSoundcardList(
    "playback devices:\ndevice: name: 'Spk'  id: '{0.0.0.0}.{aaa}'  default: 1\n" +
    "capture devices:\ndevice: name: 'Mic'  id: '{0.0.1.0}.{bbb}'  default: (null)\n");
  assert.deepStrictEqual(
    findMissingMercuryDevices({ inputDevice: '{0.0.1.0}.{bbb}', outputDevice: '{0.0.0.0}.{aaa}', devices: parsed }).missing,
    []);
  assert.deepStrictEqual(
    findMissingMercuryDevices({ inputDevice: '{0.0.1.0}.{stale}', devices: parsed }).missing,
    [{ role: 'input', id: '{0.0.1.0}.{stale}' }]);
});

console.log(`\nMercury process helpers: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
