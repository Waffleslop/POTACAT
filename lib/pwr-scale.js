'use strict';
// How long the JTCAT window's PWR bar is. Full scale is 10 W, then 100 W, then
// the highest reading so far. It used to round up to the next 100 W, so
// 1500.4 W (shown as "1500 W") left the bar at 94% of 1600 W, and a hair over
// 100 W left it at half (#1463). A step is judged by the watts as shown.
// Pure; the page loads it with a script tag. Test: test/pwr-scale-test.js.
function pwrFullScale(seen, w) {
  const shown = Math.round(w);
  return Math.max(seen, w, shown <= 10 ? 10 : shown <= 100 ? 100 : 0);
}

if (typeof module === 'object' && module.exports) module.exports = { next: pwrFullScale };
if (typeof window !== 'undefined') window.PwrScale = { next: pwrFullScale };
