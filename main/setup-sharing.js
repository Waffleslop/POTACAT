const SetupShare = require('../lib/setup-share');
const { radioTypeFromCatTarget } = require('../lib/rig-setup-notes');
const RigFamily = require('../lib/rig-family');
const { getModel } = require('../lib/rig-models');

module.exports = function startSetupSharing({
  settingsOwner, stationSetupRigById, stationSetupPayload, saveSettings, getAppDisplayVersion, stationSetupLive, sendCatLog, sleepMs,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// --- "Share my working setup" (lib/setup-share.js holds the policy) -------
// The operator sees the exact report before it is sent (preview), and a
// report that cannot be delivered — the cloud endpoint may ship after this
// release — is kept in settings.setupSharePending and retried at launch.

function stationSetupShareBuild(rigId, req = {}) {
  const rig = stationSetupRigById(rigId);
  if (!rig) return { error: 'No radio.' };
  const res = stationSetupPayload(rig.id);
  if (!SetupShare.eligibleToShare(res)) return { error: 'Sharing opens once every essential step works on this radio.' };
  if (!rig.setupShareId) {
    rig.setupShareId = require('crypto').randomUUID();
    try { saveSettings(settings); } catch {}
  }
  const payload = SetupShare.buildSetupShare({
    shareId: rig.setupShareId,
    appVersion: getAppDisplayVersion(), platform: process.platform, arch: process.arch,
    rig,
    radioType: radioTypeFromCatTarget(rig.catTarget),
    family: RigFamily.rigFamily(rig) || '',
    modelInfo: rig.model ? (getModel(rig.model, null) || null) : null,
    result: res,
    live: stationSetupLive(rig),
    levels: { jtcatTxGain: settings.jtcatTxGain, jtcatRxGain: settings.jtcatRxGain, txDrive: settings.txDrive },
    audioLabels: req.audioLabels || {},
    answers: req.answers || {},
    callsign: settings.myCallsign || '',
  });
  const fingerprint = SetupShare.shareFingerprint(payload);
  return {
    payload, fingerprint,
    lines: SetupShare.describeShare(payload),
    alreadyShared: !!(rig.setupShared && rig.setupShared.fingerprint === fingerprint),
  };
}

async function postSetupShare(payload) {
  try {
    // POTACAT_SETUP_SHARE_URL: point a dev build at a local stand-in server.
    const res = await fetch(process.env.POTACAT_SETUP_SHARE_URL || SetupShare.SHARE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'POTACAT/' + getAppDisplayVersion() },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    return res.status;
  } catch {
    return 0;
  }
}

function stationSetupQueueShare(payload) {
  settings.setupSharePending = SetupShare.prunePending([...(settings.setupSharePending || []), { payload, queuedAt: Date.now() }]);
  try { saveSettings(settings); } catch {}
}

function stationSetupMarkShared(shareId, fingerprint) {
  const rig = (settings.rigs || []).find(r => r && r.setupShareId === shareId);
  if (rig) rig.setupShared = { at: Date.now(), fingerprint };
  settings.setupSharePending = (settings.setupSharePending || []).filter(e => !(e && e.payload && e.payload.shareId === shareId));
  try { saveSettings(settings); } catch {}
}

async function stationSetupShareSend(rigId, req = {}) {
  const built = stationSetupShareBuild(rigId, req);
  if (built.error) return { message: built.error };
  const status = await postSetupShare(built.payload);
  const outcome = SetupShare.deliveryOutcome(status);
  const model = built.payload.radio.model || 'radio';
  if (outcome === 'sent') {
    stationSetupMarkShared(built.payload.shareId, built.fingerprint);
    sendCatLog(`[Setup] shared the working ${model} setup (HTTP ${status})`);
    return { message: 'Sent. Thank you — this helps every owner of this radio.' };
  }
  if (outcome === 'retry') {
    stationSetupQueueShare(built.payload);
    // Remember what was queued so the checklist says "will be sent".
    const rig = stationSetupRigById(rigId);
    if (rig) { rig.setupShared = { at: null, fingerprint: built.fingerprint, queuedAt: Date.now() }; try { saveSettings(settings); } catch {} }
    sendCatLog(`[Setup] could not send the ${model} setup yet (${status ? 'HTTP ' + status : 'no connection'}) — kept, and POTACAT will try again next time it starts`);
    return { message: 'POTACAT could not reach the server just now. Your setup is saved and will be sent automatically the next time POTACAT starts.' };
  }
  sendCatLog(`[Setup] the server refused the ${model} setup report (HTTP ${status})`);
  return { message: `The server did not accept the report (error ${status}). Nothing else to do; thank you for trying.` };
}

// At launch: deliver anything that could not be sent before.
async function flushPendingSetupShares() {
  const pending = SetupShare.prunePending(settings.setupSharePending);
  if ((settings.setupSharePending || []).length !== pending.length) { settings.setupSharePending = pending; try { saveSettings(settings); } catch {} }
  for (const [i, e] of pending.entries()) {
    if (i) await sleepMs(SetupShare.FLUSH_SPACING_MS);
    const status = await postSetupShare(e.payload);
    const outcome = SetupShare.deliveryOutcome(status);
    if (outcome === 'sent') {
      stationSetupMarkShared(e.payload.shareId, SetupShare.shareFingerprint(e.payload));
      sendCatLog(`[Setup] delivered a saved ${e.payload.radio && e.payload.radio.model || 'radio'} setup report (HTTP ${status})`);
    } else if (outcome === 'drop') {
      settings.setupSharePending = (settings.setupSharePending || []).filter(x => x !== e);
      try { saveSettings(settings); } catch {}
      sendCatLog(`[Setup] the server refused a saved setup report (HTTP ${status}) — dropped`);
    } else {
      break; // still unreachable; try again next launch
    }
  }
}

return {
  flushPendingSetupShares, stationSetupShareBuild, stationSetupShareSend,
};
};
