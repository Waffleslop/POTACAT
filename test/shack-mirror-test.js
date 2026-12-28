'use strict';
// #1405: a remote shack's Custom CAT buttons, CW macros and watchlist shown on
// the desktop driving it. The one rule: the shack's values never reach this
// computer's settings or local storage, and this computer's never reach the shack.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { mirrorOn, mirrorOffered, createShackMirror } = require('../lib/shack-mirror');
const CustomCatFollow = require('../lib/custom-cat-follow');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const jobs = [];
const test = (name, fn) => jobs.push([name, fn]);

const shed = { id: 't1', name: 'Shed', kind: 'token', mirrorSettings: true };
const blob = () => ({
  customCatButtons: [{ name: 'AMP', command: 'EX1;', rigs: ['r2'] }],
  remoteCwMacros: [{ label: 'CQ', text: 'CQ SHED' }],
  remoteCwBanks: { run: [{ label: 'RUN', text: 'RUN SHED' }], sp: [{ label: 'CQ', text: 'CQ SHED' }], esm: true },
  watchlist: 'K1ABC, W1AW:20m', watchlistGroups: [{ name: 'Friends', callsigns: 'K2X' }],
});
const caps = ['watchlist-sync'];
function linked(target = shed, b = blob(), c = caps) { const m = createShackMirror(); m.connected(target, b, c); return m; }

test('off unless turned on for that shack, and never on a Guest Pass', () => {
  assert.strictEqual(mirrorOn({ id: 'a', accountLinked: true }), false);
  assert.strictEqual(mirrorOn({ ...shed, kind: 'pass' }), false);
  assert.strictEqual(mirrorOffered({ ...shed, kind: 'pass' }), false);
  assert.strictEqual(linked({ ...shed, mirrorSettings: undefined }).view(), null);
  assert.strictEqual(linked({ ...shed, kind: 'pass' }).view(), null);
});

test('turning it on and off works at once, on the shack that is linked', () => {
  const m = linked({ ...shed, mirrorSettings: false });
  m.settingsUpdate({ watchlist: 'N0NEW' });
  m.setOn({ ...shed, id: 'other' });
  assert.strictEqual(m.view(), null, 'another shack\'s switch');
  m.setOn(shed);
  assert.strictEqual(m.view().watchlist, 'N0NEW', 'what arrived while it was off');
  m.setOn({ ...shed, mirrorSettings: false });
  assert.strictEqual(m.view(), null);
});

test('an empty part is empty; a part an older shack never sent is left to this computer', () => {
  const v = linked(shed, { customCatButtons: [], remoteCwMacros: null, watchlist: '' }).view();
  assert.deepStrictEqual(v.customCatButtons, []);
  assert.ok(v.cwBanks.sp[0].text.includes('{MYCALL}'), 'a shack with no saved macros uses the shipped set');
  assert.strictEqual(v.watchlist, '');
  assert.strictEqual(v.watchlistGroups, null);
  const old = linked(shed, {}).view();
  assert.deepStrictEqual([old.customCatButtons, old.cwBanks, old.watchlist], [null, null, null]);
});

test('buttons go by the shack\'s radio, not this computer\'s', () => {
  const m = linked();
  m.rigsUpdate([{ id: 'r1', name: 'IC-7300' }, { id: 'r2', name: 'FTDX10' }], 'r1');
  let v = m.view();
  assert.strictEqual(CustomCatFollow.visibleSlots(v.customCatButtons, v.activeRigId).length, 0);
  m.rigsUpdate([{ id: 'r2', name: 'FTDX10' }], 'r2');
  v = m.view();
  assert.strictEqual(CustomCatFollow.visibleSlots(v.customCatButtons, v.activeRigId).length, 1);
});

test('what view() gives out cannot change what is held, and the message given in is not kept', () => {
  const b = blob();
  const m = linked(shed, b);
  m.view().customCatButtons[0].name = 'X';
  b.customCatButtons[0].name = 'Y';
  assert.strictEqual(m.view().customCatButtons[0].name, 'AMP');
});

test('edits become the messages a phone sends', () => {
  const m = linked();
  assert.deepStrictEqual(m.edit('custom-cat', 't1', [{ name: 'A', command: 'B;' }]), { ok: true, message: { type: 'save-custom-cat-buttons', buttons: [{ name: 'A', command: 'B;' }] } });
  assert.strictEqual(m.view().customCatButtons[0].name, 'A');
  const cw = m.edit('cw-hunter', 't1', [{ label: 'HI', text: 'HI HI' }]);
  assert.deepStrictEqual(cw.message, { type: 'save-cw-macros', macros: [{ label: 'HI', text: 'HI HI' }] });
  assert.strictEqual(m.view().cwBanks.sp[0].text, 'HI HI');
  assert.strictEqual(m.view().cwBanks.run[0].text, 'RUN SHED', 'the Run bank is not touched');
  assert.deepStrictEqual(m.edit('watchlist', 't1', { add: ['K9ZZ'] }).message, { type: 'watchlist-edit', add: ['K9ZZ'], remove: [] });
  assert.strictEqual(m.view().watchlist, 'K1ABC, W1AW:20m, K9ZZ');
});

test('an edit never lands on another shack, and is refused in words when it cannot be sent', () => {
  const m = linked();
  for (const r of [m.edit('custom-cat', 'other', []), linked(shed, blob(), []).edit('watchlist', 't1', { add: ['K9ZZ'] }), linked(shed, {}).edit('custom-cat', 't1', []), m.edit('watchlist', 't1', { add: ['a b'] }), m.edit('settings', 't1', {})]) {
    assert.ok(!r.ok && r.error && !r.message, JSON.stringify(r));
  }
  m.linkDown();
  assert.strictEqual(m.view().linked, false, 'still shown while the link is retried');
  assert.ok(/link to Shed is down/.test(m.edit('custom-cat', 't1', []).error));
  m.connected({ ...shed, id: 't2', name: 'Cabin' }, {}, caps);
  assert.ok(!m.edit('custom-cat', 't1', []).ok);
  assert.strictEqual(m.view().customCatButtons, null, 'nothing of the first shack is left');
  m.clear();
  assert.strictEqual(m.view(), null);
});

// The window's own functions, run with stand-ins.
function panel(own) {
  const app = read('renderer/app.js');
  const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); assert.ok(i > 0 && j > i, a); return app.slice(i, j); };
  const log = { stored: [], saved: [], edits: [], toasts: [] };
  const c = vm.createContext({
    console, JSON, Object, CustomCatFollow, document: { activeElement: null }, clearTimeout: () => {},
    localStorage: { setItem: (k, v) => log.stored.push(JSON.parse(v)) },
    window: { api: { saveSettings: (p) => log.saved.push(JSON.parse(JSON.stringify(p))), shackMirrorEdit: async (...a) => { log.edits.push(JSON.parse(JSON.stringify(a))); return log.answer || { ok: true }; } } },
    showLogToast: (t) => log.toasts.push(t), renderCustomCat: () => {}, rigCustomEditor: null, _customSliderTimers: {},
    refreshShownWatchlist: () => {}, rebuildWatchlistGroupLookup: () => {}, invalidateCwMacroCache: () => {}, updateCwMacroBar: () => {}, render: () => {},
  });
  vm.runInContext(`let shackView = null; let customCatEditing = false; let customToggleState = {}; let customActiveRigId = 'local'; let customRigChoices = [];
    let customCatButtons = ${JSON.stringify(own)};
    ${cut('let ownCustomCatButtons = [];', '// Session-only last-sent state')}
    ${cut('function saveCustomButtons() {', 'renderCustomCat();\n// Migrate')}
    ${cut('function shackCustomCatButtons()', 'if (window.api.onShackMirror)')}
    this.x = { apply: applyShackView, save: saveCustomButtons, get buttons() { return customCatButtons; }, set(b) { customCatButtons = b; }, edit(on) { customCatEditing = on; }, rig: shownCustomRigId };`, c);
  return { x: c.x, log };
}
const own = [{ name: 'MINE', command: 'M;' }];
const plain = (v) => JSON.parse(JSON.stringify(v));

test('the panel shows the shack\'s buttons, saves to the shack, and gives this computer\'s back', async () => {
  const { x, log } = panel(own);
  const m = linked();
  m.rigsUpdate([{ id: 'r2', name: 'FTDX10' }], 'r2');
  x.apply(m.view());
  assert.strictEqual(x.buttons[0].name, 'AMP');
  assert.strictEqual(x.rig(), 'r2');
  x.set([{ name: 'NEW', command: 'N;' }]);
  x.save();
  await null;
  assert.deepStrictEqual(log.edits, [['custom-cat', 't1', [{ name: 'NEW', command: 'N;' }]]]);
  assert.deepStrictEqual([log.stored, log.saved], [[], []], 'nothing of the shack\'s is stored here');
  x.apply(null);
  assert.deepStrictEqual(plain(x.buttons), own);
  assert.strictEqual(x.rig(), 'local');
  x.save();
  assert.deepStrictEqual(log.saved, [{ customCatButtons: own }]);
  assert.strictEqual(log.edits.length, 1);
});

test('a shack with no buttons shows none, not this computer\'s', () => {
  const { x } = panel(own);
  x.apply(linked(shed, { customCatButtons: [] }).view());
  assert.strictEqual(x.buttons.length, 0);
});

test('a refused edit is said and undone; an open editor is not redrawn under the operator', async () => {
  const { x, log } = panel(own);
  const m = linked();
  x.apply(m.view());
  x.edit(true);
  x.set([{ name: 'TYPING', command: 'T;' }]);
  m.settingsUpdate({ customCatButtons: [{ name: 'PHONE', command: 'P;' }] });
  x.apply(m.view());
  assert.strictEqual(x.buttons[0].name, 'TYPING');
  log.answer = { ok: false, error: 'Not saved: the link to Shed is down.' };
  x.save();
  for (let i = 0; i < 5; i++) await null;
  assert.deepStrictEqual(log.toasts, ['Not saved: the link to Shed is down.']);
  assert.strictEqual(x.buttons[0].name, 'PHONE');
});

test('wiring: settings are never written from the shack, and Settings saves only this computer\'s', () => {
  const main = read('main.js');
  const app = read('renderer/app.js');
  const lib = read('lib/shack-mirror.js');
  assert.ok(!/saveSettings|require\('fs'\)/.test(lib));
  const i = main.indexOf('function pushShackMirror()');
  assert.ok(i > 0 && !/saveSettings|settings\.\w+ = /.test(main.slice(i, main.indexOf('function ensureRemoteClient()'))));
  assert.ok(/function tearDownRemoteClient\(\) \{\n  shackMirror\.clear\(\);/.test(main));
  assert.ok(main.includes("if (msg.type === 'settings-update' && msg.settings) { shackMirror.settingsUpdate"));
  assert.ok(app.includes('...(_cwEditorShack ? {} : { cwMacros: cwBanksVal.sp, cwMacrosRun: cwBanksVal.run })'));
  // Every place that fills or saves the Settings watchlist reads this computer's.
  assert.ok(!/setWatchlist\.value = shown|watchlistRaw = shackView|watchlistGroups = shackView/.test(app));
  assert.ok(/watchlistGroupsShown' in newSettings\) delete/.test(main), 'the view is never stored');
});

(async () => {
  for (const [name, fn] of jobs) {
    try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n    ' + (e.stack || e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
