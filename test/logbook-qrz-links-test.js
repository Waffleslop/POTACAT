#!/usr/bin/env node
'use strict';
// Logbook QRZ links (Casey, 2026-12-02): "Add links to QRZ when clicking call
// signs or a QRZ link in the logbook and in the detail page for a log. There's
// a footer notice that QRZ isn't pulled in the logbook detail page but it
// should be."
//  - lib/qrz-link.js: one QRZ page URL, https://www.qrz.com/db/<base call>.
//  - Logbook: every call is a link to it; its click does not select the row,
//    and a double-click still edits the call.
//  - Contact details: Open QRZ page and the call itself, with or without a QRZ
//    login; the footer says what to do instead of "No QRZ.com lookup".
//  - QRZ: Contact details asks again for a call QRZ gave nothing for, once
//    DETAIL_NULL_RETRY_MS has passed (spot lookups keep the cached answer).
//  - ECHOCAT Web Logbook: the call opens the same page.
// Run: node test/logbook-qrz-links-test.js
const assert = require('assert');
const path = require('path');
const { readSrc } = require('./_src');
const QrzLink = require('../lib/qrz-link');
const ExternalUrl = require('../lib/external-url');
const { QrzClient, DETAIL_NULL_RETRY_MS } = require('../lib/qrz');

const root = path.join(__dirname, '..');
const read = (p) => readSrc(path.join(root, p));

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  pending.push((async () => {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.message || e)); }
  })());
}

console.log('Logbook QRZ links');

test('qrzUrl: the base call, upper case, on qrz.com/db', () => {
  assert.strictEqual(QrzLink.qrzUrl('w1xyz'), 'https://www.qrz.com/db/W1XYZ');
  assert.strictEqual(QrzLink.qrzUrl('W1XYZ/P'), 'https://www.qrz.com/db/W1XYZ');
  assert.strictEqual(QrzLink.qrzUrl('M/NT6B'), 'https://www.qrz.com/db/NT6B');
  assert.strictEqual(QrzLink.qrzUrl('DL/K3SBP/P'), 'https://www.qrz.com/db/K3SBP');
  assert.strictEqual(QrzLink.qrzUrl(' k3sbp '), 'https://www.qrz.com/db/K3SBP');
});

test('qrzUrl: nothing for what is not a callsign', () => {
  for (const v of ['', null, undefined, 'NETNAME', '12345', 'A1', 'K1A<B>"x', 'W1XYZ ABC']) {
    assert.strictEqual(QrzLink.qrzUrl(v), '', JSON.stringify(v));
  }
});

test('qrzUrl: every link is on the open-external allowlist (lib/external-url.js)', () => {
  const u = QrzLink.qrzUrl('W1XYZ/P');
  assert.strictEqual(ExternalUrl.checked(u), u);
});

test('Logbook: the CALL cell is a QRZ link built from lib/qrz-link.js', () => {
  const js = read('renderer/qso-popout.js');
  const b0 = js.indexOf('buildRow(q) {');
  const build = js.slice(b0, js.indexOf('invalidate()', b0));
  assert.ok(/if \(c\.key === 'CALL'\) fillCallCell\(td, text\);/.test(build), 'buildRow fills the call cell with the link');
  const i = js.indexOf('function fillCallCell(');
  assert.ok(i > 0, 'fillCallCell()');
  const f = js.slice(i, js.indexOf('\n}\n', i));
  assert.ok(/QrzLink\.qrzUrl\(call\)/.test(f), 'the URL comes from the shared module');
  assert.ok(/if \(!url\) \{ td\.textContent = call; return; \}/.test(f), 'not a call: plain text');
  assert.ok(/link\.className = 'log-call-link'/.test(f));
  assert.ok(/window\.api\.openExternal\(url\)/.test(f), 'opened through main (open-external allowlist)');
  assert.ok(!/window\.open\(|location\./.test(f), 'never navigates the Logbook');
});

test('Logbook: the call link does not select the row, and a double-click still edits', () => {
  const js = read('renderer/qso-popout.js');
  const i = js.indexOf('function fillCallCell(');
  const f = js.slice(i, js.indexOf('\n}\n', i));
  assert.ok(/e\.stopPropagation\(\)/.test(f), 'its click stays its own');
  assert.ok(/if \(e\.detail > 1\) return;/.test(f), 'the second click of a double-click does not open QRZ');
  assert.ok(/clearTimeout\(qrzOpenTimer\)/.test(f), 'and cancels the first click\'s pending open');
  assert.ok(/setTimeout\(\(\) => \{ qrzOpenTimer = null; window\.api\.openExternal\(url\); \}, QRZ_OPEN_DELAY_MS\)/.test(f));
  const delay = Number((js.match(/const QRZ_OPEN_DELAY_MS = (\d+);/) || [])[1]);
  assert.ok(delay >= 300 && delay <= 600, 'long enough to see a double-click, short enough not to feel slow: ' + delay);
  // The edit handler finds the cell (td.editable) from the link inside it, and Escape puts the link back.
  assert.ok(/const td = e\.target\.closest\('td\.editable'\);/.test(js));
  assert.ok(/function cancel\(\) \{ if \(field === 'CALL'\) fillCallCell\(td, original\); else td\.textContent = original; \}/.test(js));
});

test('Logbook page: jtcat-parser.js, then qrz-link.js, then qso-popout.js; the link is styled', () => {
  const html = read('renderer/qso-popout.html');
  const a = html.indexOf('<script src="jtcat-parser.js"></script>');
  const b = html.indexOf('<script src="../lib/qrz-link.js"></script>');
  const c = html.indexOf('<script src="qso-popout.js"></script>');
  assert.ok(a > 0 && b > a && c > b, 'script order');
  assert.ok(/\.qso-table \.log-call-link \{[^}]*cursor: pointer[^}]*text-decoration: underline/.test(html));
  assert.ok(/\.qso-table \.log-call-link:hover \{ color: var\(--accent-blue, #4fc3f7\)/.test(html), 'links blue (#4fc3f7) on hover');
});

test('Contact details: the call and Open QRZ page open QRZ, shown whenever the call is a callsign', () => {
  const html = read('renderer/contact-popout.html');
  const js = read('renderer/contact-popout.js');
  assert.ok(/<button type="button" class="cd-call" id="cd-call"><\/button>/.test(html), 'the call is a button (the page has no links: lib/window-security.js)');
  assert.ok(/\$\('cd-call'\)\.addEventListener\('click', openQrz\)/.test(js));
  assert.ok(/\$\('cd-qrz'\)\.addEventListener\('click', openQrz\)/.test(js));
  assert.ok(/const openQrz = \(\) => \{ if \(vm && vm\.qrzUrl && api\.openExternal\) api\.openExternal\(vm\.qrzUrl\); \};/.test(js));
  assert.ok(/qrzUrl: QrzLink\.qrzUrl\(call\)/.test(read('lib/contact-card.js')), 'the model sets it from the call, not from a QRZ answer');
  const CC = require('../lib/contact-card');
  const off = CC.build({ call: 'W1XYZ', qrz: null, qrzState: 'off', history: [] });
  assert.strictEqual(off.qrzUrl, 'https://www.qrz.com/db/W1XYZ', 'no QRZ login: still the link');
});

test('Contact details footer: the old "No QRZ.com lookup" line is gone; each case says what to do', () => {
  const CC = require('../lib/contact-card');
  const b = { call: 'W1XYZ', qrz: null, history: [] };
  const off = CC.build({ ...b, qrzState: 'off' }).source;
  assert.ok(!/No QRZ\.com lookup/.test(off + read('lib/contact-card.js').replace(/\/\/.*$/gm, '')), 'not in the model, outside comments');
  assert.ok(/Settings > Station \(QRZ\.com Callsign Lookup\)/.test(off), off);
  // The label it names is the real one.
  assert.ok(/<button type="button" class="settings-tab" data-tab="station">Station<\/button>/.test(read('renderer/index.html')));
  assert.ok(/<input type="checkbox" id="set-enable-qrz"> QRZ\.com Callsign Lookup<\/label>/.test(read('renderer/index.html')));
  assert.ok(/Refresh asks again/.test(CC.build({ ...b, qrzState: 'subscriber' }).source));
  assert.ok(/did not accept your login/.test(CC.build({ ...b, qrzState: 'login-failed' }).source));
  assert.strictEqual(CC.build({ ...b, qrz: { call: 'W1XYZ' }, qrzState: 'subscriber' }).source, 'Looked up on QRZ.com (XML subscription).');
});

test('QRZ: Contact details asks again for a call QRZ gave nothing for, at most once per DETAIL_NULL_RETRY_MS', async () => {
  assert.ok(DETAIL_NULL_RETRY_MS >= 5 * 60 * 1000, 'not every open: QRZ is the operator\'s own account');
  const c = new QrzClient();
  const asked = [];
  c.lookup = async (call) => { asked.push(call); return { call, fname: 'Ann', detail: 99 }; };
  // A fresh null: answered from the cache, QRZ is not asked.
  c._cacheNull('W1AAA');
  assert.strictEqual(await c.lookupDetails('W1AAA'), null);
  assert.deepStrictEqual(asked, []);
  // An old null: asked once more.
  c._nullAt.set('W1AAA', Date.now() - DETAIL_NULL_RETRY_MS - 1000);
  const r = await c.lookupDetails('W1AAA/P');
  assert.strictEqual(r && r.fname, 'Ann');
  assert.deepStrictEqual(asked, ['W1AAA']);
  // Spot lookups keep the cached null (lookup() itself is unchanged).
  const c2 = new QrzClient();
  c2._cacheNull('W1BBB');
  c2._nullAt.set('W1BBB', 0);
  assert.strictEqual(await c2.lookup('W1BBB', { priority: 'low' }), null);
  // Refresh (forget) clears both.
  c2.forget('W1BBB');
  assert.ok(!c2._cache.has('W1BBB') && !c2._nullAt.has('W1BBB'));
});

test('QRZ: every null QRZ answer goes through _cacheNull (so it carries its time)', () => {
  const src = read('lib/qrz.js');
  const body = src.slice(src.indexOf('  async _doLookup('), src.indexOf('  /**', src.indexOf('  async _doLookup(')));
  assert.ok(!/_cache\.set\(callsign, null\)/.test(body), 'no bare null in _doLookup');
  assert.strictEqual((body.match(/return this\._cacheNull\(callsign\);/g) || []).length, 3);
  assert.ok(/this\._nullAt\.delete\(callsign\);\n    this\._cache\.set\(callsign, result\);/.test(src), 'an answer clears it');
});

test('ECHOCAT Web Logbook: the call opens its QRZ page; the rest of the header still opens the edit', () => {
  const js = read('renderer/remote.js');
  const r = js.slice(js.indexOf('function renderLogbook()'), js.indexOf('// Search input', js.indexOf('function renderLogbook()')));
  assert.ok(/const qrzUrl = QrzLink\.qrzUrl\(q\.CALL \|\| ''\);/.test(r));
  assert.ok(/class="lb-call lb-call-link" role="link" data-qrz="\$\{esc\(qrzUrl\)\}"/.test(r));
  const h = js.indexOf("lbList.addEventListener('click', (e) => {");
  const first = js.slice(h, h + 600);
  assert.ok(/const callLink = e\.target\.closest\('\.lb-call-link'\);/.test(first), 'checked first, before expand');
  assert.ok(/window\.open\(callLink\.dataset\.qrz, '_blank', 'noopener'\);\s*return;\s*\}/.test(first), 'opens and stops there');
  const html = read('renderer/remote.html');
  assert.ok(html.indexOf('<!-- jtcat-parser-js -->') < html.indexOf('<!-- qrz-link-js -->'), 'after JtcatParser');
  assert.ok(/\['qrz-link-js', 'qrz-link\.js'\]/.test(read('lib/remote-server.js')), 'inlined by remote-server');
  assert.ok(/\.lb-call-link \{ cursor: pointer;/.test(read('renderer/remote.css')));
});

test('this test is in the list CI runs', () => {
  assert.ok(read('scripts/run-tests.js').includes("'test/logbook-qrz-links-test.js'"));
});

Promise.all(pending).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
