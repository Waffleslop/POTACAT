// APRS message templates: the operator's own list, in the profile's settings. Nothing is sent from here.
const AprsTemplates = require('../lib/aprs-templates');     // APRS A2: message templates (fills To and Text; nothing sends until Send)

module.exports = function startAprsTemplates({
  ipcMain, settingsOwner, saveSettings, aprsWinSend, aprsTemplatesContext,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

function aprsTemplatesPush() {
  aprsWinSend('aprs-templates', { context: aprsTemplatesContext(), mine: AprsTemplates.normalizeMine(settings.aprsMsgTemplates) });
}
function aprsTemplatesSave(t) {
  const r = AprsTemplates.saveMine(settings.aprsMsgTemplates, t || {});
  if (!r.ok) return { ok: false, sentence: r.sentence };
  settings.aprsMsgTemplates = r.list;
  saveSettings(settings);
  aprsTemplatesPush();
  return { ok: true, tpl: r.tpl };
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // APRS A2: templates. Save keeps the compose box as one of my templates (checked here again).
  ipcMain.on('aprs-templates-get', () => aprsTemplatesPush());
  ipcMain.handle('aprs-templates-save', (_e, t) => aprsTemplatesSave(t && typeof t === 'object' ? { name: t.name, to: t.to, text: t.text } : {}));
  ipcMain.on('aprs-templates-delete', (_e, id) => {
    settings.aprsMsgTemplates = AprsTemplates.removeMine(settings.aprsMsgTemplates, String(id || ''));
    saveSettings(settings);
    aprsTemplatesPush();
  });
}

return { register };
};
