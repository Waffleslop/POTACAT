// ECHOCAT messages that look a station up for a device: its name and place, and the Contact details card.
// Nothing here writes the log.
// Each handler is attached to every new server through onRemoteServer (main.js).
const ContactCard = require('../lib/contact-card'); // the Contact details window (Discord "Jump", 2026-11-23)

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatLookups({
  onRemoteServer, getSettings, getCtyDb, qrz, resolveCallsign, contactCardData, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // QRZ lookup from ECHOCAT (for CW macro {op_firstname})
  remoteServer.on('qrz-lookup', async ({ callsign }) => {
    const settings = getSettings();
    if (!callsign || !qrz.configured || !settings.enableQrz) {
      remoteServer.sendToClient({ type: 'qrz-result', callsign, fname: '', state: '' });
      return;
    }
    try {
      const data = await qrz.lookup(callsign);
      const fname = data ? (data.nickname || data.fname || '') : '';
      const state = data ? (data.state || '') : '';
      remoteServer.sendToClient({ type: 'qrz-result', callsign, fname, state });
    } catch {
      remoteServer.sendToClient({ type: 'qrz-result', callsign, fname: '', state: '' });
    }
  });

  // QSO detail view on the phone (Casey 2026-11-27): the same model the
  // Contact details window draws, built the same way, for one device. The
  // phone asks Open-Meteo itself, so no weather here. Never writes the log.
  remoteServer.on('get-contact-card', async ({ call, idx, identity, reply }) => {
    const req = ContactCard.openRequest({ call, idx, identity });
    if (!req) { reply({ ok: false, error: 'bad-request' }); return; }
    try {
      const vm = await contactCardData(req);
      vm.weatherPending = false;
      reply({ ok: true, vm });
    } catch (err) {
      sendCatLog('[Contact details] ECHOCAT: ' + ((err && err.message) || err));
      reply({ ok: false, error: 'failed' });
    }
  });

  remoteServer.on('lookup-call', async ({ callsign }) => {
    const settings = getSettings();
    const call = (callsign || '').toUpperCase().trim();
    if (!call) return;
    let name = '';
    let location = '';
    // Try QRZ first (has operator name)
    if (qrz.configured && settings.enableQrz) {
      try {
        const r = await qrz.lookup(call);
        if (r) {
          name = r.nickname || r.fname || '';
          if (r.name && name) name += ' ' + r.name;
          else if (r.name) name = r.name;
          const parts = [];
          if (r.addr2) parts.push(r.addr2);
          if (r.state) parts.push(r.state);
          if (r.country && r.country !== 'United States') parts.push(r.country);
          location = parts.join(', ');
        }
      } catch {}
    }
    const ctyDb = getCtyDb(); // read here, after the wait
    // Fallback to cty.dat for country
    if (!name && !location && ctyDb) {
      const entity = resolveCallsign(call, ctyDb);
      if (entity) location = entity.name || '';
    }
    remoteServer.sendCallLookup({ callsign: call, name, location });
  });
});

return {};
};
