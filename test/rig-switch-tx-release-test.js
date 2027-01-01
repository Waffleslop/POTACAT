// A rig switch releases transmit on the OLD radio first (lib/rig-switch-tx-release.js).
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../lib/rig-switch-tx-release');

// Nothing keyed: nothing runs, nothing is written to the old radio.
{
  const ran = [];
  const h = Object.fromEntries(R.STEPS.map((s) => [s, () => ran.push(s)]));
  const r = R.releaseForSwitch({ effectiveTx: false, pttCommanded: false, jtcatTx: false, jtcatTune: false }, h);
  assert.strictEqual(r.released, false);
  assert.deepStrictEqual(ran, []);
  assert.strictEqual(R.logLine(r, 'x'), '');
  assert.strictEqual(R.releaseForSwitch(null, h).released, false);
}

// Each kind of keying releases, audio first, then every unkey route in order.
for (const k of ['effectiveTx', 'pttCommanded', 'jtcatTx', 'jtcatTune']) {
  const ran = [];
  const h = Object.fromEntries(R.STEPS.map((s) => [s, () => ran.push(s)]));
  const r = R.releaseForSwitch({ [k]: true }, h);
  assert.strictEqual(r.released, true, k);
  assert.deepStrictEqual(ran, ['audio', 'ptt', 'cat', 'pins', 'flex', 'lan'], k);
}

// A step that throws does not stop the others, and is named in the log.
{
  const ran = [];
  const r = R.releaseForSwitch({ jtcatTx: true, effectiveTx: true }, {
    audio: () => { throw new Error('boom'); },
    ptt: () => ran.push('ptt'),
    cat: () => ran.push('cat'),
  });
  assert.deepStrictEqual(ran, ['ptt', 'cat']);
  assert.deepStrictEqual(r.failed, ['audio']);
  assert.deepStrictEqual(r.keyed, ['PTT', 'JTCAT transmit']);
  const line = R.logLine(r, 'Settings > Radio');
  assert.ok(line.startsWith('[PTT] Rig switch (Settings > Radio): released transmit on the old radio first (keyed: PTT, JTCAT transmit)'), line);
  assert.ok(line.endsWith('could not run: audio'), line);
}

// main.js: both switch paths release BEFORE the settings change, while
// settings and cat still describe the old radio.
const main = readSrc(path.join(__dirname, '..', 'main.js')).replace(/\r\n/g, '\n');
{
  const at = main.indexOf("remoteServer.on('switch-rig', ({ rigId }) => {");
  const block = main.slice(at, at + 600);
  const rel = block.indexOf("releaseTxBeforeRigSwitch('from a remote device')");
  const set = block.indexOf('settings.activeRigId = rig.id;');
  assert.ok(at > 0 && rel > 0 && set > rel, 'phone/web switch-rig releases before switching');
  assert.ok(/if \(rig\.id !== settings\.activeRigId\) releaseTxBeforeRigSwitch/.test(block), 'only on a real switch');
}
{
  const rel = main.indexOf("if (activeRigChanged) releaseTxBeforeRigSwitch('Settings > Radio');");
  const merge = main.indexOf('settings = { ...settings, ...newSettings };', rel);
  assert.ok(rel > 0 && merge > rel, 'desktop save releases before the new settings are merged');
}
{
  const at = main.indexOf('function releaseTxBeforeRigSwitch(why, event)');
  const fn = main.slice(at, main.indexOf('\n}\n', at));
  for (const need of ['_isEffectivelyTransmitting()', 'cat._pttCommanded', 'jtcatAnyTxActive()', 'jtcatTuneState.active',
    'handleRemotePtt(false)', 'cat.setTransmit(false)', 'gatedSmartSdrTransmit(false)', "forceReleaseIcomNetworkTx('rig switch')", "releaseAllYaesuLanTx('rig switch')"]) {
    assert.ok(fn.includes(need), 'release uses ' + need);
  }
}

console.log('rig-switch-tx-release-test: ok');
