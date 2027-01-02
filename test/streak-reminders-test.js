'use strict';
// The streak's two reminders on this computer (lib/streak.js createReminder, main/streak.js): when one comes, when it
// must not, and its words. The clock, the window, the log and Electron's notifications are stand-ins.
const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const Streak = require('../lib/streak');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const z = (s) => Date.parse('2027-01-' + s + ':00Z');
const EAST = -300, LONDON = 0, TOKYO = 540;
/** A reminder on a clock `offset` minutes ahead of UTC; run() checks every minute from one time to the other. */
function bench(offset, over = {}) {
  const shown = [], o = { wanted: true, done: false, offset, ...over };
  const r = Streak.createReminder({
    wanted: () => o.wanted, done: () => o.done, offsetAt: () => o.offset,
    clock: (ms) => new Date(ms + o.offset * 60000).toISOString().slice(11, 16), show: (w) => shown.push(w.title),
  });
  const run = (from, to) => { for (let t = z(from); t <= z(to); t += 60000) r.check(t); return shown.splice(0); };
  return { o, r, run };
}
const NEW_DAY = 'A new UTC day has started', IN_2H = 'The UTC day ends in 2 hours';

test('New York: one as the UTC day starts and one two hours before it ends, every day', () => {
  const b = bench(EAST);
  assert.deepEqual(b.run('13T23:00', '14T00:00'), [NEW_DAY]);
  assert.deepEqual(b.run('14T00:01', '14T21:59'), []);
  assert.deepEqual(b.run('14T22:00', '14T22:00'), [IN_2H]);
  assert.deepEqual(b.run('14T22:01', '15T23:59'), [NEW_DAY, IN_2H]);
});
test('quiet hours: London waits for 08:00 and has the second at 21:45, with the time the day ends', () => {
  assert.deepEqual(bench(LONDON).run('13T23:00', '14T23:59'), [NEW_DAY, 'The UTC day ends at 00:00']);
  assert.deepEqual(bench(TOKYO).run('13T23:00', '14T23:59'), [NEW_DAY, 'The UTC day ends at 09:00']);
});
test('a contact cancels what is left of the day, and the next day has its own', () => {
  const b = bench(EAST);
  b.run('13T23:00', '14T12:00');
  b.o.done = true;
  assert.deepEqual(b.run('14T12:01', '14T23:59'), []);
  b.o.done = false;
  assert.deepEqual(b.run('15T00:00', '15T00:01'), [NEW_DAY]);
});
test('off: nothing, and switching it on does not bring back what has passed', () => {
  const b = bench(EAST, { wanted: false });
  assert.deepEqual(b.run('13T23:00', '14T10:00'), []);
  b.o.wanted = true;
  assert.deepEqual(b.run('14T10:01', '14T21:59'), []);
  assert.deepEqual(b.run('14T22:00', '14T22:05'), [IN_2H]);
});
test('POTACAT opened after a reminder was due: not shown late', () => {
  assert.deepEqual(bench(EAST).run('14T22:01', '14T23:59'), []);
});
test('asleep: on waking, only the latest that still applies, in words that are true now', () => {
  const b = bench(EAST);
  b.run('13T23:00', '13T23:10');
  assert.deepEqual(b.run('14T09:00', '14T09:01'), [], 'woken at 04:00: quiet');
  assert.deepEqual(b.run('14T13:00', '14T13:01'), [NEW_DAY], 'from 08:00 on');
  assert.deepEqual(b.run('14T23:10', '14T23:11'), ['The UTC day ends at 19:00'], 'no longer two hours');
  const late = bench(EAST);
  late.run('13T23:00', '13T23:10');
  assert.deepEqual(late.run('14T22:30', '14T22:31'), ['The UTC day ends at 19:00'], 'both were due: the later one');
  const over = bench(EAST);
  over.run('14T20:00', '14T20:01');
  assert.deepEqual(over.run('15T14:00', '15T14:01'), [NEW_DAY], 'the day before is over and is not mentioned');
});
test('a clock set back shows nothing twice', () => {
  const b = bench(EAST);
  assert.deepEqual(b.run('14T21:00', '14T22:01'), [IN_2H]);
  assert.deepEqual(b.run('14T21:55', '14T22:30'), []);
});
test('another time zone during the day: each comes once', () => {
  const b = bench(TOKYO);
  assert.deepEqual(b.run('13T23:50', '14T12:45'), [NEW_DAY, 'The UTC day ends at 09:00']);
  b.o.offset = EAST;
  assert.deepEqual(b.run('14T12:46', '14T23:59'), []);
  const c = bench(EAST);
  assert.deepEqual(c.run('13T23:50', '14T00:10'), [NEW_DAY]);
  c.o.offset = LONDON;
  assert.deepEqual(c.run('14T00:11', '14T23:59'), ['The UTC day ends at 00:00']);
});
test('woken just before the second one: only that one', () => {
  const b = bench(EAST);
  b.run('13T23:00', '13T23:10');
  assert.deepEqual(b.run('14T21:59', '14T22:01'), [IN_2H]);
});
test('a phone is paired: an iPhone or Android whose pairing has not run out, nothing else', () => {
  const now = z('14T00:00'), on = (...d) => Streak.phonePaired(d, now);
  assert.ok(on({ platform: 'ios' }) && on({ platform: 'android', expiresAt: now + 1 }) && on({ platform: 'iOS', expiresAt: null }));
  assert.ok(!on() && !on({ platform: 'win32' }, { platform: 'web' }, {}, null) && !on({ platform: 'ios', expiresAt: now }));
  const ago = (days) => new Date(now - days * 86400000).toISOString();
  assert.ok(on({ platform: 'ios', addedAt: ago(90), lastSeen: ago(13) }) && on({ platform: 'ios', addedAt: ago(1), lastSeen: null }));
  assert.ok(!on({ platform: 'ios', addedAt: ago(90), lastSeen: ago(15) }), 'not here for two weeks');
  assert.equal(Streak.phonePaired(undefined, now), false);
});

test('main/streak.js: the settings, window and log of now; silent; a click brings the window up', (t) => {
  const notes = [];
  class Notification {
    static isSupported() { return true; }
    constructor(o) { this.o = o; notes.push(this); }
    on(name, fn) { this[name] = fn; }
    show() { this.shown = true; }
  }
  const id = require.resolve('electron'), had = require.cache[id];
  require.cache[id] = /** @type {any} */ ({ id, filename: id, loaded: true, exports: { Notification } });
  t.after(() => { mock.timers.reset(); if (had) require.cache[id] = had; else delete require.cache[id]; });
  // Ten minutes before the first reminder on this computer's own clock, whatever that is.
  const offset = -new Date(z('14T12:00')).getTimezoneOffset();
  const due = Streak.reminders('20270114', () => offset);
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: due.start - 600000 });

  const windows = ownedValues(['main']), settingsOwner = ownedValue();
  let worked = new Map([['W1AW', [{ date: '20270113' }, { date: '20270112' }]]]);
  const streak = require('../main/streak')({ windows, settingsOwner, worked: () => worked });
  assert.equal(streak.forPanel().current, 2, 'before the settings are read');

  const did = [];
  const win = { isDestroyed: () => false, isMinimized: () => true, restore: () => did.push('restore'), show: () => did.push('show'), focus: () => did.push('focus') };
  const phone = [{ platform: 'ios' }];
  // One day on, to ten minutes after that day's first reminder; what came in the last twenty.
  const first = () => { mock.timers.tick(86400000 - 1200000); notes.length = 0; mock.timers.tick(1200000); return notes.splice(0); };
  mock.timers.tick(1200000);
  windows.set('main', win);
  settingsOwner.set({});
  assert.equal(first().length, 0, 'never asked: never reminded');
  settingsOwner.set({ streakReminders: true, pairedDevices: phone });
  assert.equal(first().length, 0, 'the phone does it');
  settingsOwner.set({ streakReminders: true, pairedDevices: phone, streakRemindHere: true });
  assert.equal(first().length, 1);
  settingsOwner.set({ streakReminders: true });
  const [note] = first();
  assert.ok(note.shown && note.o.silent === true, 'silent');
  note.click();
  assert.deepEqual(did, ['restore', 'show', 'focus']);
  worked = new Map([['K1ABC', [{ date: Streak.utcDate(Date.now() + 86400000) }]]]);
  assert.equal(first().length, 0, 'today has a contact in the log of now');
  worked = new Map();
  windows.set('main', null);
  assert.equal(first().length, 0, 'no window, as on a server: none');

  assert.deepEqual([streak.forPanel().asked, streak.forPanel().phone], [true, false]);
  settingsOwner.set({ showStreak: false });
  assert.equal(streak.forPanel(), null);
});
