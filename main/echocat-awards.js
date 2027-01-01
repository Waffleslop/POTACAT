// ECHOCAT message that asks for the Worked All States or DXCC table.
// The handler is attached to every new server through onRemoteServer (main.js).
const AwardTables = require('../lib/award-tables');

/** @typedef {InstanceType<typeof import('../lib/remote-server').RemoteServer>} RemoteServer */
module.exports = function startEchocatAwards({
  onRemoteServer, getSettings, buildDxccData, currentWorkedRoster, sendCatLog,
}) {
onRemoteServer((/** @type {RemoteServer} */ remoteServer) => {
  // WAS / DXCC tables for a device (lib/award-tables.js): the same rows the
  // desktop's Worked All States and DXCC views draw.
  remoteServer.on('award-table-get', async ({ ws, table, mode, band, count, reqId }) => {
    try {
      let payload;
      if (table === 'dxcc') {
        payload = AwardTables.buildDxccTable(await buildDxccData(), AwardTables.DXCC_BANDS, { mode, band });
        const settings = getSettings(); // read here, after the wait
        payload.enabled = settings.enableDxcc === true;
      } else {
        payload = AwardTables.buildWasTable(currentWorkedRoster(), { mode, count });
        payload.enabled = true;
      }
      remoteServer.sendAwardTable(ws, { ...payload, reqId });
    } catch (err) {
      sendCatLog(`[Echo CAT] Award table (${table}) failed: ${err.message}`);
      remoteServer.sendAwardTable(ws, { table, mode, bands: [], rows: [], summary: { error: err.message }, reqId });
    }
  });
});

return {};
};
