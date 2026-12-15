/**
 * The wolf meter's picture: the sun on the right, the wolf Skoll chasing it,
 * pushed back to the left as the count rises. POTACAT's own drawing, in its
 * own colours: the sun is SOTA orange #f0a500, the ground the operator has
 * won back is POTA green #4ecca3, the wolf takes the theme's text colour
 * (currentColor) with an accent-red eye. No image files, no emoji.
 *
 * The SVG is built from numbers only (count and target); no feed text goes
 * into it, so it is safe to set as markup. The caller sets the label.
 *
 * Dual-mode: require() in tests, window.WolfMeter in the main window.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WolfMeter = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const W = 320;
  const H = 56;
  const GROUND = 48;
  const SUN_X = 292;
  const SUN_Y = 24;
  /** The wolf's nose, nearest the sun (count 0) and furthest away (target reached). */
  const NEAR_X = 250;
  const FAR_X = 70;
  /** The wolf drawing's own width (its nose is at x = WOLF_W in its own frame). */
  const WOLF_W = 58;

  /** 0..1: how far the wolf has been pushed back. */
  function pushedBack(count, target) {
    const c = Number(count) || 0;
    const t = Number(target) || 0;
    if (t <= 0) return 0;
    return Math.max(0, Math.min(1, c / t));
  }

  /** The x of the wolf's nose for a count. */
  function wolfNoseX(count, target) {
    return Math.round((NEAR_X - (NEAR_X - FAR_X) * pushedBack(count, target)) * 10) / 10;
  }

  function n(v) { return Math.round(v * 10) / 10; }

  // A running wolf, facing right, drawn by hand on a 58 x 34 grid (ground at 34).
  const WOLF_PATH = 'M1,13 Q9,9 17,15 L39,13 L45,7 L47,1 L49,7 L57,11 L56,14 L48,16 L45,21 '
    + 'L51,31 L47,33 L41,23 L27,24 L21,33 L16,33 L18,23 Q11,19 1,13 Z';

  /**
   * @param {number} count
   * @param {number} target
   * @returns {string} an <svg> element as text
   */
  function svg(count, target) {
    const p = pushedBack(count, target);
    const done = p >= 1;
    const nose = wolfNoseX(count, target);
    const wx = n(nose - WOLF_W);
    const wy = GROUND - 34;
    const rays = [];
    const inner = 15;
    const outer = done ? 23 : 19;
    for (let i = 0; i < 12; i++) {
      const a = (Math.PI * 2 * i) / 12;
      rays.push(`<line x1="${n(SUN_X + Math.cos(a) * inner)}" y1="${n(SUN_Y + Math.sin(a) * inner)}" x2="${n(SUN_X + Math.cos(a) * outer)}" y2="${n(SUN_Y + Math.sin(a) * outer)}"/>`);
    }
    return `<svg class="wolf-meter${done ? ' wolf-meter-done' : ''}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" focusable="false">`
      + `<line class="wm-ground" x1="4" y1="${GROUND}" x2="${W - 4}" y2="${GROUND}" stroke="currentColor" stroke-opacity="0.35" stroke-width="2" stroke-linecap="round"/>`
      + `<line class="wm-won" x1="${n(nose + 4)}" y1="${GROUND}" x2="${SUN_X}" y2="${GROUND}" stroke="#4ecca3" stroke-width="4" stroke-linecap="round"/>`
      + `<g class="wm-sun" stroke="#f0a500" stroke-width="2.5" stroke-linecap="round">${rays.join('')}</g>`
      + `<circle class="wm-sun-disc" cx="${SUN_X}" cy="${SUN_Y}" r="12" fill="#f0a500"/>`
      + `<g class="wm-wolf" transform="translate(${wx},${wy})"${done ? ' opacity="0.55"' : ''}>`
      + `<path d="${WOLF_PATH}" fill="currentColor"/>`
      + `<circle cx="50" cy="10" r="1.4" fill="#e94560"/>`
      + '</g></svg>';
  }

  return { svg, pushedBack, wolfNoseX, NEAR_X, FAR_X, WIDTH: W, HEIGHT: H };
}));
