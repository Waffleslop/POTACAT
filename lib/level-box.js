'use strict';
/**
 * A level's readout that becomes a box to type the number in (#1203): the JTCAT
 * window's sliders and ECHOCAT Web's FT8 sliders. Dual-mode: remote-server.js
 * puts it in the web page.
 *
 * The typed number goes in through the slider, inside the slider's limits, so
 * whatever the slider does the box does. What is sent, and when:
 *  - Enter sends. Escape, or an empty box, sends nothing.
 *  - Leaving the box sends only a number that was typed, and not when it is left
 *    for the slider: the slider is the new level then.
 *  - A level that arrives from elsewhere drops the box (setText). Taking the box
 *    off the page fires its blur, which would send the old number back.
 */
(function (root) {
  /** Write the readout. An open box is dropped and sends nothing. */
  function setText(valEl, text) {
    var box = valEl.querySelector('input');
    if (box) box.dropped = true;
    valEl.textContent = text;
  }

  /** True while a box is open on this readout: `repaint` then runs when it closes
   *  without a number. For a value that is read all the time (the radio's power). */
  function holdRepaint(valEl, repaint) {
    var box = valEl.querySelector('input');
    if (!box || box.finished) return false;
    box.repaint = repaint;
    return true;
  }

  /**
   * o.ctrl()   the slider now in use (a choices list or a disabled one opens nothing)
   * o.fire(el) tell the page the slider moved
   * o.css      the box's look
   * o.keepKeys the box's keys do not reach the page's own shortcuts
   */
  function typeInto(valEl, o) {
    valEl.style.cursor = 'text';
    valEl.addEventListener('click', function () {
      var el = o.ctrl();
      if (el.disabled || el.tagName === 'SELECT' || valEl.querySelector('input')) return;
      var box = valEl.ownerDocument.createElement('input');
      box.type = 'number';
      box.min = el.min; box.max = el.max; box.step = el.step || 1;
      box.value = String(Number(el.value));
      box.style.cssText = o.css;
      var opened = box.value;
      var old = valEl.textContent;
      valEl.textContent = '';
      valEl.appendChild(box);
      box.focus(); box.select();
      function finish(commit) {
        if (box.finished || box.dropped) return;
        box.finished = true;
        var v = Number(box.value);
        if (commit && isFinite(v) && box.value.trim() !== '') {
          el.value = Math.max(Number(el.min) || 0, Math.min(Number(el.max) || 100, v));
          o.fire(el);
        } else {
          valEl.textContent = old;
          if (box.repaint) box.repaint();
        }
      }
      box.addEventListener('keydown', function (k) {
        if (o.keepKeys) k.stopPropagation();
        if (k.key === 'Enter') { k.preventDefault(); finish(true); }
        else if (k.key === 'Escape') { k.preventDefault(); finish(false); }
      });
      box.addEventListener('blur', function (e) { finish(box.value !== opened && !(e && e.relatedTarget === el)); });
    });
  }

  /** ECHOCAT Web's one line for a slider and its readout. */
  function tapToType(slider, valEl) {
    if (!slider || !valEl) return;
    valEl.title = 'Tap to type a value';
    typeInto(valEl, {
      ctrl: function () { return slider; },
      fire: function (el) { el.dispatchEvent(new Event('input', { bubbles: true })); },
      css: 'width:48px;font-size:16px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:3px;',
      keepKeys: true,
    });
  }

  var api = { setText: setText, holdRepaint: holdRepaint, typeInto: typeInto, tapToType: tapToType };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LevelBox = api;
})(typeof window !== 'undefined' ? window : null);
