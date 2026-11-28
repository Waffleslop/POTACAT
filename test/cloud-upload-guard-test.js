// lib/cloud-upload-guard.js (#1148, cloud handoff 2026-11-28 "upload warning").
// Two shacks each uploading the same imported log doubled it in Cloud, and a
// PC re-sent its copies after a cleanup because it asked Cloud only about its
// own ids. Here: when Upload asks first, and which records Cloud lacks.
//
// Run:  node test/cloud-upload-guard-test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const G = require('../lib/cloud-upload-guard');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (err) { failures++; console.error(`  FAIL ${name}\n       ${err.stack || err.message}`); }
}

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';
const U4 = '44444444-4444-4444-8444-444444444444';

// ── the caution before Upload ──────────────────────────────────────────────
check('decideUploadCaution: nothing on Cloud (or unknown) -> no question', () => {
  for (const cloudQsos of [0, null, undefined, NaN, -3, 'x']) {
    assert.deepStrictEqual(G.decideUploadCaution({ cloudQsos }), { ask: false }, String(cloudQsos));
  }
  assert.deepStrictEqual(G.decideUploadCaution(), { ask: false });
});

check('decideUploadCaution: contacts on Cloud -> asks, with the live count and the agreed words', () => {
  const d = G.decideUploadCaution({ cloudQsos: 24812, locale: 'en-US' });
  assert.strictEqual(d.ask, true);
  assert.strictEqual(d.count, 24812);
  assert.strictEqual(d.title, 'POTACAT Cloud already has 24,812 contacts for this account.');
  assert.deepStrictEqual(d.lines, [
    "If this PC's log is a separate copy of the same contacts (for example, you imported the same log on each shack), uploading stores each one a second time.",
    'Upload from one PC only. Your other PCs get the contacts through sync.',
  ]);
  assert.deepStrictEqual([d.goLabel, d.cancelLabel], ['Upload anyway', 'Cancel']);
  assert.strictEqual(G.decideUploadCaution({ cloudQsos: 1, locale: 'en-US' }).title, 'POTACAT Cloud already has 1 contact for this account.');
  assert.strictEqual(G.decideUploadCaution({ cloudQsos: '1500', locale: 'en-US' }).title, 'POTACAT Cloud already has 1,500 contacts for this account.');
});

// ── which records Cloud does not hold ──────────────────────────────────────
check('recordIds: own id first, then aliases; lower-cased, well-formed, once each', () => {
  assert.deepStrictEqual(G.recordIds({ APP_POTACAT_UUID: U1.toUpperCase(), APP_POTACAT_MERGED_UUIDS: ` ${U2},bogus,,${U1},${U3.toUpperCase()} ` }), [U1, U2, U3]);
  assert.deepStrictEqual(G.recordIds({ APP_POTACAT_UUID: 'not-a-uuid', APP_POTACAT_MERGED_UUIDS: '' }), []);
  assert.deepStrictEqual(G.recordIds(null), []);
});

// Each row: the record, what /missing answered (lower-cased, as checkMissing returns), and where it lands.
const TABLE = [
  { name: 'no aliases, own id missing', rec: { APP_POTACAT_UUID: U1 }, missing: [U1], expect: 'missing' },
  { name: 'no aliases, own id on Cloud', rec: { APP_POTACAT_UUID: U1 }, missing: [], expect: 'onCloud', viaAlias: 0 },
  { name: 'an alias on Cloud, own id missing', rec: { APP_POTACAT_UUID: U1, APP_POTACAT_MERGED_UUIDS: `${U2},${U3}` }, missing: [U1, U3], expect: 'onCloud', viaAlias: 1 },
  { name: 'own id and every alias missing', rec: { APP_POTACAT_UUID: U1, APP_POTACAT_MERGED_UUIDS: `${U2},${U3}` }, missing: [U1, U2, U3], expect: 'missing' },
  { name: 'mixed case: upper-case ids in the log, lower-case answer', rec: { APP_POTACAT_UUID: U1.toUpperCase(), APP_POTACAT_MERGED_UUIDS: U2.toUpperCase() }, missing: [U1, U2], expect: 'missing' },
  { name: 'mixed case: upper-case alias held on Cloud', rec: { APP_POTACAT_UUID: U1, APP_POTACAT_MERGED_UUIDS: U2.toUpperCase() }, missing: [U1], expect: 'onCloud', viaAlias: 1 },
  { name: 'an empty alias string counts as no aliases', rec: { APP_POTACAT_UUID: U1, APP_POTACAT_MERGED_UUIDS: '' }, missing: [U1], expect: 'missing' },
  { name: 'an alias string of commas only counts as no aliases', rec: { APP_POTACAT_UUID: U1, APP_POTACAT_MERGED_UUIDS: ',,' }, missing: [], expect: 'onCloud', viaAlias: 0 },
  { name: 'no usable id at all: Cloud cannot hold it, so it is sent', rec: { APP_POTACAT_UUID: 'bogus' }, missing: [], expect: 'missing' },
];

for (const row of TABLE) {
  check(`partitionByCloud: ${row.name}`, () => {
    const out = G.partitionByCloud([row.rec], new Set(row.missing));
    assert.strictEqual(out[row.expect].length, 1, JSON.stringify(out));
    assert.strictEqual(out[row.expect][0], row.rec, 'the record itself, never a copy');
    assert.strictEqual(out.missing.length + out.onCloud.length, 1);
    if (row.expect === 'onCloud') assert.strictEqual(out.viaAlias, row.viaAlias);
  });
}

check('partitionByCloud: several records keep their order; an array answer works like a Set', () => {
  const a = { APP_POTACAT_UUID: U1 };
  const b = { APP_POTACAT_UUID: U2, APP_POTACAT_MERGED_UUIDS: U4 };
  const c = { APP_POTACAT_UUID: U3 };
  const out = G.partitionByCloud([a, b, c], [U1.toUpperCase(), U2, U3]);
  assert.deepStrictEqual(out.missing, [a, c]);
  assert.deepStrictEqual(out.onCloud, [b]);
  assert.strictEqual(out.viaAlias, 1);
});

check('idsToAsk: every id of every record, lower-cased, once; malformed ones left out', () => {
  const ids = G.idsToAsk([
    { APP_POTACAT_UUID: U1, APP_POTACAT_MERGED_UUIDS: `${U2.toUpperCase()},` },
    { APP_POTACAT_UUID: U2, APP_POTACAT_MERGED_UUIDS: 'junk' },
    { APP_POTACAT_UUID: 'nope' },
  ]);
  assert.deepStrictEqual(ids, [U1, U2]);
  assert.deepStrictEqual(G.idsToAsk([]), []);
});

// ── wiring ─────────────────────────────────────────────────────────────────
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');

check('wiring: upload and catch-up share the one check', () => {
  const ipc = read('lib/cloud-ipc.js');
  const up = ipc.slice(ipc.indexOf('async function uploadFullLog'), ipc.indexOf('function startBackgroundSync'));
  const rec = ipc.slice(ipc.indexOf('async function reconcileWithCloud'), ipc.indexOf('async function uploadFullLog'));
  for (const [name, body] of [['uploadFullLog', up], ['reconcileWithCloud', rec]]) {
    assert.ok(/CloudUploadGuard\.idsToAsk\(/.test(body), `${name} asks about aliases`);
    assert.ok(/CloudUploadGuard\.partitionByCloud\(/.test(body), `${name} uses the shared split`);
    assert.ok(/checkMissing\(ask\)/.test(body), `${name} uses /v1/sync/missing`);
  }
});

check('wiring: every Upload path goes through the caution, in the app\'s own dialog', () => {
  const ui = read('renderer/cloud-ui.js');
  const fn = ui.slice(ui.indexOf('async function runInitialUpload'), ui.indexOf('if (initialUploadBtn) initialUploadBtn.addEventListener'));
  assert.ok(/decideUploadCaution\(/.test(fn), 'runInitialUpload decides');
  // Before the scan and before the confirm:false short-cut can skip it.
  assert.ok(fn.indexOf('decideUploadCaution(') < fn.indexOf('cloudBulkPrepare('), 'asked before scanning');
  assert.ok(!/ask && [^\n]*decideUploadCaution/.test(fn), 'not gated on confirm');
  assert.ok(/askUploadCaution\(/.test(fn) && !/window\.confirm\(/.test(fn.slice(0, fn.indexOf('cloudBulkPrepare('))), 'in-page dialog, not window.confirm');
  assert.ok(/already on Cloud/.test(fn), 'the done text says how many were already on Cloud');
  const html = read('renderer/index.html');
  const dlg = html.slice(html.indexOf('<dialog id="cloud-upload-caution-dialog"'), html.indexOf('</dialog>', html.indexOf('<dialog id="cloud-upload-caution-dialog"')));
  assert.ok(dlg.length > 0, 'the dialog exists');
  assert.ok(/id="cloud-upload-caution-cancel"[^>]*autofocus/.test(dlg), 'Cancel has focus');
  assert.ok(dlg.indexOf('cloud-upload-caution-go') >= 0);
  assert.ok(html.indexOf('../lib/cloud-upload-guard.js') >= 0 && html.indexOf('../lib/cloud-upload-guard.js') < html.indexOf('src="cloud-ui.js"'), 'loaded before cloud-ui.js');
});

if (failures) { console.error(`\n${failures} cloud-upload-guard test(s) FAILED`); process.exit(1); }
console.log('\nall cloud-upload-guard tests passed');
