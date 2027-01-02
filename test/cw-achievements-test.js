'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { catalog, CwIndex } = require('../lib/cw-achievements');
const log = require('../lib/qso-log');
const register = require('../main/cw-achievements');

const operator = 'K1OP';
const first = catalog[0].id;
const last = catalog[1].id;
const contact = number => ({ OPERATOR: operator, CALL: 'W1A' + number, MODE: 'CW', BAND: '20m',
  QSO_DATE: '20261201', TIME_ON: '1200' + String(number).padStart(2, '0') });
const records = count => Array.from({ length: count }, (_, index) => contact(index + 1));

test('only completed CW contacts attributed to this operator count', () => {
  const index = new CwIndex(operator, false);
  index.add(Array(5000).fill({ ...contact(1), MODE: 'FT8' }));
  for (const invalid of [{ SWL: 'Y' }, { QSO_COMPLETE: 'N' }, { QSO_COMPLETE: 'NIL' }, { CALL: 'TEST' },
    { APP_POTACAT_TEST: 'Y' }, { APP_POTACAT_PRACTICE: 'Y' }, { APP_POTACAT_DELETED: 'Y' },
    { OPERATOR: '' }, { OPERATOR: 'K2OTHER', STATION_CALLSIGN: operator }, { QSO_DATE: '20260230' }]) {
    index.add([{ ...contact(1), ...invalid }]);
  }
  assert.equal(index.evaluate({}).count, 0);
  index.add([{ ...contact(1), OPERATOR: '', STATION_CALLSIGN: operator, MODE: 'cw-r' },
    { ...contact(1), CALL: ' w1a1 ', BAND: '40m' }, { ...contact(1), CALL: 'W1A1/P', MODE: 'CWL' }]);
  assert.equal(index.evaluate({}).count, 2);
});

test('incremental, unordered backfill and rebuilt credit agree, even after revisions', () => {
  const index = new CwIndex(operator, true);
  const history = {};
  index.add(records(24).reverse());
  index.add([contact(2)]);
  assert.equal(index.evaluate(history).count, 24);
  assert.equal(history[first].utc, '2026-12-01T12:00:01Z');
  assert.equal(history[last], undefined);
  index.add(records(30).slice(24));
  assert.deepEqual(index.evaluate(history).earned, ['The Telegraphist']);
  assert.equal(history[last].utc, '2026-12-01T12:00:25Z');
  const rebuilt = new CwIndex(operator, true);
  rebuilt.add(records(30).reverse());
  const fromScratch = {};
  rebuilt.evaluate(fromScratch);
  assert.deepEqual(fromScratch, history);
  history[last].note = 'Field day';
  new CwIndex(operator, true).evaluate(history);
  assert.equal(history[last].revised, true);
  assert.deepEqual(index.evaluate(history).earned, []);
  assert.equal(history[last].note, 'Field day');
});

test('desktop service follows real offline log commits, persists history and isolates profiles', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-cw-'));
  const profileDir = call => path.join(root, call);
  const logPath = path.join(root, 'shared.adi');
  let activeProfile = operator;
  let handler;
  let receive;
  const webContents = { send: (name, state) => {
    assert.equal(name, 'cw-achievements-update');
    receive(state);
  } };
  const options = {
    profileDir, getSettings: () => ({ activeProfile }), getLogPath: () => logPath,
    getWin: () => ({ webContents, isDestroyed: () => false }), listProfiles: () => [operator, 'K2OP'],
    ipcMain: { handle: (name, callback) => { handler = callback; } },
  };
  const invoke = (type, id, value) => handler({ sender: webContents }, { type, operator: activeProfile, id, value });
  const update = action => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('No worker response')), 5000);
    receive = state => { clearTimeout(timeout); resolve(state); };
    action();
  });
  const oldFlag = process.env.POTACAT_CW_ACHIEVEMENTS;
  context.after(() => {
    activeProfile = '';
    invoke('init');
    log.onCommitted(null);
    if (oldFlag === undefined) delete process.env.POTACAT_CW_ACHIEVEMENTS;
    else process.env.POTACAT_CW_ACHIEVEMENTS = oldFlag;
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete process.env.POTACAT_CW_ACHIEVEMENTS;
  register(options);
  assert.equal(invoke('init'), null);
  process.env.POTACAT_CW_ACHIEVEMENTS = '1';
  const service = register(options);
  const initial = await update(() => invoke('init'));
  assert.equal(initial.count, 0);
  assert.equal(initial.notifications, false);
  await update(() => invoke('notifications', '', true));
  const one = await update(() => log.appendRecords(logPath, [contact(1)]));
  assert.equal(one.notice, 'Breaking the Code earned');
  assert.equal(one.history[first].contacts[0].uuid, log.readLog(logPath)[0].APP_POTACAT_UUID);
  await update(() => invoke('pin', last, true));
  await update(() => invoke('note', first, 'Portable'));
  const imported = await update(() => log.appendRecords(logPath, records(24).slice(1)));
  assert.equal(imported.count, 24);
  const repeated = await update(() => log.appendRecords(logPath, [contact(2)]));
  assert.equal(repeated.count, 24);
  const earned = await update(() => log.appendRecords(logPath, [contact(25)]));
  assert.equal(earned.notice, 'The Telegraphist earned');
  const revised = await update(() => log.mutateLog(logPath, rows => { rows.at(-1).CALL = 'W1A2'; }));
  assert.equal(revised.count, 24);
  assert.equal(revised.history[last].revised, true);
  const restored = await update(() => log.appendRecords(logPath, [contact(25)]));
  assert.equal(restored.notice, '');
  assert.equal(restored.history[last].revised, false);
  const replay = await update(() => service.refresh(true));
  assert.deepEqual(replay.history, restored.history);
  activeProfile = 'K2OP';
  const other = await update(() => invoke('init'));
  assert.equal(other.count, 0);
  assert.deepEqual(other.history, {});
  activeProfile = operator;
  const resumed = await update(() => invoke('init'));
  assert.equal(resumed.history[first].note, 'Portable');
  assert.deepEqual(resumed.pins, [last]);
  assert.equal(resumed.notice, '');
  const deleted = await update(() => log.mutateLog(logPath, () => []));
  assert.equal(deleted.history[first].revised, true);
  activeProfile = '';
  invoke('init');
  log.appendRecords(logPath, records(30));
  assert.equal(log.readLog(logPath).length, 30);
  activeProfile = operator;
  const recovered = await update(() => invoke('init'));
  assert.equal(recovered.count, 30);
  assert.equal(recovered.notice, '');
  assert.equal(recovered.history[last].revised, false);
  await update(() => invoke('hidden', '', true));
  assert.equal(invoke('init').hidden, true);
});
