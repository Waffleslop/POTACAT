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
  for (const f of files) {
    const body = readFileOnly(path.join(dir, f));
    const at = text.search(new RegExp(`^(?![ \\t]*//).*require\\('\\./main/${f.slice(0, -3).replace(/[^\w-]/g, '\\$&')}(\\.js)?'\\)`, 'm'));
    let eol = at < 0 ? -1 : text.indexOf('\n', at);
    // `require('./main/x')({` over several lines: after the line that closes it.
    if (eol > 0 && /\(\{\s*$/.test(text.slice(at, eol))) { const end = text.indexOf('\n})', eol); if (end > 0) eol = text.indexOf('\n', end + 1); }
    if (eol < 0) text += (text.endsWith('\n') ? '' : '\n') + body;
    else text = text.slice(0, eol + 1) + body + (body.endsWith('\n') ? '' : '\n') + text.slice(eol + 1);
  }
  return text;
}

function readSrc(p) {
  return path.resolve(String(p)) === path.join(ROOT, 'main.js') ? readMainProcess() : readFileOnly(p);
}

module.exports = { readSrc, readFileOnly, readMainProcess };
