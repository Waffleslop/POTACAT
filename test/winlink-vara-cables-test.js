'use strict';
// "Set up VARA for me" waits: for the device list, for VARA's port, for VARA to start. Saving Settings
// meanwhile replaces every radio with the copy Settings holds. The cables found must be on the radio
// that is saved in the end, or the setup must not say it worked.
// The real main/winlink-vara.js and its modules, VARA's folder a temp folder, its port a closed one on
// 127.0.0.1. VARA is never started and nothing is keyed.
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { ownedValue } = require('../lib/owned-value');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-vara-cables-'));
const platform = process.platform, realTimeout = setTimeout;
let port = 0;
before(async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' }); // the setup is Windows only; CI also runs elsewhere
  global.setTimeout = /** @type {any} */ ((fn, ms, ...a) => realTimeout(fn, ms === 12000 ? 0 : ms, ...a)); // the wait for VARA's log
  const s = net.createServer();
  await new Promise((resolve) => { s.listen(0, '127.0.0.1', () => resolve(null)); });
  port = /** @type {net.AddressInfo} */ (s.address()).port;
  await new Promise((resolve) => { s.close(resolve); });
});
after(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  global.setTimeout = realTimeout;
  fs.rmSync(dir, { recursive: true, force: true });
});

const devices = [['CABLE', 'VB-Audio Virtual Cable', 'a'], ['Hi-Fi Cable', 'VB-Audio Hi-Fi Cable', 'b']].flatMap(([n, by, id]) => [
  { kind: 'audioinput', label: `${n} Output (${by})`, deviceId: id + '-in' }, { kind: 'audiooutput', label: `${n} Input (${by})`, deviceId: id + '-out' }]);
const byHand = { inputId: 'hand-in', outputId: 'hand-out' };
const copy = (v) => JSON.parse(JSON.stringify(v));

/** One press of the button; alone: only the step that a session and a change of radio also run. saveDuring: 'list' (before VARA's file is written) or 'start' (while VARA starts). rigs(list): what Settings saves; was / typed: other settings before, and as Settings saves them. */
async function setUp({ during = '', rigs = (list) => list, modemCable = undefined, was = {}, typed = {}, kind = 'hf', audioSource = 'icom-network', alone = false, starts = true, varaLog = '' } = {}) {
  const ini = path.join(dir, kind === 'fm' ? 'VARAFM.ini' : 'VARA.ini');
  fs.rmSync(ini, { force: true });
  fs.rmSync(path.join(dir, 'VARAHF.log'), { force: true });
  const settingsOwner = ownedValue(), log = [];
  const other = { id: 'r2', name: 'Other', modemCable: { inputId: 'x', outputId: 'y' } };
  settingsOwner.set({ audioSource, activeRigId: 'r1', winlinkVaraPort: port, winlinkVaraFmPort: port, ...was, rigs: [{ id: 'r1', name: 'Shack', power: 50, ...(modemCable === undefined ? {} : { modemCable }) }, other] });
  let disk = null;
  const save = (at) => { if (at === during) { const s = settingsOwner.get(); settingsOwner.set({ ...s, ...typed, rigs: rigs(copy(s.rigs)) }); disk = copy(settingsOwner.get()); } };
  const vara = require('../main/winlink-vara')({
    settingsOwner, saveSettings: (s) => { disk = copy(s); }, winlinkActiveRig: () => settingsOwner.get().rigs.find((r) => r.id === settingsOwner.get().activeRigId) || null,
    _findBinary: () => ({ found: true, path: path.join(dir, 'VARA.exe') }), findArdop: () => ({ found: true }),
    winlinkAutoAudio: async () => ({ ok: true, capture: 'Radio In', playback: 'Radio Out' }),
    listArdopDevices: async () => { save('list'); return audioSource === 'icom-network' ? { ok: false } : { ok: true, devices: { capture: [{ name: 'Radio In' }], playback: [{ name: 'Radio Out' }] } }; },
    winlinkLog: (l) => log.push(l), winlinkVaraReady: async () => { save('start'); if (!starts) throw new Error('VARA did not start'); if (varaLog) fs.writeFileSync(path.join(dir, 'VARAHF.log'), varaLog); }, winlinkPush() {},
  });
  const r = await (alone ? vara.winlinkVaraConfigure : vara.winlinkVaraSetup)({ kind, devices });
  return { r, log, disk, rig: disk && disk.rigs.find((x) => x.id === 'r1'), live: settingsOwner.get(), iniWritten: fs.existsSync(ini), other };
}
const found = { inputId: 'b-in', outputId: 'a-out' };
const ends = (c) => c && { inputId: c.inputId, outputId: c.outputId };

test('nothing saved meanwhile: the cables and their names are on the radio, and nothing else on it changes', async () => {
  const { r, rig, disk, other } = await setUp();
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ends(rig.modemCable), found);
  assert.ok(rig.modemCable.varaInputName && rig.modemCable.varaOutputName && rig.modemCable.inputLabel && rig.modemCable.outputLabel);
  const { modemCable, ...rest } = rig;
  assert.deepEqual(rest, { id: 'r1', name: 'Shack', power: 50 });
  assert.deepEqual(disk.rigs[1], other);
});

test('the step a session and a change of radio run by themselves writes to the saved radio too', async () => {
  const { r, rig, live } = await setUp({ alone: true, during: 'list' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ends(rig.modemCable), found);
  assert.deepEqual(live.rigs[0], rig);
});

const stamp = new Date(Date.now() + 86400000 * 2).toISOString().slice(0, 19).replace('T', ' '); // after any start, in any time zone
const missing = `${stamp}    Soundcard Input Device missing in action !\n`;
for (const [what, how, says] of /** @type {[string, any, RegExp][]} */ ([['VARA does not start', { starts: false }, /did not start/], ['VARA reports a missing device', { varaLog: missing }, /device/i]])) {
  test(`${what}: the page is told what was saved, also when Settings were saved meanwhile`, async () => {
    for (const during of ['', 'start']) {
      const { r, rig, disk } = await setUp({ ...how, during, typed: { enableVaraHf: false, winlinkVaraHfPath: '' }, rigs: (l) => { l[0].modemCable = null; return l; } });
      assert.equal(r.ok, false);
      assert.match(r.error, says);
      assert.ok(rig.modemCable.varaInputName);
      assert.deepEqual([r.rigId, r.cable, r.on, r.path], ['r1', rig.modemCable, disk.enableVaraHf, disk.winlinkVaraHfPath]);
      assert.deepEqual([r.on, r.path], [true, path.join(dir, 'VARA.exe')]);
    }
  });
  test(`${what}, and other cables were chosen by hand: both are said`, async () => {
    const { r, rig } = await setUp({ ...how, during: 'start', rigs: (l) => { l[0].modemCable = byHand; return l; } });
    assert.match(r.error, says);
    assert.match(r.error, /cables were changed in Settings/);
    assert.deepEqual([rig.modemCable, r.cable], [byHand, byHand]);
  });
}

for (const [kind, box, file] of [['hf', 'enableVaraHf', 'winlinkVaraHfPath'], ['fm', 'enableVaraFm', 'winlinkVaraFmPath']]) for (const during of ['list', 'start']) {
  const exe = path.join(dir, 'VARA.exe'), got = (x) => [x.r.ok, x.disk[box], x.disk[file], x.r.on, x.r.path];
  test(`${box}: Settings saved as shown (${during}) leaves VARA on and its program path filled in`, async () => {
    assert.deepEqual(got(await setUp({ kind })), [true, true, exe, true, exe], 'nothing saved meanwhile');
    assert.deepEqual(got(await setUp({ kind, during, was: { [box]: false, [file]: '' }, typed: { [box]: false, [file]: '' } })), [true, true, exe, true, exe]);
  });
  test(`${box}: turned off, or the path changed, by hand (${during}) stays so`, async () => {
    assert.deepEqual(got(await setUp({ kind, during, was: { [box]: true, [file]: 'D:/old.exe' }, typed: { [box]: false, [file]: '' } })), [true, false, '', false, '']);
    assert.deepEqual(got(await setUp({ kind, during, was: { [box]: false, [file]: '' }, typed: { [box]: false, [file]: 'D:/mine.exe' } })), [true, true, 'D:/mine.exe', true, 'D:/mine.exe']);
  });
}

for (const during of ['list', 'start']) {
  const where = during === 'list' ? 'before VARA\'s file is written' : 'while VARA starts';
  test(`Settings saved ${where}: the saved radio has the cables and their names, and keeps what was edited`, async () => {
    const whole = (await setUp()).rig.modemCable;
    for (const [modemCable, stamped] of [[undefined, undefined], [undefined, null], [byHand, byHand], [{ ...found }, { ...found }]]) {
      const { r, rig, live, disk, other } = await setUp({ during, modemCable, rigs: (l) => { l[0].power = 20; if (stamped === undefined) delete l[0].modemCable; else l[0].modemCable = stamped; return l; } });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual(rig, { id: 'r1', name: 'Shack', power: 20, modemCable: whole });
      assert.deepEqual(live.rigs[0].modemCable, whole);
      assert.deepEqual(disk.rigs[1], other);
    }
  });
  test(`the radio deleted ${where}: said, and no other radio gets its cables`, async () => {
    const { r, disk, other, iniWritten } = await setUp({ during, rigs: (l) => l.slice(1) });
    assert.equal(r.ok, false);
    assert.match(r.error, /was deleted/);
    assert.deepEqual(disk.rigs, [other]);
    assert.equal(iniWritten, during === 'start', 'VARA\'s file is left alone when it is known in time');
    assert.equal(/close VARA HF/.test(r.error), during === 'start');
  });
  test(`other cables chosen by hand ${where}: they stay, and it is said`, async () => {
    const { r, rig, iniWritten } = await setUp({ during, modemCable: { inputId: 'old-in', outputId: 'old-out' }, rigs: (l) => { l[0].modemCable = byHand; return l; } });
    assert.equal(r.ok, false);
    assert.match(r.error, /cables were changed in Settings/);
    assert.deepEqual(rig.modemCable, byHand);
    assert.equal(iniWritten, during === 'start');
  });
  test(`a radio with its own sound card, Settings saved ${where}: no cable is left on it`, async () => {
    const { r, rig } = await setUp({ during, audioSource: 'usb', modemCable: byHand, rigs: (l) => { l[0].modemCable = byHand; return l; } });
    assert.equal(r.ok, true, r.error);
    assert.equal(rig.modemCable, null);
  });
}
