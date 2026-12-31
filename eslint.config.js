'use strict';
// ESLint, a first small set of rules (docs/static-checks.md):
//   no-undef                     a name that is used and never declared
//   no-implicit-globals          a global made by accident
//   potacat/max-function-lines   no new function over 150 lines, and no listed one grows
// Faults already in the code are on two lists. They are not errors; a new one is.
//   scripts/lint-baseline.json        each function over the limit, by name, with its length
//   scripts/eslint-suppressions.json  the other rules: a count per file
// `npm run lint` (scripts/lint.js) runs it.
const fs = require('fs');
const path = require('path');
const globals = require('globals');
const { label, unique, isStartFunction } = require('./scripts/function-label');

const MAX_FUNCTION_LINES = 150;
const BASELINE = path.join(__dirname, 'scripts', 'lint-baseline.json');
const LOWER = 'node scripts/lint.js --lower';

/** A module wrapper: `(function (root, factory) { ... })(this, function () { the whole file });` as a
 *  statement at the top of a file. lib/ modules that also load in a page are written so. Like a main/
 *  start function, the wrapper and the function handed to it are the file; what is inside is counted. */
function isModuleWrapper(node) {
  const call = node.parent;
  if (!call || call.type !== 'CallExpression' || !/Function/.test(call.callee.type)) return false;
  if (call.callee !== node && !call.arguments.includes(node)) return false;
  let up = call.parent;
  if (up && up.type === 'UnaryExpression') up = up.parent; // !function () { ... }()
  return !!up && up.type === 'ExpressionStatement' && up.parent.type === 'Program';
}

/** The length rule, given the list of functions already over the limit: { file: { name: lines } }.
 *  ESLint's own max-lines-per-function cannot name a function or hold its length. */
function maxFunctionLines(listed, { listOnly = false } = {}) {
  return {
    meta: {
      type: 'suggestion', schema: [{ type: 'integer', minimum: 1 }],
      messages: {
        fresh: "{{name}} has {{lines}} lines; a function may have {{max}}. Move a part with one job into a function of its own, or into lib/. If it cannot wait, add \"{{name}}\": {{lines}} under \"{{file}}\" in scripts/lint-baseline.json, where a reviewer sees it; for main.js and renderer/app.js that needs the maintainer's yes first.",
        grew: '{{name}} has {{lines}} lines and is listed with {{was}}: a listed function may only get shorter. Put the new code in a function of its own, or in lib/.',
        gone: `{{name}} is listed in scripts/lint-baseline.json and is no longer over {{max}} lines here (shortened, renamed, moved or deleted): run ${LOWER}`,
        list: 'LIST\t{{name}}\t{{lines}}',
      },
    },
    create(context) {
      const max = context.options[0] || MAX_FUNCTION_LINES;
      const file = path.relative(context.cwd, context.filename).replace(/\\/g, '/');
      const text = (n) => context.sourceCode.getText(n);
      const found = [];
      function see(node) {
        const lines = node.loc.end.line - node.loc.start.line + 1;
        // A file in main/ is one start function, `module.exports = function startX({ ... }) { the whole file }`.
        // That function is the file; the ones inside it are counted. Nowhere else.
        if (lines <= max || (file.startsWith('main/') && isStartFunction(node, node.parent)) || isModuleWrapper(node)) return;
        found.push({ node, lines, label: label(node, node.parent, text) });
      }
      return {
        FunctionDeclaration: see, FunctionExpression: see, ArrowFunctionExpression: see,
        'Program:exit'(program) {
          const names = unique(found.map((f) => f.label)), was = listed[file] || {};
          found.forEach((f, i) => {
            const at = f.node.loc.start, loc = { start: at, end: { line: at.line, column: at.column + 1 } };
            const data = { name: names[i], lines: f.lines, max, file, was: was[names[i]] };
            if (listOnly) context.report({ node: f.node, loc, messageId: 'list', data });
            else if (was[names[i]] == null) context.report({ node: f.node, loc, messageId: 'fresh', data });
            else if (f.lines > was[names[i]]) context.report({ node: f.node, loc, messageId: 'grew', data });
          });
          if (listOnly) return;
          for (const name of Object.keys(was)) if (!names.includes(name)) context.report({ node: program, loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } }, messageId: 'gone', data: { name, max } });
        },
      };
    },
  };
}

/** The whole config, for a given list of long functions (the tests give their own). */
function config(listed, opts) {
  const longFunctions = { 'potacat/max-function-lines': ['error', MAX_FUNCTION_LINES] };
  // lib/ modules that also load in a page hang themselves on `self` or `window`, behind a typeof check.
  const dualMode = { self: 'readonly', window: 'readonly' };
  return [
    {
      // Generated and vendored code, and the tests. scripts/lint.js LINTED says the same.
      ignores: ['node_modules/**', 'dist/**', 'lib/**/wasm/**', 'lib/*_native/**', '**/*-test.js', '**/*.test.js'],
    },
    {
      plugins: {
        potacat: { rules: { 'max-function-lines': maxFunctionLines(listed, opts) } },
        // lib/alsa.js switches off a rule of a plugin that is not installed; ESLint must know the name.
        import: { rules: { 'no-dynamic-require': { create: () => ({}) } } },
      },
      // Comments that switch off rules this config does not use are not reported.
      // Every such comment is counted, though, and the count may not rise (scripts/lint.js).
      linterOptions: { reportUnusedDisableDirectives: 'off' },
    },
    {
      files: ['main.js', 'main/**/*.js', 'lib/**/*.js'],
      languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node, ...dualMode } },
      rules: { 'no-undef': 'error', 'no-implicit-globals': 'error', ...longFunctions },
    },
    {
      files: ['preload*.js'],
      languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node, ...globals.browser } },
      rules: { 'no-undef': 'error', 'no-implicit-globals': 'error', ...longFunctions },
    },
    {
      // A window's scripts share one scope, so every top-level name there is a
      // global on purpose and most names come from another file: the first two
      // rules cannot tell a fault from the design. Function length only.
      files: ['renderer/**/*.js'],
      languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: { ...globals.browser } },
      rules: { ...longFunctions },
    },
  ];
}

const listed = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')).longFunctions || {} : {};
// POTACAT_LINT_LIST=1: report every long function with its length and nothing else (scripts/lint.js --lower reads it).
module.exports = config(listed, { listOnly: process.env.POTACAT_LINT_LIST === '1' });
module.exports.config = config;
module.exports.MAX_FUNCTION_LINES = MAX_FUNCTION_LINES;
