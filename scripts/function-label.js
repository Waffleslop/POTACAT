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

const base = (name) => name.replace(/ #\d+$/, '');

/** A listed long function that was renamed or moved is a new function by name, and
 *  its old line is gone. This carries the line over, for --lower: when a listed
 *  entry is gone and exactly one function that has no line of its own could be it,
 *  that function gets the line, with its own (never longer) length.
 *  It could be it when it is no longer than the listed length and either has the
 *  same name (in any file: a move) or is in the same file (a rename). One with the
 *  same name is taken before the others. `name #2` is the name `name`.
 *  A line that is already there is never written higher: no command raises a number.
 *  Both arguments are { scope: { name: lines } }; a scope is a file, or a group of files.
 *  @returns {{ listed, carried: string[], unclear: string[] }} listed with the carried lines added */
function carryOver(listed, now) {
  const out = {}, carried = [], unclear = [];
  for (const s of Object.keys(listed)) out[s] = { ...listed[s] };
  const gone = [], free = [], grown = [];
  for (const s of Object.keys(listed)) for (const [name, lines] of Object.entries(listed[s])) if ((now[s] || {})[name] == null) gone.push({ scope: s, name, lines });
  for (const s of Object.keys(now)) for (const [name, lines] of Object.entries(now[s])) {
    const was = (listed[s] || {})[name];
    if (was == null) free.push({ scope: s, name, lines });
    else if (lines > was) grown.push({ scope: s, name, lines, was });
  }
  const used = new Set();
  for (const g of gone) {
    const fits = free.filter((u) => !used.has(u) && u.lines <= g.lines);
    const sameName = fits.filter((u) => base(u.name) === base(g.name));
    const sameScope = fits.filter((u) => u.scope === g.scope);
    const pick = sameName.length ? sameName : sameScope;
    if (pick.length === 1) {
      const u = pick[0];
      used.add(u);
      (out[u.scope] ||= {})[u.name] = u.lines;
      carried.push(`${g.scope}: ${g.name} (${g.lines} lines) is now ${u.scope}: ${u.name} (${u.lines} lines)`);
    } else if (pick.length > 1) {
      unclear.push(`${g.scope}: ${g.name} (${g.lines} lines) is gone and ${pick.length} functions without a line could be it (${pick.map((u) => `${u.scope}: ${u.name}, ${u.lines}`).join('; ')}). Add the right one to the list by hand`);
    } else {
      // Two listed functions share a name (`reg`, `reg #2`), one is gone and the one left is over the line its
      // name has. Either the first was deleted and this is the second, or the first grew and the second was
      // deleted. The names cannot say which, and a line that already exists is never written higher: by hand.
      const twin = grown.find((u) => u.scope === g.scope && base(u.name) === base(g.name) && u.lines <= g.lines);
      if (twin) unclear.push(`${g.scope}: ${g.name} (${g.lines} lines) is gone and ${twin.name} has ${twin.lines} lines, listed with ${twin.was}. If the function listed with ${twin.was} is the one that was deleted, set "${twin.name}": ${twin.lines} by hand; if ${twin.name} grew, shorten it`);
    }
  }
  return { listed: out, carried, unclear };
}

module.exports = { label, unique, isStartFunction, carryOver };
