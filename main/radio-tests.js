// Test Connection in the rig editor, for every kind of radio but Hamlib (hamlib-test.js). One question, one answer, then the
// saved radio is connected again. Nothing here transmits. main.js lets go of the live radio first: letGoOfRadio().
const { normalizeSerialPath } = require('../lib/serial-path'); // "COM Port 10" -> COM10
const { getModel, modelFromYaesuId, resolveSerialHandshake, holdSerialLinesLow } = require('../lib/rig-models');
const { TcpTransport } = require('../lib/transport');
const { RsBa1Transport } = require('../lib/rsba1-transport');
const { Sculan10Transport } = require('../lib/sculan10-transport');
const { CivCodec } = require('../lib/codecs/civ-codec');
const { probeFlrig } = require('../lib/flrig-transport');
const { probeCommander } = require('../lib/codecs/commander-codec');
const CommanderSequences = require('../lib/commander-sequences');
const SerialHsTrial = require('../lib/serial-hs-trial');
const CatGate = require('../lib/cat-connect-gate'); // why no radio link, said once (#407)
const FreqDots = require('../lib/freq-dots'); // display only: 14.074.00 MHz, the VFO way

module.exports = function startRadioTests({
  ipcMain, settingsOwner, sendCatLog, connectCatSafe, waitForSerialPortFree, resolveCatHostPort, letGoOfRadio,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// One Test Connection probe of a direct-serial CAT radio: open the port with
// the given line settings, ask for the frequency, close. `portError` marks a
// port that would not open (no retry with other settings helps that).
/** @param {{ portPath: string, baudRate?: number, dtrOff?: boolean, rtscts?: boolean, rtsAsserted?: boolean, stopBits?: number, legacy?: boolean }} o */
function probeSerialCat({ portPath, baudRate, dtrOff, rtscts, rtsAsserted, stopBits, legacy }) {
  const { SerialPort } = require('serialport');
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    let bytes = Buffer.alloc(0);
    const port = new SerialPort({
      path: portPath,
      baudRate: baudRate || (legacy ? 4800 : 9600),
      dataBits: 8, stopBits: stopBits === 2 ? 2 : 1, parity: 'none',
      autoOpen: false,
      rtscts: !!rtscts, hupcl: false,
    });
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { port.close(); } catch { /* ignore */ }
      resolve(r);
    };

    let allData = ''; // capture everything for diagnostics

    const timeout = setTimeout(() => {
      const hint = legacy
        ? 'No reply to the frequency read. Check the radio\'s CAT RATE menu matches the baud rate here, and the cable.'
        : allData
          ? `Received data but no valid FA frequency response: ${JSON.stringify(allData.slice(0, 120))}. Check the radio's CAT baud rate and serial settings.`
          : 'No response from radio. Check baud rate and cable.';
      done({ success: false, error: hint });
    }, 5000);

    // Yaesu legacy "read frequency and mode": 00 00 00 00 03, five bytes back
    // (four BCD bytes of 10 Hz, then the mode).
    const legacyRead = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x03]);
    port.on('open', () => {
      // "Asserted, no flow control" (#136): RTS high, DTR low, as the live link opens it.
      if (rtsAsserted) {
        try { port.set({ dtr: false, rts: true }); } catch { /* ignore */ }
      } else if (dtrOff) {
        try { port.set({ dtr: false, rts: !!rtscts }); } catch { /* ignore */ }
      }
      const q = () => port.write(legacy ? legacyRead : 'FA;');
      // Send frequency query immediately, and again after 1s in case startup data interfered
      setTimeout(q, 100);
      setTimeout(() => { if (!settled) q(); }, 1200);
    });

    port.on('data', (chunk) => {
      if (legacy) {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length < 5) return;
        const digits = bytes.slice(0, 4).toString('hex');
        if (!/^\d{8}$/.test(digits)) { done({ success: false, error: `The radio replied, but not with a frequency (${bytes.slice(0, 5).toString('hex')}). Check the radio model.` }); return; }
        done({ success: true, frequency: (parseInt(digits, 10) * 10 / 1e6).toFixed(6) });
        return;
      }
      const text = chunk.toString();
      allData += text;
      buf += text;
      console.log('[serial-cat-test] rx:', JSON.stringify(text));
      // A startup banner may not be semicolon-terminated, so scan the whole
      // stream instead of assuming FA starts a delimited message. Eight
      // digits is the FT-450/FT-2000/FTDX3000/FTDX5000 generation (#107:
      // "FA28074000;" was reported as no valid reply).
      const faMatch = /FA(\d{8,11});/.exec(buf);
      if (!faMatch) return;
      const hz = parseInt(faMatch[1], 10);
      done({ success: true, frequency: (hz / 1e6).toFixed(6) });
    });

    port.on('error', (err) => done({ success: false, error: err.message }));

    port.open((err) => {
      if (err) done({ success: false, error: err.message, portError: true });
    });
  });
}

async function testSerialCat(_e, config) {
  if (config && config.portPath) config.portPath = normalizeSerialPath(config.portPath);
  const { portPath, baudRate } = config;
  // The test opens the port the way the live link will: the rig's RTS line
  // choice (or the model's default) and the model's stop bits. It used to
  // open every radio with flow control off, so a radio whose CAT RTS menu
  // is on never answered the test while the live link worked (W7OSG
  // FTDX101, 1.13.9: "test connection reports that the rig failed to
  // respond ... everything works fine"). The legacy FT-817/818/857/897
  // protocol gets its own 5-byte read; it never answers "FA;".
  const model = getModel(config.model) || null;
  const legacy = !!(model && model.protocol === 'yaesu-legacy');
  const hs = resolveSerialHandshake(model, { serialHandshake: config.serialHandshake });
  // And with the lines the live link holds low (every Yaesu: Test keyed the radio once, stein).
  const dtrOff = holdSerialLinesLow(model, { dtrOff: config.dtrOff });

  // Temporarily disconnect live CAT + kill rigctld to release the serial port
  await letGoOfRadio('serial', 'serial CAT test');

  // Wait for OS to fully release the serial port
  await new Promise((r) => setTimeout(r, 500));

  const first = await probeSerialCat({ portPath, baudRate, dtrOff, rtscts: hs.handshake === 'hardware', rtsAsserted: hs.handshake === 'asserted', stopBits: (model && model.serialStopBits) || 1, legacy });
  if (first.success || first.portError) return first;
  // On Auto, a Kenwood-protocol Yaesu that does not answer with RTS low is
  // tried with RTS/CTS, as the live connect does (#103).
  // Never on a port whose RTS keys PTT: raising it would transmit (#544).
  const trialTarget = { ptt: config.ptt };
  if (hs.source === 'model' && hs.handshake !== 'hardware' && !legacy && SerialHsTrial.trialSkipReason(model, trialTarget) === 'ptt-rts') {
    sendCatLog(SerialHsTrial.pttRtsSkipLine(portPath));
  } else if (hs.source === 'model' && hs.handshake !== 'hardware' && !legacy && SerialHsTrial.trialApplies(model, trialTarget)) {
    await new Promise((r) => setTimeout(r, 300));
    const second = await probeSerialCat({ portPath, baudRate, dtrOff, rtscts: true, stopBits: model.serialStopBits || 1, legacy });
    if (second.success) {
      second.note = model.brand === 'Kenwood'
        ? 'it answered with RTS/CTS flow control. POTACAT keeps it on for this radio once connected; or set RTS line to RTS/CTS flow control.'
        : 'it answered with RTS/CTS flow control: the radio\'s CAT RTS menu is on. POTACAT keeps it on for this radio once connected; or set RTS line to RTS/CTS flow control.';
      return second;
    }
  }
  return first;
}

async function testIcomCiv(_e, config) {
  if (config && config.portPath) config.portPath = normalizeSerialPath(config.portPath);
  const { portPath, baudRate, civAddress } = config;
  const { SerialPort } = require('serialport');

  // Temporarily disconnect live CAT + kill rigctld to release the serial port
  // (a Hamlib rig entry's rigctld holds the COM port: "Access denied", #910)
  await letGoOfRadio('serial', 'Icom CI-V test');

  await new Promise((r) => setTimeout(r, 500));

  return new Promise((resolve) => {
    let settled = false;
    const radioAddr = civAddress || 0x94;
    const ctrlAddr = 0xE0;
    let buf = Buffer.alloc(0);

    const port = new SerialPort({
      path: portPath,
      baudRate: baudRate || 115200,
      dataBits: 8, stopBits: 1, parity: 'none',
      autoOpen: false, rtscts: false, hupcl: false,
    });

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { port.close(); } catch {}
        resolve({ success: false, error: 'No CI-V response. Check baud rate, COM port, and CI-V address.' });
      }
    }, 5000);

    port.on('open', () => {
      try { port.set({ dtr: false, rts: false }); } catch {}
      // Send CI-V frequency read command (0x03)
      const cmd = Buffer.from([0xFE, 0xFE, radioAddr, ctrlAddr, 0x03, 0xFD]);
      setTimeout(() => port.write(cmd), 100);
      setTimeout(() => { if (!settled) port.write(cmd); }, 1500);
    });

    port.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Scan for complete CI-V frames
      while (buf.length >= 6) {
        let preamble = -1;
        for (let i = 0; i < buf.length - 1; i++) {
          if (buf[i] === 0xFE && buf[i + 1] === 0xFE) { preamble = i; break; }
        }
        if (preamble === -1) { buf = Buffer.alloc(0); return; }
        if (preamble > 0) buf = buf.slice(preamble);
        const fdIdx = buf.indexOf(0xFD, 4);
        if (fdIdx === -1) return;
        const body = buf.slice(2, fdIdx);
        buf = buf.slice(fdIdx + 1);
        if (body.length < 3) continue;
        const toAddr = body[0];
        const cmd = body[2];
        const payload = body.slice(3);
        // Only process frames addressed to us
        if (toAddr !== ctrlAddr) continue;
        // Frequency response (cmd 0x03)
        if (cmd === 0x03 && payload.length >= 5 && !settled) {
          let hz = 0, mult = 1;
          for (let i = 0; i < 5; i++) {
            hz += ((payload[i] >> 4) * 10 + (payload[i] & 0x0F)) * mult;
            mult *= 100;
          }
          settled = true;
          clearTimeout(timeout);
          try { port.close(); } catch {}
          resolve({ success: true, frequency: (hz / 1e6).toFixed(6) });
          return;
        }
        // NAK — wrong address or unsupported command
        if (cmd === 0xFA && !settled) {
          settled = true;
          clearTimeout(timeout);
          try { port.close(); } catch {}
          resolve({ success: false, error: 'Radio rejected command (NAK). Check CI-V address matches your radio model.' });
          return;
        }
      }
    });

    port.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timeout); resolve({ success: false, error: err.message }); }
    });

    port.open((err) => {
      if (err && !settled) { settled = true; clearTimeout(timeout); resolve({ success: false, error: err.message }); }
    });
  });
}

async function testCivTcp(_e, config) {
  const { host, port, civAddress } = config || {};

  // Temporarily disconnect live CAT to avoid two clients driving the rig.
  await letGoOfRadio('network', 'CI-V TCP test');
  await new Promise((r) => setTimeout(r, 500));

  return new Promise((resolve) => {
    let settled = false;
    const transport = new TcpTransport();
    const model = { brand: 'Icom', protocol: 'civ', civAddr: civAddress || 0x94, caps: {}, cw: {} };
    const codec = new CivCodec(model, (data) => transport.write(data));

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { transport.disconnect(); } catch {}
      resolve(result);
    };

    const timeout = setTimeout(() => {
      finish({ success: false, error: 'No CI-V response. Check host, TCP port, CI-V address, and that this endpoint is a raw CI-V TCP bridge.' });
    }, 6000);

    transport.on('data', (chunk) => codec.onData(chunk));
    transport.on('connect', () => {
      setTimeout(() => codec.getFrequency(), 100);
      setTimeout(() => { if (!settled) codec.getFrequency(); }, 1500);
    });
    transport.on('error', (err) => {
      finish({ success: false, error: err.message || String(err) });
    });
    codec.on('frequency', (hz) => {
      finish({ success: true, frequency: (hz / 1e6).toFixed(6) });
    });
    codec.on('error', (err) => {
      finish({ success: false, error: err.message || 'CI-V NAK' });
    });

    transport.connect({
      host: String(host || '').trim() || '127.0.0.1',
      port: parseInt(port, 10) || 50001,
    });
  });
}

// Yaesu SCU-LAN10 (experimental): log in, ask ID; and FA;, report what
// came back. The log lines it gathers are what a tester sends us; the
// transport never logs the password.
async function testYaesuLan(_e, config) {
  const { host, port, username, password } = config || {};
  if (!String(host || '').trim()) return { success: false, error: 'Enter the SCU-LAN10 address first (factory default 192.168.49.1).' };
  await letGoOfRadio('lan', 'Yaesu LAN test');
  const t = new Sculan10Transport();
  const logs = [];
  t.on('log', (m) => { logs.push(m); sendCatLog(m); });
  try {
    const result = await new Promise((resolve) => {
      const got = {};
      const finish = (r) => { clearTimeout(timer); resolve(r); };
      const timer = setTimeout(() => finish(got.sessionId != null
        ? { success: true, sessionId: got.sessionId, id: got.id || null, frequency: got.frequency || null, note: 'Logged in, but the radio did not answer ID; or FA; within 3 s.' }
        : { success: false, error: 'No answer within 8 s.' }), 8000);
      t.on('error', (err) => finish({ success: false, error: String(err.message || err).replace(/^SCU-LAN10: /, '') }));
      t.on('connect', () => {
        got.sessionId = t.sessionId;
        t.write('ID;FA;');
        setTimeout(() => finish({ success: true, sessionId: got.sessionId, id: got.id || null, frequency: got.frequency || null }), 3000);
      });
      t.on('data', (buf) => {
        const text = buf.toString('latin1');
        let m;
        if ((m = text.match(/^ID(\d{4});?$/))) got.id = m[1];
        if ((m = text.match(/^FA(\d{9,11});?$/))) got.frequency = (parseInt(m[1], 10) / 1e6).toFixed(6);
        if (got.id && got.frequency) finish({ success: true, sessionId: got.sessionId, id: got.id, frequency: got.frequency });
      });
      t.connect({ host: String(host).trim(), basePort: Number(port) || 50000, username, password, loginTimeoutMs: 5000 });
    });
    const radio = modelFromYaesuId(result.id);
    return { ...result, radio, logs: logs.slice(-30) };
  } finally {
    t.disconnect();
  }
}

const uniq = (items) => {
  const seen = new Set();
  return items.filter((item) => {
    const n = Number(item);
    if (!Number.isFinite(n) || n < 0 || n > 0xff || seen.has(n)) return false;
    seen.add(n);
    return true;
  });
};
const ICOM_PROBE_ADDRS = [
  0x00, // CI-V broadcast/default probe.
  0x98, // IC-7610
  0x94, // IC-7300
  0xB6, // IC-7300 MK II
  0xB2, // IC-7760
  0xA4, // IC-705
  0xA2, // IC-9700
  0x8E, // IC-7851
  0x96, // IC-7850
  0x88, // IC-7100
  0x7A, // IC-7600
  0x76, // IC-7200
];
async function testIcomNetwork(_e, config) {
  const { host, controlPort, civPort, username, password, civAddress } = config || {};

  if (!String(host || '').trim()) {
    return { success: false, error: 'Host/IP is required.' };
  }

  // Temporarily disconnect live CAT to avoid two clients driving the rig.
  await letGoOfRadio('network', 'Icom Network test');
  await new Promise((r) => setTimeout(r, 500));

  return new Promise((resolve) => {
    let settled = false;
    let civStreamReady = false;
    let activeProbeAddr = civAddress || 0x94;
    const probeTimers = [];
    const transport = new RsBa1Transport();
    const model = { brand: 'Icom', protocol: 'civ', civAddr: civAddress || 0x94, caps: {}, cw: {} };
    const codec = new CivCodec(model, (data) => transport.write(data));
    const logs = [];

    let probeAddrs = uniq([civAddress || 0x94, ...ICOM_PROBE_ADDRS]);
    let radioName = null;

    const recordLog = (msg) => {
      if (!msg) return;
      logs.push(String(msg));
      if (logs.length > 40) logs.shift();
    };

    const failureForError = (err) => {
      const code = err && err.code;
      let message = (err && err.message) || String(err || 'unknown error');
      if (code === 'RSBA1_NO_IAMHERE') {
        message += ' Try the radio numeric IPv4 address instead of the hostname, fully quit any other POTACAT/RS-BA1/wfview/USB-CAT controller that may be occupying the radio, confirm Network Control/RS-BA1 is enabled on the radio, confirm UDP control port 50001, and make sure macOS/Windows firewall is not blocking the UDP reply. Credentials are not being checked yet.';
      } else if (code === 'RSBA1_DNS_FAILED') {
        message += ' Try entering the radio numeric IPv4 address directly.';
      } else if (code === 'RSBA1_NO_CIV_IAMHERE') {
        message += ' Login worked, but the CI-V UDP stream did not open. Check the radio CI-V/network data port settings or try setting the CI-V port explicitly.';
      }
      const tail = logs.slice(-12);
      if (code && String(code).startsWith('RSBA1_') && logs.length) {
        const head = logs.slice(0, 8);
        const diagnosticLines = head.length + tail.length < logs.length
          ? [...head, '...', ...tail]
          : logs.slice();
        message += `\nDiagnostics:\n${diagnosticLines.join('\n')}`;
      }
      return { success: false, error: message, code: code || null, logs: tail };
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      probeTimers.forEach((t) => clearTimeout(t));
      try { transport.disconnect(); } catch {}
      resolve(result);
    };

    const timeout = setTimeout(() => {
      const tail = logs.slice(-12);
      const tried = probeAddrs.map((addr) => `0x${addr.toString(16).toUpperCase().padStart(2, '0')}`).join(', ');
      const hint = civStreamReady
        ? `RS-BA1 connected, but the radio did not answer CI-V frequency probes (${tried}). Check the radio CI-V address, CI-V Transceive setting, and whether Network CI-V allows remote control.`
        : 'No RS-BA1/CI-V response before the CI-V stream opened. Check Network Control, UDP ports, username/password, and CI-V address.';
      finish({ success: false, error: hint, logs: tail });
    }, 22000);

    transport.on('log', recordLog);
    transport.on('data', (chunk) => codec.onData(chunk));
    // The Capabilities packet names the radio and its CI-V address; probe
    // that first so the common case answers on the first frame.
    transport.on('radio-info', (info) => {
      const reported = Number(info && info.civAddress);
      if (info && info.name) radioName = String(info.name);
      if (Number.isInteger(reported) && reported > 0 && reported !== 0xE0 && reported <= 0xFF) {
        probeAddrs = uniq([reported, ...probeAddrs]);
        recordLog(`[rsba1/test] radio reports CI-V address 0x${reported.toString(16).toUpperCase().padStart(2, '0')}${radioName ? ` (${radioName})` : ''}`);
      }
    });
    transport.on('connect', () => {
      civStreamReady = true;
      const probeStartMs = 1200;
      const probeIntervalMs = 550;
      const probeRounds = 2;
      for (let round = 0; round < probeRounds; round++) {
        probeAddrs.forEach((addr, idx) => {
          const offset = (round * probeAddrs.length + idx) * probeIntervalMs;
          probeTimers.push(setTimeout(() => {
            if (settled) return;
            activeProbeAddr = addr;
            codec.setRadioAddress(addr);
            recordLog(`[rsba1/test] probing CI-V address 0x${addr.toString(16).toUpperCase().padStart(2, '0')} (round ${round + 1})`);
            codec.getFrequency();
          }, probeStartMs + offset));
        });
      }
    });
    transport.on('error', (err) => {
      finish(failureForError(err));
    });
    codec.on('frequency', (hz, meta = {}) => {
      const responseAddr = meta.fromAddr != null ? meta.fromAddr : activeProbeAddr;
      finish({
        success: true,
        frequency: (hz / 1e6).toFixed(6),
        civAddress: responseAddr,
        probedAddress: activeProbeAddr,
        radioName,
      });
    });
    codec.on('error', (err) => {
      finish({ success: false, error: err.message || 'CI-V NAK' });
    });

    transport.connect(/** @type {any} */ ({
      host: String(host || '').trim(),
      controlPort: parseInt(controlPort, 10) || 50001,
      civPort: parseInt(civPort, 10) || null,
      username: username || '',
      password: password || '',
      compName: 'POTACAT-Test',
      timeoutMs: 18000,
    }));
  });
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // A passing test while WSJT-X Mode holds the radio says that POTACAT will
  // not keep the link (#407); the rig editor shows result.wsjtxNote.
  const withWsjtxTestNote = (result) => CatGate.withWsjtxTestNote(settings, result);
  // Every connection test below disconnects the live link to free the port
  // and, until 2026-10-02, never put it back: a PASSING test was followed by
  // "Radio not connected - check the USB/serial link" until Settings were
  // saved, which reads as "the test lied" (KF0TDB, FT-991A). After the test,
  // pass or fail, reconnect the SAVED rig, once the test has let go of the
  // port. (test-hamlib restores its own rigctld.)
  const handleCatTest = (name, label, fn) => ipcMain.handle(name, async (e, config) => {
    try { return withWsjtxTestNote(await fn(e, config)); }
    finally {
      // Not awaited: the operator sees the result now, the reconnect follows.
      // A serial test waits for Windows to really release the port first
      // (waitForSerialPortFree, the K5AWJ race).
      // WSJT-X Mode is honoured here as on every other connect path: the
      // test proves the cable and settings, it does not take the radio from
      // WSJT-X for the rest of the session (#407). The result says so.
      const testedPath = config && (config.portPath || config.path);
      (async () => {
        await new Promise((r) => setTimeout(r, 300));
        if (testedPath) await waitForSerialPortFree(testedPath, 3000);
        const next = CatGate.afterCatTest(settings);
        if (next === 'reconnect') connectCatSafe(label + ' finished');
        else if (next === 'wsjtx') sendCatLog(`[CAT] ${label} finished. ` + CatGate.wsjtxTestNote());
      })().catch(() => {});
    }
  });

  handleCatTest('test-serial-cat', 'serial CAT test', testSerialCat);
  handleCatTest('test-icom-civ', 'Icom CI-V test', testIcomCiv);
  handleCatTest('test-civ-tcp', 'CI-V over TCP test', testCivTcp);
  handleCatTest('test-yaesu-lan', 'Yaesu LAN test', testYaesuLan);
  handleCatTest('test-icom-network', 'Icom network test', testIcomNetwork);

  // Rig editor "Test Connection" for an flrig rig: one probe, no live
  // connection touched (flrig takes any number of clients).
  ipcMain.handle('test-flrig', async (_e, config) => {
    const c = config || {};
    const { host, port } = resolveCatHostPort({ host: c.host, port: c.port }, 12345, 'flrig test');
    const r = await probeFlrig({ host, port });
    if (!r.ok) return { success: false, error: r.error };
    const radio = r.xcvr
      ? `${r.xcvr}, ${FreqDots.hzMhz(r.freqHz)} ${r.mode}`
      : 'no transceiver online in flrig yet (Config > Setup > Transceiver, then Init)';
    return { success: true, version: r.version, xcvr: r.xcvr, frequency: r.freqHz, mode: r.mode, modes: r.modes,
      message: `Connected! flrig ${r.version}: ${radio}` };
  });

  // Rig editor "Test Connection" for a DXLab Commander rig: one CmdGetFreq +
  // CmdSendMode on a separate socket, no live connection touched. Each of the
  // three outcomes gets its own words: nothing on the port, Commander with no
  // radio (.000), or the radio's frequency and mode.
  ipcMain.handle('test-commander', async (_e, config) => {
    const c = config || {};
    const { host, port } = resolveCatHostPort({ host: c.host, port: c.port }, CommanderSequences.DEFAULT_PORT, 'DXLab Commander test');
    const r = await probeCommander({ host, port });
    if (!r.ok) return { success: false, error: r.error };
    if (r.noRadio) {
      return { success: false, commander: true,
        error: 'DXLab Commander answered, but it has no radio (frequency .000). Check that Commander is connected to your transceiver.' };
    }
    return { success: true, frequency: r.freqHz, mode: r.mode,
      message: `Connected! DXLab Commander: ${FreqDots.hzMhz(r.freqHz)} ${r.mode || '(mode not reported)'}` };
  });
}

return { register };
};
