'use strict';
/**
 * Read a repo file as text with LF line endings, for every test that reads
 * source (main.js, renderer/*, lib/*) or a text fixture.
 *
 * Casey's checkout uses core.autocrlf=true, so files are CRLF on disk there,
 * and source-text tests that split on "\n" or match "...;\n  else ..." failed
 * there while passing in an LF worktree: the suite had never run clean on the
 * real checkout (review of the 1.13.11 chain). Normalising here makes every
 * test see the same text on both. The encoding argument is accepted and
 * ignored (always UTF-8).
 *
 * main.js is read as the WHOLE main process: the text of each main/*.js file
 * stands right after the line of main.js that requires it, where its code used
 * to be. A test that looks for code finds it wherever it lives, and a "this
 * must not appear" test cannot pass because the code moved out of sight.
 * scripts/run-tests.js stops a test that reads main.js any other way.
 * The one file alone: readFileOnly.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function readFileOnly(p) {
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

/** main.js with main/*.js put in at their require lines (at the end if there is none). */
function readMainProcess(root = ROOT) {
  let text = readFileOnly(path.join(root, 'main.js'));
  const dir = path.join(root, 'main');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort() : [];
  const sub = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.endsWith('.js')) : [];
  if (sub.length) throw new Error('main/ holds only .js files, no folders: the tests would not see ' + sub.join(', '));
  // The first code line that requires each file, found in one pass: this runs in
  // tests whose timers are ticking, so it must stay quick.
  const lineOf = new Map();
  for (const m of text.matchAll(/require\('\.\/main\/([\w-]+)(?:\.js)?'\)/g)) {
    const at = text.lastIndexOf('\n', m.index) + 1;
    if (!lineOf.has(m[1]) && !/^[ \t]*\/\//.test(text.slice(at, m.index))) lineOf.set(m[1], at);
  }
  const puts = [];
  let end = '';
  for (const f of files) {
    const body = readFileOnly(path.join(dir, f));
    const at = lineOf.has(f.slice(0, -3)) ? lineOf.get(f.slice(0, -3)) : -1;
    let eol = at < 0 ? -1 : text.indexOf('\n', at);
    // `require('./main/x')({` over several lines: after the line that closes it.
    if (eol > 0 && /\(\{\s*$/.test(text.slice(at, eol))) { const close = text.indexOf('\n})', eol); if (close > 0) eol = text.indexOf('\n', close + 1); }
    if (eol < 0) end += body.endsWith('\n') ? body : body + '\n';
    else puts.push({ at: eol + 1, body: body.endsWith('\n') ? body : body + '\n' });
  }
  puts.sort((x, y) => x.at - y.at);
  let from = 0;
  const parts = [];
  for (const { at, body } of puts) { parts.push(text.slice(from, at), body); from = at; }
  text = parts.join('') + text.slice(from);
  if (end) text += (text.endsWith('\n') ? '' : '\n') + end;
  return text;
}

let mainProcess = null; // read once in a test's process
function readSrc(p) {
  if (path.resolve(String(p)) !== path.join(ROOT, 'main.js')) return readFileOnly(p);
  return mainProcess || (mainProcess = readMainProcess());
}

module.exports = { readSrc, readFileOnly, readMainProcess };
