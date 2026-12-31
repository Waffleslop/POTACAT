'use strict';

(() => {
  const dialog = document.getElementById('log-backups');
  const el = key => document.getElementById('lb-' + key);
  let state;
  let busy = false;
  let dirty = false;

  function size(bytes) {
    if (bytes < 1000) return bytes + ' B';
    const unit = bytes < 1e6 ? 'KB' : bytes < 1e9 ? 'MB' : 'GB';
    return (bytes / { KB: 1e3, MB: 1e6, GB: 1e9 }[unit]).toLocaleString(undefined,
      { maximumFractionDigits: 2 }) + ' ' + unit;
  }

  function message(text, error = false) {
    el('message').textContent = text;
    el('message').classList.toggle('error', error);
    if (text) dialog.scrollTop = 0;
  }

  function controls() {
    for (const control of dialog.querySelectorAll('input, select, button')) {
      control.disabled = busy || (control.dataset.backup ? dirty : ['lb-save', 'lb-reset'].includes(control.id) && !dirty);
    }
  }

  function preferences() {
    const p = state.policy;
    el('enabled').checked = p.enabled;
    el('interval').value = p.intervalMinutes;
    el('days').value = p.days;
    el('budget').value = p.maxBytes / 1e6;
    el('thin').checked = p.thin;
    dirty = false;
    controls();
  }

  function historyRow(v) {
    const row = document.createElement('article');
    row.className = 'lb-row';
    const info = document.createElement('div');
    const title = document.createElement('strong');
    const kind = v.kind === 'manual' ? 'Manual' : v.kind === 'recovery' ? 'Recovery' : 'Automatic';
    title.textContent = new Date(v.created).toLocaleString() + ' · ' + kind;
    const detail = document.createElement('small');
    const reason = v.kind === 'recovery' ? ' · Before ' + String(v.reason).replace(/^pre-/, '').replaceAll('-', ' ') : '';
    detail.textContent = v.contacts.toLocaleString() + ' contacts · ' + size(v.compressedBytes) + ' · v' + v.appVersion + reason;
    info.append(title, detail);
    row.append(info);
    for (const [action, label] of [['verify', 'Verify'], ['export', 'Export ADIF'], ['delete', 'Delete…']]) {
      if (action === 'delete' && v.kind !== 'manual') continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn';
      button.dataset.backup = action;
      button.dataset.id = v.id;
      button.textContent = label;
      button.setAttribute('aria-label', label + ' · ' + title.textContent);
      row.append(button);
    }
    return row;
  }

  function render(data) {
    if (document.getElementById('set-adif-log-path').value.trim() !== data.file) {
      el('panel').hidden = true;
      throw new Error('Save the logbook path in Settings before managing its backups.');
    }
    state = data;
    preferences();
    el('panel').hidden = false;
    el('file').textContent = data.file;
    el('folder').textContent = data.policy.location;
    el('folder').title = data.dir;
    el('default').hidden = !data.custom;
    const { versions, policy } = data;
    const last = versions[0];
    const total = versions.reduce((n, v) => n + v.compressedBytes, 0);
    el('latest').textContent = last ? new Date(last.created).toLocaleString() : 'No backup yet';
    el('contacts').textContent = last ? last.contacts.toLocaleString() : '—';
    el('size').textContent = size(total) + ' · ' + versions.length.toLocaleString() + (versions.length === 1 ? ' copy' : ' copies');
    el('schedule').textContent = policy.enabled
      ? el('interval').selectedOptions[0].text + ' · ' + policy.days + (policy.days === 1 ? ' day' : ' days') + ' · ' + size(policy.maxBytes) + ' automatic limit'
      : 'Automatic backups and cleanup are off';
    const auto = versions.filter(v => v.kind === 'automatic');
    el('usage').textContent = last ? auto.length + ' automatic · ' +
      size(auto.reduce((n, v) => n + v.compressedBytes, 0)) + ' · Oldest copy ' +
      new Date(versions.at(-1).created).toLocaleDateString() : '';
    const notes = [data.warning, data.damaged && data.damaged + ' unreadable backup(s) need review in the folder.',
      data.pending && data.pending + ' uncompressed recovery file(s) awaiting verification.'].filter(Boolean);
    el('warning').hidden = !notes.length;
    el('warning').textContent = notes.join(' ');
    el('list').replaceChildren(...versions.map(historyRow));
    if (!last) el('list').textContent = 'No saved copies in this folder.';
    message(data.message || '');
  }

  async function perform(action, button) {
    if (busy) return;
    busy = true;
    controls();
    message('');
    try {
      const options = { action, file: state?.file, id: button?.dataset.id };
      if (action === 'save') options.policy = { enabled: el('enabled').checked, days: el('days').valueAsNumber,
        intervalMinutes: Number(el('interval').value), thin: el('thin').checked, maxBytes: el('budget').valueAsNumber * 1e6 };
      const result = await window.api.logbookBackups(options);
      if (result.error) throw new Error(result.error);
      if (result.canceled) return;
      if (result.verified) {
        button.textContent = 'Verified';
        button.classList.add('lb-verified');
      } else if (result.versions) render(result);
      else message(result.message);
    } catch (err) {
      if (!state) el('file').textContent = '';
      if (action === 'verify') {
        button.textContent = 'Failed';
        button.classList.remove('lb-verified');
      }
      message(err.message, true);
    } finally {
      busy = false;
      controls();
    }
  }

  document.getElementById('log-backups-open').addEventListener('click', () => {
    state = null;
    dirty = false;
    el('panel').hidden = true;
    el('preferences').open = false;
    el('file').textContent = 'Reading backup history…';
    dialog.showModal();
    dialog.scrollTop = 0;
    perform('status');
  });
  dialog.addEventListener('click', event => {
    const button = event.target.closest('[data-backup]');
    if (button) perform(button.dataset.backup, button);
  });
  el('options').addEventListener('input', () => { dirty = true; message(''); controls(); });
  el('options').addEventListener('submit', e => { e.preventDefault(); perform('save'); });
  el('options').addEventListener('reset', e => { e.preventDefault(); preferences(); message(''); });
  function close() {
    if (!busy && (!dirty || window.confirm('Discard unsaved backup settings?'))) dialog.close();
  }
  dialog.addEventListener('cancel', e => { e.preventDefault(); close(); });
  el('close').onclick = close;
})();
