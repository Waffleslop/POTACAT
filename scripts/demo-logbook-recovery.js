'use strict';

// Build an isolated desktop profile from synthetic contacts only. Never
// accept an existing directory, log path or station profile as input.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { appendRecords, mutateLog } = require('../lib/qso-log');
const { logbookBackups } = require('../lib/logbook-backup');

async function createDemo() {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'potacat-recovery-demo-')));
  const file = path.join(profile, 'potacat_qso_log.adi');
  const root = path.join(profile, 'backups', 'logbooks');
  const settings = { myCallsign: 'K1ABC', remoteAccess: 'off',
    notifyPopup: false, enableCluster: false, enableCwSpots: false };
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
  const qso = (i, fields) => ({ CALL: 'W' + i + 'ABC', OPERATOR: 'K1ABC', STATION_CALLSIGN: 'K1ABC',
    QSO_DATE: '20261231', TIME_ON: '120' + i + '00', MODE: 'CW', BAND: '20m', ...fields });
  appendRecords(file, [qso(1, { COMMENT: 'Field day' }),
    qso(2, { NAME: 'Pat', QTH: 'Madison', COMMENT: 'First note', LOTW_QSL_RCVD: 'N' }),
    qso(3, { NOTES: 'Check time' }), qso(4)]);
  const { version } = await logbookBackups(root, file).create({ kind: 'manual' });
  mutateLog(file, rows => {
    const [, edited, retimed, unchanged] = rows;
    delete edited.NAME;
    delete edited.QTH;
    edited.COMMENT = 'Updated note';
    edited.LOTW_QSL_RCVD = 'Y';
    delete retimed.NOTES;
    retimed.TIME_ON = '130300';
    return [edited, retimed, unchanged, qso(5)];
  });
  return { profile, file, root, id: version.id, settings: { ...settings, activeProfile: settings.myCallsign } };
}

module.exports = { createDemo };
if (require.main === module) {
  createDemo().then(({ profile }) => {
    console.log('Synthetic recovery demo in', profile);
    console.log('Open this temporary profile from the desktop checkout with');
    console.log('npm start -- --user-data-dir="' + profile + '"');
  }).catch(err => { console.error(err.message); process.exitCode = 1; });
}
