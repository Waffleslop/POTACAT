'use strict';
// Where a test finds Electron; null when it cannot run here. On Linux without a screen Electron dies at once and the
// system can take minutes, and the whole disk, over it (GitHub's `tests` job, 2027-01-02). The `layout-tests` job has a
// screen and sets LAYOUT_REQUIRED=1, so a test that gets null there fails instead of skipping.
function findElectron(platform, env, load) {
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  try { return load(); } catch { return null; }
}
module.exports = { findElectron, electronPath: () => findElectron(process.platform, process.env, () => require('electron')) };
