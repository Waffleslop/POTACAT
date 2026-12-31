'use strict';
// ESLint, a first small set of rules (docs/static-checks.md):
//   no-undef                     a name that is used and never declared
//   no-implicit-globals          a global made by accident
//   potacat/max-function-lines   no new function over 150 lines
// Faults already in the code are listed, per file, in
// scripts/eslint-suppressions.json. They are not errors; a new one is.
// `npm run lint` (scripts/lint.js) runs it.
const globals = require('globals');

const MAX_FUNCTION_LINES = 150;

// ESLint's own max-lines-per-function, but for one case: a file in main/ is one
// start function, `module.exports = function startX({ ... }) { the whole file }`.
// That function is the file, not a long function; the ones inside it are counted.
const maxFunctionLines = {
  meta: { type: 'suggestion', schema: [{ type: 'integer', minimum: 1 }], messages: { long: '{{name}} has {{lines}} lines; a function may have {{max}}. Move a part with one job into a function of its own, or into lib/.' } },
  create(context) {
    const max = context.options[0] || MAX_FUNCTION_LINES;
    const isModuleExports = (n) => n && n.type === 'MemberExpression' && n.object.name === 'module' && n.property.name === 'exports';
    function check(node) {
      const p = node.parent;
      if (p && p.type === 'AssignmentExpression' && p.right === node && isModuleExports(p.left)) return;
      const lines = node.loc.end.line - node.loc.start.line + 1;
      if (lines <= max) return;
      const name = (node.id && node.id.name) || (p && p.type === 'VariableDeclarator' && p.id.name) || (p && (p.type === 'Property' || p.type === 'MethodDefinition') && p.key && p.key.name) || '';
      const at = node.loc.start;
      context.report({ node, loc: { start: at, end: { line: at.line, column: at.column + 1 } }, messageId: 'long', data: { name: name ? `Function '${name}'` : 'This function', lines, max } });
    }
    return { FunctionDeclaration: check, FunctionExpression: check, ArrowFunctionExpression: check };
  },
};
const potacat = { rules: { 'max-function-lines': maxFunctionLines } };
const longFunctions = { 'potacat/max-function-lines': ['error', MAX_FUNCTION_LINES] };
// lib/ modules that also load in a page hang themselves on `self` or `window`, behind a typeof check.
const dualMode = { self: 'readonly', window: 'readonly' };

module.exports = [
  {
    // Generated and vendored code, and the tests.
    ignores: ['node_modules/**', 'dist/**', 'lib/**/wasm/**', 'lib/*_native/**', '**/*-test.js', '**/*.test.js'],
  },
  {
    plugins: {
      potacat,
      // lib/alsa.js switches off a rule of a plugin that is not installed; ESLint must know the name.
      import: { rules: { 'no-dynamic-require': { create: () => ({}) } } },
    },
    // Comments in the code that switch off rules this config does not use are left alone.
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
module.exports.MAX_FUNCTION_LINES = MAX_FUNCTION_LINES;
module.exports.potacat = potacat;
