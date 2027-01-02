'use strict';
// main/launcher.js and main/updates.js follow values main.js replaces: the settings, the main window and
// the Cloud tunnel. Each runs for real here and is asked before and after a replacement: a stale copy would
// write the address of a tunnel that is gone into the launcher's file, or leave cloudflared running while an
// update is installed over it.
// The home folder, the network, the window and the tunnel are stand-ins: nothing real is read or started.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const silent = () => {};

test('launcher: its file holds the Cloud tunnel and the choice that are in force now', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-launcher-now-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'), homedir = os.homedir;
  // Linux keeps both files under the two folders given here; on Windows they would be the real ones.
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  os.homedir = () => home;
  try {
    const autostart = path.join(home, '.config', 'autostart'), file = path.join(home, 'launcher-config.json');
    fs.mkdirSync(autostart, { recursive: true });
    fs.writeFileSync(path.join(autostart, 'potacat-launcher.desktop'), '');
    fs.writeFileSync(file, '{}');
    const settingsOwner = ownedValue(), tunnelOwner = ownedValue();
    const launcher = require('../main/launcher')({ settingsOwner, tunnelOwner, appRoot: home, app: { isPackaged: false, getPath: () => home }, sendCatLog: silent });
    const tunnel = (name) => ({ launcherCredentials: () => ({ tunnelToken: 'token-' + name, cloudHost: name + '.example' }) });
    const now = () => {
      launcher.launcherCloudSync('test');
      const { cloud } = JSON.parse(fs.readFileSync(file, 'utf8'));
      return cloud ? (cloud.enabled ? `${cloud.cloudHost} ${cloud.tunnelToken}` : 'turned off') : 'none';
    };
    settingsOwner.set({});
    assert.equal(now(), 'none', 'before the tunnel is made');
    tunnelOwner.set(tunnel('old'));
    assert.equal(now(), 'old.example token-old');
    tunnelOwner.set(tunnel('new'));
    assert.equal(now(), 'new.example token-new');
    settingsOwner.set({ launcherViaCloud: false });
    assert.equal(now(), 'turned off');
    settingsOwner.set({});
    assert.equal(now(), 'new.example token-new');
    tunnelOwner.set(null);
    assert.equal(now(), 'none', 'gone');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    os.homedir = homedir;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('updates: the tunnel of now is stopped before an install, and the window open now is told', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'), key = require.resolve('electron-updater'), real = require.cache[key];
  const autoUpdater = Object.assign(new (require('events').EventEmitter)(), { isUpdaterActive: () => true, checkForUpdates: async () => null }); // no answer
  require.cache[key] = /** @type {any} */ ({ id: key, filename: key, loaded: true, exports: { autoUpdater } });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' }); // not a Mac that must refuse the install
  try {
    const on = {}, did = [], windows = ownedValues(['main']), tunnelOwner = ownedValue();
    require('../main/updates')({
      windows, tunnelOwner, app: { isPackaged: false, getVersion: () => '1.0.0', getPath: () => '' },
      ipcMain: { on: (ch, fn) => { on[ch] = fn; }, handle: silent }, sendCatLog: silent, txAtQuit: { before: () => did.push('install') },
    });
    const tunnel = (name) => ({ shutdownAndWait: async () => { await new Promise((r) => setTimeout(r, 5)); did.push('stop ' + name); } });
    const win = (name) => ({ isDestroyed: () => false, webContents: { send: (ch, d) => { if (ch === 'update-check-status') did.push(`${name} ${ch} ${d.outcome}`); } } });
    const install = async () => { did.length = 0; await on['install-update'](); return did.join(); };
    const check = () => { did.length = 0; on['check-for-updates'](); return did.join(); };
    assert.equal(await install(), 'install', 'no tunnel yet');
    assert.equal(check(), '', 'no window yet');
    for (const name of ['old', 'new']) {
      tunnelOwner.set(tunnel(name));
      windows.set('main', win(name));
      assert.equal(await install(), `stop ${name},install`);
      assert.equal(check(), `${name} update-check-status checking`);
    }
    tunnelOwner.set(null);
    windows.set('main', null);
    assert.equal(await install(), 'install', 'gone');
    assert.equal(check(), '', 'closed');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    if (real) require.cache[key] = real; else delete require.cache[key];
  }
});
