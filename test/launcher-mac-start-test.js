#!/usr/bin/env node
'use strict';
// Remote Launcher on a Mac (#1434): Start and Restart open the app through
// macOS (`open`), not by running the program inside it, so the microphone
// permission is POTACAT's own. A fake clock and process list stand in for the
// Mac; what macOS then allows can only be seen on one.
const assert = require('assert');
const { readSrc } = require('./_src');
const path = require('path');
const { macBundleOf, macRunningCopy, macOpenArgs, openMacApp, unixAppPidsFromPs } = require('../scripts/launcher.js');
const src = readSrc(path.join(__dirname, '..', 'scripts', 'launcher.js')).replace(/\r\n/g, '\n');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
const APP = '/Applications/POTACAT.app';
const EXE = APP + '/Contents/MacOS/POTACAT';

/** pidAt(ms since the start) is the app's PID in the process list, or null. */
async function start(pidAt, o = {}) {
  let t = 0; const calls = [];
  const r = await openMacApp({
    bundle: APP, options: o.options || [], env: { PATH: 'x' },
    run: async (args, env) => { calls.push({ args, env }); return o.openError || ''; },
    findPid: () => pidAt(t), sleep: async (ms) => { t += ms; }, now: () => t,
  });
  return { r, calls, took: t };
}

(async () => {
  await test('the app folder comes from the program path; anything else has none', () => {
    assert.strictEqual(macBundleOf(EXE), APP);
    assert.strictEqual(macBundleOf('/Users/op/My Apps/POTACAT.app/Contents/MacOS/POTACAT'), '/Users/op/My Apps/POTACAT.app');
    for (const p of [null, '', '/usr/bin/potacat', 'C:\\POTACAT\\POTACAT.exe']) assert.strictEqual(macBundleOf(p), null);
  });

  await test('Restart brings back the copy that was running, with its options and not its link', () => {
    assert.deepStrictEqual(macRunningCopy(EXE), { exePath: EXE, options: [] });
    assert.deepStrictEqual(macRunningCopy('/Users/op/Applications/POTACAT.app/Contents/MacOS/POTACAT --headless potacat://pair?x=1 --startup-debug\n'),
      { exePath: '/Users/op/Applications/POTACAT.app/Contents/MacOS/POTACAT', options: ['--headless', '--startup-debug'] });
    assert.strictEqual(macRunningCopy('/private/var/folders/a/AppTranslocation/B/d/POTACAT.app/Contents/MacOS/POTACAT'), null);
    assert.strictEqual(macRunningCopy('/usr/bin/vim ' + EXE), null);
    const spaced = '/Volumes/My Disk/POTACAT.app/Contents/MacOS/POTACAT';
    assert.strictEqual(macRunningCopy(spaced + ' --headless'), null);
    assert.deepStrictEqual(macRunningCopy(spaced + ' --headless', spaced), { exePath: spaced, options: ['--headless'] });
    assert.deepStrictEqual(macRunningCopy(EXE + ' --user-data-dir=/Users/op/My Radio --headless').options, ['--headless'], 'a value cut at a space is left out');
    assert.deepStrictEqual(unixAppPidsFromPs(` 4000 300 ${spaced}\n 4001 300 /usr/bin/vim ${spaced}\n`, 999, true, spaced), [4000]);
  });

  await test('open gets the app by its path, and options only after --args', () => {
    assert.deepStrictEqual(macOpenArgs(APP, []), ['-n', APP]);
    assert.deepStrictEqual(macOpenArgs(APP, ['--headless']), ['-n', APP, '--args', '--headless']);
  });

  await test('a good start is reported inside the phone\'s 8 seconds, opened once', async () => {
    const { r, calls, took } = await start((t) => (t >= 600 ? 4000 : null), { options: ['--headless'] });
    assert.deepStrictEqual(r, { ok: true, pid: 4000 });
    assert.strictEqual(calls.length, 1);
    assert.ok(took >= 4000 && took < 6000, String(took));
    const slow = await start((t) => (t >= 5900 ? 4000 : null));
    assert.ok(slow.r.ok && slow.took < 8000, String(slow.took));
  });

  await test('each way a start fails is said: open refuses, nothing appears, it exits at once', async () => {
    const refused = await start(() => null, { openError: 'The application cannot be opened.' });
    assert.ok(!refused.r.ok && /could not open .*cannot be opened/.test(refused.r.error));
    assert.strictEqual(refused.r.openFailed, true, 'the launcher then runs the program itself');
    const late = await start(() => 4000, { openError: 'timed out' });
    assert.ok(late.r.ok && late.calls.length === 1, 'a slow open that worked is no failure');
    const nothing = await start(() => null);
    assert.ok(!nothing.r.ok && /did not start/.test(nothing.r.error) && nothing.took < 8000);
    const gone = await start((t) => (t >= 300 && t < 1500 ? 4000 : null));
    assert.ok(!gone.r.ok && /exited immediately/.test(gone.r.error));
  });

  await test('wiring: only a Mac app folder is opened this way; Windows and Linux still run the program', () => {
    const s = src.slice(src.indexOf('async function startPotacat('), src.indexOf('async function stopPotacat('));
    const at = (t) => { const i = s.indexOf(t); assert.ok(i >= 0, t); return i; };
    assert.ok(at('if (isRunning()) return') < at('const bundle = IS_MAC ? macBundleOf(exePath) : null;'), 'already running: no second copy');
    assert.ok(at('if (!openFailed) return result;') < at('child = spawn(exePath, args, {'), 'open refused: the program is run directly');
    assert.ok(/if \(!IS_MAC\) return startOnce\(\);/.test(s) && /let args = \[\];\n  if \(bundle\) \{/.test(s), 'elsewhere: no options, as before');
    assert.ok(/_macStarting = startOnce\(\)\.then\(\(r\) => \{ if \(!r\.already\) _macLastRun = null; return r; \}\)\.finally\(\(\) => \{ _macStarting = null; \}\)/.test(s), 'one start at a time; what was remembered is used once');
    assert.ok(/env: appEnv\(process\.env\), run: runOpen/.test(src), 'never ELECTRON_RUN_AS_NODE');
    assert.ok(/noteMacRunning\(pids\[0\]\);/.test(src.slice(src.indexOf('async function stopPotacat('))));
    assert.ok(/function noteMacRunning\(pid\) \{\n  if \(!IS_MAC\) return;\n  _macLastRun = null;/.test(src));
    const re = src.slice(src.indexOf('async function restartPotacat('));
    assert.ok(/if \(!stopped\.ok && !IS_WIN\)[\s\S]{0,300}if \(isRunning\(\)\) return stopped;/.test(re), 'a slow close is waited for');
  });

  console.log(`\nMac launcher start: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
