// A CW macro's variables for the windows and devices that do not hold them: asked of the main window at each send.
const CwMacroVars = require('../lib/cw-macro-vars');
const CwRemoteExpand = require('../lib/cw-remote-expand');
const JtcatParser = require('../renderer/jtcat-parser');

module.exports = function startCwMacroVars({
  windows, typedCalls, qrz, sendCatLog, sendCwTextToRadio, getTunedSpot,
}) {
let win = null;
windows.watch('main', (w) => { win = w; });

const asker = CwMacroVars.createAsker({
  send: (id, call) => {
    if (!win || win.isDestroyed()) return false;
    win.webContents.send('cw-macro-vars-ask', id, call);
    return true;
  },
});
const device = CwMacroVars.createDeviceSender({ ask: asker.ask, log: sendCatLog });

// The callsign being worked: typed most recently on any surface, else the
// desktop's tuned spot.
function cwCallInUse() {
  const spot = getTunedSpot();
  const tuned = spot && Array.isArray(spot.ops) && spot.ops[0];
  return typedCalls.current() || (tuned && tuned.callsign) || '';
}

/**
 * Fill {call}/{op_firstname}/{state} left in CW text from a device (the
 * mobile app sends macros unexpanded; ECHOCAT Web expands its own). Name and
 * state come from the QRZ cache only, never a fresh lookup: CW must not wait
 * on the network. (N4RDX 2026-10-11)
 */
function expandRemoteCwText(text) {
  if (!CwRemoteExpand.hasPlaceholders(text)) return text;
  const call = cwCallInUse();
  let info = null;
  try { info = call && qrz && qrz._cache ? qrz._cache.get(JtcatParser.baseCall(call)) : null; } catch {}
  const r = CwRemoteExpand.expandRemoteCw(text, {
    call,
    opFirstname: info ? (info.nickname || info.fname || '') : '',
    state: info ? (info.state || '') : '',
  });
  if (r.missingCall) sendCatLog('[CW] Macro {call} had no callsign: nothing typed in a callsign field and no tuned spot on the desktop. Sent without it.');
  return r.text;
}

/** CW text from an ECHOCAT device: every variable filled, then keyed. tell: a message back to that device, when it is not sent. */
function sendDeviceCwText(text, live, tell) {
  return device.send(expandRemoteCwText(text), cwCallInUse(), (t) => sendCwTextToRadio(t, { live: !!live, fromRemote: true }),
    (why) => { if (tell) tell({ type: 'tune-blocked', reason: why }); });
}

function register(ipcMain) {
  ipcMain.on('cw-macro-vars-answer', (e, id, vars) => {
    if (win && !win.isDestroyed() && e.sender === win.webContents) asker.answer(id, vars);
  });
  // The VFO window: the same values its macros get in the main window.
  ipcMain.handle('cw-macro-vars', (_e, call) => asker.ask(call));
}

return { register, sendDeviceCwText, stopDeviceCwText: device.stop };
};
