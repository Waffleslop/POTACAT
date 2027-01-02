'use strict';

(() => {
  const api = window.api;
  if (!api?.cwAchievements) return;
  const byId = name => document.getElementById('cw-awards' + (name ? '-' + name : ''));
  const dialog = byId();
  const content = byId('content');
  const tabs = dialog.querySelectorAll('[data-view]');
  const notice = byId('notice');
  let view = 'goals';
  let state;
  let timeout;
  const cards = new Map();

  function element(parent, tag, text) {
    const child = document.createElement(tag);
    if (text) child.textContent = text;
    parent.append(child);
    return child;
  }

  function button(parent, label, action) {
    const control = element(parent, 'button', label);
    control.type = 'button';
    control.onclick = action;
    return control;
  }

  function send(type, id, value) {
    return api.cwAchievements({ type, operator: state?.operator, id, value })
      .catch(() => update({ error: 'Achievements unavailable. Please retry.' }));
  }

  function select(name) {
    view = name;
    render();
    selectTabFocus();
  }

  function contactText(contact) {
    return [contact.call, contact.band, 'CW', contact.utc.replace('T', ' ').replace('Z', ' UTC')].filter(Boolean).join(' · ');
  }

  function createCard(goal) {
    const card = element(content, 'article');
    const heading = element(card, 'div');
    heading.className = 'award-heading';
    const medal = element(heading, 'span');
    element(medal, 'span', String(goal.target));
    element(medal, 'small', goal.target === 1 ? '·−−−−' : '··−−− ·····');
    medal.setAttribute('aria-hidden', 'true');
    element(heading, 'h3', goal.title);
    element(card, 'p', goal.rule);
    const status = element(card, 'p');
    const progress = element(card, 'progress');
    progress.max = goal.target;
    progress.setAttribute('aria-label', goal.title);
    const details = element(card, 'details');
    const summary = element(details, 'summary');
    const contacts = element(details, 'ol');
    const pin = button(card, '', () => send('pin', goal.id, !state.pins.includes(goal.id)));
    const history = element(card, 'section');
    const version = element(history, 'p');
    const note = element(history, 'textarea');
    note.maxLength = 2000;
    note.placeholder = 'Private note on this device';
    note.setAttribute('aria-label', goal.title + ' private note');
    const save = button(history, 'Save note', () => send('note', goal.id, note.value));
    note.oninput = () => { save.textContent = 'Save note'; };

    return () => {
      const entry = state.history[goal.id];
      const earned = entry && !entry.revised;
      const pinned = state.pins.includes(goal.id);
      const historical = view === 'history';
      card.hidden = (view === 'goals' && !pinned) || (historical && !entry);
      if (card.hidden) return;
      medal.className = 'award-medal' + (earned ? ' earned' : '');
      progress.value = Math.min(goal.target, state.count);
      progress.hidden = Boolean(earned);
      status.textContent = earned ? 'Earned · ' + contactText(entry.contacts.at(-1)) :
        (entry?.revised ? 'Revised · No longer enough qualifying stations. ' : '') +
        progress.value + ' of ' + goal.target + ' worked';
      const records = historical ? entry.contacts : state.contacts.slice(0, goal.target);
      details.hidden = !records.length;
      summary.textContent = historical && entry.revised ? 'Previous evidence' : 'View supporting contacts (' + records.length + ')';
      contacts.replaceChildren();
      for (const record of records) element(contacts, 'li', contactText(record));
      pin.textContent = pinned ? 'Unpin goal' : 'Pin goal';
      pin.hidden = historical;
      history.hidden = !historical;
      if (entry) {
        version.textContent = 'Rule v' + entry.version + ' · Saved locally';
        if (note.dataset.saved === undefined) note.value = entry.note;
        if (note.dataset.saved !== undefined && note.dataset.saved !== entry.note && note.value === entry.note) {
          save.textContent = 'Note saved';
        }
        note.dataset.saved = entry.note;
      }
    };
  }

  function render() {
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.view === view));
    dialog.querySelector('footer').hidden = !state.catalog;
    if (!state.catalog) {
      cards.clear();
      content.replaceChildren();
      element(content, 'p', state.error || 'Checking the local logbook…');
      if (state.error) button(content, 'Retry', () => send('read').then(update));
      return;
    }
    byId('title').textContent = 'Achievements · ' + state.operator;
    byId('alerts').checked = state.notifications;
    if (!cards.size) {
      content.replaceChildren();
      const empty = element(content, 'div');
      empty.id = 'cw-awards-empty';
      element(empty, 'p', 'No goals pinned. Choose a skill or review your history.');
      button(empty, 'Choose a skill', () => select('explore'));
      button(empty, 'History', () => select('history'));
      const rules = element(content, 'p', 'Completed CW contacts in your local log count. Practice and listening do not. Repeat calls count once, even on different bands. Portable suffixes stay distinct.');
      rules.id = 'cw-awards-rules';
      const none = element(content, 'p', 'No CW achievements earned yet.');
      none.id = 'cw-awards-none';
      for (const goal of state.catalog) cards.set(goal.id, createCard(goal));
    }
    byId('empty').hidden = view !== 'goals' || state.pins.length > 0;
    byId('rules').hidden = view !== 'explore';
    byId('none').hidden = view !== 'history' || Object.keys(state.history).length > 0;
    for (const draw of cards.values()) draw();
    if (dialog.open && !dialog.contains(document.activeElement)) selectTabFocus();
  }

  function selectTabFocus() {
    dialog.querySelector('[data-view="' + view + '"]').focus();
  }

  function update(data) {
    if (!data) {
      byId('open').hidden = true;
      byId('show').hidden = true;
      notice.hidden = true;
      if (dialog.open) dialog.close();
      return;
    }
    if (state?.operator !== data.operator) cards.clear();
    state = data;
    byId('open').hidden = Boolean(data.hidden || data.pending);
    byId('show').hidden = !data.hidden;
    if (data.hidden || !data.notifications) notice.hidden = true;
    if (data.hidden && dialog.open) dialog.close();
    if (data.notice) {
      notice.textContent = data.notice + ' · Review later';
      notice.hidden = false;
      clearTimeout(timeout);
      timeout = setTimeout(() => { notice.hidden = true; }, 6000);
    }
    if (dialog.open) render();
  }

  byId('open').onclick = () => {
    render();
    dialog.showModal();
    send('read');
  };
  byId('close').onclick = () => dialog.close();
  byId('hide').onclick = () => send('hidden', '', true);
  byId('show').onclick = () => send('hidden', '', false);
  byId('alerts').onchange = event => send('notifications', '', event.target.checked);
  for (const tab of tabs) tab.onclick = () => select(tab.dataset.view);
  api.onCwAchievements(update);
  document.getElementById('settings-dialog')?.addEventListener('toggle', event => {
    if (event.newState === 'open') send('init').then(update);
  });
  send('init').then(update);
})();
