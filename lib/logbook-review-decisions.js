'use strict';

// One instance per preview. Only record positions and operator choices live
// here. They never become input to export, matching or a recovery plan.
function createReviewDecisions() {
  const records = new Map();
  const previous = new Map();
  const key = row => row.index + '/' + row.evidence.active;
  let reviewed = 0;

  function status(row) {
    const choices = records.get(row.index);
    const total = row.candidates || 1;
    const count = choices?.size || 0;
    return { choice: choices?.get(row.evidence.active) || '', count, total, complete: count === total };
  }

  function apply(row, choice, remember) {
    const active = row.evidence?.active;
    if (!row.reason || !row.evidence || !Number.isSafeInteger(row.index) || row.index < 0 ||
        !(active ? ['', 'same', 'different'] : ['', 'reviewed']).includes(choice)) {
      throw new Error('Invalid review decision.');
    }
    const before = status(row);
    if (before.choice === choice) return;
    if (remember) previous.set(key(row), before.choice);
    const choices = records.get(row.index) || new Map();
    if (choice) choices.set(active, choice);
    else choices.delete(active);
    if (choices.size) records.set(row.index, choices);
    else records.delete(row.index);
    const after = status(row);
    reviewed += Number(after.complete) - Number(before.complete);
  }

  function choose(row, choice) {
    apply(row, choice, true);
    return status(row);
  }

  function undo(row) {
    const id = key(row);
    if (!previous.has(id)) return;
    apply(row, previous.get(id), false);
    previous.delete(id);
  }

  return { status, choose, undo, canUndo: row => previous.has(key(row)), get reviewed() { return reviewed; } };
}

if (typeof module !== 'undefined') module.exports = { createReviewDecisions };
if (typeof window !== 'undefined') window.createReviewDecisions = createReviewDecisions;
