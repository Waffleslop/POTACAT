'use strict';
// The daily streak in the main process (lib/streak.js): what the Today panel says about it, and the two reminders of
// a UTC day on this computer. Started once from main.js.
//
// Off until the operator says yes. The phone reminds when one is paired, unless the operator wants this computer to
// do it too. Nothing is said about a day that has a contact, and a reminder that came due while POTACAT was closed is
// dropped. One that came due while the computer slept is shown on waking if it still applies. Silent, always: the
// system's sound can go to the radio's sound card.
const Streak = require('../lib/streak');

const CHECK_MS = 30000;

module.exports = function startStreak({ windows, settingsOwner, worked }) {
  let win = null, settings = null;
  let shown = null; // the notification on the screen: kept, or its click can stop working
  windows.watch('main', (w) => { win = w; });
  settingsOwner.watch((s) => { settings = s; });

  const phonePaired = () => Streak.phonePaired(settings && settings.pairedDevices, Date.now());
  const now = () => Streak.ofWorked(worked(), Streak.utcDate(Date.now()));

  /** For the Today panel; null when the streak is switched off. */
  function forPanel() {
    const s = settings || {};
    if (s.showStreak === false) return null;
    return { ...now(), asked: typeof s.streakReminders === 'boolean', phone: phonePaired() };
  }

  function show({ title, body }) {
    const { Notification } = require('electron');
    if (!Notification.isSupported()) return;
    const note = new Notification({ title, body, silent: true });
    note.on('click', () => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
    shown = note;
    shown.show();
  }

  const reminder = Streak.createReminder({
    wanted: () => !!(win && settings && settings.streakReminders === true && (settings.streakRemindHere === true || !phonePaired())),
    done: () => now().doneToday,
    offsetAt: (ms) => -new Date(ms).getTimezoneOffset(),
    clock: (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
    show,
  });
  reminder.check(Date.now());
  const timer = setInterval(() => reminder.check(Date.now()), CHECK_MS);
  if (timer.unref) timer.unref();

  return { forPanel };
};
