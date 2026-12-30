// The main process already refreshes and broadcasts the Conditions feed.
(function () {
  'use strict';
  const button = document.getElementById('header-conditions');
  function render(data) {
    const { k, a } = window.GeomagneticIndices.describe(data);
    for (const [id, index] of [['header-k', k], ['header-a', a]]) {
      const el = document.getElementById(id);
      el.textContent = index.value;
      el.className = index.tone;
    }
    const description = `K-index ${k.value} (${k.label}), A-index ${a.value} (${a.label})`;
    button.title = description + (data?.updated ? ' · Updated ' + data.updated : '') + ' · Open Conditions';
    button.setAttribute('aria-label', 'Open Conditions. ' + description);
  }

  button.addEventListener('click', () => window.api.conditionsPopoutOpen());
  render(null);
  let receivedUpdate = false;
  window.api.onSolarData(data => {
    receivedUpdate = true;
    render(data);
  });
  window.api.getSolar().then(data => {
    if (!receivedUpdate) render(data);
  }).catch(() => {}); // Keep the placeholders until the first broadcast.
})();
