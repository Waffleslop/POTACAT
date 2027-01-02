// The radio's command table as Settings shows it, the operator's own commands per model, and the transmit audio input question.
const TxAudioInput = require('../lib/tx-audio-input'); // Kenwood TX; vs TX1; per rig (#594)

module.exports = function startRigCommands({
  ipcMain, settingsOwner, saveSettings, sendCatLog, connectCatSafe, getCat, getSmartSdr,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // --- Rig Command Table IPC ---
  ipcMain.handle('get-rig-commands', () => {
    const activeRig = (settings.rigs || []).find(r => r.id === settings.activeRigId);
    const modelName = activeRig?.model || 'Unknown';
    const smartSdr = getSmartSdr(), cat = getCat();
    // SmartSDR (Flex) path
    if (smartSdr && smartSdr.connected) {
      return {
        commands: smartSdr.getCommandTable(),
        modelName,
        protocol: 'smartsdr',
      };
    }
    // RigController (Kenwood/Yaesu/Icom/rigctld) path
    if (!cat) return { commands: [], modelName: null, protocol: null };
    return {
      commands: cat.getCommandTable(),
      modelName,
      protocol: cat.protocol || 'unknown',
    };
  });

  // The answer to the transmit audio input question (#594): saved on the rig,
  // then CAT reconnects so the codec keys with the chosen command.
  ipcMain.handle('set-tx-audio-input', (_e, data) => {
    const rigId = data && data.rigId;
    const choice = data && data.choice;
    if (choice !== TxAudioInput.FRONT && choice !== TxAudioInput.REAR) return { ok: false };
    const rig = (settings.rigs || []).find(r => r && r.id === rigId);
    if (!rig || !TxAudioInput.hasChoice(rig.model)) return { ok: false };
    rig.txAudioInput = choice;
    saveSettings(settings);
    sendCatLog(`[PTT] Transmit audio input for ${rig.model}: ${TxAudioInput.LABELS[choice]} — saved on this rig. Transmit again.`);
    if (rig.id === settings.activeRigId) connectCatSafe('transmit audio input saved');
    return { ok: true };
  });

  ipcMain.handle('save-rig-command-override', (_e, { key, value }) => {
    if (!key || typeof key !== 'string') return;
    const activeRig = (settings.rigs || []).find(r => r.id === settings.activeRigId);
    const modelName = activeRig?.model;
    if (!modelName) return;
    // Store overrides per rig model
    if (!settings.rigCommandOverrides) settings.rigCommandOverrides = {};
    if (!settings.rigCommandOverrides[modelName]) settings.rigCommandOverrides[modelName] = {};
    if (value && typeof value === 'string') {
      settings.rigCommandOverrides[modelName][key] = value;
    } else {
      delete settings.rigCommandOverrides[modelName][key];
    }
    saveSettings(settings);
    // Apply override to live codec
    const cat = getCat();
    if (cat && cat.connected) {
      cat.applyCommandOverrides(settings.rigCommandOverrides[modelName]);
    }
  });

  ipcMain.handle('reset-all-rig-commands', () => {
    const activeRig = (settings.rigs || []).find(r => r.id === settings.activeRigId);
    const modelName = activeRig?.model;
    if (!modelName) return;
    if (settings.rigCommandOverrides) {
      delete settings.rigCommandOverrides[modelName];
      saveSettings(settings);
    }
    // Reconnect to rebuild codec with clean defaults
    if (getCat()) connectCatSafe('command override change');
  });
}

return { register };
};
