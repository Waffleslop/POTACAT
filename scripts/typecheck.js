#!/usr/bin/env node
'use strict';
// Type checking of plain JavaScript from its JSDoc comments, no TypeScript files.
// `npm run typecheck`. It runs `tsc --noEmit -p jsconfig.json` and keeps the
// errors of the files being checked:
//   - every file in main/, its folders included
//   - a file in lib/ that opts in with `// @ts-check` near its top
// tsc also reads the files those load; their errors are not reported until they
// opt in. Errors that were in main/ when this was added are counted per file and
// error code in scripts/typecheck-baseline.json: they pass, a new one fails.
//   node scripts/typecheck.js            new errors only
//   node scripts/typecheck.js --lower    after fixing listed errors: bring the counts down
// --lower never raises a count and never adds one. A count that is under its
// listed number fails until --lower is run, so a fixed error cannot come back unseen.
//   node scripts/typecheck.js --all      every error tsc reports, listed or not
// See docs/static-checks.md.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BASELINE = path.join(__dirname, 'typecheck-baseline.json');
const OPT_IN = /^\s*\/\/\s*@ts-check\b/m;

/** Is this file one whose errors count? */
function checked(file, root = ROOT) {
  if (/^main\/.*\.js$/.test(file)) return true;
  if (!/^lib\/.*\.js$/.test(file)) return false;
  try { return OPT_IN.test(fs.readFileSync(path.join(root, file), 'utf8').split('\n').slice(0, 20).join('\n')); } catch { return false; }
}

/** tsc's plain output as [{ file, line, code, text }]; lines that continue an error are dropped. */
function parse(out) {
  const errors = [];
  for (const l of String(out).split(/\r?\n/)) {
    const m = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(l);
    if (m) errors.push({ file: m[1].replace(/\\/g, '/'), line: Number(m[2]), code: m[3], text: m[4] });
    else if (/^error TS\d+:/.test(l)) errors.push({ file: '', line: 0, code: /TS\d+/.exec(l)[0], text: l });
  }
  return errors;
}

/** { file: { code: count } } for the files being checked. */
function count(errors, isChecked = checked) {
  const out = {}, seen = new Map();
  for (const e of errors) {
    if (!seen.has(e.file)) seen.set(e.file, isChecked(e.file));
    if (!seen.get(e.file)) continue;
    (out[e.file] ||= {})[e.code] = (out[e.file][e.code] || 0) + 1;
  }
  return out;
}

/** @returns {{ bad: string[], fixed: string[] }} counts over the baseline, and under it */
function compare(baseline, now) {
  const bad = [], fixed = [];
  for (const f of new Set([...Object.keys(baseline), ...Object.keys(now)])) {
    for (const c of new Set([...Object.keys(baseline[f] || {}), ...Object.keys(now[f] || {})])) {
      const was = (baseline[f] || {})[c] || 0, is = (now[f] || {})[c] || 0;
      if (is > was) bad.push(`${f}: ${is} ${c} error(s), ${was} listed`);
      else if (is < was) fixed.push(`${f}: ${is} ${c} error(s), ${was} listed`);
    }
  }
  return { bad, fixed };
}

/** The baseline with every count brought down to today; never up, and no new entry. */
function lower(baseline, now) {
  const out = {};
  for (const f of Object.keys(baseline)) for (const c of Object.keys(baseline[f])) {
    const n = Math.min(baseline[f][c], (now[f] || {})[c] || 0);
    if (n > 0) (out[f] ||= {})[c] = n;
  }
  return out;
}

/** Run tsc. @returns {{ errors, status, missing?: string }} */
function run(root = ROOT) {
  let bin;
  try { bin = path.join(path.dirname(require.resolve('typescript/package.json', { paths: [root] })), 'bin', 'tsc'); }
  catch { return { errors: [], status: 2, missing: 'TypeScript is not installed here: run npm ci' }; }
  const r = spawnSync(process.execPath, [bin, '--noEmit', '-p', 'jsconfig.json', '--pretty', 'false'], { cwd: root, encoding: 'utf8', maxBuffer: 1e9 });
  return { errors: parse(r.stdout + '\n' + r.stderr), status: r.status, raw: r.stdout + r.stderr };
}

module.exports = { checked, parse, count, compare, lower, run, OPT_IN };

if (require.main === module) {
  const r = run();
  if (r.missing) { console.log(r.missing); process.exit(2); }
  // An error with no file, or in the config itself: nothing was checked.
  const broken = r.errors.filter((e) => !e.file || e.file === 'jsconfig.json');
  if (broken.length || (r.status !== 0 && !r.errors.length)) { console.log('tsc could not run:\n' + (broken.map((e) => e.text).join('\n') || r.raw)); process.exit(2); }
  if (process.argv.includes('--all')) { for (const e of r.errors) console.log(`${e.file}(${e.line}): ${e.code}: ${e.text}`); console.log(`${r.errors.length} errors in all files`); process.exit(0); }
  const now = count(r.errors);
  // --baseline writes today's counts once, when there is no file: for the pull request that adds this check.
  if (process.argv.includes('--baseline')) {
    if (fs.existsSync(BASELINE)) { console.log('scripts/typecheck-baseline.json is there already. --baseline only makes the first one.'); process.exit(2); }
    fs.writeFileSync(BASELINE, JSON.stringify(now, null, 2) + '\n');
  }
  let baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  if (process.argv.includes('--lower')) {
    baseline = lower(baseline, now);
    fs.writeFileSync(BASELINE, JSON.stringify(baseline, null, 2) + '\n');
  }
  const { bad, fixed } = compare(baseline, now);
  const total = (o) => Object.values(o).reduce((a, f) => a + Object.values(f).reduce((x, y) => x + y, 0), 0);
  console.log(`type check: ${total(now)} error(s) in the checked files, ${total(baseline)} listed in scripts/typecheck-baseline.json`);
  for (const b of bad) {
    console.log('- ' + b);
    const [file, , code] = b.split(/[: ]+/);
    for (const e of r.errors) if (e.file === file && e.code === code) console.log(`    ${e.file}(${e.line}): ${e.text}`);
  }
  if (bad.length) console.log('A listed error and a new one look the same here, so all of that kind in the file are shown. Fix the new one: say what the value is in a JSDoc comment, or check it before use.');
  for (const f of fixed) console.log(`- fewer than listed: ${f}. Run node scripts/typecheck.js --lower and commit scripts/typecheck-baseline.json`);
  process.exit(bad.length || fixed.length ? 1 : 0);
}
