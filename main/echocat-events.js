// ECHOCAT messages about special events: fetch the catalog again, follow or mute an event, tick a station on its checklist.
// Each handler is attached to every new server through onRemoteServer (main.js).
/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatEvents({
  onRemoteServer, fetchActiveEvents, setEventSubscription, setEventItemManual, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  remoteServer.on('refresh-events', () => {
    // Phone-initiated event-catalog refetch — force the 4-hour active.json
    // poll NOW (a just-published event, e.g. WRTC landing minutes before its
    // contest, shouldn't wait out the cycle). fetchActiveEvents' success path
    // already pushes everywhere: renderer boards, events-meta, the phone's
    // settings blob (availableEvents/contestCatalogExtras), and the log scan.
    // The ack means "refetch started"; the catalog itself arrives via the
    // normal settings-update broadcast. remote-server rate-limits to 1/10s.
    sendCatLog('[Echo CAT] Event catalog refresh requested from phone');
    try { fetchActiveEvents(); } catch (err) {
      sendCatLog('[Echo CAT] refresh-events fetch failed: ' + err.message);
    }
    remoteServer.sendToClient({ type: 'refresh-events-ack' });
  });

  // Phone subscribes / unsubscribes / mutes a special event. The phone half of
  // the desktop's per-event toggle, extended with per-device mute. Only the
  // fields present are applied; setEventSubscription re-broadcasts the updated
  // eventSubscriptions so both devices converge. (ECHOCAT 13C contract 2026-06-29)
  remoteServer.on('set-event-subscription', ({ eventId, tracking, mutedPhone, mutedDesktop } = {}) => {
    if (!eventId) return;
    setEventSubscription(eventId, { tracking, mutedPhone, mutedDesktop });
    const changed = [['tracking', tracking], ['mutedPhone', mutedPhone], ['mutedDesktop', mutedDesktop]]
      .filter(([, v]) => typeof v === 'boolean').map(([k, v]) => `${k}=${v}`).join(' ');
    sendCatLog(`[events] set-event-subscription ${eventId}: ${changed || '(no-op)'}`);
  });

  // Phone manually checks/unchecks a station on the event checklist (13 Colonies
  // et al.) — the mobile half of the desktop board's manual toggle, for QSOs
  // logged outside POTACAT. setEventItemManual re-broadcasts eventSubscriptions
  // (with merged progress) so both devices converge.
  remoteServer.on('set-event-progress', ({ eventId, itemId, worked } = {}) => {
    if (!eventId || !itemId) return;
    setEventItemManual(eventId, itemId, !!worked);
    sendCatLog(`[events] set-event-progress ${eventId}: ${itemId}=${!!worked}`);
  });
});

return {};
};
