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
 * Dual-mode: require() in tests, window.LogParkOwner in the renderer and in
 * ECHOCAT Web (lib/remote-server.js puts this file in the page).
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
   * @param {function} [o.active]     (input) is its row in use? Only Keep fills one that is not
   * @param {function} [o.snapshot]   what else goes with the references, read before a clear
   * @param {function} [o.onCleared]  (snapshot) the references were cleared
   * @param {function} [o.onRestored] (inputs, snapshot, asked) they are back; asked: by Keep
   * @param {function} [o.onNote]     the note came up or went away
   * @param {boolean} [o.refocus]     Keep goes back to the call field (not on a phone: the keyboard would open)
   */
  function attach({ call, refs, note, noteText, keep, baseCall, active, snapshot, onCleared, onRestored, onNote, refocus = true }) {
    let owner = [];          // the call(s) the references came with
    let typed = new Set();   // inputs the operator has typed in since
    let cleared = null;      // [[input, value]] while the note is up
    let before = null;       // snapshot() from before the clear
    let stopped = false;     // stopSave() has stopped once for this clear

    let told = false;        // notSent() has replaced the note's text

    function end() {
      const was = cleared;
      cleared = before = null;
      stopped = told = false;
      note.classList.add('hidden');
      if (was && onNote) onNote();
    }
    const blank = (r) => !r.value.trim();
    const parks = () => [...new Set(cleared.map(([, v]) => v.trim().toUpperCase()))].join(', ');
    const owns = (now) => now.some((c) => owner.some((o) => sameStation(c, o, baseCall)));
    function sayCleared() {
      told = false;
      noteText.textContent = 'Cleared ' + parks() + ', which came with ' + owner.join(', ') + '.';
    }
    /** The references on screen now belong to this call (a save, a spot, Keep). */
    function own(calls) {
      owner = list(calls);
      typed = new Set();
      end();
    }
    /** Put cleared references back, with what went with them. */
    function restore(asked) {
      const back = (cleared || []).filter(([r]) => !r.value.trim() && (asked || !active || active(r)));
      const was = before;
      for (const [r, v] of back) r.value = v;
      if (asked) own(call.value); else end();
      if (back.length && onRestored) onRestored(back.map(([r]) => r), was, !!asked);
    }
    /** Clear references that are another station's. True when it did. The call
     *  corrected back to the station they came with gets them back. */
    function check() {
      const now = list(call.value);
      if (!owner.length || !now.length) return false;
      if (owns(now)) {
        if (cleared) restore(false);
        return false;
      }
      keep.textContent = 'Keep for ' + now.join(', ');
      const stale = refs.filter((r) => r.value.trim() && !typed.has(r));
      if (!stale.length) return false;
      if (!cleared && snapshot) before = snapshot();
      cleared = (cleared || []).filter(([r]) => !r.value.trim()).concat(stale.map((r) => [r, r.value]));
      stopped = false;
      for (const r of stale) r.value = '';
      sayCleared();
      note.classList.remove('hidden');
      if (onCleared) onCleared(before);
      if (onNote) onNote();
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
    /** Enter Sends Message (CW) stopped at a cleared park: say so. It sends,
     *  logs and changes nothing. False always: nothing was logged. */
    function notSent() {
      if (!cleared || !refs.every(blank)) return false;
      told = true;
      noteText.textContent = 'Not sent: type the park, or press Keep to use ' + parks() + '.';
      return false;
    }
    /** The Enter Sends Message badge: never EXCH+LOG while Enter would stop here. */
    function cue(next) {
      const now = list(call.value);
      if (next !== 'EXCH+LOG' || !owner.length || !now.length || owns(now)) return next;
      const stops = refs.every((r) => blank(r) || !typed.has(r)) && (cleared || !refs.every(blank));
      return stops ? 'PARK?' : next;
    }
    function keepThem() {
      // No call to keep it for: the park would belong to nobody, and stay for the next one.
      if (list(call.value).length) restore(true);
      if (refocus) call.focus();
    }

    call.addEventListener('blur', check);
    call.addEventListener('input', () => { if (told) sayCleared(); });
    // Before the field's own Enter handling (Enter Sends Message sends then).
    call.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); }, true);
    for (const r of refs) r.addEventListener('input', () => { typed.add(r); end(); });
    keep.addEventListener('click', keepThem);
    // Enter here is this button, never the form's Save.
    keep.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      keepThem();
    });
    return { own, check, stopSave, notSent, cue, end };
  }

  /**
   * attach() for the main window's log form, which has a row per program and a
   * re-spot tick and comment. refresh() redraws the form and resets both, so
   * they are read before a clear and put back exactly.
   */
  function attachLogDialog({ inputs, names, types, activeTypes, respot, leaveDx, refresh, ...rest }) {
    const putBack = (was) => {
      respot.box.checked = was.ticked;
      respot.text.value = was.said;
      if (respot.box.onchange) respot.box.onchange();
    };
    return attach({
      ...rest,
      refs: types.map((t) => inputs[t]),
      active: (input) => types.some((t) => inputs[t] === input && activeTypes.has(t)),
      snapshot: () => ({ ticked: respot.box.checked, said: respot.text.value, names: types.map((t) => names[t].textContent) }),
      onCleared: (was) => {
        for (const t of types) if (!inputs[t].value) names[t].textContent = '';
        refresh();
        if (!respot.section.classList.contains('hidden')) putBack(was); // another program's reference is still there
      },
      onRestored: (back, was) => {
        types.forEach((t, i) => {
          if (!back.includes(inputs[t])) return;
          leaveDx();
          activeTypes.add(t);
          names[t].textContent = was.names[i];
        });
        refresh();
        putBack(was);
      },
    });
  }

  /**
   * attach() for ECHOCAT Web's log sheet: one reference field, and the spot's
   * references in every program held beside it, which Save sends too. refs()
   * gives those as { pota, sota, wwff, llota }; the one of the chosen program
   * is the field's own.
   */
  function attachWebSheet({ ref, refName, sig, info, type, pick, refs, respot, refresh, ...rest }) {
    // General sends no reference, whatever the unseen field still holds.
    const field = {
      get value() { return type() === 'dx' ? '' : ref.value; },
      set value(v) { ref.value = v; },
      addEventListener: (...a) => ref.addEventListener(...a),
    };
    const held = Object.keys(refs()).map((t) => ({
      get value() { return t === type() && ref.value.trim() ? '' : refs()[t]; },
      set value(v) { refs()[t] = v; },
      addEventListener() {},
    }));
    let from = ''; // the program the cleared reference was in
    /** Redraw, which resets the re-spot tick and comment, then put those back. */
    const redraw = (was) => {
      refresh();
      const box = respot.box();
      const away = respot.section.classList.contains('hidden');
      box.checked = !away && was.ticked; // no reference: nothing to re-spot
      if (away) return;
      box.dispatchEvent(new Event('change'));
      respot.text.value = was.said;
    };
    return attach({
      ...rest,
      refs: [field, ...held],
      refocus: false,
      active: (r) => r !== field || type() === from || from in refs(),
      snapshot: () => ({ type: (from = type()), text: ref.value, sig: sig.value, info: info.value, name: refName.textContent, held: { ...refs() }, ticked: respot.box().checked, said: respot.text.value }),
      onCleared: (was) => {
        if (!field.value) {
          sig.value = info.value = refName.textContent = '';
          if (type() in refs()) refs()[type()] = '';
          // Unseen under General: gone too, or picking POTA would show it again.
          if (Object.values(was.held).includes(ref.value.trim().toUpperCase())) ref.value = '';
        }
        redraw(was);
      },
      onRestored: (back, was, asked) => {
        if (back.includes(field)) {
          if (asked && type() !== was.type) pick(was.type);
          if (type() === was.type) {
            sig.value = was.sig;
            info.value = was.info;
            refName.textContent = was.name;
          } else ref.value = ''; // another program was chosen since: the park goes back beside it
          if (was.type in was.held) refs()[was.type] = was.held[was.type];
        } else if (was.type === 'dx' && !ref.value && (type() === 'dx' || was.held[type()] === was.text)) {
          ref.value = was.text;
        }
        redraw(was);
      },
    });
  }

  return { attach, attachLogDialog, attachWebSheet, sameStation };
}));
