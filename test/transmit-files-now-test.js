'use strict';
// The main/ files on the way to a transmission or a sign-in follow values main.js replaces: the
// settings, the main window and the Winlink client. Each file here runs for real and is asked before
// and after a replacement: a stale copy would sign in to APRS-IS as the callsign before, tune SSTV to
// the sideband before, or ask a window or a Winlink client that is closed.
// Nothing is keyed and nothing leaves this computer: every connection and radio is a stand-in.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ownedValue } = require('../lib/owned-value');

const own = (value) => { const o = ownedValue(); o.set(value); return o; };
const silent = () => {};

test('winlink-catalog: Winlink is asked through the client of now, for the settings of now', async () => {
  const settingsOwner = own({ myCallsign: '' }), patOwner = ownedValue(), asked = [], saved = [];
  const second = { myCallsign: 'N0CALL' };
  const catalog = require('../main/winlink-catalog')({
    settingsOwner, patOwner, app: { getPath: () => '' }, winlinkMailboxDir: () => 'box', fs: { readFileSync() { throw new Error('none'); } },
    _writeJsonAtomic: silent, _settingsWriteStatus: new Map(), saveSettings: (s) => saved.push(s), winlinkState: { list: () => [] },
    winlinkPopoutSend: silent, winlinkPush: silent, winlinkSend: async () => ({ ok: true }), winlinkLog: silent,
  });
  const client = (name) => ({ mailbox: async () => { asked.push(name); return []; }, message: async () => ({ body: '' }) });
  const why = async () => (await catalog.winlinkCatalogRequestList(false)).error;
  assert.equal(await why(), 'Pat is not running');
  patOwner.set(client('old'));
  assert.match(String(await why()), /callsign/i, 'none in these settings');
  settingsOwner.set(second);
  assert.equal(await why(), undefined);
  patOwner.set(client('new'));
  asked.splice(0, asked.length, ...new Set(asked));
  assert.equal(await why(), undefined);
  assert.deepEqual([...new Set(asked)], ['old', 'new']);
  assert.ok(saved.length > 0 && saved.every((s) => s === second), 'kept in the settings of now');
  patOwner.set(null);
  assert.equal(await why(), 'Pat is not running', 'stopped');
});
