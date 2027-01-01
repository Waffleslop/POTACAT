// The other addresses a phone can reach this shack at (Tailscale, Cloud), told to the ECHOCAT server.

module.exports = function startAltHosts({ getSettings, sendCatLog, getRemoteServer, getCloudTunnel }) {
// Alternate-host fan-out (Part B of tap-to-pair + tsHost handoff).
// RemoteServer rides the resulting tsHost/cloudHost on every
// auth-ok and POST /api/pair* response, plus pushes an 'alt-hosts'
// typed message whenever they change. main.js is the source of
// truth — Tailscale state is read via lib/remote-server's
// tailscaleStatus() shell-out + lib/cloud-tunnel's getCloudHost().
// Recomputed at startup, on cloudTunnel 'change', and every 10 min.
let _altHostsNoteLogged = '';
async function _refreshAltHosts() {
  if (!getRemoteServer()) return;
  let tsHost = '';
  let tsIp = '';
  try {
    const { refreshTailscaleStatus, tailscaleProbeState, tailnetIpFromInterfaces, summarizeTailscaleProbe } = require('../lib/remote-server');
    const ts = await refreshTailscaleStatus();
    // The CLI is not the only evidence. A tailnet address on an interface
    // means this PC is on a tailnet whatever the CLI said, and that
    // address is what a phone dials (pinned, so no name is needed). Before
    // this, a Linux shack whose `tailscale` command POTACAT could not run
    // published no Tailscale leg at all: pairing worked on the LAN and
    // nowhere else, and nothing said why.
    if (!(ts && ts.loggedIn)) {
      const ifIp = tailnetIpFromInterfaces();
      if (ifIp) {
        const port = getSettings().remotePort || 7300;
        tsIp = ifIp + ':' + port;
        const probe = tailscaleProbeState();
        const why = ts ? `Tailscale reports ${ts.backendState || 'not running'}` : `POTACAT could not run the tailscale command (${summarizeTailscaleProbe(probe) || probe.error || 'not found'})`;
        const line = `[alt-hosts] This PC is on a Tailscale network at ${ifIp}, but ${why}. Phones and other POTACATs will reach it at ${tsIp}; for its MagicDNS name as well, make the tailscale command available to POTACAT.`;
        if (line !== _altHostsNoteLogged) { _altHostsNoteLogged = line; sendCatLog(line); }
      }
    }
    if (ts && ts.loggedIn && ts.hostname) {
      const port = getSettings().remotePort || 7300;
      tsHost = ts.hostname.replace(/\.$/, '') + ':' + port;
      // Ship the raw tailnet address alongside the MagicDNS name.
      // tsHost alone made the whole Tailscale leg contingent on the
      // PHONE resolving tailnet DNS, which it does not do when the
      // Tailscale app isn't set to accept DNS — and the failure was
      // indistinguishable from an offline desktop, because the phone
      // just saw a name that went nowhere (LZ3AW, six weeks). This
      // needs no DNS, and pinned dials skip hostname verification.
      if (ts.ip4) tsIp = ts.ip4 + ':' + port;
      // MagicDNS off is worth saying out loud: tsHost is then a name
      // nothing on the tailnet can resolve. We still publish it (a
      // phone with a hosts entry or its own resolver may cope) but
      // tsIp is what will actually carry the connection.
      if (!ts.magicDNS) {
        sendCatLog('[alt-hosts] Tailscale MagicDNS is disabled in this tailnet — '
          + (tsIp
            ? `phones will reach this machine at ${tsIp} instead of ${tsHost}.`
            : `${tsHost} will not resolve on your phone. Enable MagicDNS at https://login.tailscale.com/admin/dns (DNS -> MagicDNS).`));
      }
    }
  } catch (err) {
    // Tailscale CLI not present is the common case — log debug only.
    if (err && err.message) console.log('[alt-hosts] tailscale lookup:', err.message);
  }
  const cloudHost = (getCloudTunnel() && typeof getCloudTunnel().getCloudHost === 'function') ? (getCloudTunnel().getCloudHost() || '') : '';
  try { getRemoteServer().setAltHosts({ tsHost, tsIp, cloudHost }); } catch {}
}

return { _refreshAltHosts };
};
