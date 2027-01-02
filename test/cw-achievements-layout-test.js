'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { catalog } = require('../lib/cw-achievements');

async function exercise() {
  const { app, BrowserWindow } = require('electron');
  app.disableHardwareAcceleration();
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 800, height: 480, useContentSize: true });
  const read = file => fs.readFileSync(path.join(__dirname, '..', 'renderer', file), 'utf8');
  const html = read('index.html');
  const dialog = html.slice(html.indexOf('<div id="cw-awards-notice"'), html.indexOf('<script src="cw-achievements.js"'));
  const buttons = html.match(/<button [^>]*id="cw-awards-(?:open|show)"[^>]*>.*?<\/button>/g);
  const page = '<style>' + read('styles.css') + read('cw-achievements.css') + '</style><input id="log">' + buttons.join('') + dialog;
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  const run = source => window.webContents.executeJavaScript(source);
  const contact = { call: 'W1ABC', band: '20m', utc: '2026-12-01T12:00:00Z' };
  const state = { operator: 'K1OP', catalog, count: 1, pins: [], contacts: [contact],
    history: { [catalog[0].id]: { contacts: [contact], note: 'Private', version: 1 } }, notifications: true };
  await run(`window.state = ${JSON.stringify(state)};
    window.api = { cwAchievements: async () => state, onCwAchievements: listener => window.receive = listener };
    window.findControl = selector => document.querySelector(selector);
    findControl('#log').focus();`);
  await run(read('cw-achievements.js'));
  assert.equal(await run("receive({...state, notice:'Earned'}); document.activeElement.id"), 'log');
  await run("findControl('#cw-awards-open').click(); findControl('[data-view=explore]').click()");
  for (const size of [16, 22]) {
    const metrics = await run(`document.documentElement.style.fontSize = '${size}px';
      (() => {
        const panel = findControl('#cw-awards');
        return [panel.open, panel.scrollWidth <= panel.clientWidth, panel.offsetHeight <= innerHeight,
          panel.innerText.includes('1 of 25'), Array.from(panel.querySelectorAll('button'))
            .filter(button => button.getClientRects().length).every(button => button.offsetHeight >= 44)];
      })()`);
    assert.deepEqual(metrics, [true, true, true, true, true]);
  }
  await run("findControl('[data-view=history]').click(); findControl('textarea').focus(); findControl('textarea').value = 'Draft'; receive(state)");
  assert.equal(await run('document.activeElement.value'), 'Draft');
  assert.equal(await run("findControl('#cw-awards-close').click(); findControl('#cw-awards').open"), false);
  console.log('CW layout passed');
  app.exit(0);
}

if (process.versions.electron) {
  exercise().catch(error => { console.error(error); require('electron').app.exit(1); });
} else {
  let binary;
  try { binary = require('electron'); } catch {}
  if (binary && fs.existsSync(binary) && (process.platform !== 'linux' || process.env.DISPLAY)) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(binary, [__filename], { encoding: 'utf8', timeout: 30000, env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /CW layout passed/);
    console.log(result.stdout);
  } else {
    assert.notEqual(process.env.LAYOUT_REQUIRED, '1');
    console.log('SKIP: Electron display not installed');
  }
}
