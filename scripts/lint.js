#!/usr/bin/env node
'use strict';
// ESLint over the app's code with the rules in eslint.config.js. `npm run lint`.
//   node scripts/lint.js                        new faults only; the listed ones pass
//   node scripts/lint.js --prune-suppressions   after fixing listed faults: take them off the list
//   node scripts/lint.js --suppress-all         accept today's faults (a reviewer sees the list grow)
// The list is scripts/eslint-suppressions.json: for each file, how many faults
// of each rule were there when the rule was added. See docs/static-checks.md.
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WHAT = ['main.js', 'preload*.js', 'main', 'lib', 'renderer'];
const LIST = 'scripts/eslint-suppressions.json';

function run(extra = [], opts = {}) {
  let bin;
  try { bin = path.join(path.dirname(require.resolve('eslint/package.json', { paths: [ROOT] })), 'bin', 'eslint.js'); }
  catch { return { status: 2, stdout: '', stderr: 'ESLint is not installed here: run npm ci\n' }; }
  // A fixed list that lags behind a fix is not an error (two pull requests may each
  // shorten it); --prune-suppressions brings it down.
  const keep = extra.includes('--prune-suppressions') || extra.includes('--suppress-all') ? [] : ['--pass-on-unpruned-suppressions'];
  return spawnSync(process.execPath, [bin, '--suppressions-location', LIST, ...keep, ...extra, ...WHAT], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e9, ...opts });
}

module.exports = { run, WHAT, LIST };

if (require.main === module) {
  const r = run(process.argv.slice(2), { stdio: 'inherit' });
  if (r.stderr) process.stderr.write(r.stderr);
  process.exit(r.status == null ? 1 : r.status);
}
