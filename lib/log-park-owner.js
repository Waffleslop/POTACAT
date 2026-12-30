'use strict';
/**
 * Whose park is this? (#1431)
 *
 * The bottom bar keeps the park after a save, and a log form opened from a
 * spot carries the spot's park. Typing a different call then logged, and
 * spotted, that station at the old park.
 *
 * The rule: a park belongs to the call it came with. When the call field ends
 * up on a different station and the operator has not typed the park since, the
 * park is cleared, and a line says whose it was, with a button that keeps it
 * in one click (several operators at one park, or a corrected call). The same
 * station again, or a list that includes it, keeps the park.
 *
 * Dual-mode: require() in tests, window.LogParkOwner in the renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LogParkOwner = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const list = (v) => String(v || '').toUpperCase().split(',').map((c) => c.trim()).filter(Boolean);
  // The call area of a portable call: W1AW/3 -> 3, W1AW/KL7 -> KL7, K1ABC/P -> ''.
  const place = (call, base) => call.split('/').filter((s) => s && s !== base && !/^(P|M|MM|AM|QRP|A)$/.test(s)).join('/');

  /** The same station, as far as its park goes? W1AW/3 and W1AW/7 are two. */
  function sameStation(a, b, baseCall) {
    const x = baseCall(a);
    if (x !== baseCall(b)) return false;
    const pa = place(a, x);
    const pb = place(b, x);
    return !pa || !pb || pa === pb;
  }

  /**
   * @param {object} o
   * @param {object} o.call      the callsign input
   * @param {object[]} o.refs    the reference inputs
   * @param {object} o.note      the line to show (hidden with the class "hidden")
   * @param {object} o.noteText  its text
   * @param {object} o.keep      its button
   * @param {function} o.baseCall  K1ABC/P -> K1ABC
   * @param {function} [o.onCleared]  the references were cleared
   * @param {function} [o.onKept]     (inputs) the operator kept them
   */
  function attach({ call, refs, note, noteText, keep, baseCall, onCleared, onKept }) {
    let owner = [];          // the call(s) the references came with
    let typed = new Set();   // inputs the operator has typed in since
    let cleared = null;      // [[input, value]] while the note is up
    let stopped = false;     // stopSave() has stopped once for this clear

    function end() {
      cleared = null;
      stopped = false;
      note.classList.add('hidden');
    }
    /** The references on screen now belong to this call (a save, a spot). */
    function own(calls) {
      owner = list(calls);
      typed = new Set();
      end();
    }
    /** Clear references that are another station's. True when it did. */
    function check() {
      const now = list(call.value);
      if (!owner.length || !now.length) return false;
      if (now.some((c) => owner.some((o) => sameStation(c, o, baseCall)))) return false;
      const stale = refs.filter((r) => r.value.trim() && !typed.has(r));
      if (!stale.length) return false;
      cleared = stale.map((r) => [r, r.value]);
      stopped = false;
      for (const r of stale) r.value = '';
      const parks = cleared.map(([, v]) => v.trim().toUpperCase()).join(', ');
      noteText.textContent = 'Cleared ' + parks + ', which came with ' + owner.join(', ') + '.';
      keep.textContent = 'Keep for ' + now.join(', ');
      note.classList.remove('hidden');
      if (onCleared) onCleared();
      return true;
    }
    /** For a form that can save without a reference: the first Save after a
     *  clear stops, so a park that was right is not lost unseen. */
    function stopSave() {
      check();
      if (!cleared || stopped) return false;
      stopped = true;
      noteText.textContent += ' Save again to log without it.';
      return true;
    }

    call.addEventListener('blur', check);
    // Before the field's own Enter handling (Enter Sends Message sends then).
    call.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); }, true);
    for (const r of refs) r.addEventListener('input', () => { typed.add(r); end(); });
    keep.addEventListener('click', () => {
      const kept = (cleared || []).filter(([r]) => !r.value.trim());
      for (const [r, v] of kept) r.value = v;
      own(call.value);
      if (onKept) onKept(kept.map(([r]) => r));
      call.focus();
    });
    return { own, check, stopSave, end };
  }

  return { attach, sameStation };
}));
