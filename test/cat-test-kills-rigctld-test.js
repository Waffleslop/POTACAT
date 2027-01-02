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

// letGoOfRadio() taken out of main.js and run with a radio that only notes what is asked of it.
async function letGo(how, connected = true) {
  const at = main.indexOf('\nasync function letGoOfRadio('), did = [];
  assert.ok(at > 0);
  const cat = connected ? { disconnect: () => did.push('hang up') } : null, note = (n) => async () => { did.push(n); };
  // eslint-disable-next-line no-new-func
  const run = new Function('cat', 'restoreIcomNetworkDataMod', '_rememberCatClose', '_awaitPendingCatClose', 'killRigctld', 'setTimeout',
    main.slice(at, main.indexOf('\n}\n', at) + 2) + '\nreturn async (how) => { await letGoOfRadio(how, "test"); return cat; };');
  const left = await run(cat, note('restore'), () => did.push('remember'), note('closed'), () => did.push('end rigctld'), (fn) => setImmediate(fn))(how);
  return [did, left === cat];
}
(async () => {
  for (const [name, args, want] of [
    ['serial: the radio\'s own menus go back, the port is closed, and a live rigctld ends', ['serial'], [['restore', 'hang up', 'remember', 'closed', 'end rigctld'], true]],
    ['serial with no radio: a live rigctld still ends', ['serial', false], [['end rigctld'], true]],
    ['network: menus back, then hang up; rigctld is left', ['network'], [['restore', 'hang up'], true]],
    ['Yaesu LAN: hung up and forgotten', ['lan'], [['hang up'], false]],
  ]) {
    try { assert.deepStrictEqual(await letGo(...args), want); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
