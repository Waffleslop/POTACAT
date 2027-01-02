#!/usr/bin/env node
'use strict';
// Does a built POTACAT start? A main-process file left out of the package fails
// only there: `npm start` and every test still pass. Starts the given program
// (or this checkout, with no argument) on a new, empty profile, waits for the
// main window, has it ask the main process for things over the real messages,
// and quits it. No radio is set up in that profile.
//   npx electron-builder --win dir -c.directories.output=<dir>
//   node scripts/check-packaged-start.js "<dir>/win-unpacked/POTACAT.exe"
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const target = process.argv[2];
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-start-'));
const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`];
// The Remote Launcher's own files are not in the profile but in the user's folder. A start with no Cloud
// login would take the real launcher's way in through Cloud out of them, so this one gets its own folder.
const env = { ...process.env, ...(process.platform === 'win32' ? { APPDATA: profile } : { HOME: profile }) };
const child = target ? spawn(target, args, { env }) : spawn(require('electron'), [ROOT, ...args], { cwd: ROOT, env });
let out = '', gone = null;
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });
child.on('exit', (code) => { gone = code; });
child.on('error', (e) => { out += e.message; gone = -1; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** One command to a page or to the browser. */
function cdp(url, method, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => { ws.close(); reject(new Error(method + ' timed out')); }, 15000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (m) => { const r = JSON.parse(m.data); if (r.id === 1) { clearTimeout(t); ws.close(); resolve(r.result); } };
    ws.onerror = () => { clearTimeout(t); reject(new Error('no debugging connection')); };
  });
}
const json = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();

(async () => {
  const bad = [];
  let page = null;
  try {
    for (let i = 0; i < 90 && !page && gone == null; i++) {
      await wait(500);
      try { page = (await json('/json/list')).find((t) => t.type === 'page' && /renderer\/index\.html/.test(t.url)); } catch { /* not up yet */ }
    }
    if (!page) throw new Error(gone == null ? 'no main window after 45 s' : `it exited (code ${gone})`);
    await wait(4000); // the start-up block registers its handlers after the window opens
    const ask = async (expr) => {
      const r = await cdp(page.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
      return r.result.value;
    };
    for (const [what, expr] of [
      ['settings', 'const s = await window.api.getSettings(); return !!s && typeof s === "object";'],
      ['radio models', 'const m = await window.api.getRigModels(); return !!m && JSON.stringify(m).length > 1000;'],
      ['contests', 'const c = await window.api.getContests(); return !!c && JSON.stringify(c).length > 100;'],
      ['events', 'return Array.isArray(await window.api.getActiveEvents());'],
      ['nets and shortwave directory', 'const d = await window.api.getDirectory(); return !!d && typeof d === "object";'],
      ['past activations', 'return Array.isArray(await window.api.getPastActivations());'],
      ['a check for updates answers', 'return await new Promise((r) => { window.api.onUpdateCheckStatus((s) => { if (s && s.outcome !== "checking") r(true); }); window.api.checkForUpdates(); setTimeout(() => r(false), 12000); });'],
      ['Settings opens', 'await openSettingsDialog("station"); return document.getElementById("settings-dialog").open === true;'],
      // DX Cluster and CW Spots ask for a callsign in a pop-up that holds the window: off, there is none here.
      ['Settings saves and closes', 'for (const c of [setEnableCluster, setEnableCwSpots]) c.checked = false; document.getElementById("set-grid").value = "FN20"; document.getElementById("settings-save").click(); for (let i = 0; i < 40 && document.getElementById("settings-dialog").open; i++) await new Promise((r) => setTimeout(r, 200)); return !document.getElementById("settings-dialog").open && (await window.api.getSettings()).grid === "FN20";'],
      ['the window has drawn', 'return document.readyState === "complete" && document.body.innerText.length > 100;'],
    ]) {
      try { const ok = await ask(expr); console.log(`  ${ok ? 'ok ' : 'BAD'} ${what}`); if (!ok) bad.push(what); }
      catch (e) { console.log(`  BAD ${what}: ${e.message}`); bad.push(what); }
    }
  } catch (e) { bad.push(e.message); }
  for (const l of out.split('\n')) if (/Cannot find module|ReferenceError|TypeError|SyntaxError|Uncaught|UnhandledPromise/.test(l)) bad.push(l.trim());
  if (gone == null) {
    try { await cdp((await json('/json/version')).webSocketDebuggerUrl, 'Browser.close'); } catch { /* it is closing */ }
    for (let i = 0; i < 20 && gone == null; i++) await wait(500);
    if (gone == null) { console.log('  it did not quit by itself in 10 s; stopped'); child.kill(); await wait(1000); }
  }
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* still in use: a temp folder */ }
  if (bad.length) { console.log('FAILED:\n' + bad.map((b) => '- ' + b).join('\n') + '\n--- output\n' + out.slice(-3000)); process.exit(1); }
  console.log(`${target || 'this checkout'} starts`);
  process.exit(0);
})();
