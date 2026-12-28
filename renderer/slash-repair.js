// "Fix W1AW/ contacts" in the Worked All States view (#1366): the button shows
// only when the log has contacts to fix or to check, the dialog lists every change with a
// tick box, and nothing is written until Fix. lib/slash-call-repair.js decides;
// main.js backs the log up and writes it.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const btn = $('slash-repair-btn');
  const dlg = $('slash-repair-dialog');
  if (!btn || !dlg || !window.api || !window.api.slashRepairPreview) return;
  const introEl = $('slash-repair-intro');
  const rowsEl = $('slash-repair-rows');
  const leftEl = $('slash-repair-left');
  const listEl = $('slash-repair-left-list');
  const status = $('slash-repair-status');
  const go = $('slash-repair-go');
  const cancel = $('slash-repair-cancel');
  let busy = false;

  const count = (n) => n + (n === 1 ? ' contact' : ' contacts');
  const picked = () => [...rowsEl.querySelectorAll('input:checked')].map((b) => b.value);
  function updateGo() {
    const n = picked().length;
    go.disabled = busy || !n;
    go.textContent = n ? 'Fix ' + count(n) : 'Fix';
  }

  function draw(p) {
    rowsEl.textContent = '';
    for (const r of p.rows) {
      const row = document.createElement('label');
      row.className = 'slash-repair-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = true;
      box.value = r.id;
      const body = document.createElement('span');
      const call = document.createElement('b');
      call.textContent = r.call;
      const when = document.createElement('span');
      when.className = 'slash-repair-when';
      when.textContent = r.when;
      body.append(call, when);
      for (const l of r.lines) {
        const line = document.createElement('div');
        line.textContent = l;
        body.appendChild(line);
      }
      row.append(box, body);
      rowsEl.appendChild(row);
    }
    listEl.textContent = '';
    for (const l of p.left) {
      const li = document.createElement('li');
      li.textContent = l.call + ', ' + l.when + ', ' + l.ref + ': ' + l.why + '.';
      listEl.appendChild(li);
    }
    leftEl.classList.toggle('hidden', !p.left.length);
  }
  rowsEl.addEventListener('change', updateGo);

  async function read() {
    try { return await window.api.slashRepairPreview() || { rows: [], left: [] }; } catch { return { rows: [], left: [] }; }
  }

  let seq = 0;
  async function refresh() {
    const mine = ++seq;
    const p = await read();
    if (mine !== seq) return;
    btn.classList.toggle('hidden', !p.rows.length && !p.left.length);
    btn.textContent = p.rows.length ? 'Fix W1AW/ contacts' : 'Check W1AW/ contacts';
  }

  btn.addEventListener('click', async () => {
    const p = await read();
    if (dlg.open) return;
    draw(p);
    // Only park contacts to look at: nothing to tick, nothing to fix.
    const some = p.rows.length > 0;
    introEl.classList.toggle('hidden', !some);
    rowsEl.classList.toggle('hidden', !some);
    go.classList.toggle('hidden', !some);
    cancel.textContent = some ? 'Cancel' : 'Close';
    status.textContent = p.error || (some ? 'Your log is backed up first.' : '');
    updateGo();
    dlg.showModal();
  });

  go.addEventListener('click', async () => {
    const ids = picked();
    if (busy || !ids.length) return;
    busy = true;
    updateGo();
    let r = null;
    try { r = await window.api.slashRepairApply(ids); } catch (err) { r = { ok: false, error: (err && err.message) || String(err) }; }
    busy = false;
    if (!r || !r.ok) {
      status.textContent = (r && r.error) || 'Could not fix the contacts.';
      updateGo();
      return;
    }
    rowsEl.classList.add('hidden');
    go.classList.add('hidden');
    cancel.textContent = 'Close';
    status.textContent = 'Fixed ' + count(r.changed) + '.'
      + (r.skipped ? ' ' + count(r.skipped) + ' changed since this list was made and ' + (r.skipped === 1 ? 'was' : 'were') + ' left alone.' : '')
      + ' Your log as it was: ' + r.backup;
    refresh();
  });
  cancel.addEventListener('click', () => dlg.close());
  dlg.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });

  window.SlashRepair = { refresh };
})();
