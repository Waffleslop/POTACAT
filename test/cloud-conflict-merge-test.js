'use strict';
// A push conflict (the Cloud holds a newer copy) is merged into the log
// BEFORE the journal entries are retired. The merge used to run without
// being awaited: a merge that threw (the log file locked, say) became an
// unhandled rejection that reached only startup.log, the entries were
// already gone, and the local log kept its stale copy for good.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const CloudSyncClient = require('../lib/cloud-sync');
const { createSyncLogger } = require('../lib/cloud-sync-log');

function entry(i, call) {
  return { uuid: 'qso-' + i, adifFields: { CALL: call || 'K0TST' }, version: 1, action: 'update' };
}

// A journal like lib/sync-journal.js: removeEntries drops the given entries.
function journal(entries) {
  const j = {
    entries: entries.slice(),
    removed: [],
    get hasPending() { return j.entries.length > 0; },
    getAll: () => j.entries.slice(),
    removeEntries: (batch) => {
      const gone = new Set(batch.map((e) => e.uuid));
      j.removed.push(batch.map((e) => e.uuid));
      j.entries = j.entries.filter((e) => !gone.has(e.uuid));
    },
  };
  return j;
}

// The server answers each push batch; uuids in `conflictUuids` come back as
// conflicts, everything else is accepted. The pull returns nothing.
function client(conflictUuids) {
  const c = new CloudSyncClient({ apiBase: 'https://example.invalid', accessToken: 'x', deviceId: 'dev' });
  c._authedRequest = async (method, p, body) => {
    if (p === '/v1/sync/push') {
      const conflicts = body.changes.filter((ch) => conflictUuids.has(ch.uuid)).map((ch) => ({
        uuid: ch.uuid, serverFields: { CALL: 'N0CALL' }, serverVersion: 2, serverIsDeleted: false,
      }));
      const accepted = body.changes.filter((ch) => !conflictUuids.has(ch.uuid)).map((ch) => ch.uuid);
      return { accepted, conflicts };
    }
    return { qsos: [], hasMore: false };
  };
  return c;
}

async function withRejectionWatch(fn) {
  const seen = [];
  const onRej = (reason) => seen.push(reason);
  process.on('unhandledRejection', onRej);
  try {
    await fn();
    await new Promise((r) => setTimeout(r, 20)); // let any stray rejection surface
  } finally {
    process.removeListener('unhandledRejection', onRej);
  }
  return seen;
}

const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t('a conflict merge that throws keeps that batch in the journal and ends the cycle as an error', async () => {
  // 201 entries = two push batches (200 + 1). The first is accepted outright
  // and stays retired; the second conflicts and its merge throws.
  const entries = [];
  for (let i = 0; i < 201; i++) entries.push(entry(i));
  const j = journal(entries);
  const c = client(new Set(['qso-200']));
  const statuses = [];
  const lines = [];
  const syncLog = createSyncLogger((l) => lines.push(l));
  // The same wiring as lib/cloud-ipc.js: an 'error' status goes to syncLog.failed.
  c.on('status', (s, detail) => {
    statuses.push(s);
    if (s === 'error') syncLog.failed(detail, { signedIn: true });
  });
  let synced = false;
  const stray = await withRejectionWatch(async () => {
    await assert.rejects(c.sync(j, {
      onConflicts: async () => { throw new Error('log file locked'); },
      onPulled: async () => {},
      onSynced: () => { synced = true; },
    }), /log file locked/);
  });
  assert.deepStrictEqual(stray, [], 'no unhandled rejection');
  assert.deepStrictEqual(j.entries.map((e) => e.uuid), ['qso-200'], 'the conflicted batch is still in the journal');
  assert.strictEqual(j.removed.length, 1, 'only the first, clean batch was retired');
  assert.strictEqual(j.removed[0].length, 200);
  assert.strictEqual(statuses[statuses.length - 1], 'error');
  assert.ok(!statuses.includes('synced'));
  assert.strictEqual(synced, false, 'onSynced did not run');
  assert.deepStrictEqual(lines, ['[Cloud] sync failed: log file locked (account signed in)']);
  assert.strictEqual(c.isSyncing, false, 'the next cycle is not locked out');

  // Next cycle: the entry is pushed again, gets the conflict again, and a
  // merge that works now retires it.
  let merged = null;
  await c.sync(j, { onConflicts: async (conflicts) => { merged = conflicts.map((x) => x.uuid); }, onPulled: async () => {} });
  assert.deepStrictEqual(merged, ['qso-200']);
  assert.strictEqual(j.entries.length, 0);
});

t('a conflict merge that resolves retires the batch', async () => {
  const j = journal([entry(1), entry(2)]);
  const c = client(new Set(['qso-2']));
  let got = null;
  const summary = await c.sync(j, { onConflicts: async (conflicts) => { got = conflicts; }, onPulled: async () => {} });
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].uuid, 'qso-2');
  assert.strictEqual(j.entries.length, 0, 'the batch is retired');
  assert.strictEqual(summary.pushed, 1);
  assert.strictEqual(summary.conflicts, 1);
});

t('the batch is retired only after the conflict merge has finished', async () => {
  const j = journal([entry(1), entry(2)]);
  const c = client(new Set(['qso-1']));
  const order = [];
  const realRemove = j.removeEntries;
  j.removeEntries = (batch) => { order.push('retire'); realRemove(batch); };
  await c.sync(j, {
    onConflicts: async () => {
      order.push('merge start');
      await new Promise((r) => setTimeout(r, 10));
      order.push('merge done');
    },
    onPulled: async () => {},
  });
  assert.deepStrictEqual(order, ['merge start', 'merge done', 'retire']);
});

t('cloud-ipc onConflicts returns the merge, so sync() can wait for it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'cloud-ipc.js'), 'utf8');
  const at = src.indexOf('onConflicts:');
  assert.ok(at > 0, 'onConflicts callback found');
  const body = src.slice(at, src.indexOf('onSynced:', at));
  assert.ok(/return\s+mergePulledQsos\(/.test(body), 'onConflicts returns mergePulledQsos(...)');
});

(async () => {
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok ' + name); } catch (err) { console.error('  FAIL ' + name + '\n', err); process.exitCode = 1; }
  }
  console.log(`cloud-conflict-merge-test: ${passed}/${tests.length} passed`);
})();
