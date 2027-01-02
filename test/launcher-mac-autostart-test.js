#!/usr/bin/env node
'use strict';
// #1444: main.js held a second, older pair of launcher handlers whose
// launchctl calls could not run. No window called them; Settings and the Cloud
// tab use the pair in main/launcher.js. The old pair is gone; this holds that
// the live one loads and unloads the Mac login item at once. launchctl, the
// home folder and starting a process are stand-ins: nothing real is touched.
// Run: node test/launcher-mac-autostart-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownedValue } = require('../lib/owned-value');
const { readSrc } = require('./_src');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
}
const ROOT = path.join(__dirname, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-launcher-'));
const plist = path.join(home, 'Library', 'LaunchAgents', 'com.potacat.launcher.plist');

const cp = require('child_process');
const real = { execSync: cp.execSync, spawn: cp.spawn, homedir: os.homedir, platform: Object.getOwnPropertyDescriptor(process, 'platform') };
const ran = [];
cp.execSync = (cmd) => { ran.push({ cmd, plistThere: fs.existsSync(plist) }); return ''; };
cp.spawn = () => ({ pid: 1, unref() {} });
os.homedir = () => home;
Object.defineProperty(process, 'platform', { ...real.platform, value: 'darwin' });

(async () => {
  const launcher = require('../main/launcher')({
    settingsOwner: ownedValue(), tunnelOwner: ownedValue(),
    appRoot: ROOT, app: { isPackaged: false, getPath: () => path.join(home, 'userData') }, sendCatLog() {},
  });
  const launchctl = () => ran.filter((r) => /^launchctl/.test(r.cmd));

  await test('Mac: Install loads the login item at once, after writing it', async () => {
    const r = await launcher._installLauncher();
    assert.strictEqual(r.ok, true, r.error);
    assert.deepStrictEqual(launchctl(), [{ cmd: `launchctl load "${plist}"`, plistThere: true }]);
  });
  await test('Mac: Uninstall unloads it at once, before deleting it', async () => {
    ran.length = 0;
    const r = await launcher._uninstallLauncher();
    assert.strictEqual(r.ok, true, r.error);
    assert.deepStrictEqual(launchctl(), [{ cmd: `launchctl unload "${plist}"`, plistThere: true }]);
    assert.ok(!fs.existsSync(plist));
  });
  await test('one way to install the launcher: the one the windows call', () => {
    const main = readSrc(path.join(ROOT, 'main.js')), preload = readSrc(path.join(ROOT, 'preload.js'));
    for (const gone of ["'install-launcher'", "'uninstall-launcher'"]) assert.ok(!main.includes(gone) && !preload.includes(gone), gone);
    for (const kept of ["'launcher-install'", "'launcher-uninstall'"]) assert.ok(main.includes(kept) && preload.includes(kept), kept);
  });

  Object.assign(cp, { execSync: real.execSync, spawn: real.spawn });
  os.homedir = real.homedir;
  Object.defineProperty(process, 'platform', real.platform);
  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
