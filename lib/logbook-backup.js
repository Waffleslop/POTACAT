'use strict';

// No timers, settings or cloud writes. Each version is an independently
// readable gzip plus a manifest, published together by directory rename.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createGzip, createGunzip } = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { StringDecoder } = require('node:string_decoder');
const { parseRecord } = require('./adif');
const { normalizeAdifFields } = require('./adif-normalize');
const { bodyOf, fields } = require('./logbook-adif');
const { planRetention } = require('./logbook-retention');

const DATA = 'logbook.adi.gz';
const META = 'version.json';
const ID = /^(automatic|manual|recovery|safety)-(\d+)-[a-f0-9-]{36}$/;
const READY = /^recovery-(\d+)-([a-z0-9-]+)-([a-f0-9-]{36})\.adi$/;
const busy = new Set();

async function exclusive(dir, action) {
  if (busy.has(dir)) throw new Error('Logbook backup already in progress');
  busy.add(dir);
  try { return await action(); } finally { busy.delete(dir); }
}

async function regular(file, directory = false) {
  const stat = await fsp.lstat(file, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile())) throw new Error('Unsafe backup path');
  return stat;
}

async function checkSource(input, before) {
  const after = await fsp.stat(input, { bigint: true });
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => before[k] !== after[k])) {
    throw new Error('Logbook changed during backup');
  }
}

async function digest(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

// Count complete records using the same delimiters and CALL aliases as
// parseAllRawQsos. Never promote an empty or partially appended log.
async function inspect(file, expected, onRecord) {
  const hash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let contacts = 0;
  let bytes = 0;
  await pipeline(fs.createReadStream(file), createGunzip(), async function (stream) {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > expected.bytes) throw new Error('Backup length mismatch');
      hash.update(chunk);
      const records = (pending + decoder.write(chunk)).split(/<eor>/i);
      pending = records.pop();
      for (const rec of records) {
        const body = rec.split(/<eoh>/i).pop();
        if (!normalizeAdifFields(parseRecord(body)).CALL) throw new Error('Missing ADIF call');
        onRecord?.(rec, contacts);
        contacts++;
      }
    }
  });
  if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) {
    throw new Error('Backup checksum mismatch');
  }
  const tail = (pending + decoder.end()).trim();
  // A recovery may start with an empty log. Only a protected safety copy
  // may preserve that state. It can never displace a nonempty automatic.
  const empty = expected.kind === 'safety' && !contacts &&
    (!tail || (/^[\s\S]*<eoh>$/i.test(tail) && !/<(?:call(?:sign)?:|eor>)/i.test(tail)));
  if ((!empty && (!contacts || tail)) || (expected.contacts !== undefined && contacts !== expected.contacts)) {
    throw new Error('Empty or incomplete ADIF backup');
  }
  return contacts;
}

function logbookBackups(root, logPath, { requireRoot = false } = {}) {
  const source = path.resolve(logPath);
  const dir = path.resolve(root, createHash('sha256').update(source).digest('hex'));

  const { readVersion, list, verifyArchive, inspectComparable, verify } = archiveReader(dir, source);

  // Only internal callers may substitute a staged file for the live log.
  function capture(input, { kind = 'automatic', reason = kind, comparable = false, appVersion = require('../package.json').version } = {}, stagedAt) {
    return exclusive(dir, async () => {
      if (!['automatic', 'manual', 'recovery', 'safety'].includes(kind)) throw new Error('Unknown backup kind');
      const before = await fsp.stat(input, { bigint: true });
      if (!before.isFile()) throw new Error('Expected an ADIF file');
      const sha256 = await digest(fs.createReadStream(input));
      if (kind === 'automatic') {
        // After a clock correction compare against the latest capture
        // on this side of the correction. A future version would mask it.
        const now = Date.now();
        const history = (await list()).filter(v => v.kind === kind && v.created <= now);
        const latest = history[0];
        if (latest) {
          const peers = history.filter(v => v.created === latest.created);
          // Once time advances, resolve a tie with a fresh timestamp.
          const tied = peers.some(v => v.sha256 !== latest.sha256);
          const match = peers.find(v => v.sha256 === sha256);
          if (match && (!tied || latest.created === now) &&
              await (comparable ? verify : verifyArchive)(match.id).catch(() => null)) {
            await checkSource(input, before);
            return { created: false, version: match };
          }
        }
      }
      // A missing external drive must not turn into a new local folder.
      if (requireRoot) await regular(root, true);
      await fsp.mkdir(dir, { recursive: !requireRoot, mode: 0o700 }).catch(err => {
        if (err.code !== 'EEXIST') throw err;
      });
      await regular(dir, true);
      const created = stagedAt || Date.now();
      const id = [kind, created, randomUUID()].join('-');
      const tmp = await fsp.mkdtemp(path.join(dir, '.pending-'));
      const file = path.join(tmp, DATA);
      try {
        await pipeline(fs.createReadStream(input), createGzip(),
          fs.createWriteStream(file, { flags: 'wx', mode: 0o600, flush: true }));
        const version = { schema: 1, id, source, kind, reason, appVersion, created, sha256,
          bytes: Number(before.size), compressedBytes: (await fsp.stat(file)).size };
        // A failed first capture must not leave an unusable automatic
        // version that prevents a later attempt from resuming protection.
        version.contacts = await (comparable ? inspectComparable : inspect)(file, version);
        await fsp.writeFile(path.join(tmp, META), JSON.stringify(version), { mode: 0o600, flush: true });
        await checkSource(input, before);
        await fsp.rename(tmp, path.join(dir, id));
        return { created: true, version };
      } catch (err) {
        await fsp.rm(tmp, { recursive: true, force: true });
        throw err;
      }
    });
  }

  function create(options) { return capture(source, options); }

  // The logger's read/modify/write transactions cannot yield between the
  // read and the rewrite. Freeze the bytes here, then gzip off that path.
  // A crash leaves a complete .adi for the next launch to finish.
  function stageRecovery(reason) {
    if (!/^[a-z0-9-]+$/.test(reason)) throw new Error('Invalid recovery reason');
    const before = fs.statSync(source, { bigint: true, throwIfNoEntry: false });
    if (!before || !before.size) return;
    if (!before.isFile()) throw new Error('Expected an ADIF file');
    if (requireRoot && !fs.lstatSync(root).isDirectory()) throw new Error('Backup folder unavailable');
    try { fs.mkdirSync(dir, { recursive: !requireRoot, mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Unsafe backup path');
    const name = `recovery-${Date.now()}-${reason}-${randomUUID()}.adi`;
    const tmp = path.join(dir, '.' + name + '.tmp');
    fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    try {
      fs.chmodSync(tmp, 0o600);
      const after = fs.statSync(source, { bigint: true });
      if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => before[k] !== after[k])) {
        throw new Error('Logbook changed during recovery copy');
      }
      fs.renameSync(tmp, path.join(dir, name));
    } catch (err) {
      fs.unlinkSync(tmp);
      throw err;
    }
    return name;
  }

  async function pending() {
    try { await regular(dir, true); } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    return (await fsp.readdir(dir)).filter(name => READY.test(name));
  }

  async function finishRecovery(name) {
    const match = READY.exec(name);
    if (!match) throw new Error('Invalid recovery filename');
    const input = path.join(dir, name);
    await regular(dir, true);
    await regular(input);
    const result = await capture(input, { kind: 'recovery', reason: match[2] }, Number(match[1]));
    await fsp.unlink(input);
    return result;
  }

  return { dir, create, list, verify, verifyArchive, stageRecovery, pending, finishRecovery,
    ...archiveMaintenance({ dir, source, readVersion, list, verify, verifyArchive }) };
}

module.exports = { logbookBackups };

function archiveReader(dir, source) {
  async function readVersion(id) {
    const match = ID.exec(id);
    if (!match) throw new Error('Invalid backup ID');
    const folder = path.join(dir, id);
    await regular(dir, true);
    await regular(folder, true);
    await regular(path.join(folder, META));
    const stat = await regular(path.join(folder, DATA));
    const v = JSON.parse(await fsp.readFile(path.join(folder, META), 'utf8'));
    if (v.schema !== 1 || v.id !== id || v.source !== source || v.kind !== match[1]
        || v.created !== Number(match[2]) || !/^[a-f0-9]{64}$/.test(v.sha256)
        || ![v.bytes, v.contacts].every(n => Number.isSafeInteger(n) && n >= (v.kind === 'safety' ? 0 : 1))
        || ![v.created, v.compressedBytes].every(n => Number.isSafeInteger(n) && n > 0)
        || v.compressedBytes !== Number(stat.size)) throw new Error('Invalid backup metadata');
    return v;
  }

  async function list(damaged = []) {
    try { await regular(dir, true); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const versions = [];
    for (const id of await fsp.readdir(dir)) {
      if (!ID.test(id)) continue;
      try { versions.push(await readVersion(id)); } catch (e) {
        // A damaged version must not prevent making a replacement or
        // become eligible for deletion.
        if (e.code && e.code !== 'ENOENT') throw e;
        damaged.push(id);
      }
    }
    return versions.sort((a, b) => b.created - a.created);
  }

  // Preserve unusual ADIF for repair and avoid capturing identical bytes
  // repeatedly. Archive integrity alone must never authorize rotation.
  async function verifyArchive(id) {
    const v = await readVersion(id);
    await inspect(path.join(dir, id, DATA), v);
    return v;
  }

  async function inspectComparable(file, version, onRecord) {
    let invalid;
    const contacts = await inspect(file, version, (raw, i) => {
      if (invalid) return;
      let body, record;
      try {
        body = bodyOf(raw, i);
        record = fields(body);
      } catch (err) {
        // Finish the integrity check first. Throwing inside the pipeline
        // can mask the record error with a generic stream abort.
        invalid = new Error('Cannot compare ADIF record ' + (i + 1) + '. ' + err.message +
          (version.contacts === undefined ? ' Check the active ADIF file before trying again.' :
            ' Use Export ADIF to inspect a separate copy.'));
        return;
      }
      onRecord?.(body, i, record);
    });
    if (invalid) throw invalid;
    return contacts;
  }

  async function verify(id, onRecord) {
    const v = await readVersion(id);
    await inspectComparable(path.join(dir, id, DATA), v, onRecord);
    return v;
  }

  return { readVersion, list, verifyArchive, inspectComparable, verify };
}

function archiveMaintenance({ dir, source, readVersion, list, verify, verifyArchive }) {
  async function preview(policy) {
    return planRetention(await list(), policy);
  }

  async function exportAdif(id, destination) {
    if (path.resolve(destination) === source) throw new Error('Choose a different file from the active logbook.');
    const v = await verifyArchive(id);
    // Exclusive creation also protects aliases, hard links and other logs.
    const handle = await fsp.open(destination, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      await pipeline(fs.createReadStream(path.join(dir, id, DATA)), createGunzip(),
        async function* (stream) {
          for await (const chunk of stream) { hash.update(chunk); yield chunk; }
        }, handle.createWriteStream());
      if (hash.digest('hex') !== v.sha256) throw new Error('Export checksum mismatch');
    } catch (err) {
      await handle.close();
      await fsp.unlink(destination);
      throw err;
    }
  }

  async function preflight(id) {
    const v = await readVersion(id);
    const names = await fsp.readdir(path.join(dir, id));
    if (names.some(name => name !== DATA && name !== META)) throw new Error('Unexpected backup contents');
    return v;
  }

  async function discard(id) {
    const folder = path.join(dir, id);
    await regular(folder, true);
    await fsp.unlink(path.join(folder, DATA));
    await fsp.unlink(path.join(folder, META));
    await fsp.rmdir(folder);
  }

  function deleteManual(id) {
    return exclusive(dir, async () => {
      const v = await preflight(id);
      if (v.kind !== 'manual') throw new Error('Only manual copies can be deleted individually.');
      await discard(id);
    });
  }

  function deleteSafety(id) {
    return exclusive(dir, async () => {
      const v = await preflight(id);
      if (v.kind !== 'safety') throw new Error('Expected a protected recovery copy.');
      await discard(id);
    });
  }

  async function checkCurrent(current, verified) {
    const copy = verified || await verify(current.id);
    const before = await fsp.stat(source, { bigint: true });
    if (copy.id !== current.id || copy.sha256 !== current.sha256 ||
        await digest(fs.createReadStream(source)) !== current.sha256) {
      throw new Error('Logbook changed. Review cleanup again.');
    }
    await checkSource(source, before);
  }

  function rotate(policy, expected, beforeDelete, current) {
    return exclusive(dir, async () => {
      const plan = await preview(policy);
      if (expected && (expected.size !== plan.remove.length || plan.remove.some(v => !expected.has(v.id)))) {
        throw new Error('Backup history changed. Review cleanup again.');
      }
      if (!plan.remove.length) return [];
      if (!plan.survivors.length) throw new Error('No automatic backup to retain');
      // Never let a future timestamp or arbitrary directory order decide
      // which of two different latest snapshots protects a deletion.
      const newest = plan.survivors[0];
      if (newest.created > Date.now() || plan.remove.some(v =>
          v.kind === 'automatic' && v.created === newest.created && v.sha256 !== newest.sha256)) {
        throw new Error('Cleanup deferred. Check the system clock. Backup timestamps are in the future or tied.');
      }
      if (current && newest.id !== current.id) {
        throw new Error('Backup history changed. Review cleanup again.');
      }
      let verified;
      for (const survivor of plan.survivors) {
        try {
          const copy = await verify(survivor.id);
          if (current?.id === copy.id) verified = copy;
        } catch (err) {
          const failure = new Error('Cleanup stopped. No copies removed. Check the automatic backup from ' +
            new Date(survivor.created).toLocaleString() + '. ' + err.message, { cause: err });
          if (current && survivor.id !== current.id) failure.code = 'OLDER_SURVIVOR_INVALID';
          throw failure;
        }
      }
      // Preflight the whole batch before removing the first file.
      for (const v of plan.remove) await preflight(v.id);
      if (current) await checkCurrent(current, verified);
      beforeDelete?.();
      for (const v of plan.remove) await discard(v.id);
      return plan.remove;
    });
  }

  return { preview, rotate, checkCurrent, exportAdif, deleteManual, deleteSafety };
}
