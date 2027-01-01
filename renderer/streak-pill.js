/**
 * The daily streak beside TODAY in the main window's toolbar, and its three switches in Settings > Display.
 * Counted by lib/streak.js from the worked list, which main sends again after every change to the log. It shows from
 * two days on, dimmed until today's first contact. A click opens the Today panel. Read-only: it never touches the log.
 *
 * window.StreakPill.create({ button, number, onClick(button) })
 */
(function (root) {
  'use strict';
  const box = (id) => document.getElementById(id);

  function create({ button, number, onClick }) {
    let enabled = true, worked = null, timer = null;
    let opened = {}; // the reminder boxes as Settings opened

    function render() {
      const s = enabled && worked ? Streak.ofWorked(worked, Streak.utcDate(Date.now())) : null;
      button.classList.toggle('hidden', !s || s.current < 2);
      if (!s) return;
      number.textContent = String(s.current);
      number.classList.toggle('small', s.current > 999);
      button.classList.toggle('waiting', !s.doneToday);
      const label = Streak.daysText(s.current) + ' with a contact, UTC. Best ' + s.best + '.' + (s.doneToday ? '' : ' Today is still open.');
      button.title = label;
      button.setAttribute('aria-label', label);
    }

    /** Again one second after 0000z: a new day is open, and a missed one may have ended the streak. */
    function atMidnight() {
      clearTimeout(timer);
      timer = setTimeout(() => { render(); atMidnight(); }, QsosToday.msUntilUtcMidnight(Date.now()) + 1000);
    }

    button.addEventListener('click', (e) => { e.stopPropagation(); onClick(button); });
    atMidnight();

    return {
      setEnabled(on) { enabled = on; render(); },
      update(list) { worked = list; render(); },
      fillSettings(s) {
        opened = { streakReminders: s.streakReminders === true, streakRemindHere: s.streakRemindHere === true };
        box('set-show-streak').checked = s.showStreak !== false;
        box('set-streak-reminders').checked = opened.streakReminders;
        box('set-streak-remind-here').checked = opened.streakRemindHere;
      },
      /** What Save writes: a reminder box only when it was changed, so an answer given in a Today panel meanwhile, or none yet, stays. */
      readSettings() {
        const out = { showStreak: box('set-show-streak').checked };
        const now = { streakReminders: box('set-streak-reminders').checked, streakRemindHere: box('set-streak-remind-here').checked };
        for (const k of Object.keys(now)) if (now[k] !== opened[k]) out[k] = now[k];
        opened = now;
        this.setEnabled(out.showStreak);
        return out;
      },
    };
  }

  root.StreakPill = { create };
})(window);
