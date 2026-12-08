/**
 * A line between two stations on a flat (Leaflet) world map that takes the
 * short way round (#1187). The longitude gap is wrapped into -180..180, so
 * Brisbane to Texas goes east across the Pacific, not west across Africa.
 * Where the line crosses the 180 line it is cut into pieces that meet the
 * map's edge, because Leaflet does not repeat vector lines on world copies.
 *
 * segments(lat1, lon1, lat2, lon2, n, bulge) -> [[[lat, lon], ...], ...]
 *   n      points along the line minus one (1 = a plain two-point line)
 *   bulge  sideways curve as a share of the length (0.2 = the JTCAT QSO arc)
 * Paths that do not cross the 180 line come back as one piece, the same
 * points as before the fix. Hand the result to L.polyline as a multi-line.
 *
 * Dual-mode: require() in Node/tests, window.MapArc in the pages.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MapArc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function segments(lat1, lon1, lat2, lon2, n, bulge) {
    n = Math.max(1, n | 0);
    bulge = bulge || 0;
    var dLat = lat2 - lat1;
    var dLon = ((lon2 - lon1) % 360 + 540) % 360 - 180; // short way round
    var dist = Math.sqrt(dLat * dLat + dLon * dLon);
    var b = dist * bulge;
    var perpLat = -dLon / (dist || 1), perpLon = dLat / (dist || 1);
    // Points along the line, longitude unwrapped (may run past +-180).
    var pts = [];
    for (var i = 0; i <= n; i++) {
      var t = i / n;
      var offset = 4 * t * (1 - t) * b;
      pts.push([lat1 + dLat * t + perpLat * offset, lon1 + dLon * t + perpLon * offset]);
    }
    function world(lon) { return Math.floor((lon + 180) / 360); }
    var out = [];
    var cur = [];
    var w0 = world(pts[0][1]);
    cur.push([pts[0][0], pts[0][1] - 360 * w0]);
    for (var j = 1; j < pts.length; j++) {
      var a = pts[j - 1], p = pts[j];
      var wa = world(a[1]), wp = world(p[1]);
      while (wa !== wp) {
        // Cut at the 180 line between a and p, in a's world copy.
        var step = wp > wa ? 1 : -1;
        var edge = 180 + 360 * (step > 0 ? wa : wa - 1);
        var f = (edge - a[1]) / (p[1] - a[1]);
        var lat = a[0] + (p[0] - a[0]) * f;
        cur.push([lat, edge - 360 * wa]);
        out.push(cur);
        wa += step;
        cur = [[lat, edge - 360 * wa]];
      }
      cur.push([p[0], p[1] - 360 * wp]);
    }
    out.push(cur);
    return out;
  }

  return { segments: segments };
});
