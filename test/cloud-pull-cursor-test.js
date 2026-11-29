'use strict';
// The pull cursor moves only after the pulled QSOs are merged into the log.
// It used to move as soon as the rows arrived, and the merge ran without
// being awaited: a merge that threw left the cursor past rows this PC never
// wrote, so they were never asked for again, and the failure reached only
// startup.log as an unhandled rejection.
const assert = require('assert');
const CloudSyncClient = require('../lib/cloud-sync');
const { createSyncLogger } = require('../lib/cloud-sync-log');

const OLD = '2026-11-01T00:00:00.000Z';
const ROWS = [
  { uuid: 'row-1', adifFields: { CALL: 'K0TST' }, version: 1, isDeleted: false, updatedAt: '2026-11-02T00:00:00.000Z' },
  { uuid: 'row-2', adifFields: { CALL: 'N0CALL' }, version: 1, isDeleted: false, updatedAt: '2026-11-03T00:00:00.000Z' },
];
const emptyJournal = { hasPending: false, getAll: () => [], removeEntries: () => {} };

function client() {
  const c = new CloudSyncClient({ apiBase: 'https://example.invalid', accessToken: 'x', deviceId: 'dev', lastSyncTimestamp: OLD });
  c.paths = [];
  c._authedRequest = async (method, p) => { c.paths.push(p); return { qsos: ROWS, hasMore: false }; };
  return c;
}
const sinceOf = (p) => decodeURIComponent((p.match(/&since=([^&]+)/) || [])[1] || '');

const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t('a merge that throws leaves the cursor where it was and the next pull asks the same since', async () => {
  const c = client();
  const statuses = [];
  c.on('status', (s) => statuses.push(s));
  let synced = false;
  let cursorDuringMerge = null;
  await assert.rejects(c.sync(emptyJournal, {
    onPulled: async () => { cursorDuringMerge = c.lastSyncTimestamp; throw new Error('log file locked'); },
    onSynced: () => { synced = true; },
  }), /log file locked/);
  assert.strictEqual(c.lastSyncTimestamp, OLD, 'the cursor did not move');
  assert.strictEqual(cursorDuringMerge, OLD, 'nor did it move while the merge ran');
  assert.strictEqual(synced, false, 'onSynced (which saves the cursor) did not run');
  assert.strictEqual(statuses[statuses.length - 1], 'error', 'the status is an error, not synced');
  assert.ok(!statuses.includes('synced'));
  assert.strictEqual(c.isSyncing, false, 'the next cycle is not locked out');

  await c.sync(emptyJournal, { onPulled: async () => {} });
  assert.strictEqual(sinceOf(c.paths[1]), OLD, 'the next pull re-asks for the same rows');
});

t('a successful merge advances the cursor, after the merge finished', async () => {
  const c = client();
  let merged = false;
  let cursorDuringMerge = null;
  let savedCursor = null;
  const summary = await c.sync(emptyJournal, {
    onPulled: async (qsos) => {
      cursorDuringMerge = c.lastSyncTimestamp;
      await new Promise((r) => setTimeout(r, 5));
      assert.strictEqual(qsos.length, 2);
      merged = true;
    },
    onSynced: () => { savedCursor = c.lastSyncTimestamp; },
  });
  assert.ok(merged);
  assert.strictEqual(summary.pulled, 2);
  assert.strictEqual(cursorDuringMerge, OLD);
  assert.strictEqual(c.lastSyncTimestamp, ROWS[1].updatedAt);
  assert.strictEqual(savedCursor, ROWS[1].updatedAt, 'onSynced sees the advanced cursor to persist');
  await c.sync(emptyJournal, { onPulled: async () => {} });
  assert.strictEqual(sinceOf(c.paths[1]), ROWS[1].updatedAt);
});

t('the merge failure reaches the session-log line', async () => {
  const c = client();
  const lines = [];
  const syncLog = createSyncLogger((l) => lines.push(l));
  // The same wiring as lib/cloud-ipc.js: an 'error' status goes to syncLog.failed.
  c.on('status', (status, detail) => { if (status === 'error') syncLog.failed(detail, { signedIn: true }); });
  await c.sync(emptyJournal, { onPulled: async () => { throw new Error('log file locked'); } }).catch(() => {});
  assert.deepStrictEqual(lines, ['[Cloud] sync failed: log file locked (account signed in)']);
});

t('a plain pull() still advances the cursor (no merge step)', async () => {
  const c = client();
  await c.pull();
  assert.strictEqual(c.lastSyncTimestamp, ROWS[1].updatedAt);
});

(async () => {
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok ' + name); } catch (err) { console.error('  FAIL ' + name + '\n', err); process.exitCode = 1; }
  }
  console.log(`cloud-pull-cursor-test: ${passed}/${tests.length} passed`);
})();
