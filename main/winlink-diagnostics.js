// Winlink diagnostics: the modem's own logs, the session's audio meters and the optional recording. It listens; it never keys or sends.
const fs = require('fs');
const path = require('path');
const WinlinkDiag = require('../lib/winlink-diag');
const WinlinkOutcome = require('../lib/winlink-outcome');

module.exports = function startWinlinkDiagnostics({
  settingsOwner, winlinkPaths, winlinkLog, saveSettings, winlinkIpAudioRoute, winlinkAudioRouteName, winlinkSummariesLoad, _winlinkSummaries,
  modemBridge, currentWinlinkAudio, currentLinkStory, keepAudioSummary,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// ── Winlink diagnostics (#295; docs/ardop-macos-plan.md layer L5) ─────────────
// The modem's own story in the session log (ardopcf writes it only to its
// debug file), the audio's health per session, and an optional one-session
// recording of the audio crossing the modem socket. lib/winlink-diag.js.
let _ardopTail = null;
function newestModemLog(prefix) {
  try {
    const dir = winlinkPaths().ardopLogs;
    const files = fs.readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.log'))
      .map((n) => ({ f: path.join(dir, n), t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    return files.length ? files[0].f : null;
  } catch { return null; }
}
/** Follow ardopcf's debug log from its current end; each event that matters becomes one [Winlink] ardop: line. */
function startArdopTail() {
  stopArdopTail();
  const t = { file: null, pos: 0, carry: '', log: new WinlinkDiag.ModemEventLog(), timer: null };
  const pick = () => {
    const f = newestModemLog('ARDOPDebug');
    if (f && f !== t.file) { t.file = f; try { t.pos = fs.statSync(f).size; } catch { t.pos = 0; } t.carry = ''; }
  };
  pick();
  const read = () => {
    if (!t.file) { pick(); if (!t.file) return; }
    let size;
    try { size = fs.statSync(t.file).size; } catch { return; }
    if (size < t.pos) t.pos = 0;
    if (size === t.pos) {
      // ardopcf starts a new file at midnight UTC: follow it from its start.
      const f = newestModemLog('ARDOPDebug');
      if (f && f !== t.file) { t.file = f; t.pos = 0; t.carry = ''; }
      return;
    }
    const len = Math.min(size - t.pos, 256 * 1024);
    const b = Buffer.alloc(len);
    let fd = null;
    try { fd = fs.openSync(t.file, 'r'); fs.readSync(fd, b, 0, len, t.pos); } catch { return; } finally { if (fd != null) try { fs.closeSync(fd); } catch {} }
    t.pos += len;
    const lines = (t.carry + b.toString('utf8')).split(/\r?\n/);
    t.carry = lines.pop();
    const now = Date.now();
    for (const l of lines) {
      const ev = WinlinkDiag.classifyArdopDebugLine(l);
      if (ev && currentLinkStory()) currentLinkStory().note(ev); // its last state, and which side ended the link (#425)
      if (ev && !ev.quiet) for (const o of t.log.feed(ev, now)) winlinkLog('ardop: ' + o);
    }
  };
  t.read = read;
  t.timer = setInterval(read, 500);
  _ardopTail = t;
}
function stopArdopTail() {
  const t = _ardopTail;
  _ardopTail = null;
  if (!t) return;
  clearInterval(t.timer);
  try { t.read(); } catch {}
  for (const o of t.log.flush()) winlinkLog('ardop: ' + o);
}

let _winlinkRec = null;
let _winlinkAudioDiagOn = false;
function winlinkAudioDiagStart() {
  if (!currentWinlinkAudio()) return;
  _winlinkAudioDiagOn = true;
  currentWinlinkAudio().resetMeters();
  const rate = currentWinlinkAudio().modemRate;
  if (winlinkIpAudioRoute()) winlinkLog(`audio: ${winlinkAudioRouteName()}, no sound card; modem side ${rate} samples/s`);
  else winlinkLog(`audio: capture "${modemBridge.captureLabel || 'unknown'}" at ${modemBridge.sampleRate || '?'} Hz, playback "${modemBridge.playbackLabel || 'unknown'}" at ${modemBridge.playbackSampleRate || '?'} Hz; modem side ${rate} samples/s`);
  if (settings.winlinkRecordModemAudio) {
    _winlinkRec = { rx: new WinlinkDiag.PcmRecorder({ rate, seconds: 30 }), tx: new WinlinkDiag.PcmRecorder({ rate, seconds: 30 }), at: new Date() };
    currentWinlinkAudio().tap = {
      rx: (b) => { const r = _winlinkRec; if (r && r.rx.push(b) && r.tx.full) winlinkRecordingSave('30 seconds each way'); },
      tx: (b) => { const r = _winlinkRec; if (r && r.tx.push(b) && r.rx.full) winlinkRecordingSave('30 seconds each way'); },
    };
    winlinkLog('recording what the modem hears and sends, 30 seconds each (Settings > Station > Winlink)');
  }
}
function winlinkRecordingSave(why) {
  const r = _winlinkRec;
  _winlinkRec = null;
  if (currentWinlinkAudio()) currentWinlinkAudio().tap = null;
  if (!r) return;
  const dir = winlinkPaths().ardopLogs;
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const stamp = r.at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  const saved = [];
  for (const [k, name] of [['rx', 'modem-hears'], ['tx', 'modem-sends']]) {
    if (!r[k].count) continue;
    const f = path.join(dir, `${name}-${stamp}.wav`);
    try { fs.writeFileSync(f, r[k].toWav()); saved.push(`${path.basename(f)} (${(r[k].count / r[k].rate).toFixed(1)} s)`); }
    catch (e) { winlinkLog(`could not save the modem recording: ${e.message}`); }
  }
  settings.winlinkRecordModemAudio = false; // one session only
  try { saveSettings(settings); } catch {}
  winlinkLog(saved.length
    ? `modem audio recorded (${why}): ${saved.join(', ')}, in the Winlink folder's ardop-logs; the recording setting is off again`
    : 'modem audio recording: no audio crossed the modem link, nothing saved');
}
function winlinkAudioDiagEnd() {
  if (!_winlinkAudioDiagOn) return;
  _winlinkAudioDiagOn = false;
  if (_winlinkRec) winlinkRecordingSave('the session ended');
  if (!currentWinlinkAudio()) return;
  const rate = currentWinlinkAudio().modemRate;
  const summary = WinlinkDiag.audioSummaryText({ rx: currentWinlinkAudio().rxMeter.snapshot(rate), tx: currentWinlinkAudio().txMeter.snapshot(rate), rxDropped: currentWinlinkAudio().stats.rxDropped, rate });
  keepAudioSummary(summary);
  winlinkLog(summary);
}

// Dire Wolf's recent output, for Report a Bug (its frames also go to the session log, capped).
const _direwolfRing = [];
function direwolfRingPush(line) {
  _direwolfRing.push(String(line).slice(0, 300));
  if (_direwolfRing.length > 400) _direwolfRing.shift();
}

/** The modem's own logs for Report a Bug: ardopcf's last run, Dire Wolf's last lines, any recordings. */
function winlinkModemReport() {
  winlinkSummariesLoad(); // after a restart the sessions from before it are still reported (#425)
  const out = { ardop: null, ardopSession: null, direwolf: null, recordings: [], sessions: WinlinkOutcome.summaryLines(_winlinkSummaries) };
  const recent = (f) => { try { return Date.now() - fs.statSync(f).mtimeMs < 2 * 24 * 3600 * 1000; } catch { return false; } };
  const dbg = newestModemLog('ARDOPDebug');
  if (dbg && recent(dbg)) { try { out.ardop = { file: path.basename(dbg), ...WinlinkDiag.ardopReportTail(fs.readFileSync(dbg, 'utf8')) }; } catch {} }
  const ses = newestModemLog('ARDOPSession');
  if (ses && recent(ses)) { try { out.ardopSession = { file: path.basename(ses), ...WinlinkDiag.lastArdopRun(fs.readFileSync(ses, 'utf8'), { maxLines: 60, maxChars: 5000, keepDebug: true }) }; } catch {} }
  if (_direwolfRing.length) out.direwolf = WinlinkDiag.capTail(_direwolfRing, { maxLines: 120, maxChars: 9000 });
  try {
    const dir = winlinkPaths().ardopLogs;
    out.recordings = fs.readdirSync(dir).filter((n) => /^modem-(hears|sends)-.*\.wav$/.test(n) && recent(path.join(dir, n))).sort().slice(-4);
  } catch {}
  return out;
}

return {
  startArdopTail, stopArdopTail, winlinkAudioDiagStart, winlinkAudioDiagEnd, direwolfRingPush, winlinkModemReport,
};
};
