// What the rig editor and Settings choose from: serial ports, and the radios and rotors Hamlib knows.
const { execFile } = require('child_process');
const { listSerialPorts } = require('../lib/cat');
const { parseRotorList } = require('../lib/rotctld-client');

module.exports = function startRigLists({
  ipcMain, sendCatLog, findRigctld, listRigs, hamlibInstallHint, findRotctld, rotctldInstallHint,
}) {
// Called by main.js at start, where these handlers have always been registered.
function register() {
  // Hamlib rotor models for the Settings picker ("rotctld -l").
  ipcMain.handle('rotctld-list-models', () => new Promise((resolve) => {
    const bin = findRotctld();
    execFile(bin, ['-l'], { timeout: 10000 }, (err, stdout) => {
      if (err) {
        sendCatLog(`[rotctld] could not list rotor models (${bin}): ${err.message} — ${rotctldInstallHint()}`);
        resolve({ ok: false, error: err.message, models: [] });
        return;
      }
      resolve({ ok: true, models: parseRotorList(stdout) });
    });
  }));

  ipcMain.handle('list-ports', async () => {
    return listSerialPorts();
  });

  ipcMain.handle('list-rigs', async () => {
    try {
      const rigctldPath = findRigctld();
      console.log(`[hamlib] Using rigctld at: ${rigctldPath}`);
      return await listRigs(rigctldPath);
    } catch (err) {
      console.error(`[hamlib] Failed to list rigs: ${err.message}`);
      sendCatLog(`[hamlib] could not list rigs: ${err.message}. To use a different one, ${hamlibInstallHint()}`);
      return [];
    }
  });
}

return { register };
};
