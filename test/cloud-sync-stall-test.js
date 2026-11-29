'use strict';
// Cloud sync must not stall until restart when a reply is cut off mid-body or
// never finishes: the request settles (rejects) exactly once, sync() lets go
// of its in-flight flag, and the next sync runs instead of being skipped.
const assert = require('assert');
const http = require('http');
const CloudSyncClient = require('../lib/cloud-sync');

let passed = 0;
async function t(name, fn) {
  await fn();
  passed++;
  console.log('  ok ' + name);
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function emptyJournal() {
  return { hasPending: false, getAll: () => [], removeEntries() {} };
}

function client(port, extra = {}) {
  return new CloudSyncClient({
    apiBase: `http://127.0.0.1:${port}`,
    accessToken: 'test-token',
    ...extra,
  });
}

// Pull answers: the first request is handled by `first`, later ones get an
// empty, finished page.
function pullServer(first) {
  let n = 0;
  return listen((req, res) => {
    n++;
    if (n === 1) return first(req, res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ qsos: [], hasMore: false, serverTime: '2026-11-29T00:00:00Z' }));
  });
}

(async () => {
  await t('a reply cut off mid-body rejects, and the next sync runs', async () => {
    const server = await pullServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
      res.write('{"qsos":[');
      setTimeout(() => req.socket.destroy(), 50);
    });
    const c = client(server.address().port, { requestDeadlineMs: 5000 });
    c.on('status', () => {});
    try {
      const started = Date.now();
      await assert.rejects(c.sync(emptyJournal()), /lost|aborted|interrupted|closed/i);
      assert.ok(Date.now() - started < 3000, 'rejected promptly, not at a timeout');
      assert.strictEqual(c.isSyncing, false);
      const second = await c.sync(emptyJournal());
      assert.ok(!second.skipped, 'second sync ran');
      assert.strictEqual(second.pulled, 0);
    } finally {
      server.close();
    }
  });

  await t('a reply that never finishes rejects at the whole-request deadline, and the next sync runs', async () => {
    let held;
    const server = await pullServer((req, res) => {
      held = res;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"qsos":['); // trickle forever: the idle timeout never fires
      const iv = setInterval(() => { try { res.write(' '); } catch { clearInterval(iv); } }, 100);
      res.on('close', () => clearInterval(iv));
    });
    const c = client(server.address().port, { requestDeadlineMs: 600 });
    c.on('status', () => {});
    try {
      const started = Date.now();
      await assert.rejects(c.sync(emptyJournal()), /did not finish/i);
      const took = Date.now() - started;
      assert.ok(took >= 550 && took < 3000, `rejected at the deadline (${took} ms)`);
      assert.strictEqual(c.isSyncing, false);
      const second = await c.sync(emptyJournal());
      assert.ok(!second.skipped, 'second sync ran');
    } finally {
      try { held && held.destroy(); } catch {}
      server.close();
    }
  });

  await t('a sync in flight far past the deadline reports itself once instead of skipping silently', async () => {
    const c = client(1, { requestDeadlineMs: 1000 });
    const errors = [];
    c.on('status', (s, d) => { if (s === 'error') errors.push(d); });
    c._syncing = true;
    c._syncStartedAt = Date.now() - 60 * 60 * 1000; // an hour ago
    const r1 = await c.sync(emptyJournal());
    const r2 = await c.sync(emptyJournal());
    assert.ok(r1.skipped && r2.skipped);
    assert.strictEqual(errors.length, 1, 'one report per stuck sync');
    assert.match(errors[0], /still running/i);

    const fresh = client(1, { requestDeadlineMs: 1000 });
    const freshErrors = [];
    fresh.on('status', (s, d) => { if (s === 'error') freshErrors.push(d); });
    fresh._syncing = true;
    fresh._syncStartedAt = Date.now();
    assert.ok((await fresh.sync(emptyJournal())).skipped);
    assert.strictEqual(freshErrors.length, 0, 'a sync that is merely busy stays quiet');
  });

  console.log(`cloud-sync-stall-test: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
