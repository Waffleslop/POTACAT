'use strict';

const { recoveryProfile } = require('./logbook-recovery-plan');

function armed(engine) {
  return !!engine && (engine._txActive || engine._txEnabled || engine.txQueueLength > 0);
}

// Read live state at each transaction checkpoint. Never stop a transmission,
// clear a queue, or change a radio setting to make recovery possible.
function recoveryBlock(settings, state, profile) {
  if (!settings || !state || typeof state.tx !== 'boolean') return 'Cannot confirm the radio is idle.';
  if (settings.cloudAccessToken || settings.cloudRefreshToken || settings.cloudUser || settings.cloudLastSyncAt || settings.cloudLastSyncTimestamp) {
    return 'Recovery is limited to local logbooks. Cloud recovery is unavailable.';
  }
  const current = recoveryProfile(settings);
  if (!current.operator || current.active !== current.operator ||
      Object.keys(current).some(key => current[key] !== profile?.[key])) {
    return 'Operator settings changed or are incomplete. Compare again.';
  }
  if (state.closing || state.remote) return 'Recovery requires an active local desktop session.';
  if (state.maintenance) return 'Wait for the current logbook operation to finish.';
  if (state.tx || state.pending || state.ptt || state.cw || state.tuning || state.modem) {
    return 'Wait for transmission, keying and tuning to finish.';
  }
  if (state.radioOwner !== 'none') return 'The radio is in use. Stop the current radio session first.';
  if (state.run || state.hunt !== 'off' || state.fallback || state.beacon || state.spot || state.qso ||
      state.repeat?.popout || state.repeat?.remote || armed(state.engine)) return 'Stop automatic or queued transmissions before recovery.';
  if (state.manager) {
    for (const id of state.manager.sliceIds) {
      if (armed(state.manager.getEngine(id))) return 'Stop transmission on all slices before recovery.';
    }
  }
  return null;
}

module.exports = { recoveryBlock };
