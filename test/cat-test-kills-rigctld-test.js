// Every Test Connection handler that opens a COM port first stops POTACAT's
// own rigctld and waits, as test-serial-cat does. Disconnecting the TCP
// client to rigctld is not enough: rigctld keeps the port open, so the
// Icom CI-V test failed with "Opening COM5: Access denied" for an operator
// moving from a Hamlib rig entry to "Icom (CI-V)" (IC-7100, 1.14.7, #910).
// Run: node test/cat-test-kills-rigctld-test.js
'use strict';
const { readSrc } = require('./_src');

const assert = require('assert');
const path = require('path');

const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
}

// Each test, from its function in main/radio-tests.js to its closing brace.
function handlers() {
  const out = [];
  const re = /\n {2}handleCatTest\('(test-[\w-]+)', '[^']*', (\w+)\);/g;
  let m;
  while ((m = re.exec(main))) {
    const at = main.indexOf(`\nasync function ${m[2]}(`);
    assert.ok(at > 0, 'no function found for ' + m[1]);
    const end = main.indexOf('\n}\n', at);
    assert.ok(end > at, 'no end found for ' + m[1]);
    out.push({ name: m[1], body: main.slice(at, end) });
  }
  return out;
}

const OPEN = /new SerialPort\(|probeSerialCat\(/;
const serial = handlers().filter((h) => OPEN.test(h.body));

test('the serial and CI-V tests are both found (the guard is not vacuous)', () => {
  const names = serial.map((h) => h.name);
  assert.ok(names.includes('test-serial-cat'), names.join(', '));
  assert.ok(names.includes('test-icom-civ'), names.join(', '));
});

for (const h of serial) {
  test(h.name + ': letting go of the radio and a wait come before the port is opened', () => {
    const open = h.body.search(OPEN);
    const kill = h.body.indexOf("await letGoOfRadio('serial',");
    assert.ok(kill >= 0 && kill < open, h.name + ' opens the port before the radio is let go of');
    const between = h.body.slice(kill, open);
    assert.ok(/setTimeout\(|waitForSerialPortFree\(/.test(between),
      h.name + ' opens the port without waiting for it after that');
  });
}

// Functions taken out of main.js by name and run with stand-ins for what they use.
function taken(names, given, back) {
  const text = names.map((n) => {
    const at = main.search(new RegExp('\\n(async )?function ' + n + '\\('));
    assert.ok(at > 0, n + ' not found');
    return main.slice(at, main.indexOf('\n}\n', at) + 2);
  }).join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(given), text + '\nreturn ' + back)(...Object.values(given));
}
const soon = (fn) => setImmediate(fn);

// letGoOfRadio() with a radio that only notes what is asked of it. Each step takes a moment, so one not waited for lands late.
async function letGo(how, connected = true) {
  const did = [], cat = connected ? { disconnect: () => did.push('hang up') } : null;
  const note = (n) => async (x) => { await new Promise(soon); did.push(n + (x ? ' ' + x : '')); };
  const run = taken(['letGoOfRadio'], {
    cat, restoreIcomNetworkDataMod: note('restore'), _rememberCatClose: (c) => did.push('remember' + (c === cat ? '' : ' wrong')),
    _awaitPendingCatClose: note('closed'), killRigctld: () => did.push('end rigctld'), setTimeout: (fn, ms) => { did.push('wait ' + ms); soon(fn); },
  }, 'async (how) => { await letGoOfRadio(how, "why"); return cat; }');
  const left = await run(how);
  return [did, left === cat];
}

// The two rigctld processes of main.js: the live one and the Hamlib test's own.
async function rigctlds() {
  const did = [], proc = (name, exitCode = null) => {
    const p = { name, exitCode, signalCode: null, once: (_ev, fn) => { p.exit = fn; }, kill: () => { did.push('kill ' + name); soon(() => { if (!p.exit) return; did.push(name + ' gone'); p.exit(); }); } };
    return p;
  };
  const m = taken(['killRigctld', 'killAndWait', 'stopLiveRigctld', 'startTestRigctld', 'endTestRigctld'], {
    rigctldProc: proc('live'), rigctldTestProc: null, setTimeout: (fn, ms) => { if (ms < 1000) soon(fn); },
    spawnRigctld: async (target, port) => { did.push('start ' + target.rigId + ' ' + port); return proc('test'); },
  }, '{ killRigctld, stop: stopLiveRigctld, start: startTestRigctld, end: endTestRigctld, test: () => rigctldTestProc }');
  const step = async (n, p) => { did.push(n + ' ' + await p); };
  await step('stopped', m.stop());
  await step('stopped', m.stop());
  let p = await m.start({ rigId: 7 }, 4533);
  await step('ended', m.end(p));
  m.killRigctld();
  p = await m.start({ rigId: 8 }, 4533);
  m.killRigctld(); // POTACAT closes during the test
  return [did, m.test()];
}

(async () => {
  const run = async (name, got, want) => {
    try { assert.deepStrictEqual(await got(), want); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
  };
  for (const [name, args, want] of [
    ['serial: the radio\'s own menus go back, the port is closed, and a live rigctld ends', ['serial'], [['restore why', 'hang up', 'remember', 'closed 2000', 'end rigctld'], true]],
    ['serial with no radio: a live rigctld still ends', ['serial', false], [['end rigctld'], true]],
    ['network: menus back, then hang up; rigctld is left', ['network'], [['restore why', 'hang up'], true]],
    ['Yaesu LAN: hung up, forgotten, and given a moment', ['lan'], [['hang up', 'wait 300'], false]],
  ]) await run(name, () => letGo(...args), want);
  await run('Hamlib: the live rigctld is gone before the test\'s own starts, and closing POTACAT ends the test\'s own', rigctlds, [
    ['kill live', 'kill live', 'live gone', 'live gone', 'stopped true', 'stopped false', 'start 7 4533', 'kill test', 'test gone', 'ended undefined', 'start 8 4533', 'kill test'], null]);
  await run('main.js starts all four files and registers them', async () => ['rigCommands', 'rigLists', 'radioTests', 'hamlibTest'].filter((n) => !main.includes(`\n  ${n}.register();`))
    .concat(['getCat: () => cat, getSmartSdr: () => smartSdr,', "require('./main/rig-lists')({\n  ipcMain, sendCatLog, findRigctld, listRigs, hamlibInstallHint, findRotctld, rotctldInstallHint,\n});", 'errors: () => rigctldStderr }'].filter((w) => !main.includes(w))), []);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
