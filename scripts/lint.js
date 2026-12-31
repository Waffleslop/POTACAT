#!/usr/bin/env node
'use strict';
// ESLint over the app's code with the rules in eslint.config.js. `npm run lint`.
//   node scripts/lint.js           new faults only; the listed ones pass
//   node scripts/lint.js --lower   after fixing listed faults: bring the lists down
// The lists (see docs/static-checks.md):
//   scripts/lint-baseline.json
//     longFunctions  each function over the limit, by name, with its length. A
//                    listed one may only get shorter; there may be no new one.
//     switchedOff    per file, how many comments switch a check off
//                    (eslint-disable, @ts-nocheck, @ts-ignore, @ts-expect-error).
//                    The count may not rise.
//   scripts/eslint-suppressions.json   the other rules: ESLint's own count per file
// --lower never raises a number. A listed function that was renamed or moved keeps
// its line, and each carried line is printed. Something that is on a
// list and no longer in the code fails, with the command to run.
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WHAT = ['main.js', 'preload*.js', 'main', 'lib', 'renderer'];
const LINTED = /^(main\.js|preload[^/]*\.js|(main|lib|renderer)\/.*\.js)$/;
const NOT_LINTED = /(^|\/)node_modules\/|^lib\/(.*\/)?wasm\/|^lib\/[^/]*_native\/|-test\.js$|\.test\.js$/;
const SUPPRESSIONS = 'scripts/eslint-suppressions.json';
const BASELINE = path.join(__dirname, 'lint-baseline.json');
const SWITCH = /eslint-disable|@ts-nocheck|@ts-ignore|@ts-expect-error/g;
const LOWER = 'node scripts/lint.js --lower';

function eslint(extra = [], opts = {}) {
  let bin;
  try { bin = path.join(path.dirname(require.resolve('eslint/package.json', { paths: [ROOT] })), 'bin', 'eslint.js'); }
  catch { return { status: 2, stdout: '', stderr: 'ESLint is not installed here: run npm ci\n' }; }
  const list = extra.includes('--no-inline-config') ? [] : ['--suppressions-location', SUPPRESSIONS]; // the listing run needs no list
  return spawnSync(process.execPath, [bin, ...list, ...extra, ...WHAT], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e9, ...opts });
}

/** The files that are linted (committed, staged or new). */
function lintedFiles(root = ROOT) {
  const list = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '*.js'], { cwd: root, encoding: 'utf8', maxBuffer: 1e8 });
  return [...new Set(list.split('\n').filter(Boolean))].filter((f) => LINTED.test(f) && !NOT_LINTED.test(f) && fs.existsSync(path.join(root, f))).sort();
}

/** { file: count } of the comments that switch a check off; files with none are left out. */
function switchedOff(root = ROOT, files = lintedFiles(root)) {
  const out = {};
  for (const f of files) {
    const n = (fs.readFileSync(path.join(root, f), 'utf8').match(SWITCH) || []).length;
    if (n) out[f] = n;
  }
  return out;
}

/** @returns {string[]} what is wrong with the switched-off counts */
function checkSwitches(listed, now) {
  const bad = [];
  for (const f of new Set([...Object.keys(listed), ...Object.keys(now)])) {
    const was = listed[f] || 0, is = now[f] || 0;
    if (is > was) bad.push(`${f} has ${is} comment(s) that switch a check off (eslint-disable, @ts-nocheck, @ts-ignore, @ts-expect-error), ${was} listed. Fix what the check reports rather than switching it off`);
    else if (is < was) bad.push(`${f} has ${is} comment(s) that switch a check off, ${was} listed: run ${LOWER}`);
  }
  return bad;
}

/** Every function over the limit today, from ESLint itself: { file: { name: lines } }. */
function longFunctionsNow() {
  const r = eslint(['-f', 'json', '--no-inline-config'], { env: { ...process.env, POTACAT_LINT_LIST: '1' } });
  if (r.status === 2 || !r.stdout) throw new Error('ESLint could not run: ' + r.stderr);
  const out = {};
  for (const f of JSON.parse(r.stdout)) for (const m of f.messages) {
    if (m.ruleId !== 'potacat/max-function-lines') continue;
    const [tag, name, lines] = m.message.split('\t');
    if (tag === 'LIST') (out[path.relative(ROOT, f.filePath).replace(/\\/g, '/')] ||= {})[name] = Number(lines);
  }
  return out;
}

/** A list brought down to today: shorter where the code is shorter, gone where it is gone; never up.
 *  A listed function that was renamed or moved (to main/, lib/, anywhere linted) keeps its line when
 *  exactly one function without a line could be it and is no longer (scripts/function-label.js carryOver). */
function lower(listed, now, notes = { carried: [], unclear: [] }) {
  const out = { longFunctions: {}, switchedOff: {} };
  const c = require('./function-label').carryOver(listed.longFunctions || {}, now.longFunctions || {});
  notes.carried.push(...c.carried); notes.unclear.push(...c.unclear);
  for (const [f, fns] of Object.entries(c.listed)) for (const [name, lines] of Object.entries(fns)) {
    const is = (now.longFunctions[f] || {})[name];
    if (is != null) (out.longFunctions[f] ||= {})[name] = Math.min(lines, is);
  }
  for (const [f, n] of Object.entries(listed.switchedOff || {})) { const is = Math.min(n, now.switchedOff[f] || 0); if (is > 0) out.switchedOff[f] = is; }
  return out;
}

/** Listed files that are not linted any more (deleted or moved): the rule never sees them. */
function goneFiles(listed, files) {
  const have = new Set(files);
  return Object.keys(listed.longFunctions || {}).filter((f) => !have.has(f)).map((f) => `${f} is listed in scripts/lint-baseline.json and is not a linted file any more: run ${LOWER}`);
}

const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const write = (b) => fs.writeFileSync(BASELINE, JSON.stringify({ longFunctions: sorted(b.longFunctions), switchedOff: sorted(b.switchedOff) }, null, 2) + '\n');

/** The whole check. @returns {{ status: number, output: string }} */
function run() {
  if (!fs.existsSync(BASELINE)) return { status: 2, output: 'scripts/lint-baseline.json is missing\n' };
  const listed = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  const files = lintedFiles();
  const bad = [...goneFiles(listed, files), ...checkSwitches(listed.switchedOff || {}, switchedOff(ROOT, files))];
  const r = eslint();
  let out = bad.map((b) => '- ' + b + '\n').join('') + (r.stdout || '') + (r.stderr || '');
  if (/suppressions left that do not occur anymore/i.test(out)) out += `\nThat list is scripts/eslint-suppressions.json: run ${LOWER}\n`;
  return { status: bad.length ? 1 : (r.status == null ? 1 : r.status), output: out };
}

module.exports = { run, eslint, lintedFiles, switchedOff, checkSwitches, lower, goneFiles, WHAT, LINTED, NOT_LINTED, SWITCH };

if (require.main === module) {
  const args = process.argv.slice(2);
  // --baseline writes today's lists once, when there are none: for the pull request
  // that adds the check. After that a line is added by hand, where a reviewer sees it.
  if (args.includes('--baseline')) {
    if (fs.existsSync(BASELINE)) { console.log('scripts/lint-baseline.json is there already. --baseline only makes the first one.'); process.exit(2); }
    write({ longFunctions: {}, switchedOff: {} }); // the config reads the file
    write({ longFunctions: longFunctionsNow(), switchedOff: switchedOff() });
    eslint(['--suppress-all'], { stdio: 'inherit' });
  } else if (args.includes('--lower')) {
    const notes = { carried: [], unclear: [] };
    write(lower(JSON.parse(fs.readFileSync(BASELINE, 'utf8')), { longFunctions: longFunctionsNow(), switchedOff: switchedOff() }, notes));
    for (const n of notes.carried) console.log('carried over: ' + n);
    for (const n of notes.unclear) console.log('not carried over: ' + n);
    eslint(['--prune-suppressions'], { stdio: 'inherit' });
  }
  const r = run();
  process.stdout.write(r.output);
  process.exit(r.status);
}
