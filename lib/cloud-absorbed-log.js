'use strict';
// The session-log line for QSOs a Cloud pull absorbed as cross-device
// look-alikes of a record already in the log (lib/cloud-ipc.js
// mergePulledQsos). One line per pull, so a pull that absorbs thousands does
// not flood the log: the count, then up to `max` as CALL DATE TIME with the
// local record each one matched. Uuids are cut to 8 characters.

const SHORT = 8;
const short = (u) => String(u || '?').slice(0, SHORT);

/**
 * @param {Array<{pulled: object, pulledUuid: string, local: object, localUuid: string}>} list
 * @param {{max?: number}} [opts]
 * @returns {string|null} null when nothing was absorbed
 */
function absorbedLine(list, { max = 5 } = {}) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const items = list.slice(0, max).map(({ pulled = {}, pulledUuid, local = {}, localUuid }) => {
    const p = `${pulled.CALL || '?'} ${pulled.QSO_DATE || '?'} ${pulled.TIME_ON || '?'}`;
    const sameDate = (local.QSO_DATE || '') === (pulled.QSO_DATE || '');
    const l = `${local.CALL || '?'} ${sameDate ? '' : (local.QSO_DATE || '?') + ' '}${local.TIME_ON || '?'}`;
    return `${p} (${short(pulledUuid)}) = local ${l} (${short(localUuid)})`;
  });
  const more = list.length > max ? `; and ${list.length - max} more` : '';
  return `[Cloud] pull: ${list.length} QSO(s) were the same contact as a record already in this log (logged on another device) — absorbed into it, not added: ${items.join('; ')}${more}`;
}

module.exports = { absorbedLine };
