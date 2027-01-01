// Settings > Logging > Log Backups. Each control works at once, without Save
// (main/log-backups.js answers with the state to show).
(function () {
  const el = (id) => document.getElementById(id);
  const on = el('log-backups-on');
  const last = el('log-backups-last');
  const problem = el('log-backups-problem');
  const buttons = { now: el('log-backups-now'), open: el('log-backups-open'), choose: el('log-backups-choose'), standard: el('log-backups-standard') };
  const controls = [on, ...Object.values(buttons)];

  function show(s) {
    on.checked = s.on;
    const when = s.last ? new Date(s.last.when).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
    const count = s.last ? `${s.last.contacts.toLocaleString()} contact${s.last.contacts === 1 ? '' : 's'}` : '';
    last.textContent = [s.message, s.last ? `Last backup: ${when}, ${count}.` : 'No backup yet.'].filter(Boolean).join(' ');
    const trouble = [
      s.problem ? `The last backup did not work: ${s.problem}.` : '',
      s.away ? `Your backup folder cannot be used right now. Backups go to the standard folder until it is back: ${s.standard}` : '',
    ].filter(Boolean).join(' ');
    problem.textContent = trouble;
    problem.hidden = !trouble;
    el('log-backups-folder').textContent = s.folder;
    buttons.standard.hidden = !s.ownFolder;
    el('log-backups-kept').textContent = `POTACAT checks every hour and saves a copy when your log has changed. It also keeps your log as it was before an edit, a delete or an import. Copies are kept for up to ${s.days} days and use at most ${s.limitMb} MB. The oldest are removed first. The newest copy and the one with the most contacts always stay.`;
  }
  async function ask(action) {
    for (const c of controls) c.disabled = true;
    if (action === 'now') last.textContent = 'Backing up...';
    try {
      const s = await window.api.logBackups(action);
      if (s) show(s);
    } catch (err) {
      problem.textContent = 'POTACAT could not do that: ' + err.message;
      problem.hidden = false;
    } finally { for (const c of controls) c.disabled = false; }
  }
  on.addEventListener('change', () => ask(on.checked ? 'on' : 'off'));
  for (const [action, button] of Object.entries(buttons)) button.addEventListener('click', () => ask(action));
  el('settings-dialog').addEventListener('toggle', (e) => { if (e.newState === 'open') ask('status'); });
})();
