'use strict';
// A name for a function that a person can find in the file: its own name, what
// it is assigned to, or the call it is handed to. The lists of long functions
// (scripts/refactor-limits.json) name each function with it, so a callback with
// no name of its own still has a line there.
// Works on any ESTree node; `text(node)` returns that node's source.

const short = (s) => { const t = String(s).replace(/\s+/g, ''); return t.length > 60 ? t.slice(0, 57) + '...' : t; };
const keyName = (k) => (k ? (k.name != null ? k.name : k.value != null ? String(k.value) : '') : '');
const literal = (n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? n.value : null);

/** @returns {string} never empty */
function label(node, parent, text) {
  if (node.id && node.id.name) return node.id.name;
  if (!parent) return '(function)';
  if (parent.type === 'VariableDeclarator' && parent.init === node && parent.id.type === 'Identifier') return parent.id.name;
  if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.value === node && !parent.computed && keyName(parent.key)) return keyName(parent.key);
  if (parent.type === 'AssignmentExpression' && parent.right === node) return short(text(parent.left));
  // (function () { ... })() and the function handed to one, as in a module wrapper
  if (parent.type === 'CallExpression' && parent.callee === node) return '(called at once)';
  if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && parent.arguments.includes(node)) {
    if (/Function/.test(parent.callee.type)) return '(called at once) callback';
    const first = literal(parent.arguments[0]);
    return `${short(text(parent.callee))}(${first != null ? `'${first}'` : ''}) callback`;
  }
  return '(function)';
}

/** Labels made unique in the order given: the second 'x' is 'x #2'. */
function unique(labels) {
  const seen = new Map();
  return labels.map((l) => { const n = (seen.get(l) || 0) + 1; seen.set(l, n); return n === 1 ? l : `${l} #${n}`; });
}

/** Is this function the start function that wraps a whole file in main/ (`module.exports = function startX(...) {`)? */
function isStartFunction(node, parent) {
  const l = parent && parent.type === 'AssignmentExpression' && parent.right === node && parent.left;
  return !!l && l.type === 'MemberExpression' && l.object.name === 'module' && (l.property.name || l.property.value) === 'exports';
}

module.exports = { label, unique, isStartFunction };
