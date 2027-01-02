'use strict';
// #770: an outside program keyed over Logger CAT on the Yaesu SCU-LAN10.
// Casey's four conditions, one block each (ituri, #771): the VFO button's
// path, a hard transmit timeout, release on disconnect, off by default. Then
// the review fixes: every release also unkeys in main (a hung window cannot
// hold the radio), "transmitting" only once the key-down took, the setting
// shown only for a Yaesu LAN rig, the log names Logger CAT.
const assert = require('assert');
const net = require('net');
const path = require('path');
const { readSrc } = require('./_src');
const { LoggerCatLanPtt, PENDING_MS } = require('../lib/logger-cat-lan-ptt');
const T = require('../lib/ts2000-cat-server');
const RigFamily = require('../lib/rig-family');
let n = 0;
const ok = (name) => { n++; console.log('  ok  ' + name); };

// A fake world: the window's presses, main's own releases, the log, timers
// the test fires by hand. `window: 'hung'` takes presses and never acts.
function rig({ enabled = true, window = true, maxMs = 180000 } = {}) {
  const w = { presses: [], radioReleases: 0, logs: [], timers: [], enabled, window };
  w.ptt = new LoggerCatLanPtt({
    enabled: () => w.enabled,
    press: (on) => { if (!w.window) return false; w.presses.push(on); return true; },
    releaseRadio: () => { w.radioReleases++; },
    log: (l) => w.logs.push(l),
    maxMs: () => maxMs,
    setTimer: (fn, ms) => { const t = { fn, ms, live: true }; w.timers.push(t); return t; },
    clearTimer: (t) => { t.live = false; },
  });
  w.fireMs = (ms) => { const t = w.timers.find((x) => x.live && x.ms === ms); assert.ok(t, `a ${ms} ms timer is running`); t.live = false; t.fn(); };
  w.live = () => w.timers.filter((t) => t.live).length;
  // A key-down that the main process then keys.
  w.keyOn = (c) => { w.ptt.key(true, c); return w.ptt.took(); };
  return w;
}

(async () => {
  const main = readSrc(path.join(__dirname, '..', 'main.js'));
  const vfo = readSrc(path.join(__dirname, '..', 'renderer', 'vfo-popout.html'));
  const preload = readSrc(path.join(__dirname, '..', 'preload-vfo-popout.js'));
  const lib = readSrc(path.join(__dirname, '..', 'lib', 'logger-cat-lan-ptt.js'));

  // ---- 1. Same PTT path and checks as the VFO button ----------------------
  {
    const w = rig();
    assert.strictEqual(w.keyOn('A'), true);
    w.ptt.key(false, 'A');
    assert.deepStrictEqual(w.presses, [true, false], 'key-down and release are the window\'s presses');
    const w2 = rig({ window: false });
    assert.strictEqual(w2.ptt.key(true, 'A'), false, 'no VFO window: refused');
    assert.ok(/open the VFO window/.test(w2.logs[0]));
    assert.strictEqual(w2.ptt.active, false);
  }
  // The window's handler is the button's own pttStart/pttStop: the same mic,
  // the same nakedPtt → yaesuLanVoicePtt → handleRemotePtt refusals (SWR guard,
  // licence class and Guest Pass, LAN owner such as JTCAT, Tune or SSTV).
  assert.ok(/window\.api\.onExternalPtt\(\(d\) => \{\s*if \(!d \|\| !d\.on\) \{ pttStop\(\); return; \}[\s\S]{0,500}?pttStart\(\);\s*\}\);/.test(vfo), 'the window presses its own PTT');
  assert.ok(/pttBtn\.addEventListener\('mousedown', \(e\) => \{ e\.preventDefault\(\); pttStart\(\); \}\);/.test(vfo), 'the button uses the same pttStart');
  assert.ok(/onExternalPtt: \(cb\) => ipcRenderer\.on\('external-ptt', \(_e, d\) => cb\(d\)\),/.test(preload));
  const lanBlock = main.slice(main.indexOf('const _loggerCatLan = new LoggerCatLanPtt('), main.indexOf('function loggerCatState('));
  assert.ok(/webContents\.send\('external-ptt', \{ on, who: 'Logger CAT' \}\)/.test(lanBlock), 'presses go to the VFO window');
  assert.ok(!/handleRemotePtt\(true|startVoiceTx|yaesuLanVoicePtt\(true/.test(lanBlock), 'no key-down of its own');
  assert.ok(/if \(yaesuLanVoiceRoute\(\)\) \{ _loggerCatLan\.key\(a\.ptt, client\); return; \}/.test(main), 'Logger CAT on the LAN goes through the module');
  ok('1. a key-down is the VFO window\'s own PTT press, refused without the window');

  // ---- 2. A hard transmit timeout -----------------------------------------
  {
    const w = rig({ maxMs: 180000 });
    w.keyOn('A');
    w.fireMs(180000);
    assert.deepStrictEqual(w.presses, [true, false], 'released at the limit');
    assert.strictEqual(w.radioReleases, 1, 'and in main');
    assert.strictEqual(w.ptt.keyed, false);
    assert.ok(/on air longer than 180 s \(PTT Safety Timeout\) — PTT released/.test(w.logs.join('\n')), 'and says why');
    assert.strictEqual(w.ptt.key(true, 'A'), false, 'the stuck program cannot key straight back');
    assert.ok(/hit the transmit time limit/.test(w.logs[w.logs.length - 1]));
    assert.strictEqual(w.ptt.active, false);
    w.ptt.key(false, 'A');
    assert.strictEqual(w.keyOn('A'), true, 'after its PTT off it may key again');
    assert.strictEqual(w.timers.filter((t) => t.live && t.ms === 180000).length, 1, 'with a fresh limit');
    w.ptt.key(true, 'A');
    assert.strictEqual(w.timers.filter((t) => t.live && t.ms === 180000).length, 1, 'a repeated key-down does not restart the limit');
    w.ptt.key(false, 'A');
    assert.strictEqual(w.live(), 0, 'a release stops the timers');
  }
  assert.ok(/maxMs: \(\) => \(Number\(settings\.remotePttTimeout\) \|\| 180\) \* 1000/.test(main), 'the limit is the PTT Safety Timeout, 180 s by default');
  ok('2. released after the PTT Safety Timeout, logged, no re-key until PTT off');

  // ---- 3. Release on disconnect -------------------------------------------
  {
    const w = rig();
    w.keyOn('A');
    w.ptt.disconnect('B');
    assert.strictEqual(w.ptt.keyed, true, 'another program closing does not release');
    w.ptt.key(false, 'B');
    assert.strictEqual(w.ptt.keyed, true, 'nor does its PTT off');
    assert.strictEqual(w.ptt.key(true, 'B'), false, 'one program keys at a time');
    w.ptt.disconnect('A');
    assert.deepStrictEqual(w.presses, [true, false]);
    assert.strictEqual(w.radioReleases, 1, 'released in main too');
    assert.ok(/disconnected while transmitting — PTT released/.test(w.logs.join('\n')));
    assert.strictEqual(w.live(), 0);
    w.keyOn('A'); w.ptt.stop('the VFO window closed');
    assert.deepStrictEqual(w.presses, [true, false, true, false], 'the window closing releases too');
    assert.strictEqual(w.radioReleases, 2);
  }
  // Over a real socket: the connection that sent TX; closes → released at once.
  {
    const w = rig();
    const srv = T.createTs2000Server({
      getState: () => ({ freqHz: 14074000, mode: 'DIGU', ptt: w.ptt.keyed, smeter: 0, powerW: 10, wpm: 20 }),
      onAction: (a, sock) => { if (typeof a.ptt === 'boolean') { w.ptt.key(a.ptt, sock); if (a.ptt) w.ptt.took(); } },
      onClient: (sock) => sock.on('close', () => w.ptt.disconnect(sock)),
    }, { host: '127.0.0.1', port: 0 });
    await new Promise((r) => srv.on('listening', r));
    const port = srv.address().port;
    const open = () => new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => r(s)); });
    const a = await open(), b = await open();
    a.write('TX;');
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(w.ptt.keyed, true);
    b.destroy();
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(w.ptt.keyed, true, 'the other connection dropping leaves it');
    a.destroy();
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(w.ptt.keyed, false, 'the keying connection dropping releases');
    assert.deepStrictEqual(w.presses, [true, false]);
    assert.strictEqual(w.radioReleases, 1);
    srv.close();
  }
  assert.ok(/hooks\.onAction\(r\.action, sock\)/.test(readSrc(path.join(__dirname, '..', 'lib', 'ts2000-cat-server.js'))), 'the server says which connection');
  assert.ok(/sock\.on\('close', \(\) => \{[\s\S]{0,200}_loggerCatLan\.disconnect\(sock\);/.test(main), 'main releases on that connection\'s close');
  assert.ok(/function stopLoggerCat\(\) \{\s*_loggerCatLan\.stop\('Logger CAT stopped'\);/.test(main), 'stopping Logger CAT releases');
  assert.ok(/onClosed: \(\) => _loggerCatLan\.stop\('the VFO window closed'\),/.test(main) && /vfoPopoutWin = null;\s*windows\.set\('vfo', vfoPopoutWin\);\s*onClosed\(\);/.test(main), 'the window closing releases');
  ok('3. the keying program\'s connection dropping releases at once; others do not');

  // ---- 4. Off by default --------------------------------------------------
  {
    const w = rig({ enabled: false });
    assert.strictEqual(w.ptt.key(true, 'A'), false);
    assert.deepStrictEqual(w.presses, [], 'nothing pressed');
    assert.ok(/is off\. Turn it on in Settings > Tuning/.test(w.logs[0]), 'names the tab Logger CAT is on');
  }
  assert.ok(/enabled: \(\) => settings\.loggerCatLanTx === true,/.test(main), 'only an explicit true turns it on (missing = off)');
  assert.ok(/has\('loggerCatLanTx'\) && newSettings\.loggerCatLanTx !== true\) _loggerCatLan\.stop\(/.test(main), 'turning it off releases');
  const html = readSrc(path.join(__dirname, '..', 'renderer', 'index.html'));
  assert.ok(/<input type="checkbox" id="set-logger-cat-lan-tx">/.test(html), 'a setting, unchecked in the page');
  const app = readSrc(path.join(__dirname, '..', 'renderer', 'app.js'));
  assert.ok(/lt\.checked = s\.loggerCatLanTx === true;/.test(app), 'shown unchecked unless saved on');
  assert.ok(/loggerCatLanTx: document\.getElementById\('set-logger-cat-lan-tx'\)\.checked/.test(app), 'saved from the checkbox');
  ok('4. off by default: refused until the operator turns it on');

  // ---- 5. Every release also unkeys in main (a hung window) ---------------
  {
    // The window takes the IPC and does nothing (hung): main still unkeys,
    // on every release path.
    for (const end of [
      (w) => w.ptt.key(false, 'A'),
      (w) => w.fireMs(180000),
      (w) => w.ptt.disconnect('A'),
      (w) => w.ptt.stop('Logger CAT stopped'),
      (w) => w.ptt.stop('keying by an outside program turned off'),
      (w) => w.ptt.stop('the VFO window closed'),
    ]) {
      const w = rig();
      w.keyOn('A');
      end(w);
      assert.strictEqual(w.radioReleases, 1, 'main unkeys itself: ' + end.toString());
      assert.strictEqual(w.ptt.active, false);
    }
    // The window went away: no press, main still unkeys.
    const w = rig();
    w.keyOn('A');
    w.window = false;
    w.ptt.stop('the VFO window closed');
    assert.strictEqual(w.radioReleases, 1);
    // A release hook that throws does not stop the other.
    const w2 = rig();
    w2.ptt.h.press = (on) => { if (!on) throw new Error('window gone'); return true; };
    w2.keyOn('A');
    w2.ptt.key(false, 'A');
    assert.strictEqual(w2.radioReleases, 1, 'a throwing window press still unkeys in main');
  }
  // main's releaseRadio is yaesuLanVoicePtt(false): it stops only the voice
  // stream, and leaves JTCAT / Tune / SSTV alone when one of them holds the LAN.
  assert.ok(/releaseRadio: \(\) => yaesuLanVoicePtt\(false, 'Logger CAT', 'vfo'\),/.test(lanBlock), 'main releases with yaesuLanVoicePtt(false)');
  const voicePtt = main.slice(main.indexOf('function yaesuLanVoicePtt('), main.indexOf('function yaesuLanVoiceStop('));
  assert.ok(/if \(_yaesuLanTx\.owner !== 'voice'\) \{[\s\S]{0,300}if \(!_yaesuLanTx\.owner\) handleRemotePtt\(false\);[\s\S]{0,200}release ignored/.test(voicePtt), 'that release never drops another LAN holder');
  // The library clears its state before calling out, so a release that
  // comes back through yaesuLanVoiceStop → lost() finds nobody.
  assert.ok(/_release\(why\) \{\s*this\._forget\(\);/.test(lib));
  {
    const w = rig();
    w.ptt.h.releaseRadio = () => { w.radioReleases++; w.ptt.lost('voice stopped'); };
    w.keyOn('A');
    w.ptt.key(false, 'A');
    assert.strictEqual(w.radioReleases, 1);
    assert.deepStrictEqual(w.presses, [true, false], 'no second press from the re-entry');
  }
  ok('5. time limit, disconnect, stop, setting off and window close all unkey in main, even with the window hung');

  // ---- 6. "Transmitting" only once the key-down took ----------------------
  {
    const w = rig();
    assert.strictEqual(w.ptt.key(true, 'A'), false, 'pressed, not yet on the air');
    assert.strictEqual(w.ptt.keyed, false);
    assert.strictEqual(w.ptt.pending, true);
    assert.strictEqual(w.ptt.took(), true);
    assert.strictEqual(w.ptt.keyed, true);
    assert.strictEqual(w.ptt.key(true, 'A'), true, 'a repeated key-down reports on the air');
    assert.strictEqual(w.timers.filter((t) => t.live && t.ms === PENDING_MS).length, 0, 'the pending timer stops once it took');
  }
  {
    // Refused in main (SWR guard, licence, LAN busy): forgotten, the window's
    // mic closed, the program may key again later.
    const w = rig();
    w.ptt.key(true, 'A');
    w.ptt.refused('JTCAT (FT8/FT4) is transmitting over the Yaesu LAN');
    assert.strictEqual(w.ptt.active, false);
    assert.strictEqual(w.ptt.keyed, false);
    assert.deepStrictEqual(w.presses, [true, false], 'the window\'s press is let go');
    assert.strictEqual(w.radioReleases, 0, 'nothing of ours to unkey');
    assert.strictEqual(w.live(), 0);
    assert.ok(/Logger CAT TX refused — JTCAT/.test(w.logs.join('\n')));
    assert.strictEqual(w.ptt.key(true, 'A'), false);
    assert.strictEqual(w.ptt.pending, true, 'and it may try again');
  }
  {
    // Refused by the window before pressing (the operator holds its PTT, or
    // the SWR guard): nothing is let go, the operator's press stays.
    const w = rig();
    w.ptt.key(true, 'A');
    w.ptt.refused('the VFO window\'s PTT is already held', { tidy: false });
    assert.deepStrictEqual(w.presses, [true], 'no pttStop under the operator');
    assert.strictEqual(w.radioReleases, 0);
    assert.strictEqual(w.ptt.active, false);
    // ...and the program's later PTT off touches nothing.
    w.ptt.key(false, 'A');
    assert.deepStrictEqual(w.presses, [true]);
    assert.strictEqual(w.radioReleases, 0);
  }
  {
    // A key-down that neither takes nor is refused (the window hung) is let go.
    const w = rig();
    w.ptt.key(true, 'A');
    w.fireMs(PENDING_MS);
    assert.strictEqual(w.ptt.active, false);
    assert.strictEqual(w.radioReleases, 1, 'and unkeyed in main in case it keys late');
    assert.ok(/did not key within 5 s/.test(w.logs.join('\n')));
    assert.strictEqual(w.ptt.took(), false, 'a late took() does not bring it back');
  }
  {
    // On the air, then the voice stream ends under it (the 1 s no-mic rule,
    // the stuck-TX limit): forgotten, the window tidied, the program told RX.
    const w = rig();
    w.keyOn('A');
    w.ptt.lost('no mic audio');
    assert.strictEqual(w.ptt.keyed, false);
    assert.strictEqual(w.ptt.active, false);
    assert.deepStrictEqual(w.presses, [true, false]);
    assert.strictEqual(w.radioReleases, 0, 'whoever ended the stream unkeyed');
    assert.ok(/transmission ended \(no mic audio\)/.test(w.logs.join('\n')));
    assert.strictEqual(w.live(), 0);
    // A refusal or lost() with nobody holding does nothing.
    w.ptt.refused('x'); w.ptt.lost('y');
    assert.deepStrictEqual(w.presses, [true, false]);
  }
  // Wiring: the logger is told TX only while its key-down took AND the voice
  // stream is on the air; naked-ptt decides took/refused; the window refuses
  // before pressing; the voice stream ending tells the module.
  assert.ok(/const lanTx = _loggerCatLan\.keyed && yaesuLanVoiceOnAir\(\);/.test(main), 'reported only when on the air');
  assert.ok(/ptt: _loggerCatPtt \|\| lanTx,/.test(main));
  assert.ok(/function yaesuLanVoiceOnAir\(\) \{\s*const t = yaesuLanTransport\(\);\s*return _yaesuLanTx\.owner === 'voice' && !!\(t && t\.voiceTxActive\);/.test(main));
  const naked = main.slice(main.indexOf("ipcMain.on('naked-ptt'"), main.indexOf("ipcMain.on('external-ptt-refused'"));
  assert.ok(/const viaLoggerCat = !!state && _loggerCatLan\.pending;/.test(naked));
  assert.ok(/if \(viaLoggerCat\) \{\s*if \(!yaesuLanVoiceRoute\(\)\) \{\s*_loggerCatLan\.refused\([^\n]*\);\s*return;\s*\}\s*yaesuLanVoicePtt\(true, 'Logger CAT \(VFO window PTT\)', 'vfo'\);/.test(naked), 'only the LAN route for the program, never another');
  assert.ok(naked.indexOf('if (viaLoggerCat) {') < naked.indexOf("if (yaesuLanVoicePtt(!!state, 'VFO window PTT', 'vfo')) return;"), 'ahead of the button\'s own line, which stays as it was');
  assert.ok(/if \(yaesuLanVoiceOnAir\(\)\) _loggerCatLan\.took\(\);\s*else _loggerCatLan\.refused\(/.test(naked), 'took or refused after the key-down');
  assert.ok(/ipcMain\.on\('external-ptt-refused', \(_e, why\) => \{\s*_loggerCatLan\.refused\([^\n]*\{ tidy: false \}\);/.test(main), 'a window refusal releases nothing');
  assert.ok(/externalPttRefused: \(why\) => ipcRenderer\.send\('external-ptt-refused', why\),/.test(preload));
  assert.ok(/if \(pttDown \|\| _swrBlocked\) \{[\s\S]{0,300}window\.api\.externalPttRefused\(/.test(vfo), 'the window refuses when its PTT is held or the SWR guard is set');
  const stopFn = main.slice(main.indexOf('function yaesuLanVoiceStop('), main.indexOf('function yaesuLanVoiceStop(') + 600);
  assert.ok(/_yaesuLanTx\.release\('voice'\);\s*\/\/[^\n]*\n\s*_loggerCatLan\.lost\(why\);/.test(stopFn), 'the voice stream ending tells the module');
  ok('6. the program is told it is transmitting only once its key-down took; refusals and lost streams clear it');

  // ---- 7. The setting shows only for a Yaesu LAN rig; the log says Logger CAT
  {
    assert.ok(/<div id="logger-cat-lan-tx-row" class="hidden"[^>]*>\s*<label class="checkbox-label"><input type="checkbox" id="set-logger-cat-lan-tx">/.test(html), 'the row starts hidden');
    assert.ok(/ltRow\.classList\.toggle\('hidden', window\.RigFamily\.rigFamily\(\(s\.rigs \|\| \[\]\)\.find\(r => r\.id === s\.activeRigId\) \|\| s\.catTarget\) !== 'yaesu-lan'\);/.test(app), 'gated by lib/rig-family.js');
    // What that gate decides.
    const fam = (s) => RigFamily.rigFamily((s.rigs || []).find((r) => r.id === s.activeRigId) || s.catTarget);
    assert.strictEqual(fam({ rigs: [{ id: 'r', catTarget: { type: 'yaesu-lan' } }], activeRigId: 'r' }), 'yaesu-lan');
    assert.notStrictEqual(fam({ rigs: [{ id: 'r', catTarget: { type: 'serial' } }], activeRigId: 'r' }), 'yaesu-lan');
    assert.notStrictEqual(fam({ rigs: [{ id: 'r', catTarget: { type: 'tcp', host: '127.0.0.1', port: 5002 } }], activeRigId: 'r' }), 'yaesu-lan');
    assert.strictEqual(fam({ catTarget: { type: 'yaesu-lan' } }), 'yaesu-lan', 'no rig profile: the CAT target decides');
    assert.notStrictEqual(fam({}), 'yaesu-lan');
    // The SCU-LAN10 words are inside the gated row, not in the help every logger user reads.
    const cfg = html.slice(html.indexOf('<div id="logger-cat-config"'), html.indexOf('<div id="logger-cat-lan-tx-row"'));
    assert.ok(!/SCU-LAN10/.test(cfg), 'no SCU-LAN10 copy outside the gated row');
  }
  assert.ok(/'Logger CAT \(VFO window PTT\)'/.test(naked), 'the LAN log names Logger CAT for its key-down');
  assert.ok(!/logger CAT/.test(lib.replace(/^\s*(\*|\/\/).*$/gm, '')), 'the module says "Logger CAT", as the settings do');
  ok('7. the setting shows only for a Yaesu LAN rig (rig-family), and the log says Logger CAT');

  console.log(`Logger CAT LAN PTT: ${n} passed, 0 failed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
