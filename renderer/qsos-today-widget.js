/**
 * The TODAY counter and its panel (#1239), as both windows that have one use it:
 * the main window's toolbar and the JTCAT window's (#1421). The number is
 * given, never counted here; the panel's totals come from main when it opens.
 * Its look is .qsos-today and .qtp-* in styles.css. Read-only: it never
 * touches the log.
 *
 * window.QsosTodayWidget.create({ button, number, panel, summary, openDates })
 *   summary()           -> promise of QsosToday.summarize()'s totals
 *   openDates(from, to) -> the Logbook on those dates (YYYY-MM-DD)
 * returns { show(count, dayKey), hide(), close(), toggle(button) }. toggle: another button that opens the same panel
 * (the streak's). The totals may carry `streak` (main/streak.js forPanel).
 */
(function (root) {
  'use strict';

  function qtpEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /** The streak in the panel: current and best, and the question about reminders until it has been answered. */
  function streakBlock(k) {
    const box = qtpEl('div', 'qtp-streak');
    box.appendChild(qtpEl('div', 'qtp-section', 'STREAK'));
    const row = qtpEl('div', 'qtp-streak-row');
    row.appendChild(qtpEl('span', 'qtp-streak-now' + (k.doneToday ? '' : ' waiting'), k.current ? Streak.daysText(k.current) : 'None yet'));
    row.appendChild(qtpEl('span', 'qtp-streak-best', 'Best ' + k.best));
    box.appendChild(row);
    if (!k.doneToday) box.appendChild(qtpEl('div', 'qtp-streak-note', k.current ? 'A contact today makes it ' + (k.current + 1) + '.' : 'A contact today starts one.'));
    if (k.forgivenDay) box.appendChild(qtpEl('div', 'qtp-streak-note', QsosToday.dateKeyLabel(k.forgivenDay) + ' was missed and forgiven.'));
    if (!k.asked) {
      const ask = qtpEl('div', 'qtp-ask');
      ask.appendChild(qtpEl('div', null, k.phone
        ? 'ECHOCAT on your phone can remind you each day. Remind you on this computer too?'
        : 'Two quiet reminders a day, until you have a contact?'));
      const answer = (label, save) => {
        const b = qtpEl('button', 'qtp-ask-btn', label);
        b.type = 'button';
        b.addEventListener('click', async () => {
          try { await window.api.saveSettings(save); } catch { return; } // not saved: the question stays
          ask.textContent = save.streakReminders ? 'Reminders are on. Settings > Display turns them off.' : (k.phone ? 'No reminders on this computer.' : 'No reminders.') + ' Settings > Display turns them on.';
        });
        ask.appendChild(b);
      };
      answer('Yes, remind me', { streakReminders: true, ...(k.phone ? { streakRemindHere: true } : {}) });
      answer('No thanks', { streakReminders: false });
      box.appendChild(ask);
    }
    return box;
  }

  function create(o) {
    const btn = o.button, num = o.number, panel = o.panel;
    let last = null;        // { day, count } last shown, for the flash
    let flashTimer = null;
    let seq = 0;
    let opener = btn;       // the button the panel hangs from
    const isOpen = () => !panel.classList.contains('hidden');

    function show(count, day) {
      btn.classList.remove('hidden');
      const text = QsosToday.countText(count);
      num.textContent = text;
      num.classList.toggle('small', text.length > 3);
      const label = QsosToday.accessibleLabel(count);
      btn.setAttribute('aria-label', label);
      btn.title = label;
      // Up on the same day: 1.5 s of green. Down, or a new day: no flash.
      if (last && last.day === day && count > last.count) {
        btn.classList.add('flash');
        clearTimeout(flashTimer);
        flashTimer = setTimeout(() => btn.classList.remove('flash'), 1500);
      }
      last = { day, count };
      if (isOpen()) render();
    }

    function hide() {
      btn.classList.add('hidden');
      if (opener === btn) close();
      else if (isOpen()) render(); // opened from the streak, which still shows
    }

    async function render() {
      const mine = ++seq;
      let s = null;
      try { s = await o.summary(); } catch { s = null; }
      if (mine !== seq || !isOpen() || !s) return;
      panel.textContent = '';
      const head = qtpEl('div', 'qtp-head');
      const left = qtpEl('div');
      left.appendChild(qtpEl('div', 'qtp-title', 'Today'));
      left.appendChild(qtpEl('div', 'qtp-date', QsosToday.dateKeyLabel(s.dateKey) + ', UTC'));
      const right = qtpEl('div', 'qtp-reset');
      right.appendChild(qtpEl('div', null, 'Starts over at 0000z'));
      right.appendChild(qtpEl('div', null, 'in ' + QsosToday.rolloverText(Date.now())));
      head.appendChild(left);
      head.appendChild(right);
      panel.appendChild(head);
      const total = qtpEl('div', 'qtp-total');
      total.appendChild(qtpEl('span', 'qtp-total-n', String(s.total)));
      total.appendChild(qtpEl('span', 'qtp-total-word', s.total === 1 ? 'contact' : 'contacts'));
      panel.appendChild(total);
      if (s.streak) panel.appendChild(streakBlock(s.streak));
      const chips = (title, list) => {
        if (!list || !list.length) return;
        panel.appendChild(qtpEl('div', 'qtp-section', title));
        const row = qtpEl('div', 'qtp-chips');
        for (const t of list) {
          const c = qtpEl('span', 'qtp-chip', t.label);
          c.appendChild(qtpEl('b', null, String(t.count)));
          row.appendChild(c);
        }
        panel.appendChild(row);
      };
      chips('BY MODE', s.byMode);
      chips('BY BAND', s.byBand);
      if (s.latest && s.latest.length) {
        panel.appendChild(qtpEl('div', 'qtp-section', 'LATEST'));
        const list = qtpEl('div', 'qtp-latest');
        for (const l of s.latest) {
          const r = qtpEl('div', 'qtp-row');
          r.appendChild(qtpEl('span', 'qtp-time', l.time));
          const call = qtpEl('span', 'qtp-call', l.call);
          if (l.where) call.appendChild(qtpEl('span', 'qtp-where', l.where));
          r.appendChild(call);
          r.appendChild(qtpEl('span', 'qtp-bm', l.bandMode));
          list.appendChild(r);
        }
        panel.appendChild(list);
      } else {
        panel.appendChild(qtpEl('div', 'qtp-empty', 'No contacts yet today.'));
      }
      const link = qtpEl('button', 'qtp-open', 'Open today in the Logbook');
      link.type = 'button';
      link.addEventListener('click', () => {
        const d = QsosToday.dateInputValue(s.dateKey);
        o.openDates(d, d);
        close();
      });
      panel.appendChild(link);
    }

    function open(from) {
      opener = from || btn;
      const r = opener.getBoundingClientRect();
      panel.style.top = Math.round(r.bottom + 6) + 'px';
      panel.style.left = Math.round(Math.max(8, Math.min(r.left, window.innerWidth - 300 - 8))) + 'px';
      panel.classList.remove('hidden');
      opener.setAttribute('aria-expanded', 'true');
      render();
    }

    function close() {
      if (!isOpen()) return;
      panel.classList.add('hidden');
      opener.setAttribute('aria-expanded', 'false');
    }

    function toggle(from) {
      if (isOpen()) close(); else open(from);
    }

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle();
    });
    document.addEventListener('mousedown', (e) => {
      if (isOpen() && !panel.contains(e.target) && !btn.contains(e.target) && !opener.contains(e.target)) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen()) { close(); opener.focus(); }
    });
    window.addEventListener('resize', close);

    return { show, hide, close, toggle };
  }

  root.QsosTodayWidget = { create };
})(window);
