#!/usr/bin/env node
'use strict';
// A Mac on macOS 12 is never offered POTACAT 2.0, by the updater or by the
// manual check; it takes its updates from the "macos-12" release; and once 2.0
// is out it is told that it has the last planned version. Every other computer
// is asked and answered as before.
// The app's own main/updates.js runs here with the real electron-updater; only
// the network, the Mac and the window are stand-ins.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const line = require('../lib/mac-update-line');
const { problem } = require('../scripts/check-release-line');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-m12-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e)); }
}

const yml = (v, extra) => `version: ${v}\nfiles:\n  - url: POTACAT-${v}-mac.zip\n    sha512: AAAA\n    size: 5\npath: POTACAT-${v}-mac.zip\nsha512: AAAA\nreleaseDate: '2027-02-01T00:00:00.000Z'\n${extra || ''}`;
const REL = 'https://github.com/Waffleslop/POTACAT/releases';
const LINE_YML = REL + '/download/macos-12/latest-mac.yml';
const LINE_API = 'https://api.github.com/repos/Waffleslop/POTACAT/releases/tags/macos-12';
const LATEST_API = 'https://api.github.com/repos/Waffleslop/POTACAT/releases/latest';
const api = (v) => JSON.stringify({ tag_name: 'v' + v, name: 'Name of ' + v, html_url: REL + '/tag/v' + v });
const lineApi = (...vs) => JSON.stringify({ tag_name: 'macos-12', name: 'x', assets: vs.flatMap((v) => [{ name: `POTACAT-${v}-arm64.dmg` }, { name: `POTACAT-${v}.dmg` }]) });

/** The network: main = newest release of all, on12 = newest on macos-12 (null = not there). */
function net({ main, on12, mainYmlExtra }) {
  const answers = {
    [LATEST_API]: main && api(main),
    [LINE_API]: on12 && lineApi('1.0.0', on12),
    [LINE_YML]: on12 && yml(on12),
    [REL + '/latest']: main && JSON.stringify({ tag_name: 'v' + main }),
    [REL + '.atom']: main && `<feed><entry><link href="${REL}/tag/v${main}"/><title>t</title><content>c</content></entry></feed>`,
    [REL + `/download/v${main}/latest-mac.yml`]: main && yml(main, mainYmlExtra),
  };
  const asked = [];
  return { asked, get(url) { const u = url.split('?')[0]; asked.push(u); return answers[u] || null; } };
}

/** Starts main/updates.js on a made-up computer and runs one check. */
async function check({ current, platform = 'darwin', release = '21.6.0', signed = true, network, manual = true, userData }) {
  const real = { platform: process.platform, release: os.release, get: require('https').get, spawnSync: require('child_process').spawnSync, version: pkg.version };
  const dir = userData || fs.mkdtempSync(path.join(tmp, 'u-'));
  const config = path.join(dir, 'app-update.yml');
  fs.writeFileSync(config, 'provider: github\nowner: Waffleslop\nrepo: POTACAT\n');
  const sent = [];
  const keep = {};
  const upKey = require.resolve('electron-updater');
  try {
    Object.defineProperty(process, 'platform', { value: platform });
    os.release = () => release;
    pkg.version = current;
    require('child_process').spawnSync = () => ({ stderr: signed ? 'Authority=Developer ID Application: X' : 'adhoc', stdout: '', status: 0 });
    require('https').get = (o, cb) => {
      const req = new EventEmitter();
      setImmediate(() => {
        const body = network.get('https://' + o.hostname + o.path);
        if (network.down) { req.emit('error', Object.assign(new Error('x'), { code: 'ENOTFOUND' })); return; }
        const res = new EventEmitter(); res.statusCode = body ? 200 : 404; cb(res);
        res.emit('data', body || '{}'); res.emit('end');
      });
      return req;
    };
    const { AppUpdater } = require('electron-updater/out/AppUpdater');
    const { HttpError } = require('builder-util-runtime');
    const updater = new (class extends AppUpdater { quitAndInstall() {} })(null, {
      version: current, name: 'potacat', isPackaged: true, appUpdateConfigPath: config, userDataPath: dir, baseCachePath: dir,
      whenReady: () => Promise.resolve(), onQuit() {},
    });
    updater.httpExecutor = { request: async (o) => {
      const url = `${o.protocol || 'https:'}//${o.hostname}${o.path}`;
      const body = network.get(url);
      if (!body) throw new HttpError(404, '404 ' + url);
      return body;
    } };
    keep.up = require.cache[upKey];
    require.cache[upKey] = { id: upKey, filename: upKey, loaded: true, exports: { autoUpdater: updater } };
    const file = require.resolve('../main/updates.js');
    delete require.cache[file];
    const log = [];
    const updates = require(file)({
      app: { getVersion: () => current, getPath: () => dir }, fs, path, ipcMain: { on() {}, handle() {} },
      sendCatLog: (l) => log.push(l), txAtQuit: { before: (fn) => fn() },
    });
    updates.share({ win: { isDestroyed: () => false, webContents: { send: (ch, ...d) => sent.push([ch, ...d]) } }, cloudTunnel: null });
    updates.checkForUpdates({ manual });
    const settled = () => sent.some(([ch, d]) => ['update-up-to-date', 'update-error', 'update-available'].includes(ch) || (ch === 'update-check-status' && d.outcome !== 'checking'));
    for (let i = 0; i < 300 && !settled(); i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    const bar = (sent.find(([ch]) => ch === 'update-available') || [])[1] || null;
    const last = sent.filter(([ch, d]) => ch === 'update-check-status' && d.outcome !== 'checking').map(([, d]) => d);
    return { bar, says: last, short: sent.some(([ch]) => ch === 'update-up-to-date'), error: sent.find(([ch]) => ch === 'update-error'), asked: network.asked, log, dir };
  } finally {
    Object.defineProperty(process, 'platform', { value: real.platform });
    os.release = real.release; pkg.version = real.version;
    require('https').get = real.get; require('child_process').spawnSync = real.spawnSync;
    if (keep.up) require.cache[upKey] = keep.up; else delete require.cache[upKey];
  }
}
const no2 = (r) => assert.ok(!JSON.stringify([r.bar, r.says]).includes('2.0.0'), JSON.stringify([r.bar, r.says]));

(async () => {
  for (const signed of [true, false]) {
    const how = signed ? 'updater' : 'manual check';
    await test(`macOS 12, ${how}: 2.0 is out, nothing newer for this Mac: "last planned version", never 2.0`, async () => {
      const r = await check({ current: '1.14.13', signed, network: net({ main: '2.0.0', on12: '1.14.13' }) });
      no2(r); assert.strictEqual(r.bar, null);
      assert.strictEqual(r.says.length, 1);
      assert.strictEqual(r.says[0].text, 'You have POTACAT v1.14.13, the last planned version for macOS 12. Newer versions need macOS 13 or later.');
      assert.strictEqual(r.says[0].openUrl, null);
    });
    await test(`macOS 12, ${how}: an older 1.x finds the newest 1.x, not 2.0`, async () => {
      const r = await check({ current: '1.14.13', signed, network: net({ main: '2.0.0', on12: '1.14.14' }) });
      no2(r); assert.strictEqual(r.bar.version, '1.14.14');
      assert.strictEqual(r.bar.url, signed ? undefined : line.PAGE_URL);
      assert.ok(r.says[0].text.includes('1.14.14'));
    });
    await test(`macOS 12, ${how}: before 2.0, up to date is just up to date`, async () => {
      const r = await check({ current: '1.14.13', signed, network: net({ main: '1.14.13', on12: '1.14.13' }) });
      assert.strictEqual(r.says[0].outcome, 'up-to-date'); assert.strictEqual(r.bar, null);
    });
    await test(`macOS 12, ${how}: a 1.x release that has not reached macos-12 is still offered, by link`, async () => {
      for (const on12 of ['1.14.12', null]) {
        const r = await check({ current: '1.14.12', signed, network: net({ main: '1.14.13', on12 }) });
        assert.strictEqual(r.bar.version, '1.14.13'); assert.strictEqual(r.bar.url, REL + '/tag/v1.14.13');
      }
    });
    await test(`macOS 12, ${how}: macos-12 cannot be read and 2.0 is out: an error, not "last planned", and no way to 2.0`, async () => {
      const r = await check({ current: '1.14.12', signed, network: net({ main: '2.0.0', on12: null }) });
      no2(r); assert.strictEqual(r.bar, null);
      assert.strictEqual(r.says[0].outcome, 'error'); assert.strictEqual(r.says[0].openUrl, line.PAGE_URL);
      const launch = await check({ current: '1.14.12', signed, manual: false, network: net({ main: '2.0.0', on12: null }) });
      assert.deepStrictEqual([launch.bar, launch.says, launch.short, launch.error], [null, [], false, undefined], 'quiet at launch');
    });
    await test(`macOS 12, ${how}: 2.0 put on macos-12 by mistake is refused`, async () => {
      const r = await check({ current: '1.14.13', signed, network: net({ main: '2.0.0', on12: '2.0.0' }) });
      no2(r); assert.strictEqual(r.bar, null);
    });
    await test(`macOS 13, ${how}: 2.0 is offered, and macos-12 is not asked`, async () => {
      const r = await check({ current: '1.14.13', release: '22.0.0', signed, network: net({ main: '2.0.0', on12: '1.14.14', mainYmlExtra: 'minimumSystemVersion: 22.0.0\n' }) });
      assert.strictEqual(r.bar.version, '2.0.0');
      assert.ok(!r.asked.some((u) => u.includes('macos-12')), r.asked.join());
    });
  }
  await test('macOS 12, updater: an update is taken from the macos-12 release', async () => {
    const r = await check({ current: '1.14.13', network: net({ main: '2.0.0', on12: '1.14.14' }) });
    assert.deepStrictEqual(r.asked, [LINE_YML]);
  });
  await test('at launch the message comes once for a version, then the short one', async () => {
    const network = () => net({ main: '2.0.0', on12: '1.14.13' });
    const a = await check({ current: '1.14.13', manual: false, network: network() });
    assert.strictEqual(a.says[0].outcome, 'last-planned'); assert.strictEqual(a.short, false);
    const b = await check({ current: '1.14.13', manual: false, network: network(), userData: a.dir });
    assert.deepStrictEqual(b.says, []); assert.strictEqual(b.short, true);
  });
  await test('offline on macOS 12: the connection is named, and the link is the macOS 12 page', async () => {
    const network = net({}); network.down = true;
    const r = await check({ current: '1.14.13', signed: false, network });
    assert.ok(/internet connection/.test(r.says[0].text)); assert.strictEqual(r.says[0].openUrl, line.PAGE_URL);
  });
  await test('macOS 12: a failed automatic update names the macOS 12 page; on other computers nothing changes', async () => {
    const bad = (release) => { const n = net({ main: '2.0.0', on12: '1.14.14' }); const get = n.get; n.get = (u) => (/\.yml|\.atom/.test(u) ? 'not a manifest: [' : get(u)); return check({ current: '1.14.13', release, manual: false, network: n }); };
    assert.strictEqual((await bad('21.6.0')).error[2], line.PAGE_URL);
    assert.strictEqual((await bad('22.0.0')).error[2], '');
    const app = fs.readFileSync(path.join(root, 'renderer/app.js'), 'utf8').replace(/\r\n/g, '\n');
    const a = app.indexOf('window.api.onUpdateError('), b = app.indexOf('\n});\n', a) + 5;
    const toast = (...args) => { let said = ''; new Function('window', 'document', 'console', 'showLogToast', app.slice(a, b))({ api: { onUpdateError: (cb) => cb(...args) } }, { getElementById: () => ({}) }, { error() {} }, (t) => { said = t; }); return said; };
    assert.strictEqual(toast('x', line.PAGE_URL), 'Auto-update failed: x \u2014 download manually from github.com/Waffleslop/POTACAT/releases/tag/macos-12');
    assert.strictEqual(toast('x', ''), 'Auto-update failed: x \u2014 download manually from github.com/Waffleslop/POTACAT/releases');
  });
  await test('macos-12 never goes back to an older version', async () => {
    const p = (version, live) => problem({ line: 'macos-12', version, packageVersion: version, electronVersion: '39.8.3', live });
    assert.ok(p('1.14.13', yml('1.14.14')) && p('1.14.13', 'nonsense'));
    assert.strictEqual(p('1.14.14', yml('1.14.14')) + p('1.14.15', yml('1.14.14')), '');
  });
  await test('the newest version is not known: plain "up to date"', async () => {
    assert.strictEqual(line.verdict('1.14.13', null), 'up-to-date');
  });
  await test('which computers: Darwin 21 and older only', async () => {
    assert.deepStrictEqual(['21.6.0', '20.6.0', '22.0.0', '24.1.0', '25.0.0'].map((r) => line.isMacos12Line('darwin', r)), [true, true, false, false, false]);
    assert.ok(!line.isMacos12Line('linux', '5.15.0') && !line.isMacos12Line('win32', '10.0.19045'));
  });

  await test('a release whose number and Electron disagree is refused', async () => {
    const p = (place, version, electronVersion, packageVersion = version) => problem({ line: place, version, packageVersion, electronVersion });
    assert.strictEqual(p('main', '1.14.13', '39.8.3'), '');
    assert.strictEqual(p('macos-12', '1.14.13', '39.8.3'), '');
    assert.strictEqual(p('main', '2.0.0', '45.8.2'), '');
    assert.ok(p('main', '1.14.13', '45.8.2'), 'a new Electron under a 1.x number would reach macOS 12');
    assert.ok(p('macos-12', '1.14.13', '45.8.2'));
    assert.ok(p('macos-12', '2.0.0', '45.8.2'));
    assert.ok(p('main', '1.14.13', '39.8.3', '1.14.12'));
    assert.ok(p('main', '1.14.13', undefined));
  });
  await test('release.yml: macos-12 gets macOS files only, the manifest last, and is never "latest"', async () => {
    const wf = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
    const job = (n) => { const a = wf.indexOf('\n  ' + n + ':\n'); assert.ok(a > 0, n); const m = /\n  [a-z0-9-]+:\n/.exec(wf.slice(a + 5)); return m ? wf.slice(a, a + 5 + m.index) : wf.slice(a); };
    for (const n of ['build-windows', 'build-linux', 'build-linux-arm64']) assert.ok(job(n).includes("if: ${{ !startsWith(github.ref_name, 'macos12-') }}"), n);
    const pub = job('publish-macos-12');
    assert.ok(pub.indexOf('check-release-line.js macos-12') < pub.indexOf('gh release'), 'checked first');
    assert.ok(pub.indexOf('upload macos-12 dist/latest-mac.yml') > pub.indexOf('upload macos-12 dist/POTACAT-*.dmg'), 'manifest last');
    assert.ok(pub.indexOf('live.yml"\n') > 0 && pub.lastIndexOf('live.yml') < pub.indexOf('gh release upload'), 'compared with what is there first');
    const makes = pub.match(/gh release (create|edit) [^\n]*/g);
    assert.ok(makes.length === 2 && makes.every((l) => l.includes('--latest=false')), makes.join());
    assert.ok(job('create-release').includes('check-release-line.js main'));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
