'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { recoveryBlock } = require('../lib/logbook-recovery-guard');
const { recoveryProfile } = require('../lib/logbook-recovery-plan');

const settings = { activeProfile: 'K1ABC', myCallsign: 'K1ABC' };
const profile = recoveryProfile(settings);
const idle = { radioOwner: 'none', tx: false, hunt: 'off' };

test('only an idle local session for the original operator passes', () => {
  assert.equal(recoveryBlock(settings, idle, profile), null);
  for (const flag of ['tx', 'pending', 'ptt', 'cw', 'tuning', 'modem', 'run', 'fallback', 'beacon', 'spot', 'qso',
    'maintenance', 'closing', 'remote']) {
    assert.ok(recoveryBlock(settings, { ...idle, [flag]: true }, profile), flag);
  }
  for (const patch of [{ radioOwner: 'winlink' }, { hunt: 'pota' }, { tx: undefined }, { repeat: { remote: {} } },
    { engine: { _txEnabled: true } }, { engine: { txQueueLength: 1 } }]) {
    assert.ok(recoveryBlock(settings, { ...idle, ...patch }, profile));
  }
  for (const key of ['activeProfile', 'ownerCallsign', 'activatorOnAirCallsign', 'myCallsign',
    'cloudUser', 'cloudAccessToken', 'cloudRefreshToken', 'cloudLastSyncAt', 'cloudLastSyncTimestamp']) {
    assert.ok(recoveryBlock({ ...settings, [key]: 'changed' }, idle, profile), key);
  }
  assert.ok(recoveryBlock(settings, null, profile));
});

test('a queued transmission on a secondary slice blocks without changing the engine', () => {
  const engine = Object.freeze({ txQueueLength: 1 });
  const manager = { sliceIds: [0, 1], getEngine: id => id ? engine : {} };
  assert.match(recoveryBlock(settings, { ...idle, manager }, profile), /slices/);
  assert.equal(engine.txQueueLength, 1);
});
