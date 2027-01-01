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
    let answered = false; // the question about reminders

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
        answered = typeof s.streakReminders === 'boolean';
        box('set-show-streak').checked = s.showStreak !== false;
        box('set-streak-reminders').checked = s.streakReminders === true;
        box('set-streak-remind-here').checked = s.streakRemindHere === true;
      },
      /** What Save writes. Reminders never answered stay unanswered while their box is off. */
      readSettings() {
        const showStreak = box('set-show-streak').checked, on = box('set-streak-reminders').checked;
        this.setEnabled(showStreak);
        return { showStreak, ...(on || answered ? { streakReminders: on } : {}), streakRemindHere: box('set-streak-remind-here').checked };
      },
    };
  }

  root.StreakPill = { create };
})(window);
