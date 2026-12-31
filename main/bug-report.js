// The log a bug report carries. What it leaves out is masked by lib/diagnostic-snapshot.js and lib/bug-report-log.js.
const fs = require('fs');
const { redactLogLines } = require('../lib/diagnostic-snapshot');
const { BUG_REPORT_MARKER, selectReportLines, maskHomeDir } = require('../lib/bug-report-log');
const MacMicAccess = require('../lib/mac-mic-access');

// Lines kept before the "recording started" marker: a report is usually
// filed AFTER the thing happened (lib/bug-report-log.js, KF0U 2026-10-20).
const BUG_REPORT_BEFORE_MARKER = 150;

module.exports = function startBugReport({
  ipcMain, getStartupLogPath, getSessionLogPath, wasPrevRunUnclean, readSessionLogLines, getRecentSendCatLog,
  macMicStatus, winlinkModemReport,
}) {
// Called by main.js at start, where this handler has always been registered.
function register() {
  ipcMain.handle('get-bug-report-log', () => {
    try {
      let startupLines = [];
      try {
        if (getStartupLogPath()) {
          startupLines = fs.readFileSync(getStartupLogPath(), 'utf8').split(/\r?\n/).filter(Boolean);
        }
      } catch {}
      let sessionLines = readSessionLogLines();
      // session.log write failed (disk trouble) — degrade to the in-memory
      // ring so the report still carries the most recent lines.
      if (!sessionLines.length) sessionLines = getRecentSendCatLog(400);
      // A crash makes the CURRENT session useless as evidence: the user
      // relaunched to file the report, so this session started AFTER the
      // failure. Carry the tail of the dead run — that is the only place the
      // crash actually appears.
      let prevCrash = null;
      if (wasPrevRunUnclean()) {
        const prevTail = (file, n) => {
          try {
            const all = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
            return all.slice(-n);
          } catch { return []; }
        };
        const prevSession = getSessionLogPath() ? prevTail(getSessionLogPath() + '.old', 200) : [];
        const prevStartup = getStartupLogPath() ? prevTail(getStartupLogPath() + '.old', 60) : [];
        if (prevSession.length || prevStartup.length) {
          prevCrash = { session: prevSession, startup: prevStartup };
        }
      }
      const sel = selectReportLines(sessionLines, { marker: BUG_REPORT_MARKER, beforeMarker: BUG_REPORT_BEFORE_MARKER });
      const home = (() => { try { return require('os').homedir(); } catch { return ''; } })();
      const clean = (lines) => maskHomeDir(redactLogLines(lines), home);
      return {
        ok: true,
        sessionLogPath: getSessionLogPath(),
        startup: clean(startupLines),
        prevRunUnclean: wasPrevRunUnclean(),
        prevCrash: prevCrash
          ? { session: clean(prevCrash.session), startup: clean(prevCrash.startup) }
          : null,
        head: clean(sel.head),
        tail: clean(sel.tail),
        skipped: sel.skipped,
        markerFound: sel.markerFound,
        tailTruncated: sel.tailTruncated,
        // #463: macOS microphone permission ('' off macOS).
        micAccess: MacMicAccess.describeMicStatus(process.platform, macMicStatus()),
        // #295: the modem's own logs (ardopcf / Dire Wolf) and any recordings to attach.
        winlinkModem: (() => { try { const m = winlinkModemReport(); const c = (x) => x ? { ...x, lines: clean(x.lines), ...(x.key ? { key: clean(x.key) } : {}) } : null; return { ardop: c(m.ardop), ardopSession: c(m.ardopSession), direwolf: c(m.direwolf), recordings: m.recordings, sessions: clean(m.sessions || []) }; } catch { return null; } })(),
      };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
}

return { register };
};
