'use strict';
/**
 * A rig's saved audio devices follow the device by NAME when its ID changes
 * (AE5JE 2026-10-26). Pure, dual-mode (require + window.AudioDeviceHeal).
 *
 * Chromium hands out a device ID that is a per-install hash. When that hash
 * changes — a new USB port, a Windows driver update, or security software
 * resetting the app's browser storage (his Bitdefender) — the saved ID matches
 * nothing: the Settings boxes show blank, FT8 hears silence and Tune refuses.
 * WSJT-X picks by name and never noticed.
 *
 * Rules:
 *  - The ID that is present wins. While it is, its label is LEARNED onto the
 *    rig (`remoteAudioInputLabel` / `remoteAudioOutputLabel`), so a later ID
 *    change can be followed.
 *  - A missing ID is replaced only by the ONE device of the same kind whose
 *    label is EXACTLY the saved label. Two identical devices = ambiguous =
 *    left alone (picking one could be the wrong radio). No label = left alone.
 *    A different device is never chosen: a chosen device is never silently
 *    replaced (CLAUDE.md audio rule) — this is the same device, renamed by ID.
 *  - Role IDs ('default', 'communications') and raw ALSA IDs are not
 *    enumerated devices; they are never touched.
 */

const KINDS = [
  { kind: 'audioinput', idKey: 'remoteAudioInput', labelKey: 'remoteAudioInputLabel', word: 'input' },
  { kind: 'audiooutput', idKey: 'remoteAudioOutput', labelKey: 'remoteAudioOutputLabel', word: 'output' },
];

function untouchable(id) {
  return !id || id === 'default' || id === 'communications' || /^alsa:/.test(id);
}

/**
 * The one matcher: what to do with ONE saved device of one kind.
 * @param {string} id      the saved device ID
 * @param {string} label   the saved device name ('' = never learned)
 * @param {Array<object>} ofKind  enumerated devices of that kind
 * @param {boolean} labelsKnown   false while the page has no media permission
 * @returns {{ status: 'skip'|'present'|'followed'|'ambiguous'|'missing',
 *             id: string, label: string, count?: number }}
 *   id/label = what should be saved now (unchanged unless present/followed)
 */
function followSavedDevice(id, label, ofKind, labelsKnown) {
  const saved = String(label || '');
  if (untouchable(id)) return { status: 'skip', id, label: saved };
  const present = ofKind.find((d) => d.deviceId === id);
  if (present) {
    const l = String(present.label || '').trim();
    return { status: 'present', id, label: labelsKnown && l ? l : saved };
  }
  const want = saved.trim();
  if (!want || !labelsKnown) return { status: 'missing', id, label: saved };
  const same = ofKind.filter((d) => String(d.label || '').trim() === want);
  if (same.length === 1) return { status: 'followed', id: same[0].deviceId, label: saved };
  if (same.length > 1) return { status: 'ambiguous', id, label: saved, count: same.length };
  return { status: 'missing', id, label: saved };
}

function devicesOfKind(list, kind) {
  return list.filter((d) => d && d.kind === kind);
}

/**
 * @param {Array<object>} rigs     settings.rigs (not mutated)
 * @param {Array<{kind:string, deviceId:string, label:string}>} devices  enumerateDevices()
 * @returns {{ changed: boolean, rigs: Array<object>, notes: string[] }}
 *   notes = one log line per device that was followed to a new ID (or could not be)
 */
function healRigAudioDevices(rigs, devices) {
  const list = Array.isArray(devices) ? devices : [];
  const out = { changed: false, rigs: [], notes: [] };
  // Labels are blank until the page has media permission: learn nothing then.
  const labelsKnown = list.some((d) => d && d.label);
  for (const rig0 of Array.isArray(rigs) ? rigs : []) {
    if (!rig0 || typeof rig0 !== 'object') { out.rigs.push(rig0); continue; }
    let rig = rig0;
    for (const k of KINDS) {
      const r = followSavedDevice(rig[k.idKey], rig[k.labelKey], devicesOfKind(list, k.kind), labelsKnown);
      const name = rig.name || rig.id || 'rig';
      const want = String(rig[k.labelKey] || '').trim();
      if (r.status === 'present') {
        if (r.label && rig[k.labelKey] !== r.label) {
          rig = { ...rig, [k.labelKey]: r.label };
          out.changed = true;
        }
      } else if (r.status === 'followed') {
        rig = { ...rig, [k.idKey]: r.id };
        out.changed = true;
        out.notes.push(`[Audio] ${name}: the ${k.word} "${want}" came back under a new device ID (USB port, driver update, or security software resetting POTACAT's storage) — following it by name`);
      } else if (r.status === 'ambiguous') {
        out.notes.push(`[Audio] ${name}: the saved ${k.word} "${want}" is gone and ${r.count} devices share that name — not guessing; pick it again in Settings > Radio, Edit the rig, Audio Devices`);
      }
    }
    out.rigs.push(rig);
  }
  return out;
}

// The remote-shack Speaker and Microphone on a PC driving a remote shack
// (settings.remoteShackAudio, #1264): the same rule as a rig's devices.
// outputId/inputId keep their meaning; outputLabel/inputLabel are the learned
// names. An old save with no name behaves as before: a missing ID stays
// "Saved device (not found)".
const SHACK_KINDS = [
  { kind: 'audiooutput', idKey: 'outputId', labelKey: 'outputLabel', word: 'speaker' },
  { kind: 'audioinput', idKey: 'inputId', labelKey: 'inputLabel', word: 'microphone' },
];

/**
 * @param {object} prefs  { outputId, outputLabel, inputId, inputLabel, ... } (not mutated)
 * @param {Array<{kind:string, deviceId:string, label:string}>} devices  enumerateDevices()
 * @returns {{ changed: boolean, prefs: object, patch: object, notes: string[] }}
 *   patch = only the keys that changed, ready for remote-shack-audio-set
 */
function healRemoteShackAudio(prefs, devices) {
  const list = Array.isArray(devices) ? devices : [];
  const labelsKnown = list.some((d) => d && d.label);
  const p = prefs && typeof prefs === 'object' ? prefs : {};
  const out = { changed: false, prefs: { ...p }, patch: {}, notes: [] };
  for (const k of SHACK_KINDS) {
    const id = typeof p[k.idKey] === 'string' ? p[k.idKey] : '';
    const label = typeof p[k.labelKey] === 'string' ? p[k.labelKey] : '';
    const r = followSavedDevice(id, label, devicesOfKind(list, k.kind), labelsKnown);
    if (r.status === 'present' && r.label && r.label !== label) {
      out.prefs[k.labelKey] = r.label;
      out.patch[k.labelKey] = r.label;
      out.changed = true;
    } else if (r.status === 'followed') {
      out.prefs[k.idKey] = r.id;
      out.patch[k.idKey] = r.id;
      out.patch[k.labelKey] = label;
      out.changed = true;
      out.notes.push(`[remote-client-audio] the ${k.word} "${label.trim()}" came back under a new device ID — following it by name`);
    } else if (r.status === 'ambiguous') {
      out.notes.push(`[remote-client-audio] the saved ${k.word} "${label.trim()}" is gone and ${r.count} devices share that name — not guessing; pick it again in Settings > ECHOCAT`);
    }
  }
  return out;
}

// Its own name: this file is also a classic <script> in the main window, where
// every top-level const shares one scope, and a second `const api` there is a
// SyntaxError that stops the whole file (test/page-script-globals-test.js).
const AudioDeviceHealApi = { healRigAudioDevices, healRemoteShackAudio, followSavedDevice, KINDS, SHACK_KINDS };
if (typeof module !== 'undefined' && module.exports) module.exports = AudioDeviceHealApi;
if (typeof window !== 'undefined') window.AudioDeviceHeal = AudioDeviceHealApi;
