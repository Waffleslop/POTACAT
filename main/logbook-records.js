'use strict';
module.exports = function startLogbookRecords({
  QsoLog, logBackups, qsoLogPath, qsoLogSink, scheduleEventBoardRescan, planImport,
}) {
function mutateQsoLog(mutate, reason) {
  const result = QsoLog.mutateLog(qsoLogPath(), mutate, { sink: qsoLogSink, beforeWrite(file, removed) {
    if (reason || removed > 1) logBackups?.checkpoint(file, reason || 'pre-delete');
  } });
  // A deleted record with no uuid is not in the changes the sink gets (#988).
  if (result.removed > result.changes.filter((c) => c.action === 'delete').length) scheduleEventBoardRescan(null);
  return result;
}

/**
 * Add records from another logger (ADIF/SQLite import, QRZ download),
 * skipping contacts the log already holds — the same rule the cloud merge
 * uses (lib/qso-match.js). Re-importing an export from ACLog etc. used to add
 * every earlier QSO again, and each copy then synced as a new cloud QSO.
 */
function importQsoRecords(records, { mergeConfirmations = true, keep = null } = {}) {
  const logPath = qsoLogPath();
  let existing = QsoLog.readLog(logPath);
  // A logger that names the park only as POTA_REF (QLog) gets SIG / SIG_INFO
  // filled in, so the Logbook and every export see it (KC9FOZ, 2026-10-22).
  const { fillSigFromProgramRefs } = require('../lib/adif-normalize');
  records = records.map(fillSigFromProgramRefs);
  if (!mergeConfirmations) {
    const plan = planImport(existing, records);
    const fresh = keep ? keep(plan.fresh, existing) : plan.fresh;
    const skipped = plan.skipped + plan.fresh.length - fresh.length;
    if (existing.length && fresh.length > 1) logBackups?.checkpoint(logPath, 'pre-import');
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
  if (existing.length && (plan.fresh.length || plan.updates.length)) logBackups?.checkpoint(logPath, 'pre-import');
  let updated = 0;
  if (plan.updates.length) {
    const { qsos } = QsoLog.mutateLog(logPath, (log) => {
      plan = planImportWithConfirmations(log, records);
      updated = applyUpdates(plan.updates);
      if (!updated) return false;
    }, { sink: qsoLogSink });
    existing = qsos;
  }
  const { skipped } = plan;
  const fresh = /** @type {{ CALL?: string }[]} */ (plan.fresh);
  QsoLog.appendRecords(logPath, fresh, { existing, sink: qsoLogSink });
  const unique = new Set(fresh.map((r) => String(r.CALL).toUpperCase())).size;
  return { imported: fresh.length, skipped, updated, unique };
}
return { mutateQsoLog, importQsoRecords };
};
