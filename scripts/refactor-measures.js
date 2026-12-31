#!/usr/bin/env node
'use strict';
// Measures of how tangled the two big files are, other than their line count.
// Each has a number in scripts/refactor-limits.json and
// test/refactor-measures-test.js fails when the code is over it, so each can only
// go down. docs/refactoring-measures.md says what each one means.
//   node scripts/refactor-measures.js          each measure, today and its limit
//   node scripts/refactor-measures.js --lower  after an improvement: bring the numbers down
// --lower never raises a number. Going over on purpose is one line in "raised",
// { measure, file, by, why }, where a reviewer sees it.
// The parser is the acorn inside Node (scripts/js-names.js), which needs
// --expose-internals; run alone, this file starts itself again with it.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LIMITS = path.join(__dirname, 'refactor-limits.json');
const NEW_FILE_HANDED = 8; // a new main/ file may be handed this many things
// A number this far above today's value must come down (--lower). Not zero: two
// pull requests that each lower a number would fail on master once both merged.
const SLACK = { topLevelVars: 10, longestFunction: 50, handed: 2, textTests: 10 };
const FN = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
const TEXT_TEST = /\brequire\(\s*(['"])(?:\.\.?\/)+(?:test\/)?_src(?:\.js)?\1\s*\)/;

function each(node, f) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((x) => each(x, f)); return; }
  if (typeof node.type === 'string') f(node);
  for (const k of Object.keys(node)) if (k !== 'loc' && k !== 'type' && node[k] && typeof node[k] === 'object') each(node[k], f);
}
const parse = (src) => require('./js-names').parse(src);
const patternCount = (p) => (!p ? 0 : p.type === 'ObjectPattern' ? p.properties.length : p.type === 'AssignmentPattern' ? patternCount(p.left) : 1);

/** Names declared with let or var at the top level: state any function in the file can change. */
function topLevelVars(src) {
  let n = 0;
  for (const s of parse(src).body) if (s.type === 'VariableDeclaration' && s.kind !== 'const') n += s.declarations.length;
  return n;
}

/** The longest function, a callback included: { lines, line, name }. */
function longestFunction(src) {
  let best = { lines: 0, line: 0, name: '' };
  each(parse(src), (n) => {
    if (!FN.test(n.type)) return;
    const lines = n.loc.end.line - n.loc.start.line + 1;
    if (lines > best.lines) best = { lines, line: n.loc.start.line, name: (n.id && n.id.name) || '' };
  });
  return best;
}

/** What one main/ file is handed: the names its start function takes, and the
 *  names main.js keeps sending it through share(). */
function handed(src) {
  const ast = parse(src);
  const start = ast.body.map((s) => s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.right).find((f) => f && FN.test(f.type));
  if (!start) return null; // not started the usual way: test/main-process-names-test.js says so
  const atStart = start.params.reduce((a, p) => a + patternCount(p), 0);
  let shared = 0;
  each(ast, (n) => {
    if (n.type !== 'FunctionDeclaration' || !n.id || n.id.name !== 'share') return;
    each(n.body, (x) => { if (x.type === 'ObjectPattern') shared = Math.max(shared, x.properties.length); });
  });
  return { atStart, shared, total: atStart + shared };
}

/** The files one main/ file loads that are themselves in main/, and any
 *  require() whose path is not a plain string (it could be one). */
function mainLoads(src, file, root = ROOT) {
  const dir = path.join(root, 'main'), out = [];
  const from = path.dirname(path.join(root, file));
  each(parse(src), (n) => {
    const isRequire = n.type === 'CallExpression' && (n.callee.name === 'require' || (n.callee.type === 'MemberExpression' && n.callee.object.name === 'require' && n.callee.property.name === 'resolve'));
    if (!isRequire && n.type !== 'ImportExpression' && n.type !== 'ImportDeclaration') return;
    const arg = n.type === 'CallExpression' ? n.arguments[0] : n.source;
    const p = arg && arg.type === 'Literal' && typeof arg.value === 'string' ? arg.value
      : arg && arg.type === 'TemplateLiteral' && !arg.expressions.length ? arg.quasis[0].value.cooked : null;
    if (p == null) { out.push(`${file}:${n.loc.start.line} loads a path that is not a plain string`); return; }
    if (!p.startsWith('.')) return;
    const full = path.resolve(from, p);
    if (full === dir || full.startsWith(dir + path.sep)) out.push(`${file}:${n.loc.start.line} loads ${p}`);
  });
  return out;
}

/** Today's value of every measure. */
function measure(root = ROOT) {
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  const js = (d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.js')).sort().map((f) => d + '/' + f) : []);
  const mainFiles = js('main'), appFiles = js('renderer/app');
  const longest = (files) => files.map((f) => ({ file: f, ...longestFunction(read(f)) })).reduce((a, b) => (b.lines > a.lines ? b : a));
  const now = {
    topLevelVars: {
      'main.js': topLevelVars(read('main.js')),
      // renderer/app/*.js are plain scripts in the window's one scope: a let moved there is as shared as before
      'renderer/app.js': ['renderer/app.js', ...appFiles].reduce((a, f) => a + topLevelVars(read(f)), 0),
    },
    longestFunction: {}, where: {},
    handed: {}, handedParts: {}, mainLoads: [],
  };
  for (const [key, files] of [['main.js', ['main.js', ...mainFiles]], ['renderer/app.js', ['renderer/app.js', ...appFiles]]]) {
    const l = longest(files);
    now.longestFunction[key] = l.lines;
    now.where[key] = `${l.file}:${l.line}${l.name ? ' ' + l.name : ''}`;
  }
  for (const f of mainFiles) {
    const src = read(f), h = handed(src);
    if (h) { now.handed[f] = h.total; now.handedParts[f] = h; }
    now.mainLoads.push(...mainLoads(src, f, root));
  }
  const list = execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'test/*.js', 'lib/*test.js'], { cwd: root, encoding: 'utf8', maxBuffer: 1e8 });
  now.textTests = 0;
  for (const f of new Set(list.split('\n').filter(Boolean))) {
    let text;
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; } // deleted, not yet staged
    if (TEXT_TEST.test(text)) now.textTests++;
  }
  return now;
}

const raisedBy = (limits, measureName, file) => (limits.raised || []).filter((r) => r.measure === measureName && (r.file || '') === (file || '')).reduce((a, r) => a + r.by, 0);

/** Every number checked: { measure, file, now, max, slack }. file is '' for textTests. */
function rows(limits, now) {
  const out = [];
  for (const m of ['topLevelVars', 'longestFunction', 'handed']) {
    for (const f of new Set([...Object.keys(limits[m] || {}), ...Object.keys(now[m] || {})])) {
      const listed = (limits[m] || {})[f];
      const base = listed != null ? listed : m === 'handed' ? NEW_FILE_HANDED : null;
      out.push({ measure: m, file: f, now: (now[m] || {})[f], listed, max: base == null ? null : base + raisedBy(limits, m, f), slack: SLACK[m] });
    }
  }
  out.push({ measure: 'textTests', file: '', now: now.textTests, listed: limits.textTests, max: limits.textTests + raisedBy(limits, 'textTests', ''), slack: SLACK.textTests });
  return out;
}

const HOW = {
  topLevelVars: 'Keep new state inside a module in lib/ or main/, not in a top-level let or var.',
  longestFunction: 'Put the new code in a function of its own, or in lib/.',
  handed: 'Hand the file fewer things: let it own its state, or take one object that owns it.',
  textTests: 'Test what the code does (load it with fakes) rather than reading its text through test/_src.js.',
};
const LOWER = 'node scripts/refactor-measures.js --lower';

/** @returns {string[]} what is wrong, one line each; empty when all is well */
function check(limits, now) {
  const bad = [];
  for (const r of rows(limits, now)) {
    const what = r.measure + (r.file ? ` of ${r.file}` : '');
    if (r.now == null) { bad.push(`${what}: the file is gone. Run ${LOWER}`); continue; }
    if (r.max == null) { bad.push(`${what} is not in scripts/refactor-limits.json`); continue; }
    if (r.now > r.max) {
      const raise = JSON.stringify({ measure: r.measure, ...(r.file ? { file: r.file } : {}), by: r.now - r.max, why: '...' });
      const fresh = r.measure === 'handed' && r.listed == null ? ` (a new main/ file may be handed ${NEW_FILE_HANDED} things)` : '';
      bad.push(`${what} is ${r.now}, ${r.now - r.max} over its limit of ${r.max}${fresh}. ${HOW[r.measure]} If it cannot wait, add ${raise} to "raised" in scripts/refactor-limits.json`);
    } else if (r.listed != null && r.now < r.max - r.slack) bad.push(`${what} is down to ${r.now} (limit ${r.max}): run ${LOWER}`);
  }
  for (const l of now.mainLoads || []) bad.push(`${l}: a file in main/ does not load another file in main/. main.js starts each one and hands it what it needs; shared rules go in lib/`);
  const known = new Set(rows(limits, now).map((r) => r.measure + '|' + r.file));
  for (const r of limits.raised || []) {
    if (!known.has(r.measure + '|' + (r.file || '')) || !Number.isInteger(r.by) || r.by <= 0 || !String(r.why || '').trim()) bad.push(`"raised" entry needs a measure (and its file), by above 0 and a why: ${JSON.stringify(r)}`);
  }
  return bad;
}

/** The limits with every number brought down to today; never up. Files that are gone are dropped. */
function lower(limits, now) {
  const out = { ...limits };
  const over = {}; // how much of a raise is still in use
  const down = (m, f, listed, value) => { over[m + '|' + f] = Math.max(0, value - listed); return Math.min(listed, value); };
  for (const m of ['topLevelVars', 'longestFunction', 'handed']) {
    out[m] = {};
    for (const [f, listed] of Object.entries(limits[m] || {})) if ((now[m] || {})[f] != null) out[m][f] = down(m, f, listed, now[m][f]);
  }
  out.textTests = down('textTests', '', limits.textTests, now.textTests);
  out.raised = [];
  for (const r of limits.raised || []) {
    const k = r.measure + '|' + (r.file || '');
    if (over[k] == null) continue; // its file is gone
    const by = Math.min(r.by, over[k]);
    over[k] -= by;
    if (by > 0) out.raised.push({ ...r, by });
  }
  return out;
}

module.exports = { measure, check, lower, rows, topLevelVars, longestFunction, handed, mainLoads, NEW_FILE_HANDED, SLACK, TEXT_TEST };

if (require.main === module) {
  if (!process.execArgv.includes('--expose-internals')) {
    process.exit(require('child_process').spawnSync(process.execPath, ['--expose-internals', __filename, ...process.argv.slice(2)], { stdio: 'inherit' }).status);
  }
  let limits = JSON.parse(fs.readFileSync(LIMITS, 'utf8'));
  const now = measure();
  // --baseline sets every number to today's, up or down. It is for the pull
  // request that adds a measure; after that a number goes up only through "raised".
  if (process.argv.includes('--baseline')) limits = { topLevelVars: now.topLevelVars, longestFunction: now.longestFunction, handed: now.handed, textTests: now.textTests, raised: [] };
  if (process.argv.includes('--lower') || process.argv.includes('--baseline')) {
    limits = lower(limits, now);
    fs.writeFileSync(LIMITS, JSON.stringify(limits, null, 2) + '\n');
  }
  for (const r of rows(limits, now)) {
    const note = r.measure === 'longestFunction' ? now.where[r.file] : r.measure === 'handed' && now.handedParts[r.file] ? `${now.handedParts[r.file].atStart} at start + ${now.handedParts[r.file].shared} shared` : '';
    console.log(String(r.now).padStart(6), '/', String(r.max).padStart(6), (r.measure + ' ' + r.file).trim(), note ? ` (${note})` : '');
  }
  const bad = check(limits, now);
  for (const b of bad) console.log('- ' + b);
  process.exit(bad.length ? 1 : 0);
}
