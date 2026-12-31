const CommanderSequences = require('../lib/commander-sequences');
const RigMigration = require('../lib/rig-migration'); // #314: when a catTarget becomes a rig
const { migrateRigModelNames } = require('../lib/rig-models');
const RigFamily = require('../lib/rig-family');

module.exports = function startRigMigration({
  sendCatLog, saveSettings,
}) {

// --- Rig profile migration ---
function describeTargetForMigration(target) {
  if (!target) return 'No Radio';
  if (target.type === 'tcp') {
    const host = target.host || '127.0.0.1';
    const port = target.port || 5002;
    if ((host === '127.0.0.1' || host === 'localhost') && port >= 5002 && port <= 5005) {
      const sliceLetter = String.fromCharCode(65 + port - 5002); // A, B, C, D
      return `FlexRadio Slice ${sliceLetter}`;
    }
    return `TCP ${host}:${port}`;
  }
  if (target.type === 'serial') {
    return `Serial CAT on ${target.path || 'unknown'}`;
  }
  if (target.type === 'rigctld') {
    const port = target.serialPort || 'unknown';
    return `Hamlib Rig on ${port}`;
  }
  if (target.type === 'flrig') {
    return `flrig on ${target.host || '127.0.0.1'}:${target.port || 12345}`;
  }
  if (target.type === 'dxlab-commander') {
    return `DXLab Commander on ${target.host || '127.0.0.1'}:${target.port || CommanderSequences.DEFAULT_PORT}`;
  }
  return 'Radio';
}

function migrateRigSettings(s) {
  // A catTarget becomes a rig only when the file has no rig list at all, and
  // the log says why (lib/rig-migration.js, #314): an emptied list is left
  // alone, and a lost list in the profile layout is said loudly.
  const rigPlan = RigMigration.planRigMigration(s, { describe: describeTargetForMigration });
  if (!s.rigs) {
    s.rigs = [];
  }
  if (RigMigration.applyRigMigration(s, rigPlan)) {
    if (rigPlan.action === 'lost') console.warn(rigPlan.log); else console.log(rigPlan.log);
    setTimeout(() => { try { sendCatLog(rigPlan.log); } catch { /* no log yet */ } }, 0);
    saveSettings(s);
  }
  // Renamed model rows: a saved 'FTDX101D/MP' is now the FTDX101D (100 W);
  // an MP owner picks FTDX101MP once (lib/rig-models.js RENAMED_MODELS, #744).
  const renamedModels = migrateRigModelNames(s);
  if (renamedModels.length) {
    for (const line of renamedModels) console.log(line);
    setTimeout(() => { try { renamedModels.forEach((line) => sendCatLog(line)); } catch { /* no log yet */ } }, 0);
    saveSettings(s);
  }
  // Drop exact copies of a rig (could happen from repeated migration). Only a
  // rig equal in everything but its id goes: two rigs on one connection with
  // different names or models are both kept (#1236), and each removal is logged.
  if (s.rigs.length > 1) {
    const before = s.rigs.length;
    const { rigs: keptRigs, removed } = RigMigration.dedupeRigs(s.rigs);
    s.rigs = keptRigs;
    if (removed.length) {
      const lines = removed.map((r) => RigMigration.dedupeLogLine(r, r && r.name));
      setTimeout(() => { try { lines.forEach((line) => sendCatLog(line)); } catch { /* no log yet */ } }, 0);
    }
    if (s.rigs.length < before) {
      if (!s.rigs.find(r => r.id === s.activeRigId)) {
        s.activeRigId = s.rigs[0]?.id || null;
      }
      saveSettings(s);
    }
  }
  // Flex Direct: the radio's IP used to be entered in two places — the rig's
  // flexApiHost and the global smartSdrHost (the panadapter "Radio IP" field).
  // The settings UI now has a single per-rig "Radio IP" — backfill any Flex
  // rig that's missing flexApiHost from the old global smartSdrHost so an
  // existing config keeps working after the field is removed.
  if (s.smartSdrHost && Array.isArray(s.rigs) && s.rigs.length) {
    let changed = false;
    for (const r of s.rigs) {
      const isFlex = RigFamily.familyFromCatTarget(r.catTarget) === 'flex';
      if (isFlex && !r.flexApiHost) { r.flexApiHost = s.smartSdrHost; changed = true; }
    }
    if (changed) saveSettings(s);
  }
  // Self-heal Flex rigs whose SmartSDR-Win CAT shim port got corrupted by an
  // earlier duplicate-id bug: the Rig form built catTarget with port 0-3 (the
  // 0-3 slice index) instead of 5002-5005, which also made the rig render as a
  // generic IP-CAT radio and killed the SmartSDR handoff. A Flex rig is the one
  // with flexApiHost set; if its localhost CAT target isn't a valid shim port,
  // rebuild it from flexSlice (A=5002 … D=5005). Custom/remote CAT is left alone.
  if (Array.isArray(s.rigs) && s.rigs.length) {
    let healed = false;
    for (const r of s.rigs) {
      if (!r || !r.flexApiHost) continue; // only Flex rigs
      const t = r.catTarget;
      const localhostCat = !t || (t.type === 'tcp' && (t.host === '127.0.0.1' || !t.host));
      const validShim = t && t.type === 'tcp' && [5002, 5003, 5004, 5005].includes(t.port);
      if (localhostCat && !validShim) {
        const slice = (typeof r.flexSlice === 'number' && r.flexSlice >= 0 && r.flexSlice <= 3) ? r.flexSlice : 0;
        r.catTarget = { type: 'tcp', host: '127.0.0.1', port: 5002 + slice };
        healed = true;
        console.log(`[flex-migrate] repaired rig "${r.name || r.id}" CAT target → 127.0.0.1:${5002 + slice}`);
      }
    }
    if (healed) saveSettings(s);
  }
  // Per-rig audio source (rig-scoped UI, 2026-07-03). Rigs created before
  // this have no audioSource — inherit the global when it's valid for the
  // rig's family, so nobody's working audio path changes (a DAX-program Flex
  // stays 'dax', a SmartSDR-less 8600 stays 'smartsdr'). Otherwise: 'dax'
  // when the global was unset (that IS the old runtime default — a Flex rig
  // must NOT be silently upgraded to Flex Direct here), else the family
  // default. Then re-mirror the global from the ACTIVE rig — before this,
  // switching rigs kept the previous rig's audio path (global stuck on
  // 'smartsdr' with an Icom active → silent JTCAT/SSTV).
  if (Array.isArray(s.rigs) && s.rigs.length) {
    let audioChanged = false;
    for (const r of s.rigs) {
      if (!r || r.audioSource) continue;
      const fam = RigFamily.rigFamily(r);
      if (RigFamily.audioSourceValidFor(fam, s.audioSource)) r.audioSource = s.audioSource;
      else r.audioSource = s.audioSource == null ? 'dax' : RigFamily.defaultAudioSourceFor(fam);
      audioChanged = true;
    }
    const activeForAudio = s.rigs.find(r => r && r.id === s.activeRigId);
    if (activeForAudio && activeForAudio.audioSource && s.audioSource !== activeForAudio.audioSource) {
      console.log(`[rig-migrate] audioSource ${s.audioSource || '(unset)'} → ${activeForAudio.audioSource} (mirrored from active rig "${activeForAudio.name || activeForAudio.id}")`);
      s.audioSource = activeForAudio.audioSource;
      audioChanged = true;
    }
    if (audioChanged) saveSettings(s);
  }
}

return {
  migrateRigSettings,
};
};
