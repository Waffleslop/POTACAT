// VARA HF / VARA FM — the operator's own copy, on Windows, through a virtual
// audio cable POTACAT bridges to the radio (docs/vara-integration-plan.md,
// docs/modem-audio-bridge-plan.md phase 4). Pure rules in lib/vara-process.js
// and lib/winlink-modes.js; the probe against a fake VARA; Pat's varafm shape;
// and source guards on main.js / the bridge window: VARA is never bundled,
// never killed (one exception, #697: the VARA POTACAT itself opened for an
// ECHOCAT session), never given PTT, and its TX audio reaches the radio only
// while it has PTT through Pat and the shim.
// Run: node test/winlink-vara-test.js
'use strict';
const { readSrc } = require('./_src');

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const V = require('../lib/vara-process');
const M = require('../lib/winlink-modes');
const W = require('../lib/winlink-pat');

const ROOT = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(ROOT, f)).replace(/\r\n/g, '\n');
const main = read('main.js');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message || e)); }
}
function fnBody(src, name) {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `${name} exists`);
  let depth = 0, j = src.indexOf(') {', i) + 2;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
  }
  throw new Error(`${name}: unbalanced`);
}

(async () => {
  console.log('vara-process');
  await test('paths: the operator\'s own first, then where VARA installs itself; ports: 8300 HF / 8310 FM by default', () => {
    const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\k3sbp\\AppData\\Local' };
    const hf = V.varaPathCandidates({ settings: { winlinkVaraHfPath: 'D:\\Ham\\VARA\\VARA.exe' }, kind: 'hf', env });
    assert.strictEqual(hf[0], 'D:\\Ham\\VARA\\VARA.exe');
    assert.strictEqual(hf[1], 'C:\\VARA\\VARA.exe');
    assert.ok(hf.includes('C:\\Program Files (x86)\\VARA\\VARA.exe'));
    const fm = V.varaPathCandidates({ settings: {}, kind: 'fm', env });
    assert.strictEqual(fm[0], 'C:\\VARA FM\\VARAFM.exe');
    assert.ok(!fm.some((p) => /VARA\\VARA\.exe$/.test(p)), 'FM never points at the HF program');
    assert.strictEqual(V.varaPortFor({}, 'hf'), 8300);
    assert.strictEqual(V.varaPortFor({}, 'fm'), 8310);
    assert.strictEqual(V.varaPortFor({ winlinkVaraFmPort: '8400' }, 'fm'), 8400);
    assert.strictEqual(V.varaPortFor({ winlinkVaraPort: 'x' }, 'hf'), 8300);
    assert.strictEqual(V.kindOfMode('varafm'), 'fm');
    assert.strictEqual(V.kindOfMode('vara'), 'hf');
    assert.strictEqual(V.kindOfMode('ardop'), null);
    assert.strictEqual(V.varaModeId('fm'), 'varafm');
  });
  await test('launch options: detached, its own window, nothing piped — and never a kill anywhere in main', () => {
    const o = V.varaSpawnOptions();
    assert.strictEqual(o.detached, true);
    assert.strictEqual(o.stdio, 'ignore');
    assert.strictEqual(o.windowsHide, false);
    assert.strictEqual(V.parseVaraVersion('VERSION VARA HF v4.8.7'), 'VARA HF v4.8.7');
    assert.strictEqual(V.parseVaraVersion('PTT ON'), null);
    assert.ok(!/\bvaraProc\b|\bkillVara\b|VARA\.exe.*kill/i.test(main), 'POTACAT never holds a VARA process to kill by name');
    // The one exception (#697): the only kill of a VARA is the closer, and the closer is reached only through the rule.
    const closeCheck = fnBody(main, 'winlinkVaraCloseCheck');
    assert.ok(closeCheck.indexOf('VaraProcess.shouldCloseVara(') >= 0 && closeCheck.indexOf('VaraProcess.shouldCloseVara(') < closeCheck.indexOf('VaraProcess.closeVaraWeOpened('), 'the rule is asked before anything is closed');
    assert.ok(/kill: \(\) => child\.kill\(\)/.test(closeCheck) && !/\/IM\b|'\/F'/.test(closeCheck), 'the spawned child itself, never by image name');
    assert.strictEqual((main.match(/VaraProcess\.closeVaraWeOpened\(/g) || []).length, 1, 'one place closes VARA');
    const ready = fnBody(main, 'winlinkVaraReady');
    assert.ok(/VaraProcess\.varaSpawnOptions\(\)/.test(ready) && /child\.unref\(\)/.test(ready), 'started detached and let go');
    assert.ok(!/\.kill\(/.test(ready));
  });
  await test('probe: VERSION from a fake VARA; a connection refused is "not running"; a silent open port still counts', async () => {
    const fake = net.createServer((sock) => {
      sock.on('data', (d) => { if (/VERSION/i.test(d.toString())) sock.write('VERSION VARA HF v4.8.7\r'); });
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const port = fake.address().port;
    const p = await V.probeVaraPort(port);
    assert.deepStrictEqual(p, { ok: true, version: 'VARA HF v4.8.7' });
    fake.close();
    await new Promise((r) => setTimeout(r, 30));
    const gone = await V.probeVaraPort(port, { timeoutMs: 1000 });
    assert.strictEqual(gone.ok, false);
    assert.strictEqual(gone.error, 'refused');
    const quiet = net.createServer(() => {});
    await new Promise((r) => quiet.listen(0, '127.0.0.1', r));
    const q = await V.probeVaraPort(quiet.address().port, { timeoutMs: 200 });
    assert.strictEqual(q.ok, true);
    assert.strictEqual(q.silent, true);
    quiet.close();
    assert.ok(/VARA HF on, found at C:\\VARA\\VARA\.exe, running \(VARA HF v4\.8\.7\)/.test(V.describeVara('hf', { enabled: true, found: true, path: 'C:\\VARA\\VARA.exe', probe: p })));
    assert.strictEqual(V.describeVara('fm', { enabled: false }), 'VARA FM off');
  });

  await test('accept wait: a port that refuses for a while and then listens is handed on after a settle; one that never listens fails (K8MRD)', async () => {
    const tmp = net.createServer();
    await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
    const port = tmp.address().port;
    await new Promise((r) => tmp.close(r));
    const late = net.createServer((sock) => sock.on('error', () => {}));
    setTimeout(() => late.listen(port, '127.0.0.1'), 400);
    const t0 = Date.now();
    const a = await V.waitForPortAccept(port, { intervalMs: 50, timeoutMs: 3000 });
    const took = Date.now() - t0;
    late.close();
    assert.strictEqual(a.ok, true);
    assert.ok(a.tries > 1, 'refused at first');
    assert.ok(a.waitedMs >= 350, 'waited for it: ' + a.waitedMs);
    assert.ok(a.settleMs >= a.waitedMs && took >= a.waitedMs + a.settleMs - 20, 'settled as long again after its own check');
    const quick = net.createServer((sock) => sock.on('error', () => {}));
    await new Promise((r) => quick.listen(0, '127.0.0.1', r));
    const q = await V.waitForPortAccept(quick.address().port, { intervalMs: 50, settleMinMs: 50 });
    assert.ok(q.ok && q.tries === 1 && q.settleMs === 50, 'listening already: one try, the minimum settle');
    // #1040: left alone for a second after our own connection closes, however quickly VARA took it.
    assert.strictEqual(V.VARA_DEFAULTS.settleMinMs, 1000);
    const tq = Date.now();
    const q2 = await V.waitForPortAccept(quick.address().port, { intervalMs: 50 });
    quick.close();
    assert.ok(q2.ok && q2.tries === 1 && q2.settleMs === 1000 && Date.now() - tq >= 980, 'the default settle is one second: ' + q2.settleMs);
    const t1 = Date.now();
    const never = await V.waitForPortAccept(port, { intervalMs: 50, timeoutMs: 300 });
    assert.strictEqual(never.ok, false);
    assert.strictEqual(never.error, 'refused');
    assert.ok(Date.now() - t1 < 1500, 'gives up near timeoutMs');
    assert.ok(V.patLineSaysVaraRefused("2026/11/16 21:34:47 vara initialization failed: couldn't connect to VARA command port: dial tcp 127.0.0.1:8300: connect: connection refused"));
    assert.ok(!V.patLineSaysVaraRefused('connected to N5TW'));
  });
  await test('main: the accept wait runs after the probe and before Pat is recorded as holding VARA; Pat\'s refusal clears that record', () => {
    const ready = fnBody(main, 'winlinkVaraReady');
    const wait = ready.indexOf('await VaraProcess.waitForPortAccept(port, { host })');
    const hold = ready.indexOf('_patHoldsVara[kind] = patProc');
    assert.ok(wait > 0 && hold > wait, 'waited for before the hold is recorded');
    assert.ok(/did not accept a new connection; is another program using it\?/.test(ready));
    assert.ok(/VaraProcess\.patLineSaysVaraRefused\(line\) && _patVaraKind && _patHoldsVara\[_patVaraKind\] === proc\) _patHoldsVara\[_patVaraKind\] = null/.test(main));
  });

  console.log('winlink-modes');
  await test('VARA is listed only when the operator turned it on; Windows only; the cable lifts the Flex Direct / Icom Network reason', () => {
    const base = { rigFamily: 'serial', audioSource: 'dax', platform: 'win32', mercuryEnabled: true, mercuryPort: 8300, ardopFound: true, direwolfFound: true, ardopSocketAudio: true };
    assert.deepStrictEqual(M.winlinkModesFor(base).map((m) => m.id), ['telnet', 'ardop', 'packet'], 'off = not listed');
    const on = M.winlinkModesFor({ ...base, varaHf: { enabled: true, port: 8301, cable: false }, varaFm: { enabled: true, port: 8310, cable: false } });
    assert.deepStrictEqual(on.map((m) => [m.id, m.available]), [['telnet', true], ['ardop', true], ['packet', true], ['vara', true], ['varafm', true]]);
    assert.strictEqual(M.LABELS.varafm, 'VARA FM (VHF/UHF radio, your own VARA FM)');
    const mac = M.winlinkModesFor({ ...base, platform: 'darwin', varaHf: { enabled: true, port: 8301 } });
    // #287: VARA on Linux and macOS too (under Wine, or on another computer); test/winlink-vara-anywhere-test.js.
    assert.ok(mac[3].id === 'vara' && mac[3].available && !/Windows program/.test(mac[3].reason));
    const flex = M.winlinkModesFor({ ...base, rigFamily: 'flex', audioSource: 'smartsdr', varaHf: { enabled: true, port: 8301, cable: false }, varaFm: { enabled: true, port: 8310, cable: false } });
    assert.ok(!flex[3].available && /virtual audio cable/.test(flex[3].reason) && /Flex Direct/.test(flex[3].reason));
    assert.ok(!flex[4].available && /virtual audio cable/.test(flex[4].reason));
    const flexCable = M.winlinkModesFor({ ...base, rigFamily: 'flex', audioSource: 'smartsdr', varaHf: { enabled: true, port: 8301, cable: true }, varaFm: { enabled: true, port: 8310, cable: true } });
    assert.ok(flexCable[3].available && flexCable[4].available, 'with the cable, VARA works on Flex Direct');
    const icomCable = M.winlinkModesFor({ ...base, rigFamily: 'icom-network', audioSource: 'icom-network', varaHf: { enabled: true, port: 8301, cable: true } });
    assert.ok(icomCable[3].available);
    assert.ok(!M.winlinkModesFor({ ...base, remote: true, varaHf: { enabled: true, port: 8301, cable: true } })[3].available, 'never from a laptop driving a shack');
    const noCatVara = M.winlinkModesFor({ ...base, rigFamily: 'none', varaHf: { enabled: true, port: 8301, cable: true } })[3];
    assert.ok(noCatVara.available && /No CAT control/.test(noCatVara.note), 'a no-CAT radio runs VARA too; the operator sets the dial (NA4DQ)');
  });
  await test('port clashes are named: VARA HF vs Mercury, VARA FM vs VARA HF', () => {
    const base = { rigFamily: 'serial', audioSource: 'dax', platform: 'win32', mercuryEnabled: true, mercuryPort: 8300, ardopSocketAudio: true };
    const clash = M.winlinkModesFor({ ...base, varaHf: { enabled: true, port: 8300 } });
    assert.ok(!clash[3].available && /same port \(8300\)/.test(clash[3].reason));
    const fmClash = M.winlinkModesFor({ ...base, varaHf: { enabled: true, port: 8301 }, varaFm: { enabled: true, port: 8301 } });
    assert.ok(fmClash[3].available, 'HF is fine');
    assert.ok(!fmClash[4].available && /VARA FM and VARA HF are set to the same port \(8301\)/.test(fmClash[4].reason));
    const fmAlone = M.winlinkModesFor({ ...base, varaHf: { enabled: false, port: 8301 }, varaFm: { enabled: true, port: 8301 } });
    assert.ok(fmAlone[3].id === 'varafm' && fmAlone[3].available, 'no clash with a VARA HF that is off');
    assert.ok(M.isRadioMode('varafm') && M.isFmMode('varafm') && M.isFmMode('packet') && !M.isFmMode('vara'));
  });

  console.log('winlink-pat');
  await test('Pat gets a varafm section on its own port, keyed through the shim; the FM URL carries no bw', () => {
    const c = W.buildPatConfig({ mycall: 'K3SBP', httpPort: 8591, shimPort: 4541, transport: { varaFmAddr: '127.0.0.1:8310' } });
    assert.deepStrictEqual(c.varafm, { addr: '127.0.0.1:8310', rig: 'potacat', ptt_ctrl: true });
    assert.strictEqual(W.buildPatConfig({ mycall: 'K3SBP', httpPort: 8591, shimPort: 4541 }).varafm.addr, '127.0.0.1:8310', 'default port');
    assert.ok(!W.buildPatConfig({ mycall: 'K3SBP', httpPort: 8591 }).varafm, 'phase-1 shape has no modems');
    assert.strictEqual(W.connectUrl({ mode: 'varafm', gateway: 'N3MEL-11', dialKhz: 145050, bw: 2300 }), 'varafm:///N3MEL-11?freq=145050');
    assert.ok(W.WINLINK_MODES.includes('varafm'));
  });

  console.log('main.js wiring');
  await test('a VARA session probes/starts VARA and readies its audio before Pat connects; VARA FM QSYs to FM', () => {
    const s = fnBody(main, 'winlinkStartSession');
    assert.ok(/if \(mode === 'vara' \|\| mode === 'varafm'\) \{\s*await winlinkVaraReady\(mode\);\s*if \(!live\(\)\) throw cancelled\(\);\s*await winlinkVaraAudioReady\(mode\);/.test(s));
    assert.ok(s.indexOf('await winlinkVaraReady(mode)') < s.indexOf('await patClient.connect(url)'), 'before the connect');
    assert.ok(/WinlinkModes\.isFmMode\(mode\) \? \(pm && pm\.byHand \? undefined : 'FM'\) : winlinkHfRigMode\(\)/.test(s), 'FM for packet and VARA FM, the data mode for the rest (USB on a QMX, lib/winlink-modes.js hfRigMode)');
    assert.ok(/mode === 'varafm' \? 'varafm' : 'varahf'/.test(fnBody(main, 'winlinkGateways')), 'the gateway list asks Pat for varafm');
    assert.ok(fnBody(main, 'writePatConfig').includes("varaFmAddr: VaraProcess.varaAddr(_winlinkVaraHost('fm'), _winlinkVaraFmPort()),"), 'VARA FM at its host and port (#287)');
    assert.ok(/if \(mode === 'varafm'\) return `VARA FM is not answering/.test(fnBody(main, 'winlinkTransportDownText')));
  });
  await test('a VARA whose port Pat holds from the last session is reused, not refused (W7RTA)', () => {
    const s = fnBody(main, 'winlinkVaraReady');
    const reuse = s.indexOf("_patHoldsVara[kind] === patProc && (!_winlinkVaraLaunches(kind) || await varaProcessRunning(kind))");
    assert.ok(reuse > 0, 'reuse check');
    assert.ok(reuse < s.indexOf('is open on the shack PC but is not answering'), 'before the not-answering refusal');
    assert.ok(/_patHoldsVara\[kind\] = patProc;[^\n]*\n\s*winlinkLog\(`\$\{name\} ready on/.test(s), 'marked when Pat is handed VARA');
  });
  await test('VARA\'s transmit audio reaches the radio only while it has PTT, through the one TX dispatch; the radio reaches VARA through the cable playback', () => {
    const rx = main.slice(main.indexOf("ipcMain.on('modem-bridge-cable-rx'"), main.indexOf("ipcMain.on('modem-bridge-cable-status'"));
    assert.ok(/if \(!winlinkTxActive\) return;/.test(rx), 'idle hiss never reaches the transmitter');
    assert.ok(/winlinkDispatchTx\(out\)/.test(rx));
    assert.ok(/e\.sender !== modemBridgeWin\.webContents/.test(rx), 'only the bridge window may feed it');
    const feed = fnBody(main, 'winlinkFeedRx');
    assert.ok(/modemBridge\.cable\.state === 'ok'[\s\S]*?audioSafeSend\(modemBridgeWin\.webContents, 'modem-bridge-cable-tx'/.test(feed), 'the radio\'s RX goes to VARA over the cable');
    // One pipeline (#187): VARA's audio enters the modem audio lane like the socket modems' audio;
    // the lane plays the radio-side bridge itself and hands Flex / Icom back to winlinkDispatchOut.
    const dispatch = fnBody(main, 'winlinkDispatchTx');
    const out = fnBody(main, 'winlinkDispatchOut');
    assert.ok(/winlinkAudio\.txIn\(mono24k\)/.test(dispatch) && /pushTxAudioChunk\(mono24k\)/.test(out) && /pushIcomNetworkVoiceChunk\(mono24k\)/.test(out) && /'modem-bridge-tx'/.test(out), 'Flex, Icom Network, radio-side bridge');
    assert.ok(/srv\.on\('tx-out', \(mono24k\) => \{ if \(winlinkTxActive\) winlinkDispatchOut\(mono24k\); \}\);/.test(fnBody(main, 'startWinlinkAudio')), 'the socket modems use the same dispatch');
    const ready = fnBody(main, 'winlinkVaraAudioReady');
    assert.ok(/if \(!winlinkCableConfigured\(\)\) \{[\s\S]*?winlinkIpAudioRoute\(\)[\s\S]*?set up the virtual audio cable/.test(ready), 'no cable on Flex Direct / Icom Network is refused with the fix');
    assert.ok(/startModemBridgeCable\(\);[\s\S]*?modemBridgeCableReady\(10000\)/.test(ready));
    assert.ok(/stopModemBridgeCable\(\);/.test(fnBody(main, 'winlinkEndSession')), 'the cable side ends with the session');
  });
  await test('the bridge window has a cable side: same device rules, its own channels, stopped with the session', () => {
    const page = read('renderer/modem-audio-bridge.js');
    assert.ok(/deviceId: \{ exact: c\.inputId \}/.test(page) && /playCtx\.setSinkId\(c\.outputId\)/.test(page), 'exact devices, never the default');
    assert.ok(/window\.bridge\.onCableStart\(/.test(page) && /window\.bridge\.onCableTx\(/.test(page) && /window\.bridge\.onCableStop\(/.test(page));
    assert.ok(/what: 'virtual cable', where: 'Settings > Station > Winlink \(VARA\)'/.test(page), 'cable errors name the cable and the Settings that fix it');
    const pre = read('preload-modem-audio-bridge.js');
    for (const ch of ['modem-bridge-cable-start', 'modem-bridge-cable-stop', 'modem-bridge-cable-rx', 'modem-bridge-cable-status', 'modem-bridge-cable-tx']) assert.ok(pre.includes(`'${ch}'`), ch);
    assert.ok(/ackedChannel\('modem-bridge-cable-tx'/.test(pre), 'cable TX is ACK-credited like the radio side');
  });
  await test('settings: the cable lives on the rig and survives an older rig list; VARA paths/ports are machine keys; nothing of VARA ships', () => {
    assert.ok(/const SETUP_KEYS = \[[^\]]*'modemCable'/.test(main));
    const gk = main.slice(main.indexOf('const GLOBAL_KEYS'), main.indexOf('const CLOUD_TUNNEL_CONFIG_FILENAME'));
    for (const k of ['winlinkVaraPort', 'winlinkVaraFmPort', 'winlinkVaraHfPath', 'winlinkVaraFmPath', 'winlinkVaraAutoLaunch']) assert.ok(gk.includes(`'${k}'`), k);
    assert.ok(/'winlinkVaraFmPort',/.test(main.slice(main.indexOf('const winlinkChanged = ['), main.indexOf('const winlinkChanged = [') + 300)), 'a new FM port relaunches Pat');
    const app = read('renderer/app.js');
    assert.ok(/r\.modemCable = window\.VaraCable\.picked\(r\.modemCable, setVaraCableIn\.value, setVaraCableOut\.value\);/.test(app), 'the renderer stamps the cable on the active rig at save');
    const page = read('renderer/index.html'), rule = page.indexOf('<script src="../lib/vara-cable.js"></script>');
    assert.ok(rule > 0 && rule < page.indexOf('<script src="app.js"'), 'its rule is loaded first');
    // #287: on every system; the Windows-only parts (program, Set up VARA for me, auto-start) hide elsewhere.
    assert.ok(app.includes("winlinkVaraSection.querySelectorAll('.vara-win-only').forEach((el) => el.classList.toggle('hidden', !onWindows));"), 'the Windows-only parts show on Windows only');
    const pkg = JSON.parse(read('package.json'));
    const text = JSON.stringify(pkg.build) + read('scripts/build-winlink-helpers.sh') + read('NOTICE');
    assert.ok(!/vara\.exe|varafm\.exe|rosmodem/i.test(text), 'never bundled, fetched or attributed as shipped');
    assert.ok(!/licen[cs]e key|VARA_KEY|varaLicen/i.test(main + app), 'POTACAT never touches a VARA licence');
    const html = read('renderer/index.html');
    assert.ok(/PTT = <b>VOX<\/b>/.test(html) && /Without a licence it runs at reduced speed/.test(html));
    assert.ok(!/PTT to <b>None<\/b>/.test(html), 'VARA has no "None"; the dialog says VOX');
  });

  console.log('Set up VARA for me (lib/vara-setup.js)');
  const S = require('../lib/vara-setup');
  const DEV = (kind, label, id) => ({ kind, label, deviceId: id });
  const CABLES = [
    DEV('audiooutput', 'Speakers (Realtek(R) Audio)', 'spk'),
    DEV('audiooutput', 'CABLE Input (VB-Audio Virtual Cable)', 'cab-in'),
    DEV('audioinput', 'CABLE Output (VB-Audio Virtual Cable)', 'cab-out'),
    // Windows (WASAPI, what the renderer sees) names the Hi-Fi Cable's playback
    // end "Speakers (…)"; VARA's MME list calls it "Hi-Fi Cable Input" — seen
    // on K3SBP's PC 2026-10-23. Pairing is by family, direction by kind.
    DEV('audiooutput', 'Speakers (VB-Audio Hi-Fi Cable)', 'hifi-in'),
    DEV('audioinput', 'Hi-Fi Cable Output (VB-Audio Hi-Fi Cable)', 'hifi-out'),
    DEV('audioinput', 'Voicemeeter Output (VB-Audio Voicemeeter VAIO)', 'vm-out'),
    DEV('audiooutput', 'Voicemeeter Input (VB-Audio Voicemeeter VAIO)', 'vm-in'),
    DEV('audioinput', 'default', 'default'),
  ];
  const MME = {
    capture: [{ name: 'Mic In (Elgato Wave:3)' }, { name: 'Hi-Fi Cable Output (VB-Audio Hi' }, { name: 'CABLE Output (VB-Audio Virtual ' }, { name: 'DAX Audio RX 1 (FlexRadio Syste' }],
    playback: [{ name: 'Hi-Fi Cable Input (VB-Audio Hi-' }, { name: 'CABLE Input (VB-Audio Virtual C' }, { name: 'Headphones (Elgato Wave:3)' }],
  };
  await test('VARA\'s names come from the MME listing, where the Hi-Fi Cable is not called Speakers', () => {
    const p = S.planCables(CABLES, { mme: MME });
    assert.strictEqual(p.vara.fromListing, true);
    assert.strictEqual(p.vara.inputName, 'CABLE Output (VB-Audio Virtual ');
    assert.strictEqual(p.vara.outputName, 'Hi-Fi Cable Input (VB-Audio Hi-');
    assert.deepStrictEqual(S.mmeNamesFor('CABLE-A', MME, { captureLabel: 'CABLE-A Output (VB-Audio Cable A)', playbackLabel: 'CABLE-A Input (VB-Audio Cable A)' }), { capture: 'CABLE-A Output (VB-Audio Cable ', playback: 'CABLE-A Input (VB-Audio Cable A', fromListing: false }, 'not in the listing: the 31-char label, flagged');
    assert.strictEqual(S.cableFamily('Speakers (VB-Audio Hi-Fi Cable)'), 'Hi-Fi Cable');
    assert.strictEqual(S.cableFamily('CABLE Input (VB-Audio Virtual Cable)'), 'CABLE');
    assert.strictEqual(S.cableFamily('CABLE-B Output (VB-Audio Cable B)'), 'CABLE-B');
    assert.strictEqual(S.cableFamily('Voicemeeter Input (VB-Audio Voicemeeter VAIO)'), null);
    assert.strictEqual(S.cableFamily('Speakers (Realtek(R) Audio)'), null);
  });
  await test('K3SBP PC: both cables have a playback end called "Speakers (…)", and VB-CABLE 45 16-channel end is never the one picked', () => {
    const real = [
      DEV('audiooutput', 'CABLE In 16 Ch (VB-Audio Virtual Cable)', 'c16'),
      DEV('audiooutput', 'Speakers (VB-Audio Virtual Cable)', 'cab-in'),
      DEV('audiooutput', 'Speakers (VB-Audio Hi-Fi Cable)', 'hifi-in'),
      DEV('audioinput', 'CABLE Output (VB-Audio Virtual Cable)', 'cab-out'),
      DEV('audioinput', 'Hi-Fi Cable Output (VB-Audio Hi-Fi Cable)', 'hifi-out'),
    ];
    const mme = { capture: [{ name: 'Hi-Fi Cable Output (VB-Audio Hi' }, { name: 'CABLE Output (VB-Audio Virtual ' }], playback: [{ name: 'CABLE Input (VB-Audio Virtual C' }, { name: 'Hi-Fi Cable Input (VB-Audio Hi-' }, { name: 'CABLE In 16ch (VB-Audio Virtual' }] };
    const p = S.planCables(real, { mme });
    assert.deepStrictEqual([p.potacat.outputId, p.potacat.inputId], ['cab-in', 'hifi-out'], 'the plain two-channel end, whichever Windows listed first');
    assert.deepStrictEqual(p.vara, { inputName: 'CABLE Output (VB-Audio Virtual ', outputName: 'Hi-Fi Cable Input (VB-Audio Hi-', fromListing: true });
    const only16 = S.planCables(real.filter((d) => d.deviceId !== 'cab-in'), { mme });
    assert.strictEqual(only16.potacat.outputId, 'c16', 'with nothing else the 16-channel end still pairs');
  });
  await test('two cables are paired by name and direction; Voicemeeter is seen but never used', () => {
    const p = S.planCables(CABLES);
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.found, 2);
    assert.strictEqual(p.voicemeeter, true);
    assert.strictEqual(p.toVara.name, 'CABLE');
    assert.strictEqual(p.fromVara.name, 'Hi-Fi Cable');
    // No MME listing given: the WASAPI labels cut to 31, flagged as a guess.
    assert.strictEqual(p.vara.inputName, 'CABLE Output (VB-Audio Virtual ');
    assert.strictEqual(p.vara.outputName, 'Speakers (VB-Audio Hi-Fi Cable)');
    assert.strictEqual(p.vara.fromListing, false);
    // POTACAT plays into cable 1's Input end and records cable 2's Output end.
    assert.deepStrictEqual([p.potacat.outputId, p.potacat.inputId], ['cab-in', 'hifi-out']);
  });
  await test('the A+B pack wins over the free pair, A before B', () => {
    const p = S.planCables(CABLES.concat([
      DEV('audiooutput', 'CABLE-B Input (VB-Audio Cable B)', 'b-in'), DEV('audioinput', 'CABLE-B Output (VB-Audio Cable B)', 'b-out'),
      DEV('audiooutput', 'CABLE-A Input (VB-Audio Cable A)', 'a-in'), DEV('audioinput', 'CABLE-A Output (VB-Audio Cable A)', 'a-out'),
    ]));
    assert.deepStrictEqual([p.toVara.name, p.fromVara.name], ['CABLE-A', 'CABLE-B']);
    assert.strictEqual(p.vara.inputName, 'CABLE-A Output (VB-Audio Cable ');
  });
  await test('one cable or none: the advice names the free second cable and where it is; a half cable is not a cable', () => {
    const one = S.planCables(CABLES.filter((d) => !/Hi-Fi/.test(d.label)));
    assert.strictEqual(one.ok, false);
    assert.ok(/One virtual cable found \(CABLE\)/.test(one.advice) && /Hi-Fi Cable/.test(one.advice) && /vb-audio\.com\/Cable/.test(one.advice));
    const none = S.planCables(CABLES.filter((d) => !/cable/i.test(d.label)));
    assert.ok(/No virtual audio cable found/.test(none.advice) && /Voicemeeter is installed/.test(none.advice));
    const half = S.planCables([DEV('audiooutput', 'CABLE Input (VB-Audio Virtual Cable)', 'x'), DEV('audiooutput', 'Speakers (VB-Audio Hi-Fi Cable)', 'y')]);
    assert.strictEqual(half.found, 0);
  });
  await test('VARA.ini is patched on its named lines only, CRLF kept, missing keys added under their section', () => {
    const ini = '[Soundcard]\r\nInput Device Name=DAX RX 1 (FlexRadio DAX)\r\nOutput Device Name=DAX TX (FlexRadio DAX)\r\nALC Drive Level=-5\r\n[PTT]\r\nRig=52\r\nPTTPort=COM1\r\nVia=3\r\n[Setup]\r\nRegistration Code=\r\nTCP Command Port=8300\r\n[Position]\r\nTop Position=3375\r\n';
    const r = S.planVaraIniPatch(ini, { inputName: 'CABLE Output (VB-Audio Virtual Cable)', outputName: 'Hi-Fi Cable Input (VB-Audio Hi-Fi Cable)', port: 8300 });
    assert.ok(r.text.includes('\r\nInput Device Name=CABLE Output (VB-Audio Virtual \r\n'), 'input, 31 chars');
    assert.ok(r.text.includes('\r\nOutput Device Name=Hi-Fi Cable Input (VB-Audio Hi-\r\n'));
    assert.ok(r.text.includes('\r\nVia=' + S.VARA_PTT_VIA_VOX + '\r\n'));
    assert.ok(r.text.includes('ALC Drive Level=-5') && r.text.includes('Rig=52') && r.text.includes('Registration Code=') && r.text.includes('Top Position=3375'), 'every other line passes through');
    assert.ok(!/\n(?!\r)/.test(r.text.replace(/\r\n/g, '\r\n')) || /\r\n/.test(r.text), 'CRLF kept');
    assert.deepStrictEqual(r.changes.map((c) => c.key), ['Input Device Name', 'Output Device Name', 'Via']);
    const again = S.planVaraIniPatch(r.text, { inputName: 'CABLE Output (VB-Audio Virtual Cable)', outputName: 'Hi-Fi Cable Input (VB-Audio Hi-Fi Cable)', port: 8300 });
    assert.strictEqual(again.changes.length, 0, 'idempotent');
    assert.strictEqual(again.text, r.text);
    const empty = S.planVaraIniPatch('', { inputName: 'A Output', outputName: 'B Input', port: 8310 });
    assert.ok(/\[Soundcard\]\nInput Device Name=A Output\nOutput Device Name=B Input\n\n\[PTT\]\nVia=1\n\n\[Setup\]\nTCP Command Port=8310\n/.test(empty.text), 'built from nothing: ' + JSON.stringify(empty.text));
  });
  await test('the rig layer decides the route: network-audio rigs get cables, every other rig is direct, PTT is VOX everywhere', () => {
    assert.strictEqual(S.varaRouteFor({ audioSource: 'smartsdr' }).route, 'cable');
    assert.strictEqual(S.varaRouteFor({ audioSource: 'icom-network' }).route, 'cable');
    for (const src of ['dax', 'device', 'usb', '', undefined]) assert.strictEqual(S.varaRouteFor({ audioSource: src }).route, 'direct', 'direct for ' + src);
    const d = S.planDirect({ capture: 'Microphone (USB Audio CODEC)', playback: 'Speakers (USB Audio CODEC)' });
    assert.strictEqual(d.ok, true);
    assert.deepStrictEqual(d.vara, { inputName: 'Microphone (USB Audio CODEC)', outputName: 'Speakers (USB Audio CODEC)' });
    assert.strictEqual(S.planDirect({ capture: 'DAX Audio RX 1 (FlexRadio Systems DAX)', playback: 'x' }).vara.inputName, 'DAX Audio RX 1 (FlexRadio Syste');
    assert.ok(/Settings > Radio, Edit the rig, Audio Devices/.test(S.planDirect({}).advice));
    const txt = S.describeSetup({ kind: 'hf', plan: d, path: 'C:\\VARA\\VARA.exe', port: 8300, version: 'VARA HF 4.8.9', iniChanged: true });
    assert.ok(/uses the radio's sound card directly/.test(txt) && /No cable/.test(txt));
    const saved = S.planCablesFromSaved({ inputId: 'hifi-out', outputId: 'cab-in', inputLabel: 'Hi-Fi Cable Output (VB-Audio Hi-Fi Cable)', outputLabel: 'CABLE Input (VB-Audio Virtual Cable)', varaInputName: 'CABLE Output (VB-Audio Virtual ', varaOutputName: 'Hi-Fi Cable Input (VB-Audio Hi-' });
    assert.strictEqual(saved.ok, true);
    assert.deepStrictEqual([saved.toVara.name, saved.fromVara.name, saved.vara.inputName, saved.vara.outputName], ['CABLE', 'Hi-Fi Cable', 'CABLE Output (VB-Audio Virtual ', 'Hi-Fi Cable Input (VB-Audio Hi-']);
    assert.ok(/Click Set up VARA for me once/.test(S.planCablesFromSaved({ inputId: 'x' }).advice));
    // A plan saved with the two ids and labels but without VARA's names (an
    // earlier shape) is still configured: the names come from the labels.
    const old = S.planCablesFromSaved({ inputId: 'hifi-out', outputId: 'cab-in', inputLabel: 'Hi-Fi Cable Output (VB-Audio Hi-Fi Cable)', outputLabel: 'CABLE Input (VB-Audio Virtual Cable)' });
    assert.strictEqual(old.ok, true, 'ids + labels are a configured cable route');
    assert.strictEqual(old.vara.inputName, 'CABLE Output (VB-Audio Virtual ');
    assert.strictEqual(old.vara.outputName, 'Hi-Fi Cable Input (VB-Audio Hi-');
    assert.strictEqual(old.vara.fromListing, false);
    assert.strictEqual(S.planCablesFromSaved({ inputId: 'a', outputId: 'b' }).ok, false, 'no labels, no names: not configured');
  });
  await test('VARA\'s log names the device it could not open', () => {
    assert.strictEqual(S.varaLogDeviceProblem('2026-10-23 12:00:00    WARNING: VARA is not connected to any App via TCP Port 8300\n'), '');
    const old = 'x\n2026-09-30 18:30:27    Soundcard Output Device missing in action !\n2026-09-30 18:30:27    Soundcard Input Device missing in action !\n';
    assert.ok(/input and output device/.test(S.varaLogDeviceProblem(old)));
    assert.ok(/^VARA could not open its output device/.test(S.varaLogDeviceProblem('Soundcard Output Device missing in action !')));
    // K3SBP 2026-10-23: September's lines at the tail of an untouched log are not today's verdict.
    const launched = new Date(2026, 9, 23, 14, 49, 1).getTime();
    assert.strictEqual(S.varaLogDeviceProblem(old, launched), '', 'lines before the launch do not count');
    assert.ok(/input device/.test(S.varaLogDeviceProblem(old + '2026-10-23 14:49:09    Soundcard Input Device missing in action !\n', launched)), 'a line after the launch does');
    assert.strictEqual(S.varaLogDeviceProblem('Soundcard Output Device missing in action !', launched), '', 'an undated line cannot be placed, so it does not count against this launch');
    // The exact 31st character: a trimmed listing name is restored from the label it was cut from.
    const MME2 = { capture: [{ name: 'CABLE Output (VB-Audio Virtual' }], playback: [{ name: 'CABLE Input (VB-Audio Virtual C' }] };
    const n = S.mmeNamesFor('CABLE', MME2, { captureLabel: 'CABLE Output (VB-Audio Virtual Cable)', playbackLabel: 'Speakers (VB-Audio Virtual Cable)' });
    assert.strictEqual(n.capture, 'CABLE Output (VB-Audio Virtual ', 'trailing space restored');
    assert.strictEqual(n.capture.length, 31);
    assert.strictEqual(n.playback, 'CABLE Input (VB-Audio Virtual C', 'already 31: unchanged');
  });
  await test('wiring: the button, the IPC, the preload, the ini written only while VARA is closed, a backup first', () => {
    const html = read('renderer/index.html');
    assert.ok(/id="vara-setup-hf"/.test(html) && /id="vara-setup-fm"/.test(html) && /Set up VARA HF for me/.test(html));
    assert.ok(/vb-audio\.com\/Cable\//.test(html) && /Hi-Fi Cable/.test(html), 'the two free cables are named and linked');
    const fn = fnBody(main, 'winlinkVaraConfigure');
    assert.ok(/VaraSetup\.varaRouteFor\(\{ audioSource: settings\.audioSource \}\)/.test(fn), 'the route is the rig layer\'s');
    assert.ok(/const a = await winlinkAutoAudio\(\{ inputLabel, outputLabel \}\);/.test(fn), 'direct route = the radio\'s own devices, the ARDOP pick');
    assert.ok(/rig\.modemCable = null;/.test(fn), 'direct route leaves no cable on the rig');
    assert.ok(/if \(probe\.ok\) return \{ ok: false, step: 'running'/.test(fn), 'never written under a running VARA');
    const ready = fnBody(main, 'winlinkVaraReady');
    assert.ok(/const c = await winlinkVaraConfigure\(\{ kind, quiet: true \}\);/.test(ready), 'a session configures VARA for the radio before starting it');
    assert.ok(/winlinkVaraConfigure\(\{ kind, quiet: true \}\)\.then/.test(main), 'a rig switch re-syncs a closed VARA');
    assert.ok(!/PTT set to None/.test(main), 'VARA has no None: VOX');
    assert.ok(/fs\.copyFileSync\(iniPath, iniPath \+ '\.potacat-'/.test(fn), 'backup before the write');
    assert.ok(/VaraSetup\.planVaraIniPatch\(iniText, \{ inputName: plan\.vara\.inputName, outputName: plan\.vara\.outputName, port, ownPorts: winlinkPotacatComPorts\(\), pttVia: VaraSetup\.varaPttViaFor\(kind\), kind \}\)/.test(fn), 'POTACAT\'s own ports are looked for in VARA\'s file (never blanked, #183)');
    assert.ok(/rig\.modemCable = \{ inputId: plan\.potacat\.inputId, outputId: plan\.potacat\.outputId, inputLabel: plan\.potacat\.inputLabel, outputLabel: plan\.potacat\.outputLabel, varaInputName: plan\.vara\.inputName, varaOutputName: plan\.vara\.outputName \}/.test(fn), 'POTACAT\'s side and VARA\'s names saved on the rig for later syncs');
    assert.ok(/const l = await listArdopDevices\(\); if \(l && l\.ok\) mme = l\.devices;/.test(fn) && /VaraSetup\.planCables\(devices, \{ mme \}\)/.test(fn), 'VARA\'s names come from the MME listing');
    assert.ok(/VaraSetup\.varaLogDeviceProblem\(/.test(fnBody(main, 'winlinkVaraSetup')), 'VARA\'s log is the verdict');
    assert.ok(/ipcMain\.handle\('winlink-vara-setup'/.test(main));
    assert.ok(/winlinkVaraSetup: \(kind, devices, labels\) => ipcRenderer\.invoke\('winlink-vara-setup'/.test(read('preload.js')));
    assert.ok(/window\.api\.winlinkVaraSetup\(kind, devs, labels\)/.test(read('renderer/app.js')), 'the button hands over the rig\'s device labels');
    assert.ok(!/kill\(|taskkill/.test(fn + fnBody(main, 'winlinkVaraSetup')), 'POTACAT never closes VARA');
    assert.ok(/A radio with a USB sound card needs no cable/.test(html), 'the copy says the radio decides');
  });

  // n5xhi 2026-11-04: FT-857 on rigctld (-r COM8 --ptt-file=COM9), RigExpert
  // TI-3000, VARA FM 4.4.0. VARAFM.ini kept COM8 with Via=1 and VARA FM took
  // the CAT port; both device names were a saved renderer label.
  const N5XHI_INI = '[Soundcard]\r\nInput Device Name=RigExpert (RigExpert TI-3000)\r\nOutput Device Name=RigExpert (RigExpert TI-3000)\r\n[PTT]\r\nRig=52\r\nPTTPort=COM8\r\nCATPort=COM8\r\nBaud=4800\r\nVia=1\r\n[Setup]\r\nTCP Command Port=8310\r\n';
  const N5XHI_MME = {
    capture: [{ id: '0', name: 'Microphone (Realtek(R) Audio)' }, { id: '1', name: 'Microphone (RigExpert TI-3000)' }],
    playback: [{ id: '0', name: 'Speakers (Realtek(R) Audio)' }, { id: '1', name: 'Speakers (RigExpert TI-3000)' }],
  };
  await test('n5xhi: every value naming POTACAT\'s CAT/PTT port is found (never blanked, #183), and a VARA that still names one is refused', () => {
    assert.strictEqual(S.comPortName('\\\\.\\com08'), 'COM8');
    assert.strictEqual(S.comPortName('COM'), '');
    const hits = S.varaIniPortConflicts(N5XHI_INI, ['COM8', 'COM9']);
    assert.deepStrictEqual(hits.map((h) => h.section + '.' + h.key), ['PTT.PTTPort', 'PTT.CATPort']);
    assert.deepStrictEqual(S.varaIniPortConflicts(N5XHI_INI, ['COM3']), [], 'another port is the operator\'s business');
    assert.deepStrictEqual(S.varaIniPortConflicts(N5XHI_INI, []), []);
    const r = S.planVaraIniPatch(N5XHI_INI, { inputName: 'Microphone (RigExpert TI-3000)', outputName: 'Speakers (RigExpert TI-3000)', port: 8310, ownPorts: ['COM8', 'COM9'] });
    assert.ok(r.text.includes('\r\nPTTPort=COM8\r\nCATPort=COM8\r\n'), 'port lines untouched, CRLF kept: ' + JSON.stringify(r.text));
    assert.ok(r.text.includes('Baud=4800') && r.text.includes('Rig=52'), 'nothing else touched');
    assert.deepStrictEqual(r.conflicts.map((c) => [c.key, c.value]), [['PTTPort', 'COM8'], ['CATPort', 'COM8']]);
    assert.strictEqual(S.planVaraIniPatch(r.text, { inputName: 'Microphone (RigExpert TI-3000)', outputName: 'Speakers (RigExpert TI-3000)', port: 8310, ownPorts: ['COM8'] }).changes.length, 0, 'idempotent');
    // A key VARA FM may use that VARA HF does not: found by value, any section.
    assert.strictEqual(S.varaIniPortConflicts('[CAT]\nRadio Port=COM9\n', ['COM9'])[0].key, 'Radio Port');
    const msg = S.describePortConflicts('VARA FM', hits);
    assert.ok(/^VARA FM was not started: its settings still name COM8/.test(msg) && /PTT\.PTTPort=COM8/.test(msg) && /PTT to VOX with no COM port/.test(msg), msg);
    assert.strictEqual(S.describePortConflicts('VARA FM', []), '');
    assert.ok(/tried to open COM8/.test(S.varaLogPortProblem('2026-11-04 12:23:25    Unable to open radio serial port COM8. May be in use by another application.')));
    assert.strictEqual(S.varaLogPortProblem('2026-11-04 12:23:25    VARA FM ready'), '');
  });
  // #183 (n5xhi 2026-11-06, POTACAT 1.14.0, VARA FM 4.4.0): the blanked
  // "PTTPort=" was read by VARA FM as COM0 and it put up a modal "port COM0
  // is unable to open" box nobody can click from ECHOCAT. VARA's own value
  // for "no port" is not known, so POTACAT never blanks or invents a port
  // value, and never writes VARA FM's PTT Via (its VOX number is unknown;
  // Via=1 is the one that opened COM8 and then COM0).
  await test('#183: POTACAT never writes a port value VARA cannot open, and never sets VARA FM\'s PTT option', () => {
    const r = S.planVaraIniPatch(N5XHI_INI, { inputName: 'Microphone (RigExpert TI-3000)', outputName: 'Speakers (RigExpert TI-3000)', port: 8310, ownPorts: ['COM8', 'COM9'], pttVia: S.varaPttViaFor('fm') });
    const lines = r.text.split(/\r\n/);
    for (const l of lines) {
      const m = l.match(/^([^=\[]+)=(.*)$/);
      if (m && /port/i.test(m[1]) && !/TCP Command Port/i.test(m[1])) assert.ok(/^COM[1-9]\d*$/i.test(m[2].trim()), 'a port VARA can open (never blank, never COM0): ' + l);
    }
    assert.ok(lines.includes('PTTPort=COM8') && lines.includes('CATPort=COM8'), 'the operator\'s port lines are left as they were');
    assert.ok(lines.includes('Via=1') && !r.changes.some((c) => c.key === 'Via'), 'VARA FM\'s PTT option is not POTACAT\'s to guess');
    assert.ok(!r.changes.some((c) => c.to === ''), 'nothing blanked: ' + JSON.stringify(r.changes));
    assert.deepStrictEqual((r.conflicts || []).map((h) => h.section + '.' + h.key), ['PTT.PTTPort', 'PTT.CATPort'], 'POTACAT\'s ports are reported, so the launch is refused with advice instead');
    assert.ok(/^VARA FM was not started/.test(S.describePortConflicts('VARA FM', r.conflicts)));
    assert.strictEqual(S.varaPttViaFor('hf'), S.VARA_PTT_VIA_VOX);
    assert.strictEqual(S.varaPttViaFor('fm'), null);
    // An ini 1.14.0 already blanked, after VARA FM wrote it back as COM0.
    const broken = N5XHI_INI.replace('PTTPort=COM8', 'PTTPort=COM0').replace('CATPort=COM8', 'CATPort=');
    assert.deepStrictEqual(S.varaIniNoPortValues(broken).map((h) => h.key), ['PTTPort']);
    assert.deepStrictEqual(S.varaIniNoPortValues(N5XHI_INI), []);
    const np = S.describeNoPort('VARA FM', S.varaIniNoPortValues(broken));
    assert.ok(/COM0/.test(np) && /VOX/.test(np), np);
    assert.strictEqual(S.describeNoPort('VARA FM', []), '');
    const fn = fnBody(main, 'winlinkVaraConfigure');
    assert.ok(/pttVia: VaraSetup\.varaPttViaFor\(kind\)/.test(fn), 'the PTT option goes by VARA kind');
    assert.ok(/ownPorts: winlinkPotacatComPorts\(\)/.test(fn) && !/freePorts/.test(fn));
    assert.ok(/VaraSetup\.describeNoPort\(name, VaraSetup\.varaIniNoPortValues\(/.test(fn), 'a COM0 left by 1.14.0 is named in the log');
  });
  await test('a save of Settings after "Set up VARA for me" keeps the cables\' names, the box and the path; another pick or none replaces them', async () => {
    const app = read('renderer/app.js'), cable = { inputId: 'i', outputId: 'o', inputLabel: 'IN', varaInputName: 'VIN', varaOutputName: 'VOUT' };
    const el = (value = '') => ({ value, checked: false, style: {}, classList: { contains: () => false } });
    const from = app.indexOf('const varaSetupRun = async (kind) => {'), run = app.slice(from, app.indexOf('\n    };\n', from) + 7);
    /** The Settings page's own code, its list loaded before the setup ran. */
    const page = async (r, kind = 'hf', meanwhile = () => {}) => {
      const p = { setWinlinkArdopIn: el(), setWinlinkArdopOut: el(), setWinlinkArdopDrive: el('90'), setVaraCableIn: el(), setVaraCableOut: el(), winlinkVaraSection: el(),
        setVaraHfEnable: el(), setVaraHfPath: el(), setVaraFmEnable: el(), setVaraFmPath: el(), currentActiveRigId: 'r1',
        currentRigs: [{ id: 'r1', modemCable: null }, { id: 'r2', modemCable: { inputId: 'x', outputId: 'y' } }],
        document: { getElementById: () => el() }, navigator: { mediaDevices: { enumerateDevices: async () => [] } },
        window: { VaraCable: require('../lib/vara-cable'), api: { winlinkVaraSetup: async () => { p.reopened(); return r; } } }, reopened: () => {} };
      p.window.fillVaraCableDevices = (i, o) => { p.setVaraCableIn.value = i; p.setVaraCableOut.value = o; };
      const status = el(), made = new Function(...Object.keys(p), 'varaSetupStatus', `${fnBody(app, 'winlinkStampRigAudio')}\n${run}
        return { stamp: winlinkStampRigAudio, run: varaSetupRun, open: (rigs, active) => { currentRigs = rigs; currentActiveRigId = active; }, rigs: () => currentRigs };`)(...Object.values(p), status);
      p.reopened = () => meanwhile(made, p);
      await made.run(kind);
      return { ...p, status, save: () => JSON.parse(JSON.stringify(made.stamp(p.currentRigs))) };
    };
    const p = await page({ ok: true, text: '', cable, rigId: 'r1', on: true, path: 'C:\\VARA\\VARA.exe' });
    assert.deepStrictEqual(p.currentRigs[0].modemCable, cable, 'the rig editor saves this list as it is');
    assert.deepStrictEqual(p.save(), [{ id: 'r1', modemCable: cable }, { id: 'r2', modemCable: { inputId: 'x', outputId: 'y' } }]);
    assert.deepStrictEqual(p.save()[0].modemCable, cable, 'and the save after that');
    assert.deepStrictEqual([p.setVaraHfEnable.checked, p.setVaraHfPath.value, p.setVaraFmEnable.checked], [true, 'C:\\VARA\\VARA.exe', false]);
    p.setVaraCableIn.value = 'other';
    assert.deepStrictEqual(p.save()[0].modemCable, { inputId: 'other', outputId: 'o' }, 'the old names do not fit another cable');
    p.setVaraCableIn.value = p.setVaraCableOut.value = '';
    assert.strictEqual(p.save()[0].modemCable, null);
    const off = await page({ ok: true, text: '', cable: null, rigId: 'r1', on: false, path: '' }, 'fm');
    assert.deepStrictEqual([off.setVaraFmEnable.checked, off.setVaraFmPath.value, off.save()[0].modemCable], [false, '', null], 'turned off by hand meanwhile');
    for (const error of ['VARA HF did not start', 'VARA says a device is missing']) {
      const bad = await page({ ok: false, error, cable, rigId: 'r1', on: true, path: 'C:/VARA.exe' });
      assert.deepStrictEqual([bad.save()[0].modemCable, bad.setVaraHfEnable.checked, bad.setVaraHfPath.value], [cable, true, 'C:/VARA.exe'], 'a setup that failed after it saved');
      assert.deepStrictEqual([bad.status.textContent, !!bad.status.style.color], [error, true]);
    }
    const early = await page({ ok: false, error: 'not installed' }, 'hf', (m, p) => { p.setVaraCableIn.value = 'mine'; });
    assert.deepStrictEqual([early.save()[0].modemCable, early.setVaraHfEnable.checked, early.setVaraHfPath.value], [{ inputId: 'mine', outputId: '' }, false, ''], 'nothing was saved: the page stays as it is');
    // Another radio made active and Settings opened again while the setup ran.
    const theirs = { inputId: 'x', outputId: 'y', varaInputName: 'V2' };
    let list = null;
    await page({ ok: true, text: '', cable, rigId: 'r1', on: true, path: '' }, 'hf', (m, p) => {
      m.open([{ id: 'r1', modemCable: null }, { id: 'r2', modemCable: theirs }], 'r2');
      p.window.fillVaraCableDevices(theirs.inputId, theirs.outputId);
      list = m;
    }).then((p) => { list = list.stamp(list.rigs()); assert.deepStrictEqual([p.setVaraCableIn.value, p.setVaraCableOut.value], ['x', 'y'], 'the boxes are the active radio\'s'); });
    assert.deepStrictEqual(list, [{ id: 'r1', modemCable: cable }, { id: 'r2', modemCable: theirs }], 'each radio keeps its own');
  });
  // #304 (n5xhi 2026-11-10, VARA FM 4.4.1): he picked VOX in VARA FM and its
  // ini then read Via=3, with CATPort=COM9 kept from his earlier choice. COM9
  // is the TI-3000's PTT port, which POTACAT keys (rigctld --ptt-file), so the
  // by-value check refused to start a VARA FM that keys nothing.
  const N5XHI_VOX_INI = '[Soundcard]\r\nInput Device Name=Microphone RigExpert (RigExpert\r\nOutput Device Name=Speaker RigExpert (RigExpert TI\r\nALC Drive Level=-12\r\n[PTT]\r\nRig=51\r\nPTTPort=COM1\r\nCATPort=COM9\r\nBaud=4800\r\nPin=1\r\nRTS=1\r\nDTR=0\r\nVia=3\r\n[Setup]\r\nTCP Command Port=8310\r\nTCP Scan Port=8427\r\nFM Mode=2\r\n';
  await test('#304: a VARA FM on VOX (Via=3) is started even when its ini still names POTACAT\'s port; any other PTT option is still refused', () => {
    assert.strictEqual(S.VARA_FM_PTT_VIA_VOX, 3);
    assert.strictEqual(S.varaIniPttVia(N5XHI_VOX_INI), 3);
    assert.strictEqual(S.varaIniPttVia(N5XHI_INI), 1);
    assert.strictEqual(S.varaIniPttVia('[Setup]\nVia=3\n'), null, 'only the [PTT] section counts');
    assert.strictEqual(S.varaIniPttVia(''), null);
    assert.strictEqual(S.varaPttIsVox(N5XHI_VOX_INI, 'fm'), true);
    assert.strictEqual(S.varaPttIsVox(N5XHI_VOX_INI, 'hf'), false, 'VARA HF\'s VOX number is not known from a real file');
    assert.strictEqual(S.varaPttIsVox(N5XHI_INI, 'fm'), false, 'Via=1 opened COM8 in VARA FM: not VOX');
    assert.deepStrictEqual(S.varaIniPortConflicts(N5XHI_VOX_INI, ['COM8', 'COM9'], { kind: 'fm' }), [], 'VOX keys nothing: no clash');
    assert.deepStrictEqual(S.varaIniPortConflicts(N5XHI_VOX_INI, ['COM8', 'COM9']).map((h) => h.key), ['CATPort'], 'no kind given: the old by-value check');
    assert.deepStrictEqual(S.varaIniPortConflicts(N5XHI_VOX_INI, ['COM9'], { kind: 'hf' }).map((h) => h.key), ['CATPort'], 'VARA HF keeps the by-value check');
    assert.deepStrictEqual(S.varaIniPortConflicts(N5XHI_INI, ['COM8', 'COM9'], { kind: 'fm' }).map((h) => h.key), ['PTTPort', 'CATPort'], 'VARA FM on another option is still refused');
    const r = S.planVaraIniPatch(N5XHI_VOX_INI, { inputName: 'Microphone (RigExpert TI-3000)', outputName: 'Speakers (RigExpert TI-3000)', port: 8310, ownPorts: ['COM8', 'COM9'], pttVia: S.varaPttViaFor('fm'), kind: 'fm' });
    assert.deepStrictEqual(r.conflicts, []);
    const lines = r.text.split(/\r\n/);
    assert.ok(lines.includes('CATPort=COM9') && lines.includes('PTTPort=COM1') && lines.includes('Via=3'), 'the port lines and his VOX choice are left as they were (never blanked, #183)');
    assert.ok(!r.changes.some((c) => /port$/i.test(c.key) && !/TCP/i.test(c.key)) && !r.changes.some((c) => c.key === 'Via'));
    const ready = fnBody(main, 'winlinkVaraReady');
    assert.ok(/VaraSetup\.varaIniPortConflicts\(iniNow, winlinkPotacatComPorts\(\), \{ kind \}\)/.test(ready), 'the launch check knows which VARA it is');
  });
  await test('n5xhi: the direct route\'s names come from the live MME listing, a saved label is never written as-is', () => {
    const r = S.resolveDirectNames({ capture: 'RigExpert (RigExpert TI-3000)', playback: 'RigExpert (RigExpert TI-3000)', mme: N5XHI_MME });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual([r.inputName, r.outputName], ['Microphone (RigExpert TI-3000)', 'Speakers (RigExpert TI-3000)']);
    assert.deepStrictEqual(r.substituted, []);
    const none = S.resolveDirectNames({ capture: 'RigExpert (RigExpert TI-3000)', playback: 'x', mme: null });
    assert.strictEqual(none.ok, false);
    assert.ok(/did not write a guess/.test(none.advice), 'no listing: no guess');
    const nomatch = S.resolveDirectNames({ capture: 'Yaesu SCU-17', playback: 'Speakers (RigExpert TI-3000)', mme: N5XHI_MME });
    assert.strictEqual(nomatch.ok, false);
    assert.ok(/Yaesu SCU-17/.test(nomatch.advice));
    // VARA said the first name was missing: the next closest listed name, once.
    const mme2 = { capture: N5XHI_MME.capture.concat([{ id: '2', name: 'Line (RigExpert TI-3000)' }]), playback: N5XHI_MME.playback };
    const retry = S.resolveDirectNames({ capture: 'RigExpert (RigExpert TI-3000)', playback: 'RigExpert (RigExpert TI-3000)', mme: mme2, avoid: { input: ['Microphone (RigExpert TI-3000)'] } });
    assert.strictEqual(retry.ok, true);
    assert.strictEqual(retry.inputName, 'Line (RigExpert TI-3000)');
    assert.deepStrictEqual(retry.substituted, [{ side: 'input', from: 'Microphone (RigExpert TI-3000)', to: 'Line (RigExpert TI-3000)' }]);
    assert.deepStrictEqual(S.varaLogMissingSides('2026-11-04 12:23:30    Soundcard Input Device missing in action !\n', 0), { input: true, output: false });
  });
  await test('n5xhi wiring: listing always, POTACAT\'s ports known, the launch refused on a clash, the retry remembered', () => {
    const fn = fnBody(main, 'winlinkVaraConfigure');
    assert.ok(/VaraSetup\.resolveDirectNames\(\{ capture: plan\.capture, playback: plan\.playback, mme, avoid \}\)/.test(fn), 'saved labels go through the listing too');
    assert.ok(/if \(!names\.ok\) \{ winlinkLog\(/.test(fn), 'no listing or no match = nothing written, said in the log');
    const ports = fnBody(main, 'winlinkPotacatComPorts');
    assert.ok(/'path', 'serialPort', 'pttPort'/.test(ports) && /settings\.cwKeyPort/.test(ports));
    const ready = fnBody(main, 'winlinkVaraReady');
    const clash = ready.indexOf('VaraSetup.varaIniPortConflicts(iniNow, winlinkPotacatComPorts(), { kind })');
    assert.ok(clash > 0 && clash < ready.indexOf('spawn(bin.path'), 'checked before VARA is started');
    assert.ok(/winlinkLog\(clash\);/.test(ready));
    const setup = fnBody(main, 'winlinkVaraSetup');
    assert.ok(/VaraSetup\.varaLogPortProblem\(tail, launchedAt\)/.test(setup) && /rig\.varaMissingNames = /.test(setup));
  });

  // -- #697: close the VARA POTACAT opened for an ECHOCAT session --
  await test('#697 rule: closes only our own launch, after an ECHOCAT session, once the link is down', () => {
    const base = { launchedByUs: true, startedFromEchocat: true, sessionActive: false, retryPending: false, connected: false, transmitting: false };
    assert.deepStrictEqual(V.shouldCloseVara(base), { close: true, wait: false, why: '' });
    const no = (over) => V.shouldCloseVara({ ...base, ...over });
    assert.strictEqual(no({ launchedByUs: false }).close, false, 'never the operator\'s VARA, or one already running');
    assert.strictEqual(no({ launchedByUs: false }).wait, false);
    assert.strictEqual(no({ startedFromEchocat: false }).close, false, 'never one opened for a desktop session');
    assert.strictEqual(no({ startedFromEchocat: false }).wait, false);
    assert.strictEqual(no({ sessionActive: true }).close, false, 'never during a session');
    assert.strictEqual(no({ retryPending: true }).close, false, 'never under a pending retry');
    assert.deepStrictEqual([no({ connected: true }).close, no({ connected: true }).wait], [false, true], 'never while connected: looked at again');
    assert.deepStrictEqual([no({ transmitting: true }).close, no({ transmitting: true }).wait], [false, true], 'never while transmitting');
    assert.strictEqual(V.shouldCloseVara().close, false, 'nothing known: nothing closed');
    assert.strictEqual(V.isEchocatOrigin('ECHOCAT device'), true);
    for (const o of ['operator', 'mail window', 'automatic retry', 'auto-check (internet)', '', undefined]) assert.strictEqual(V.isEchocatOrigin(o), false, String(o));
  });

  function fakeVara({ closesOnWindow = true, diesOnKill = true } = {}) {
    const calls = [];
    let exited = false;
    return {
      calls,
      run: async (cmd, args) => { calls.push([cmd, ...args]); if (closesOnWindow) exited = true; },
      kill: () => { calls.push(['kill']); if (diesOnKill) exited = true; },
      hasExited: () => exited,
      sleep: async () => {},
    };
  }
  await test('#697 closer: a window close by the exact PID first, never by name', async () => {
    const f = fakeVara();
    const r = await V.closeVaraWeOpened({ pid: 4242, ...f });
    assert.deepStrictEqual(r, { closed: true, how: 'window' });
    assert.deepStrictEqual(f.calls, [['taskkill', '/PID', '4242']], 'no /F, no /IM, no /T');
  });
  await test('#697 closer: still there after the grace, the spawned child itself is ended', async () => {
    const f = fakeVara({ closesOnWindow: false });
    const r = await V.closeVaraWeOpened({ pid: 4242, graceMs: 1000, ...f });
    assert.deepStrictEqual(r, { closed: true, how: 'killed' });
    assert.deepStrictEqual(f.calls, [['taskkill', '/PID', '4242'], ['kill']]);
  });
  await test('#697 closer: no longer ours, already gone, or no PID: nothing is sent', async () => {
    let f = fakeVara();
    assert.deepStrictEqual(await V.closeVaraWeOpened({ pid: 4242, ...f, stillOurs: () => false }), { closed: false, how: 'not-ours' });
    assert.deepStrictEqual(f.calls, []);
    f = fakeVara({ closesOnWindow: false });
    let ours = true;
    const r = await V.closeVaraWeOpened({ pid: 4242, graceMs: 500, ...f, stillOurs: () => { const o = ours; ours = false; return o; } });
    assert.deepStrictEqual(r, { closed: false, how: 'not-ours' }, 'a session that started during the grace stops the kill');
    assert.deepStrictEqual(f.calls, [['taskkill', '/PID', '4242']]);
    f = fakeVara();
    f.hasExited = () => true;
    assert.deepStrictEqual(await V.closeVaraWeOpened({ pid: 4242, ...f }), { closed: true, how: 'gone' });
    assert.deepStrictEqual(f.calls, []);
    for (const pid of [0, -1, null, undefined, 'abc', 1.5]) {
      f = fakeVara();
      assert.strictEqual((await V.closeVaraWeOpened({ pid, ...f })).how, 'not-ours', String(pid));
      assert.deepStrictEqual(f.calls, []);
    }
  });
  await test('#697 wiring: the launch remembers an ECHOCAT session, a desktop session takes it over, the checks run at the right moments', () => {
    const ready = fnBody(main, 'winlinkVaraReady');
    assert.ok(/_varaLaunch\[kind\]\.forEchocat = _winlinkSessionFromEchocat;/.test(ready), 'marked at launch');
    assert.ok(/if \(_varaLaunch\[kind\] && !_winlinkSessionFromEchocat\) _varaLaunch\[kind\]\.forEchocat = false;/.test(ready), 'a desktop session using it keeps it open');
    const start = fnBody(main, 'winlinkStartSession');
    assert.ok(/_winlinkSessionFromEchocat = VaraProcess\.isEchocatOrigin\(origin\) \|\| !!fromEchocat;/.test(start));
    assert.ok(/origin: 'ECHOCAT device' \}\)\);/.test(main), 'the ECHOCAT Connect is the origin the rule knows');
    assert.ok(/fromEchocat: _winlinkSessionFromEchocat,/.test(fnBody(main, 'winlinkRetryDecide')) && /fromEchocat: !!r\.fromEchocat/.test(fnBody(main, 'winlinkRetryStart')), 'the retry of a phone session is still the phone\'s');
    const end = fnBody(main, 'winlinkEndSession');
    assert.ok(/if \(retryWill\) winlinkRetryTick\(\);\s*else if \(wasActive\) winlinkVaraCloseSoon\(/.test(end), 'after the session, never under a pending retry');
    assert.ok(/winlinkVaraCloseSoon\(/.test(fnBody(main, 'winlinkRetryEnd')));
    assert.ok(/rs\.on\('client-disconnected', \(\) => \{[\s\S]{0,200}winlinkVaraCloseSoon\('the ECHOCAT device disconnected'\)/.test(main));
    const check = fnBody(main, 'winlinkVaraCloseCheck');
    assert.ok(/connected: !!busyWord/.test(check) && /transmitting: winlinkAnyTx\(\)/.test(check) && /retryPending: !!_winlinkRetry/.test(check));
    assert.ok(/winlinkLog\(`closed the \$\{name\} window POTACAT opened for the ECHOCAT session/.test(check), 'one plain log line');
    assert.ok(/_patHoldsVara\[kind\] = null;/.test(check), 'Pat\'s old connection is not reused');
  });

  await test('Settings copy for "Start VARA for me" says what #697 does (release blocker V1)', () => {
    const html = read('renderer/index.html');
    const at = html.indexOf('id="set-vara-autolaunch"');
    assert.ok(at >= 0, 'the setting exists');
    const row = html.slice(html.lastIndexOf('<div class="vara-win-only">', at), html.indexOf('</div>', at) + 6);
    const text = row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.ok(!/never closes it/i.test(text), 'the old "POTACAT never closes it" claim is gone (it is false since #903)');
    assert.ok(/Start VARA for me when a session needs it/.test(text), 'the label keeps its name (error messages point to it)');
    assert.ok(/stays open between sessions/.test(text), 'the normal case: it stays open');
    assert.ok(/POTACAT started for a session begun from ECHOCAT \(phone or web\) is closed again when that session is over/.test(text), 'the one exception, as shouldCloseVara has it');
    assert.ok(/unless a session at this computer has used it since/.test(text), 'a desktop session that used it keeps it open');
    assert.ok(/A VARA you started yourself is never closed/.test(text), 'the operator\'s own VARA');
    // The words match the rule.
    const base = { launchedByUs: true, startedFromEchocat: true, sessionActive: false, retryPending: false, connected: false, transmitting: false };
    assert.strictEqual(V.shouldCloseVara(base).close, true, 'POTACAT\'s own launch for an ECHOCAT session: closed after it');
    assert.strictEqual(V.shouldCloseVara({ ...base, sessionActive: true }).close, false, 'not while the session runs');
    assert.strictEqual(V.shouldCloseVara({ ...base, startedFromEchocat: false }).close, false, 'opened for (or since used by) a desktop session: stays open');
    assert.strictEqual(V.shouldCloseVara({ ...base, launchedByUs: false }).close, false, 'started by the operator: never closed');
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
