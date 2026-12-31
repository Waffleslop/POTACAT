// The two ways the main process changes many contacts of the active log, over
// lib/qso-log.js: an edit or delete of the parsed records, and an import.
const LogKeep = require('../lib/log-keep');
const QsoLog = require('../lib/qso-log');
const { planImport } = require('../lib/qso-match');
const { planRestore } = require('../lib/log-restore');

module.exports = function startLogbookRecords({ qsoLogPath, qsoLogSink, scheduleEventBoardRescan, wasDeleted }) {
function mutateQsoLog(mutate) {
  const result = QsoLog.mutateLog(qsoLogPath(), mutate, { sink: qsoLogSink });
  // A deleted record with no uuid is not in the changes the sink gets (#988).
  if (result.removed > result.changes.filter((c) => c.action === 'delete').length) scheduleEventBoardRescan(null);
  return result;
}

/**
 * Add records from another logger (ADIF/SQLite import, QRZ download),
 * skipping contacts the log already holds — the same rule the cloud merge
 * uses (lib/qso-match.js). Re-importing an export from ACLog etc. used to add
 * every earlier QSO again, and each copy then synced as a new cloud QSO.
 * `backup`: records from our own log backups, the newest backup first; their
 * ids are known here (lib/log-restore.js).
 */
function importQsoRecords(records, { mergeConfirmations = true, keep = null, backup = [] } = {}) {
  const logPath = qsoLogPath();
  let existing = QsoLog.readLog(logPath);
  const restore = planRestore(existing, backup, wasDeleted);
  records = [...restore.records, ...records];
  // A logger that names the park only as POTA_REF (QLog) gets SIG / SIG_INFO
  // filled in, so the Logbook and every export see it (KC9FOZ, 2026-10-22).
  const { fillSigFromProgramRefs } = require('../lib/adif-normalize');
  records = records.map(fillSigFromProgramRefs);
  if (!mergeConfirmations) {
    const plan = planImport(existing, records);
    const fresh = keep ? keep(plan.fresh, existing) : plan.fresh;
    const skipped = plan.skipped + plan.fresh.length - fresh.length;
    if (fresh.length > 1) LogKeep.beforeImport(logPath);
    QsoLog.appendRecords(logPath, fresh, { existing, sink: qsoLogSink });
    const unique = new Set(fresh.map((r) => String(r.CALL).toUpperCase())).size;
    return { imported: fresh.length, skipped, updated: 0, unique };
  }
  // A record the log already holds brings its QSL / LoTW / eQSL
  // confirmations into that QSO instead of being skipped whole (#461).
  // LoTW's own report file names its confirmation QSL_RCVD; it is moved to
  // the LoTW fields first. The merge is a mutateLog, so it journals.
  const { fromLotwReport, planImportWithConfirmations, applyUpdates } = require('../lib/import-confirmations');
  records = records.map(fromLotwReport);
  let plan = planImportWithConfirmations(existing, records);
  if (plan.fresh.length + plan.updates.length > 1) LogKeep.beforeImport(logPath);
  let updated = 0;
  if (plan.updates.length) {
    const { qsos } = QsoLog.mutateLog(logPath, (log) => {
      plan = planImportWithConfirmations(log, records);
      updated = applyUpdates(plan.updates);
      if (!updated) return false;
    }, { sink: qsoLogSink });
    existing = qsos;
  }
  const skipped = plan.skipped + restore.skipped;
  const fresh = /** @type {{ CALL?: string }[]} */ (plan.fresh);
  QsoLog.appendRecords(logPath, fresh, { existing, sink: qsoLogSink });
  const unique = new Set(fresh.map((r) => String(r.CALL).toUpperCase())).size;
  return { imported: fresh.length, skipped, updated, unique };
}

return { mutateQsoLog, importQsoRecords };
};
