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
    const kind = v.kind === 'safety' ? (state.interruption?.safety === v.id ? 'Protected · Interrupted recovery' : 'Protected · Before recovery')
      : v.kind === 'manual' ? 'Manual' : v.kind === 'recovery' ? 'Recovery' : 'Automatic';
    title.textContent = new Date(v.created).toLocaleString() + ' · ' + kind;
    const detail = document.createElement('small');
    const reason = v.kind === 'recovery' ? ' · Before ' + String(v.reason).replace(/^pre-/, '').replaceAll('-', ' ') : '';
    detail.textContent = v.contacts.toLocaleString() + ' contacts · ' + size(v.compressedBytes) + ' · v' + v.appVersion + reason;
    info.append(title, detail);
    row.append(info);
    for (const [action, label] of [['compare', 'Compare'], ['verify', 'Verify'], ['export', 'Export ADIF'], ['delete', 'Delete…'], ['delete-safety', 'Delete protected copy…']]) {
      if (action === 'delete-safety' && (v.kind !== 'safety' || state.interruption)) continue;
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

  function showReceipts(receipts, versions) {
    const available = new Set(versions.map(v => v.id));
    const date = time => new Date(time).toLocaleString();
    const list = el('receipt-list');
    el('receipts').hidden = !receipts.length;
    el('receipt-count').textContent = 'Local recovery receipts (' + receipts.length + ')';
    list.replaceChildren();
    for (const r of receipts) {
      const row = document.createElement('article');
      const title = document.createElement('strong');
      const change = r.replaced ? '1 populated field replaced'
        : r.filled ? r.filled + (r.filled === 1 ? ' blank field filled' : ' blank fields filled') : '';
      title.textContent = date(r.completed) + ' · ' + (change
        ? change + ' · Log count unchanged (' + r.before.toLocaleString() + ')'
        : r.before.toLocaleString() + ' existing + ' + r.added.toLocaleString() + ' recovered = ' + (r.before + r.added).toLocaleString());
      row.append(title);
      for (const [label, time, id] of [['Source backup', r.sourceTime, r.source], ['Protected copy', r.safetyTime, r.safety]]) {
        const detail = document.createElement('p');
        detail.textContent = label + ' · ' + date(time) + (available.has(id) ? '' : ' · Outside current history');
        row.append(detail);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn';
      button.dataset.backup = 'check-receipt';
      button.dataset.id = r.safety;
      button.textContent = 'Check active log';
      button.setAttribute('aria-label', 'Check active log against recovery on ' + date(r.completed));
      row.append(button);
      list.append(row);
    }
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
    el('interrupted').hidden = !data.interruption;
    el('notice').textContent = data.interruption?.message || '';
    el('ack').hidden = !data.interruption?.token || data.interruption.state === 'unavailable';
    el('warning').hidden = !notes.length;
    el('warning').textContent = notes.join(' ');
    showReceipts(data.receipts, versions);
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
      if (action === 'acknowledge') options.token = state.interruption.token;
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
    el('preferences').open = el('receipts').open = false;
    el('file').textContent = 'Reading backup history…';
    dialog.showModal();
    dialog.scrollTop = 0;
    perform('status');
  });
  dialog.addEventListener('click', event => {
    const button = event.target.closest('[data-backup]');
    if (button?.dataset.backup === 'compare') return compare(button.dataset.id);
    if (button) perform(button.dataset.backup, button);
  });
  el('options').addEventListener('input', () => { dirty = true; message(''); controls(); });
  el('options').addEventListener('submit', e => { e.preventDefault(); perform('save'); });
  el('options').addEventListener('reset', e => { e.preventDefault(); preferences(); message(''); });
  function close() {
    if (!el('compare').hidden) return leave(true);
    if (!busy && (!dirty || window.confirm('Discard unsaved backup settings?'))) dialog.close();
  }
  dialog.addEventListener('cancel', e => { e.preventDefault(); close(); });
  el('close').onclick = close;

  const groups = {
    missing: ['Missing from active log', 'No matching UUID, merged ID or likely duplicate was found.'],
    changed: ['Changed', 'Expand a contact to fill blanks or review one replacement. The checkbox beside the callsign selects the whole backup contact for export.'],
    review: ['Needs review', 'Export only. Decisions last until you leave this comparison. They never change the log or select contacts for export.'],
    merged: ['Merged', 'These contacts share a merged ID. They may already be represented in the active log.'],
    current: ['Active only', 'These contacts have no backup match. Only backup contacts can be exported here.'],
    unchanged: ['Unchanged', 'These contacts share an ID and have the same data apart from any version number.'],
  };
  const fieldLabels = {
    keep: 'Blank in backup · Keep active',
    protected: 'Protected · Keep active',
  };
  const exports = new Set();
  const recovery = new Set();
  let selected = exports;
  let decisions;
  let token, summary, offset, timer, loading;
  async function request(action, args = {}) {
    const result = await window.api.logbookBackups({ action, file: state.file, token, ...args });
    if (result.error) throw new Error(result.error);
    return result;
  }
  function lock(value) {
    loading = value;
    for (const control of el('compare').querySelectorAll('button, select, input')) control.disabled = value;
    el('close').disabled = value;
    if (!value && summary) {
      for (const button of el('rows').querySelectorAll('.lb-fill')) {
        button.disabled = !button.closest('details').querySelector('input:checked');
      }
      el('prev').disabled = !offset;
      el('next').disabled = offset + summary.pageSize >= summary.counts[el('group').value];
      const recovering = selected === recovery;
      el('group').disabled = recovering;
      el('clear').textContent = el('group').value === 'changed' ? 'Clear export selection' : 'Clear selection';
      el('mode').hidden = el('group').value !== 'missing' || !summary.localPlan.eligible;
      el('mode').textContent = recovering ? 'Back to export' : 'Choose contacts to recover…';
      el('purpose').textContent = recovering ? 'Local recovery · Existing contacts will stay unchanged.'
        : 'Export selections to a new ADIF file.';
      el('all').hidden = el('recover').hidden = !recovering;
      el('all').disabled = selected.size === summary.localPlan.eligible;
      el('recover').disabled = !selected.size;
      el('recover').textContent = 'Recover locally (' + selected.size.toLocaleString() + ')…';
      el('selected').hidden = recovering;
      el('selected').textContent = 'Export selected ADIF (' + selected.size.toLocaleString() + ')';
      el('selected').disabled = el('clear').disabled = !selected.size;
    }
  }
  async function leave(exit) {
    if (loading) return;
    clearTimeout(timer);
    lock(true);
    try {
      if (token) await request('compare-close');
    } catch (err) { message(err.message, true); }
    token = summary = decisions = null;
    recovery.clear();
    exports.clear();
    selected = exports;
    el('rows').replaceChildren();
    el('compare').hidden = true;
    el('panel').hidden = false;
    lock(false);
    if (exit) dialog.close();
  }

  function conflictReview(row, name) {
    const review = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Conflicting values · Review ' + name;
    review.append(summary);
    for (const [label, value] of [['Current value', row.live[name]], ['Backup value', row.backup[name]]]) {
      const heading = document.createElement('strong');
      heading.textContent = label;
      const text = document.createElement('p');
      text.dir = 'auto';
      text.textContent = value;
      review.append(heading, text);
    }
    const warning = document.createElement('p');
    warning.textContent = 'The active value may be newer. Only this field will be replaced. Any blank fields you checked will stay blank.';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn lb-replace';
    button.disabled = loading;
    button.textContent = 'Replace ' + name + '…';
    button.onclick = () => recover('compare-replace', { index: row.index, names: [name] });
    review.append(warning, button);
    return review;
  }

  function reviewProgress() {
    const count = summary.counts.review;
    el('hint').textContent = decisions.reviewed.toLocaleString() + ' of ' + count.toLocaleString() +
      ' contacts reviewed. ' + groups.review[1];
  }

  function decisionLabel(row, badge) {
    const { choice, count, total } = decisions.status(row);
    const labels = { same: 'Same QSO', different: 'Different QSO', reviewed: 'Reviewed' };
    const progress = total > 1 ? count + ' of ' + total + ' matches reviewed' : '';
    badge.textContent = count ? ' · ' + (progress || labels[choice]) : '';
  }

  function decisionControl(row, badge) {
    const active = row.evidence.active;
    const label = document.createElement('label');
    label.className = 'lb-row lb-decision';
    label.append('Backup #' + (row.index + 1) + (active ? ' and active #' + active : ''));
    const select = document.createElement('select');
    select.add(new Option('Undecided', ''));
    if (active) {
      select.add(new Option('Same QSO', 'same'));
      select.add(new Option('Different QSO', 'different'));
    } else select.add(new Option('Reviewed', 'reviewed'));
    select.value = decisions.status(row).choice;
    select.disabled = loading;
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'btn';
    undo.textContent = 'Undo decision';
    undo.hidden = !decisions.canUndo(row);
    undo.disabled = loading;
    function refresh() {
      select.value = decisions.status(row).choice;
      undo.hidden = !decisions.canUndo(row);
      decisionLabel(row, badge);
      reviewProgress();
    }
    select.onchange = () => {
      decisions.choose(row, select.value);
      refresh();
    };
    undo.onclick = () => {
      decisions.undo(row);
      refresh();
      select.focus();
    };
    label.append(select);
    const controls = document.createElement('div');
    controls.className = 'lb-row';
    controls.append(label, undo);
    return controls;
  }

  function contactRow(row, position) {
    const article = document.createElement('article');
    const detail = document.createElement('details');
    const title = document.createElement('summary');
    const f = row.backup || row.live;
    const date = f.QSO_DATE?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    const time = f.TIME_ON?.replace(/^(\d{2})(\d{2})(\d{2})?$/, (_, h, m, s) => h + ':' + m + (s ? ':' + s : ''));
    const conflicts = row.review?.fields.filter(kind => kind === 'conflict').length;
    title.textContent = [row.evidence && 'Backup #' + (row.index + 1), f.CALL, date, time && time + ' UTC', f.BAND || f.FREQ, f.SUBMODE || f.MODE,
      f.STATION_CALLSIGN, f.POTA_REF || f.SIG_INFO, row.reason,
      row.review && (row.review.reason || (row.review.blanks
        ? row.review.blanks + (row.review.blanks === 1 ? ' blank field to review' : ' blank fields to review')
        : conflicts ? '' : 'Keep active values')),
      conflicts ? conflicts + (conflicts === 1 ? ' conflict to review' : ' conflicts to review') : '',
      row.recovery && (row.recovery.reason ? 'Export only · ' + row.recovery.reason : 'Local recovery candidate')].filter(Boolean).join(' · ');
    let badge;
    if (el('group').value === 'review') {
      badge = document.createElement('span');
      badge.className = 'lb-reviewed';
      decisionLabel(row, badge);
      title.append(badge);
    }
    if (row.index !== null && (selected === exports || (row.recovery && !row.recovery.reason))) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'lb-contact';
      box.setAttribute('aria-label', 'Select backup contact ' + title.textContent);
      box.checked = selected.has(row.index);
      box.onchange = () => {
        if (box.checked) selected.add(row.index);
        else selected.delete(row.index);
        lock(false);
      };
      article.append(box);
    }
    detail.append(title);
    detail.ontoggle = () => {
      if (!detail.open || detail.childElementCount > 1) return;
      const table = document.createElement('table');
      function line(values, heading = false) {
        const tr = table.insertRow();
        for (const value of values) {
          const cell = document.createElement(heading ? 'th' : 'td');
          cell.textContent = value ?? '—';
          tr.append(cell);
        }
      }
      const evidence = row.evidence;
      line(['Field', 'Backup', evidence?.active ? 'Active #' + evidence.active : 'Active log'], true);
      const names = evidence ? [...new Set([...Object.keys(f), ...Object.keys(row.live || {})])]
        : row.changes.length ? row.changes : Object.keys(f);
      const display = value => row.review && value != null && !value.trim() ? '(blank)' : value;
      const blanks = new Set();
      for (const [i, name] of names.entries()) {
        line([name, display(row.backup?.[name]), display(row.live?.[name])]);
        if (evidence && row.live && row.changes.includes(name)) table.rows[table.rows.length - 1].className = 'lb-different';
        if (row.review) {
          const note = table.insertRow().insertCell();
          note.colSpan = 3;
          note.className = 'lb-field-note';
          const kind = row.review.fields[i];
          if (kind === 'blank') {
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.disabled = loading;
            box.onchange = () => {
              if (box.checked) blanks.add(name);
              else blanks.delete(name);
              lock(false);
            };
            label.append(box, 'Fill blank ' + name + ' from backup');
            note.append(label);
          } else if (kind === 'conflict') note.append(conflictReview(row, name));
          else note.textContent = fieldLabels[kind];
        }
      }
      if (evidence) {
        const nav = document.createElement('div');
        nav.className = 'lb-row';
        const status = document.createElement('strong');
        status.textContent = evidence.active ? 'Active #' + evidence.active + (row.candidates
          ? ' · Candidate ' + (row.candidate + 1) + ' of ' + row.candidates : '') : 'No active match';
        nav.append(status);
        function button(label, handler) {
          const control = document.createElement('button');
          control.type = 'button';
          control.className = 'btn';
          control.textContent = label;
          control.disabled = loading;
          control.onclick = handler;
          nav.append(control);
        }
        if (row.candidates) {
          for (const step of [-1, 1]) {
            button(step < 0 ? 'Previous match' : 'Next match', async () => {
              lock(true);
              try {
                const candidate = (row.candidate + step + row.candidates) % row.candidates;
                const result = await request('compare-page', { group: 'review', offset: offset + position, candidate });
                const replacement = contactRow(result.rows[0], position);
                article.replaceWith(replacement);
                openReview(replacement);
              } catch (err) { message(err.message, true); }
              finally { lock(false); }
            });
          }
        }
        if (evidence.related) {
          const peer = evidence.related;
          button('Show related backup #' + peer.number, () => showPage(
            Math.floor(peer.offset / summary.pageSize) * summary.pageSize, peer));
        }
        const notes = document.createElement('ul');
        notes.className = 'lb-evidence';
        for (const text of evidence.notes) {
          const item = document.createElement('li');
          item.textContent = text;
          notes.append(item);
        }
        detail.append(nav, notes);
        if (badge) detail.append(decisionControl(row, badge));
      }
      detail.append(table);
      if (row.review?.blanks) {
        const fill = document.createElement('button');
        fill.type = 'button';
        fill.className = 'btn lb-fill';
        fill.textContent = 'Review selected fields…';
        fill.disabled = true;
        fill.onclick = () => recover('compare-fill', { index: row.index, names: [...blanks] });
        detail.append(fill);
      }
    };
    article.append(detail);
    return article;
  }
  function openReview(article) {
    const detail = article.querySelector('details');
    const title = detail.querySelector('summary');
    // The table is built on toggle. Wait for it before positioning the row.
    detail.addEventListener('toggle', () => {
      title.scrollIntoView({ block: 'start' });
    }, { once: true });
    detail.open = true;
    title.focus({ preventScroll: true });
  }

  async function showPage(start, peer) {
    lock(true);
    message('');
    const group = el('group').value;
    el('rows').replaceChildren();
    try {
      const { rows } = await request('compare-page', { group, offset: start });
      if (peer?.candidate !== undefined) {
        const result = await request('compare-page', { group, offset: peer.offset, candidate: peer.candidate });
        rows[peer.offset - start] = result.rows[0];
      }
      offset = start;
      const { eligible, excluded } = summary.localPlan;
      el('hint').textContent = group === 'missing'
        ? eligible.toLocaleString() + (eligible === 1 ? ' local recovery candidate' : ' local recovery candidates') +
          ' · ' + excluded.toLocaleString() + ' excluded. ' +
          (selected === recovery ? 'Select missing contacts to review before recovery.' : 'Checkboxes select contacts for ADIF export only.')
        : groups[group][1];
      if (group === 'review') reviewProgress();
      el('page').textContent = (start + 1) + '–' + (start + rows.length) + ' of ' + summary.counts[group].toLocaleString();
      el('rows').replaceChildren(...rows.map(contactRow));
      el('rows').scrollTop = 0;
      if (peer) openReview(el('rows').children[peer.offset - start]);
    } catch (err) { message(err.message, true); }
    finally { lock(false); }
  }
  async function poll() {
    lock(true);
    try {
      const result = await request('compare-status');
      if (!result.counts) {
        el('progress').textContent = result.stage + '… ' + result.count.toLocaleString();
        timer = setTimeout(poll, 300);
        return;
      }
      summary = result;
      decisions = window.createReviewDecisions();
      el('comparing').textContent = 'Backup from ' + new Date(result.created).toLocaleString();
      el('progress').textContent = 'Active log at ' + new Date(result.compared).toLocaleString() +
        ' · ' + result.contacts.toLocaleString() + (result.contacts === 1 ? ' contact' : ' contacts');
      const select = el('group');
      select.replaceChildren();
      for (const [key, [label]] of Object.entries(groups)) {
        const count = result.counts[key];
        const option = new Option(label + ' (' + count.toLocaleString() + ')', key);
        option.disabled = !count;
        select.add(option);
      }
      select.value = Object.keys(groups).find(key => result.counts[key]);
      el('back').textContent = 'Back to history';
      el('results').hidden = false;
      await showPage(0);
    } catch (err) {
      el('progress').textContent = '';
      el('back').textContent = 'Back to history';
      message(err.message, true);
    } finally { lock(false); }
  }
  async function compare(id) {
    message('');
    lock(true);
    el('panel').hidden = true;
    el('compare').hidden = false;
    el('results').hidden = true;
    el('back').textContent = 'Cancel';
    el('comparing').textContent = 'Comparing contacts…';
    el('progress').textContent = '';
    dialog.scrollTop = 0;
    try {
      token = (await request('compare', { id })).token;
      await poll();
    } catch (err) { lock(false); message(err.message, true); }
  }
  el('back').onclick = () => { message(''); leave(false); };
  el('group').onchange = () => showPage(0);
  el('prev').onclick = () => showPage(offset - summary.pageSize);
  el('next').onclick = () => showPage(offset + summary.pageSize);
  el('clear').onclick = () => {
    selected.clear();
    for (const box of el('rows').querySelectorAll('.lb-contact')) box.checked = false;
    lock(false);
  };
  el('mode').onclick = () => {
    recovery.clear();
    selected = selected === exports ? recovery : exports;
    showPage(offset);
  };
  el('all').onclick = async () => {
    lock(true);
    try {
      const { indices } = await request('compare-all');
      for (const index of indices) recovery.add(index);
      await showPage(offset);
    } catch (err) { message(err.message, true); }
    finally { lock(false); }
  };
  el('recover').onclick = () => recover('compare-recover', { indices: [...recovery] });
  async function recover(action, args) {
    lock(true);
    message('Checking the selection and preparing local recovery…');
    try {
      const result = await request(action, args);
      if (result.canceled) return message('Recovery canceled. The active log is unchanged.');
      lock(false);
      await leave(false);
      await perform('status');
      if (result.recovered) el('receipts').open = !result.warning && !el('receipts').hidden;
      const warning = el('message').textContent;
      message([result.message, warning].filter(Boolean).join(' '), !!(result.warning || result.interrupted || warning));
    } catch (err) { message(err.message, true); }
    finally { lock(false); }
  }
  el('selected').onclick = async () => {
    lock(true);
    message('');
    try {
      const result = await request('compare-export', { indices: [...selected] });
      if (!result.canceled) message(result.message);
    } catch (err) { message(err.message, true); }
    finally { lock(false); }
  };
})();
