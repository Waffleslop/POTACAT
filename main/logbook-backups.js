'use strict';
const path = require('node:path');
const { startBackups } = require('../lib/logbook-backup-manager');

module.exports = function startLogbookBackups({ app, Notification, getLogPath, sendCatLog, canNotify }) {
  let nextNotice = 0;
  function start() {
    return startBackups({
      root: path.join(app.getPath('userData'), 'backups', 'logbooks'),
      getLogPath,
      report(action, err) {
        sendCatLog(`[Logbook backup] WARNING (${action}): ${err.message}`);
        if (Date.now() < nextNotice || !canNotify() || !Notification.isSupported()) return;
        nextNotice = Date.now() + 3600000;
        new Notification({ title: 'POTACAT — logbook backup failed', silent: true,
          body: 'Check the backup drive and available space. See the CAT log for details.' }).show();
      },
    });
  }
  return { start };
};
