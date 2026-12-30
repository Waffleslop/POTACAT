'use strict';
const { readSrc } = require('./_src');
// #1117: a configured CW Key Port keys the paddle; the CAT port's DTR does not.
// Run: node test/cw-key-port-route-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Route = require('../lib/cw-key-port-route');
const { keyPortCanKey, morseTextMs, keyPortBusyHint } = Route;

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) { console.error(`FAIL ${name}\n  ${e.message}`); process.exitCode = 1; }
}

const QMX_IF05 = '/dev/serial/by-id/usb-QRP_Labs_QMX_Transceiver-if05';

test('no key port: the CAT port route stands', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'linux', cwKeyPort: '' }), false);
});
test('Linux key port whose driver rejected TIOCMSET: pyserial keys it', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'linux', cwKeyPort: QMX_IF05, ioctlLatched: true, pythonPath: QMX_IF05 }), true);
});
test('key port still opening counts as able', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'linux', cwKeyPort: QMX_IF05, ioctlLatched: false, pythonPath: null }), true);
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM9' }), true);
});
test('Windows driver that rejected the ioctl cannot key', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM9', ioctlLatched: true, pythonPath: 'COM9' }), false);
});
test('macOS behaves like Linux', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'darwin', cwKeyPort: '/dev/cu.usbmodem2', ioctlLatched: true, pythonPath: '/dev/cu.usbmodem2' }), true);
});

const MORSE = { P: '.--.', A: '.-', R: '.-.', I: '..', S: '...', E: '.' };
test('PARIS plus a word gap is 50 units (1.2 s at 20 wpm)', () => {
  assert.strictEqual(morseTextMs('PARIS ', 20, MORSE), 50 * 60);
});
test('E is 1 unit plus element and character gaps', () => {
  assert.strictEqual(morseTextMs('E', 20, MORSE), 4 * 60);
});
test('unknown characters and empty text cost nothing; wpm is clamped', () => {
  assert.strictEqual(morseTextMs('#', 20, MORSE), 0);
  assert.strictEqual(morseTextMs('', 20, MORSE), 0);
  assert.strictEqual(morseTextMs('E', 0, MORSE), 4 * 60);   // 0 -> default 20
  assert.strictEqual(morseTextMs('E', 1000, MORSE), 4 * 20); // capped at 60 wpm
});

test('busy hint names ModemManager on Linux only', () => {
  const err = "serial.serialutil.SerialException: [Errno 16] could not open port " + QMX_IF05 + ": [Errno 16] Device or resource busy";
  assert.match(keyPortBusyHint({ platform: 'linux', stderr: err }), /ModemManager.*systemctl disable --now ModemManager/);
  assert.strictEqual(keyPortBusyHint({ platform: 'darwin', stderr: err }), '');
  assert.strictEqual(keyPortBusyHint({ platform: 'linux', stderr: 'ModuleNotFoundError: No module named serial' }), '');
});

// #1197: a CW Key Port that names the CAT port is treated as blank. Windows
// serial ports are exclusive, so POTACAT never opens it a second time; the
// paddle then has to key on the CAT port's own line, as with no key port.
const SERIAL_COM5 = { type: 'serial', path: 'COM5' };
test('key port equal to the CAT port cannot key (Windows)', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM5', catTarget: SERIAL_COM5 }), false);
});
test('Windows names compare without case and without the device prefix', () => {
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'win32', cwKeyPort: 'com5', catTarget: SERIAL_COM5 }), true);
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'win32', cwKeyPort: '\\\\.\\COM5', catTarget: SERIAL_COM5 }), true);
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'win32', cwKeyPort: ' COM5 ', catTarget: SERIAL_COM5 }), true);
});
test('a different port still keys on its own', () => {
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'win32', cwKeyPort: 'COM15', catTarget: SERIAL_COM5 }), false);
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM9', catTarget: SERIAL_COM5 }), true);
  assert.strictEqual(Route.effectiveKeyPort({ platform: 'win32', cwKeyPort: 'COM9', catTarget: SERIAL_COM5 }), 'COM9');
});
test('the rigctld serial port counts as the CAT port', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM7', catTarget: { type: 'rigctld', serialPort: 'COM7' } }), false);
});
test('a network CAT link has no serial port to clash with', () => {
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM5', catTarget: { type: 'icom-network', host: '192.0.2.1' } }), true);
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM5' }), true);
});
test('POSIX paths are case-sensitive; a symlink resolves to its device', () => {
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'linux', cwKeyPort: '/dev/ttyUSB0', catTarget: { type: 'serial', path: '/dev/ttyusb0' } }), false);
  const resolve = (p) => (p === QMX_IF05 ? '/dev/ttyACM1' : p);
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'linux', cwKeyPort: QMX_IF05, catTarget: { type: 'serial', path: '/dev/ttyACM1' }, resolve }), true);
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'linux', cwKeyPort: QMX_IF05, catTarget: { type: 'serial', path: '/dev/ttyACM0' }, resolve }), false);
  const broken = () => { throw new Error('ENOENT'); };
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'linux', cwKeyPort: '/dev/ttyACM0', catTarget: { type: 'serial', path: '/dev/ttyACM0' }, resolve: broken }), true);
});
test('macOS tty. and cu. name the same device', () => {
  assert.strictEqual(Route.keyPortIsCatPort({ platform: 'darwin', cwKeyPort: '/dev/tty.usbmodem2', catTarget: { type: 'serial', path: '/dev/cu.usbmodem2' } }), true);
});
test('effective key port is blank when it is the CAT port', () => {
  assert.strictEqual(Route.effectiveKeyPort({ platform: 'win32', cwKeyPort: 'COM5', catTarget: SERIAL_COM5 }), '');
  assert.strictEqual(Route.effectiveKeyPort({ platform: 'win32', cwKeyPort: '', catTarget: SERIAL_COM5 }), '');
});
test('paddle route: a DTR rig keys on the CAT line unless a key port can key', () => {
  const canKey = keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM5', catTarget: SERIAL_COM5 });
  assert.strictEqual(Route.paddleMethodFor({ paddleKey: 'dtr', keyPortOpen: false, keyPortCanKey: canKey }), 'main-dtr');
  assert.strictEqual(Route.paddleMethodFor({ paddleKey: 'dtr', keyPortOpen: false, keyPortCanKey: true }), 'dtr');
  assert.strictEqual(Route.paddleMethodFor({ paddleKey: 'dtr', keyPortOpen: true, keyPortCanKey: false }), 'dtr');
  assert.strictEqual(Route.paddleMethodFor({ paddleKey: 'txrx', keyPortOpen: false, keyPortCanKey: false }), 'txrx');
  assert.strictEqual(Route.paddleMethodFor({ keyPortOpen: false, keyPortCanKey: false }), 'txrx');
});
test('the key-port-is-CAT-port notice is said once a session, however many elements', () => {
  const said = [];
  const note = Route.keyPortIsCatNotice((m) => said.push(m));
  for (let i = 0; i < 209; i++) note('COM5');
  assert.strictEqual(said.length, 1);
  assert.match(said[0], /COM5/);
  assert.match(said[0], /CAT/);
  assert.match(said[0], /CW Key Port/);
  assert.match(said[0], /Settings > ECHOCAT/);
});

// The key port is stored twice: settings.cwKeyPort and the active rig's
// rig.cwKeyPort, which a rig switch copies back over the first. A full
// Settings save carries the rig list too, and used to leave the rig's old
// port in place, so a cleared box came back at the next rig switch.
test('a save that clears the key port clears the active rig copy, even with the rig list', () => {
  const s = {
    activeRigId: 'a', cwKeyPort: '',
    rigs: [{ id: 'a', name: 'IC-7300', cwKeyPort: 'COM5', cwKeyLine: 'rts', catTarget: SERIAL_COM5 },
      { id: 'b', name: 'Other', cwKeyPort: 'COM9' }],
  };
  assert.strictEqual(Route.syncActiveRigKeyPort(s, { cwKeyPort: '', rigs: s.rigs }), true);
  assert.strictEqual(s.rigs[0].cwKeyPort, '');
  assert.strictEqual(s.rigs[0].cwKeyLine, 'rts');
  assert.deepStrictEqual(s.rigs[0].catTarget, SERIAL_COM5);
  assert.strictEqual(s.rigs[1].cwKeyPort, 'COM9');
});
test('a save without the key port leaves every rig alone', () => {
  const s = { activeRigId: 'a', cwKeyPort: '', rigs: [{ id: 'a', cwKeyPort: 'COM5' }] };
  assert.strictEqual(Route.syncActiveRigKeyPort(s, { rigs: s.rigs }), false);
  assert.strictEqual(s.rigs[0].cwKeyPort, 'COM5');
  assert.strictEqual(Route.syncActiveRigKeyPort({ cwKeyPort: 'COM5' }, { cwKeyPort: 'COM5' }), false);
});
test('a rig switch (global = the rig copy) changes nothing', () => {
  const s = { activeRigId: 'b', cwKeyPort: 'COM9', rigs: [{ id: 'a', cwKeyPort: 'COM5' }, { id: 'b', cwKeyPort: 'COM9' }] };
  assert.strictEqual(Route.syncActiveRigKeyPort(s, { cwKeyPort: 'COM9', activeRigId: 'b' }), false);
});

// #1206: the box's help said to leave it as "none", so operators typed it.
// "none" saved as-is took the key-port route on Windows: sidetone, no RF.
test('"none", "off", blank and spaces mean no key port', () => {
  for (const v of ['none', 'None', ' NONE ', 'off', 'Off', '', '   ', undefined, null]) {
    assert.strictEqual(Route.normalizeKeyPort(v), '', String(v));
    assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: v }), false, String(v));
    assert.strictEqual(keyPortCanKey({ platform: 'linux', cwKeyPort: v }), false, String(v));
    assert.strictEqual(Route.effectiveKeyPort({ platform: 'win32', cwKeyPort: v, catTarget: SERIAL_COM5 }), '', String(v));
  }
  assert.strictEqual(Route.paddleMethodFor({ paddleKey: 'dtr', keyPortOpen: false, keyPortCanKey: keyPortCanKey({ platform: 'win32', cwKeyPort: 'none' }) }), 'main-dtr');
});
test('a real port is kept (trimmed), and still keys', () => {
  assert.strictEqual(Route.normalizeKeyPort(' COM9 '), 'COM9');
  assert.strictEqual(Route.normalizeKeyPort('/dev/ttyUSB0'), '/dev/ttyUSB0');
  assert.strictEqual(Route.normalizeKeyPort('nonexistent'), 'nonexistent');
  assert.strictEqual(keyPortCanKey({ platform: 'win32', cwKeyPort: 'COM9', catTarget: SERIAL_COM5 }), true);
  assert.strictEqual(Route.effectiveKeyPort({ platform: 'win32', cwKeyPort: ' COM9 ', catTarget: SERIAL_COM5 }), 'COM9');
});
test('saved "none" becomes empty in the setting and every rig copy; a rig with no field is left alone', () => {
  const s = { cwKeyPort: 'none', rigs: [{ id: 'a', cwKeyPort: 'None' }, { id: 'b', cwKeyPort: 'COM9' }, { id: 'c' }, null] };
  assert.strictEqual(Route.normalizeKeyPortSettings(s), true);
  assert.strictEqual(s.cwKeyPort, '');
  assert.strictEqual(s.rigs[0].cwKeyPort, '');
  assert.strictEqual(s.rigs[1].cwKeyPort, 'COM9');
  assert.ok(!('cwKeyPort' in s.rigs[2]));
  assert.strictEqual(Route.normalizeKeyPortSettings(s), false);
  assert.strictEqual(Route.normalizeKeyPortSettings({ theme: 'x' }), false);
  assert.strictEqual(Route.normalizeKeyPortSettings(null), false);
});

// Wiring guards in main.js: the rules above are what the router uses.
const main = readSrc(path.join(__dirname, '..', 'main.js'));
test('main.js save handler keeps the rig copy in step through the lib rule', () => {
  assert.match(main, /CwKeyPortRoute\.syncActiveRigKeyPort\(settings, newSettings\)/);
  assert.doesNotMatch(main, /has\('cwKeyPort'\) && !has\('rigs'\)/);
});
test('CW keying reads the effective key port, not the raw setting', () => {
  for (const fn of ['function ensureCwKeyPortLazyOpen(', 'function connectCwKeyPort(', 'function _sendCwTextToRadioImpl(', 'function onCwTextUnavailable(', 'function buildPaddleKeyRig(']) {
    const at = main.indexOf(fn);
    assert.ok(at > 0, fn);
    const end = main.indexOf('\nfunction ', at + 10);
    const body = main.slice(at, end > 0 ? end : at + 20000);
    assert.doesNotMatch(body, /settings\.cwKeyPort/, `${fn} reads settings.cwKeyPort directly`);
  }
  assert.match(main, /function _keyPortKeysPaddle\(\)[\s\S]{0,200}cwKeyPort: cwKeyPortPath\(\)/);
});
test('Settings shows a cleared key port as empty, not the last value', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  assert.doesNotMatch(app, /if \(s\.cwKeyPort\) setCwKeyPort\.value = s\.cwKeyPort;/);
  assert.match(app, /setCwKeyPort\.value = s\.cwKeyPort \|\| '';/);
});
test('#1206: main.js keys on the normalised port and stores "none" as empty on save and load', () => {
  assert.match(main, /function cwKeyPortPath\(note\) \{\s*const kp = CwKeyPortRoute\.normalizeKeyPort\(settings\.cwKeyPort\);/);
  const save = main.indexOf("ipcMain.handle('save-settings'");
  assert.ok(save > 0);
  assert.match(main.slice(save, save + 2000), /CwKeyPortRoute\.normalizeKeyPortSettings\(newSettings\);/);
  assert.match(main, /if \(CwKeyPortRoute\.normalizeKeyPortSettings\(settings\)\) saveSettings\(settings\);/);
});
test('#1206: the CW Key Port list offers None first; the help no longer says to type "none"', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const at = app.indexOf("cwDl.innerHTML = '';");
  assert.ok(at > 0);
  const block = app.slice(at, app.indexOf('for (const p of cwPorts)', at));
  assert.match(block, /none\.value = 'None';[\s\S]*cwDl\.appendChild\(none\)/);
  assert.doesNotMatch(html, /Leave as "none"/);
  assert.match(html, /Leave empty \(None\) unless your radio keys CW on a second COM port\. Never the radio's CAT port\./);
});
test('paddle router skips CAT-port DTR when the key port can key', () => {
  assert.match(main, /let paddleMethod = CwKeyPortRoute\.paddleMethodFor\(\{\s*paddleKey: cwCaps\.paddleKey,\s*keyPortOpen: !!\(cwKeyPort && cwKeyPort\.isOpen\),\s*keyPortCanKey: _keyPortKeysPaddle\(\)/);
});
test('a CAT-port pin-unsupported never switches the paddle off while the key port can key', () => {
  const at = main.indexOf("transport.on('pin-unsupported'");
  assert.ok(at > 0);
  const body = main.slice(at, at + 2500);
  assert.ok(body.indexOf('_keyPortKeysPaddle()') > 0 && body.indexOf('_keyPortKeysPaddle()') < body.indexOf("_setCwPaddleAvailability(false, 'tiocmset-unsupported')"),
    'the key-port check must come before the availability drop');
});
test('key-port keying counts as POTACAT keying in the unsolicited-TX check', () => {
  const at = main.indexOf('function txNoteRadioPtt(');
  const body = main.slice(at, at + 1500);
  assert.match(body, /_cwOwnKeyingNow\(\)/);
});
test('keyboard paddle keys from every POTACAT window, not only the main one', () => {
  assert.match(main, /function keyboardPaddleInput\(/);
  const at = main.indexOf("app.on('browser-window-created'");
  assert.match(main.slice(at, at + 1500), /keyboardPaddleInput\(w, input\)/);
});

console.log(`cw-key-port-route: ${passed} passed`);
