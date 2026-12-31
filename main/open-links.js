// Links that leave the app: what may be opened (lib/external-url.js, and the feeds' own links).
const ExternalUrl = require('../lib/external-url'); // open-external allowlist + file reveal roots

module.exports = function startOpenLinks({
  ipcMain, externalRevealRoots, expeditions, eventUrlAllowed, landmarksFeed, contestsCatalog,
}) {
// The one gate for a link leaving the app: the IPC above, and a link or
// window.open in any app window (lib/window-security.js). The allowlist
// itself lives in lib/external-url.js.
function openExternalIfAllowed(url) {
  if (typeof url !== 'string') return false;
  const { shell } = require('electron');
  // A local file (the QSO log): reveal it in Explorer/Finder, only inside
  // POTACAT's own folders (lib/external-url.js).
  if (/^file:/i.test(url)) {
    const filePath = ExternalUrl.fileRevealPath(url, externalRevealRoots());
    if (filePath) { shell.showItemInFolder(filePath); return true; }
    console.log('[open-external] refused to reveal a path outside the app folders');
    return false;
  }
  // Known sites: lib/external-url.js parses the URL and compares host and
  // path exactly; the OS gets the parsed form it checked.
  const known = ExternalUrl.checked(url);
  if (known) { shell.openExternal(known); return true; }
  // Event sponsor sites (13 Colonies, Route 66, ...) come from the event
  // definition itself — see eventUrlAllowed — rather than the list.
  // A DXpedition's own link (DX-World, DXNews, QRZ) is allowed when the
  // current feed names that exact URL — data-driven, like contest links.
  const dxpLink = /^https?:\/\//i.test(url)
    && [...expeditions.meta().values()].some((m) => m && m.link === url);
  if (eventUrlAllowed(url) || landmarksFeed.urlAllowed(url) || dxpLink) {
    shell.openExternal(url);
    return true;
  }
  return false;
}

// Called by main.js at start, where these handlers have always been registered.
function register() {
  ipcMain.on('open-external', (_e, url) => { openExternalIfAllowed(url); });

  // Open a URL that came from the contests DB. The allow-list above is
  // intentionally tight; contest sponsor sites are spread across 80+
  // hostnames and aren't worth enumerating there. Instead we validate
  // the URL against our own data/contests.json — if it appears as a
  // website or rulesUrl on any contest, it's an authorized link-out.
  // Same shell.openExternal under the hood, just with a different
  // boundary check.
  ipcMain.on('open-contest-url', (_e, url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    try {
      const all = contestsCatalog();
      // Event-sourced contest rows (Phase B) carry the event's url — those
      // must pass the same allowlist gate or their link-outs silently die.
      const ok = all.some((c) => c.website === url || c.rulesUrl === url)
        || eventUrlAllowed(url);
      if (!ok) return;
      require('electron').shell.openExternal(url);
    } catch { /* silent — invalid URL or load failure */ }
  });
}

return { register, openExternalIfAllowed };
};
