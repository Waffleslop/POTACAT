#!/usr/bin/env node
'use strict';
// The daily count behind telemetry.potacat.com (worker/usage-totals.js). It stopped on 2026-10-20: it read one
// key at a time and passed the 1,000 operations Cloudflare allows one run. Run here against a stand-in for
// Cloudflare's store that refuses the 1,001st, at ten times today's size.
// Run: node test/usage-totals-test.js
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

const load = (f) => import(pathToFileURL(path.join(__dirname, '..', 'worker', f)).href);
const DAY = 86400000;
const iso = (t) => new Date(t).toISOString();

/** A KV namespace with Cloudflare's rules: 1,000 operations a run, 100 keys a get, 1,000 names a list. */
function store(entries, { maxOps = 1000, slowLists = false } = {}) {
  const map = new Map(Object.entries(entries));
  const atStart = new Set(map.keys());
  const kv = { ops: 0, map, ttl: {} };
  const op = () => { if (++kv.ops > maxOps) throw new Error('Too many API requests by single Worker invocation.'); };
  const as = (v, type) => (v == null ? null : type === 'json' ? JSON.parse(v) : v);
  kv.get = async (key, type) => {
    op();
    const t = type && type.type ? type.type : type;
    if (!Array.isArray(key)) return as(map.get(key), t);
    if (key.length > 100) throw new Error('at most 100 keys');
    return new Map(key.map((k) => [k, as(map.get(k), t)]));
  };
  kv.put = async (key, value, opts) => { op(); map.set(key, value); kv.ttl[key] = opts && opts.expirationTtl; };
  kv.list = async ({ prefix, cursor }) => {
    op();
    const names = [...map.keys()].filter((k) => k.startsWith(prefix) && (!slowLists || atStart.has(k))).sort();
    const at = Number(cursor || 0);
    const done = at + 1000 >= names.length;
    return { keys: names.slice(at, at + 1000).map((name) => ({ name })), list_complete: done, ...(done ? {} : { cursor: String(at + 1000) }) };
  };
  kv.json = (key) => (map.has(key) ? JSON.parse(map.get(key)) : null);
  return kv;
}

/** Markers on `days` days that end on `lastDay`, `perDay` installs each, out of `users`. */
function installs(users, perDay, lastDay, days) {
  const e = {};
  const last = Date.parse(lastDay);
  for (let u = 0; u < users; u++) {
    e[`user:u${u}`] = JSON.stringify({ version: u % 2 ? '1.14.11' : '1.14.10', os: 'win32', lastSeen: iso(last), totalSessions: 2, totalSeconds: 3600 });
  }
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) e[`day:${iso(last - d * DAY).slice(0, 10)}:u${(d * 7 + i) % users}`] = '1';
  }
  return e;
}

const tests = {
  'ten times today\'s installs and two years of days stay far below the limit': async ({ runDailyTotals }) => {
    const e = installs(30000, 2500, '2027-01-10', 90);
    for (let d = 1; d <= 730; d++) e[`summary:${iso(Date.parse('2027-01-10') - d * DAY).slice(0, 10)}`] = '{"dau":300}';
    const kv = store(e);
    await runDailyTotals(kv, new Date('2027-01-10T05:00:00Z'));
    assert.ok(kv.ops < 700, `${kv.ops} operations`);
    assert.strictEqual(kv.json('cache:stats').totalUsers, 30000);
    assert.strictEqual(kv.json('cache:timeseries').daily.length, 730);
  },
  'both public answers, and yesterday, hold the right numbers': async ({ runDailyTotals }) => {
    const user = (version, os, lastSeen) => JSON.stringify({ version, os, lastSeen, totalSessions: 3, totalSeconds: 5400 });
    const kv = store({
      'user:a': user('1.14.11', 'win32', '2027-01-09T20:00:00Z'), 'user:b': user('1.14.10', 'linux', '2027-01-10T01:00:00Z'),
      'user:c': user('1.14.10', 'darwin', '2026-12-01T01:00:00Z'),
      'day:2027-01-10:b': '1', 'day:2027-01-09:a': '1', 'day:2027-01-09:b': '1', 'day:2027-01-04:x:y': '1', 'day:2027-01-03:c': '1',
      'summary:2027-01-03': '{"dau":1}', 'summary:2027-01-04': '{"dau":1}', 'summary-month:2026-12': '{"mau":5}',
      'global:qsos': '12', 'global:qsos:pota': '7', 'global:respots': '4', 'global:respots:sota': '2',
    });
    await runDailyTotals(kv, new Date('2027-01-10T05:00:00Z'));
    assert.deepStrictEqual(kv.json('summary:2027-01-09'), { dau: 2, versions: { '1.14.11': 1, '1.14.10': 1 }, platforms: { win32: 1, linux: 1 }, totalQsos: 12, totalRespots: 4 });
    assert.deepStrictEqual(kv.json('cache:timeseries'), {
      daily: [{ date: '2027-01-03', dau: 1 }, { date: '2027-01-04', dau: 1 }, { date: '2027-01-09', dau: 2 }],
      monthly: [{ month: '2026-12', mau: 5 }],
      current: { totalUsers: 3, activeToday: 1, activeThisWeek: 3, versions: { '1.14.11': 1, '1.14.10': 2 }, platforms: { win32: 1, linux: 1, darwin: 1 }, totalQsos: 12, totalRespots: 4 },
      updatedAt: '2027-01-10T05:00:00.000Z',
    });
    assert.deepStrictEqual(kv.json('cache:stats'), {
      totalUsers: 3, activeLastWeek: 2, totalSessions: 9, totalHours: 5, totalQsos: 12, qsos: { pota: 7, sota: 0, wwff: 0, llota: 0 },
      totalRespots: 4, respots: { pota: 0, sota: 2, wwff: 0, llota: 0 }, versions: { '1.14.11': 1, '1.14.10': 2 },
      platforms: { win32: 1, linux: 1, darwin: 1 }, updatedAt: '2027-01-10T05:00:00.000Z',
    });
  },
  'missed months are counted later, a month that lost its first days says so, and nothing stored is counted again': async ({ runDailyTotals }) => {
    const e = installs(50, 10, '2027-01-02', 89); // back to 2026-10-06
    e['summary-month:2026-12'] = '{"mau":777}';
    const kv = store(e, { slowLists: true }); // what the run wrote is not in its lists yet, as Cloudflare allows
    await runDailyTotals(kv, new Date('2027-01-02T05:00:00Z'));
    assert.strictEqual(kv.ttl['summary-month:2026-10'], 730 * 86400);
    assert.strictEqual(kv.ttl['summary:2027-01-01'], 730 * 86400);
    assert.strictEqual(kv.json('cache:timeseries').daily.at(-1).date, '2027-01-01');
    const oct = kv.json('summary-month:2026-10');
    assert.strictEqual(oct.mau, 50);
    assert.strictEqual(oct.countedFrom, '2026-10-05');
    assert.deepStrictEqual(oct.versions, {}, 'what runs in January is not what ran in October');
    const nov = kv.json('summary-month:2026-11');
    assert.strictEqual(nov.mau, 50);
    assert.ok(!('countedFrom' in nov));
    assert.strictEqual(kv.json('summary-month:2026-12').mau, 777);
    assert.strictEqual(kv.json('summary-month:2027-01'), null, 'a month that is not over');
    assert.deepStrictEqual(kv.json('cache:timeseries').monthly.map((m) => [m.month, m.mau, m.countedFrom]),
      [['2026-10', 50, '2026-10-05'], ['2026-11', 50, undefined], ['2026-12', 777, undefined]]);
  },
  'an install whose record runs out while the count reads it is left out': async ({ runDailyTotals }) => {
    const kv = store({ 'user:a': '{"version":"1","os":"linux","totalSessions":1}', 'user:b': '{}' });
    const get = kv.get;
    kv.get = async (...a) => { kv.map.delete('user:b'); return get(...a); };
    const list = kv.list;
    kv.list = async (o) => { const r = await list(o); if (o.prefix === 'user:') r.keys = [{ name: 'user:a' }, { name: 'user:b' }]; return r; };
    await runDailyTotals(kv, new Date('2027-01-10T05:00:00Z'));
    assert.strictEqual(kv.json('cache:stats').totalSessions, 1);
  },
  'a run on the 31st looks at the right months': async ({ runDailyTotals }) => {
    const kv = store(installs(20, 5, '2027-03-31', 89));
    await runDailyTotals(kv, new Date('2027-03-31T05:00:00Z'));
    assert.deepStrictEqual(kv.json('cache:timeseries').monthly.map((m) => m.month), ['2027-01', '2027-02']);
  },
  'last month is counted on the 1st, with its versions': async ({ runDailyTotals }) => {
    const kv = store(installs(20, 5, '2027-01-31', 31));
    await runDailyTotals(kv, new Date('2027-02-01T05:00:00Z'));
    assert.deepStrictEqual(kv.json('summary-month:2027-01'), { mau: 20, versions: { '1.14.11': 10, '1.14.10': 10 }, platforms: { win32: 20 } });
  },
  'a day that was missed is counted by the next run; an empty one is not made up': async ({ runDailyTotals }) => {
    const kv = store({ 'day:2026-10-13:a': '1', 'user:a': '{"version":"1.14.11","os":"win32"}', 'day:2027-01-05:a': '1', 'day:2027-01-05:b': '1', 'summary:2027-01-06': '{"dau":9}', 'day:2027-01-06:a': '1' });
    await runDailyTotals(kv, new Date('2027-01-10T05:00:00Z'));
    assert.deepStrictEqual(kv.json('cache:timeseries').daily,
      [{ date: '2026-10-13', dau: 1 }, { date: '2027-01-05', dau: 2 }, { date: '2027-01-06', dau: 9 }, { date: '2027-01-09', dau: 0 }]);
    assert.deepStrictEqual(kv.json('summary:2027-01-05'), { dau: 2 }, 'not what runs now');
  },
  'the Worker itself runs the count, and nobody outside can start it': async () => {
    const worker = (await load('telemetry-worker.js')).default;
    const kv = store({});
    await worker.scheduled(null, { TELEMETRY: kv }, null);
    assert.ok(kv.json('cache:stats') && kv.json('cache:timeseries'));
    const before = kv.ops;
    const r = await worker.fetch(new Request('https://x/rebuild-cache', { method: 'POST' }), { TELEMETRY: kv });
    assert.strictEqual(r.status, 404);
    assert.strictEqual(kv.ops, before);
    const stats = await worker.fetch(new Request('https://x/stats'), { TELEMETRY: kv });
    assert.strictEqual((await stats.json()).totalUsers, 0);
  },
};

(async () => {
  const mod = await load('usage-totals.js');
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(mod); console.log('  ok  ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message || e)); }
  }
  console.log(`\n${Object.keys(tests).length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
