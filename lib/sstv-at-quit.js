// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
'use strict';
/**
 * SSTV's part of closing POTACAT (#1445): a picture still waiting for a quiet
 * frequency is dropped, the multi-slice decoders stop, the heartbeat ends.
 *
 * Never transmit. gracefulCleanup in main.js releases PTT, puts the radio's
 * power back and stops the single-slice engine first, while the links to the
 * radio are up. This runs after they are closed: a release sent here reaches
 * no radio, and could be waited for (lib/tx-at-quit.js) as one never confirmed.
 *
 * Nothing here waits, and a step that fails does not keep the others from running.
 *
 * @param {{ cancelWait: () => void, manager: { stopAll: () => void }|null, heartbeat: any }} o
 */
function stopSstvAtQuit({ cancelWait, manager, heartbeat }) {
  for (const step of [
    () => cancelWait(),
    () => { if (manager) manager.stopAll(); },
    () => { if (heartbeat) clearInterval(heartbeat); },
  ]) {
    try { step(); } catch (e) { console.error('[SSTV] at quit:', e && e.message); }
  }
}

module.exports = { stopSstvAtQuit };
