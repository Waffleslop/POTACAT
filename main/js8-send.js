// Sending a JS8 message: queue it, or let it wait behind the one going out, and say what was dropped (#1429).
const PassEnforcementLib = require('../lib/pass-enforcement');

module.exports = function startJs8Send({
  js8Addr, sendCatLog, js8Engine, onAirCall, js8AutoPickQuietFreq, js8PushThreads, js8PushStatus, now,
}) {
/**
 * Transmit. Composes the directed form, hands the text to the engine's
 * frame queue, and arms TX — the engine fires each frame at a period
 * boundary through the standard dispatch (radio-owner, SWR guard,
 * wrong-band guard, every audio route).
 */
function js8Transmit(text, to) {
  const t = js8Addr.composeDirected(to, text);
  const refuse = (why) => {
    sendCatLog('[JS8] TX refused: ' + why);
    return { ok: false, error: why, text: t };
  };
  const { passLease, radioOwner, settings } = now();
  const eng = js8Engine();
  if (!eng) return refuse('JS8 is not running. Start JTCAT in JS8 mode first.');
  if (!onAirCall()) return refuse(passLease ? PassEnforcementLib.NO_CALL_TEXT : 'Set your callsign in Settings first.');
  if (radioOwner !== 'none' && radioOwner !== 'jtcat') {
    return refuse(`the radio is busy (${radioOwner}).`);
  }
  eng.setStation({ call: onAirCall(), grid: settings.grid });
  // A message going out is never cut short: this one follows it (#1429).
  const waiting = eng.txMidMessage;
  // A CQ is a broadcast (no addressee) — pick a clear offset like FT8 does.
  // Directed messages stay on the current offset (a QSO shouldn't wander),
  // and so does one that waits: the message on the air must not move.
  if (!waiting && !to && /^\s*CQ\b/i.test(String(text || ''))) js8AutoPickQuietFreq(eng);
  const { frames, full } = waiting ? eng.holdTxText(t) : { frames: eng.setTxText(t) };
  if (full) return refuse('Three messages are already waiting. Send it again when one has gone out, or press Halt to stop them all.');
  if (!frames) return refuse('nothing in that message can be encoded.');
  if (!waiting) eng._txEnabled = true;
  const sub = eng.submode;
  sendCatLog(`[JS8] ${waiting ? 'waiting for the message going out, then' : 'queued'} ${frames} frame${frames > 1 ? 's' : ''} (~${frames * sub.period}s of air time): ${t}`);
  if (!waiting) recordSent(t); // one that waits joins the conversation when it starts
  js8PushStatus();
  return { ok: true, text: t, frames, waiting };
}

function recordSent(text) {
  const rec = now().js8Threads.recordOutgoing(text);
  if (rec.threadId) js8PushThreads(rec.threadId);
}

/** Follow an engine's waiting messages: one starts, or they are dropped. */
function js8WatchWaiting(engine) {
  engine.removeAllListeners('js8-tx-waited-start');
  engine.removeAllListeners('js8-tx-dropped');
  engine.on('js8-tx-waited-start', ({ message }) => { try { recordSent(message); } catch (err) { failed(err); } });
  // These run inside the slot clock, Halt, the SWR guard and the end of a Guest
  // Pass: telling the windows must never stop those.
  engine.on('js8-tx-dropped', (d) => { try { tellDropped(d); } catch (err) { failed(err); } });
}
function failed(err) { sendCatLog('[JS8] a waiting message: the windows could not be told: ' + (err && err.message || err)); }
function tellDropped(d) {
  const { js8PopoutWin, remoteServer } = now();
  const r = { ok: false, error: d.text };
  sendCatLog(`[JS8] ${r.error}${d.messages.length ? ' (' + d.messages.join(' | ') + ')' : ''}`);
  if (js8PopoutWin && !js8PopoutWin.isDestroyed()) js8PopoutWin.webContents.send('js8call-send-result', r);
  if (remoteServer && d.phone) remoteServer.sendJs8SendResult(r);
  js8PushStatus();
}

/** Drop what waits (lib/js8-engine.js dropTx); nothing to do when JS8 is off. Never throws. */
function js8DropTx(reason, opts) {
  try {
    const eng = js8Engine();
    if (eng) eng.dropTx(reason, opts);
  } catch (err) { failed(err); }
}

return { js8Transmit, js8WatchWaiting, js8DropTx };
};
