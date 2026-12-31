// ECHOCAT message that asks this PC for its part of a bug report.
// The handler is attached to every new server through onRemoteServer (main.js).
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatDiagnostics({
  onRemoteServer, gatherDesktopDiagnostic, appendDiagnosticLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // Unified Bug Report: the mobile app requests a desktop snapshot to fill
  // the DESKTOP section of a shared report (see work/.../desktop-request-
  // diagnostic-responder.md). Guest gating already happened in the server;
  // here we gather live state and reply. ALWAYS reply (even on error) so the
  // phone doesn't strand on its 5s timeout.
  remoteServer.on('request-diagnostic', ({ requestId, redact }) => {
    try {
      remoteServer.sendDiagnosticSnapshot(gatherDesktopDiagnostic(requestId, redact));
    } catch (err) {
      try { appendDiagnosticLog('diagnostic.log', `[diag] gather failed: ${err.message || err}`); } catch {}
      remoteServer.sendDiagnosticSnapshot({
        type: 'diagnostic-snapshot', requestId: requestId || '', source: 'desktop',
        error: String((err && err.message) || err),
      });
    }
  });
});

return {};
};
