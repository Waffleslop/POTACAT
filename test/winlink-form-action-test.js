// A Winlink form whose Submit Pat did not point at itself (#1286).
//
// Pat v1.0.1 internal/forms/forms.go fillFormTemplate (github.com/la5nta/pat
// at 2ad31e8) rewrites "http://{FormServer}:{FormPort}" and
// "http://localhost:8001" in a form page to its submit URL, which for a new
// form is "/api/form?" + the page's own query (the GET /api/forms handler).
// A form that writes "http://localhost:{FormPort}" instead (Off-Grid Spotting
// & Hunting) keeps that action: Submit goes nowhere, the window goes white and
// no message is built. POTACAT points such a form at the URL Pat would have
// written: lib/winlink-forms.js formSubmitUrl / formActionFixScript, run by
// main.js in the form page after each load.
//
// Every form here is made up; no Winlink form text is in the repo. A real Pat
// runs at the end when assets/pat has one (or POTACAT_TEST_PAT names one),
// offline: it never connects, and the forms are fixtures.
// Run: node test/winlink-form-action-test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { readSrc } = require('./_src');
const F = require('../lib/winlink-forms');
const { WinlinkClient } = require('../lib/winlink-client');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'http://127.0.0.1:8080';
let pass = 0, fail = 0, skip = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const main = readSrc(path.join(ROOT, 'main.js'));
function fnBody(name) {
  const i = main.indexOf('function ' + name + '(');
  assert.ok(i >= 0, name + ' is in main.js');
  const open = main.indexOf('{\n', i);
  let depth = 0;
  for (let j = open; j < main.length; j++) {
    if (main[j] === '{') depth++;
    else if (main[j] === '}' && --depth === 0) return main.slice(i, j + 1);
  }
  return main.slice(i);
}

// A page's forms, as far as the script touches them.
function fakeDocument(actions) {
  const forms = actions.map((a) => {
    const attrs = a === null ? {} : { action: a };
    return { attrs, getAttribute: (k) => (k in attrs ? attrs[k] : null), setAttribute: (k, v) => { attrs[k] = String(v); } };
  });
  return { forms, actions: () => forms.map((f) => (f.attrs.action === undefined ? null : f.attrs.action)) };
}
function runScript(script, doc) { new Function('document', script)(doc); }

test('the spelling Pat leaves alone: http://localhost:{FormPort}, any case, a trailing slash', () => {
  for (const a of ['http://localhost:{FormPort}', 'HTTP://LOCALHOST:{FORMPORT}', 'http://localhost:{FormPort}/', ' http://localhost:{formport} ']) {
    assert.ok(F.isUnrewrittenFormAction(a), a);
  }
  for (const a of ['', null, undefined, 'http://{FormServer}:{FormPort}', '/api/form?template=x', 'http://localhost:8001',
    'http://localhost:{FormPort}/elsewhere', 'https://localhost:{FormPort}', 'http://evil.example/?http://localhost:{FormPort}']) {
    assert.ok(!F.isUnrewrittenFormAction(a), String(a));
  }
});

test('the submit URL is the one Pat writes for a new form: /api/form with the page\'s own template', () => {
  const tpl = 'Specialized forms\\Off-Grid Spotting & Hunting\\Off-Grid Spotting & Hunting.txt';
  const u = F.formSubmitUrl(ORIGIN, tpl);
  assert.strictEqual(u, ORIGIN + '/api/form?template=' + encodeURIComponent(tpl));
  assert.strictEqual(F.fillUrl(ORIGIN, tpl).replace('/api/forms?', '/api/form?'), u, 'the form page\'s query, unchanged');
  assert.strictEqual(new URL(u).searchParams.get('template'), tpl, 'the & in the folder name stays inside the path');
  assert.strictEqual(F.formUrlKind(u, ORIGIN), 'submit');
  assert.deepStrictEqual(F.navigationVerdict(u, ORIGIN, { submit: true }), { allow: true, kind: 'submit' });
  assert.ok(F.requestAllowed({ url: u, method: 'POST', resourceType: 'mainFrame' }, ORIGIN, { submit: true }), 'the form window lets it through');
  assert.strictEqual(F.formSubmitUrl(ORIGIN, ''), '');
  assert.strictEqual(F.formSubmitUrl('', tpl), '');
});

test('the page script: only forms Pat left at localhost:{FormPort} are pointed at Pat', () => {
  const u = F.formSubmitUrl(ORIGIN, 'Specialized forms/Off-Grid/Off-Grid.txt');
  const script = F.formActionFixScript(u, ORIGIN);
  assert.ok(script);
  const doc = fakeDocument(['http://localhost:{FormPort}', 'http://localhost:{FormPort}', '/api/form?template=already', null, 'HTTP://localhost:{FormPort}/']);
  runScript(script, doc);
  assert.deepStrictEqual(doc.actions(), [u, u, '/api/form?template=already', null, u]);
  runScript(script, fakeDocument([])); // a page with no forms (Pat's reply after Submit)
  runScript(script, {}); // no document.forms at all
  assert.ok(!/require|process|ipc|fetch|XMLHttpRequest|innerHTML/.test(script), 'it gives the page nothing else');
});

test('the page script is never built for anything but Pat\'s own submit URL', () => {
  assert.strictEqual(F.formActionFixScript('', ORIGIN), '');
  assert.strictEqual(F.formActionFixScript('http://evil.example/api/form?template=x', ORIGIN), '');
  assert.strictEqual(F.formActionFixScript(ORIGIN + '/api/mailbox/out', ORIGIN), '');
  assert.strictEqual(F.formActionFixScript(ORIGIN + '/api/forms?template=x', ORIGIN), '');
  // A quote in the path cannot break out of the string.
  const odd = F.formSubmitUrl(ORIGIN, 'a"b\'c</script>.txt');
  const doc = fakeDocument(['http://localhost:{FormPort}']);
  runScript(F.formActionFixScript(odd, ORIGIN), doc);
  assert.deepStrictEqual(doc.actions(), [odd]);
});

test('main.js: a new form\'s page gets the script after each load; a viewed or reply form does not', () => {
  const open = fnBody('winlinkFormOpen');
  assert.ok(/const fixAction = kind === 'new' \? WinlinkForms\.formActionFixScript\(WinlinkForms\.formSubmitUrl\(origin, String\(o\.path \|\| ''\)\), origin\) : '';/.test(open));
  assert.ok(/await openWinlinkFormWindow\(\{ url, origin, id, submit: kind !== 'view', title, fixAction \}\);/.test(open));
  const w = fnBody('openWinlinkFormWindow');
  assert.ok(/function openWinlinkFormWindow\(\{ url, origin, id, title, submit, fixAction \}\)/.test(w));
  assert.ok(/wc\.on\('dom-ready', \(\) => \{[\s\S]*?if \(fixAction\) wc\.executeJavaScript\(fixAction\)\.catch\(\(\) => \{\}\);[\s\S]*?\}\);/.test(w));
});

// ── a real Pat, offline, with made-up forms (skipped when there is none) ──

function freePort() {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
function writeFixtureForms(dir) {
  const d = path.join(dir, 'Test Forms', 'Spot & Hunt');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'Potacat Spot.txt'), 'Form: Potacat_Spot_Input.html\nTo: N0CALL\nSubject: Spot <var Ref>\nMsg:\nRef: <var Ref>\n');
  fs.writeFileSync(path.join(d, 'Potacat_Spot_Input.html'),
    '<html><body><form id="a" method="post" enctype="multipart/form-data" action="http://localhost:{FormPort}"><input name="Ref"><input type="submit"></form>'
    + '<form id="b" method="post" enctype="multipart/form-data" action="http://localhost:{FormPort}"><input name="Ref"></form></body></html>');
  fs.writeFileSync(path.join(dir, 'Standard_Forms_Version.dat'), '0.0.0.1');
}

test('a real Pat (offline): it leaves localhost:{FormPort}; the URL POTACAT writes builds the message', async () => {
  const WinlinkPat = require('../lib/winlink-pat');
  const bin = process.env.POTACAT_TEST_PAT || path.join(ROOT, 'assets', 'pat', WinlinkPat.patBinaryName());
  if (!fs.existsSync(bin)) { skip++; return 'skip'; }
  const { patTestEnv } = require('./modem-loopback/pat-env');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-form-action-'));
  const port = await freePort();
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(WinlinkPat.buildPatConfig({ mycall: 'N0CALL', httpPort: port }), null, 2));
  const mbox = path.join(dir, 'mailbox');
  const forms = path.join(dir, 'forms');
  fs.mkdirSync(mbox, { recursive: true });
  writeFixtureForms(forms);
  const args = WinlinkPat.buildPatArgs({ configPath: cfgPath, mboxDir: mbox, logPath: path.join(dir, 'pat.log'), eventLogPath: path.join(dir, 'pat-events.json'), formsDir: forms });
  const proc = spawn(bin, args, { stdio: 'ignore', env: patTestEnv(dir, ['N0CALL']), windowsHide: true });
  const c = new WinlinkClient({ port });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { try { await c.status(); up = true; } catch { await new Promise((r) => setTimeout(r, 250)); } }
    assert.ok(up, 'Pat answered');
    const cat = F.shapeCatalog(await c.formCatalog());
    const form = cat.forms[0];
    assert.strictEqual(form.name, 'Potacat Spot');
    const origin = F.patOrigin(port);
    const page = await (await fetch(F.fillUrl(origin, form.path))).text();
    const actions = [...page.matchAll(/action="([^"]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(actions, ['http://localhost:{FormPort}', 'http://localhost:{FormPort}'], 'Pat left both as the form wrote them');
    const submit = F.formSubmitUrl(origin, form.path);
    const doc = fakeDocument(actions);
    runScript(F.formActionFixScript(submit, origin), doc);
    assert.deepStrictEqual(doc.actions(), [submit, submit]);
    const id = F.newFormInstanceId(crypto.randomBytes);
    const fd = new FormData(); fd.append('Ref', 'US-0001');
    const posted = await fetch(submit, { method: 'POST', body: fd, headers: { cookie: F.formCookieHeader(id) } });
    assert.strictEqual(posted.status, 200);
    const back = F.formResultToCompose(await c.formData(id), { readOnly: false });
    assert.deepStrictEqual([back.to, back.subject], ['N0CALL', 'Spot US-0001']);
    assert.ok(/Ref: US-0001/.test(back.body));
  } finally {
    c.close();
    try { proc.kill(); } catch {}
  }
});

test('this test is in the list CI runs', () => {
  assert.ok(readSrc(path.join(ROOT, 'scripts', 'run-tests.js')).includes("'test/winlink-form-action-test.js'"));
});

(async () => {
  console.log('Winlink form whose Submit Pat did not rewrite (#1286)');
  for (const [name, fn] of queue) {
    try {
      const r = await fn();
      if (r === 'skip') console.log('  skip ' + name + ' (no Pat binary: assets/pat or POTACAT_TEST_PAT)');
      else { pass++; console.log('  ok  ' + name); }
    } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ''}`);
  process.exitCode = fail ? 1 : 0;
})();
