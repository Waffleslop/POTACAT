'use strict';
// #1205: in the Propagation pop-out the Band and Mode menus opened behind the map.
// Leaflet's panes sit at z-index 200-1000 (leaflet.css). The pop-out's dropdown menu must paint above
// them, and the map container keeps Leaflet's stacking inside itself (like #map-container in styles.css).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'prop-popout.html'), 'utf8');

function ruleBody(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = html.match(new RegExp('(?:^|\\n)\\s*' + esc + '\\s*\\{([^}]*)\\}'));
  assert.ok(m, 'rule not found: ' + selector);
  return m[1];
}

const menu = ruleBody('.pp-dropdown-menu');
const z = menu.match(/z-index:\s*(\d+)/);
assert.ok(z, '.pp-dropdown-menu has a z-index');
assert.ok(Number(z[1]) > 1000, '.pp-dropdown-menu z-index ' + z[1] + ' must be above Leaflet panes and controls (1000)');

const map = ruleBody('.pp-map-container');
assert.ok(/isolation:\s*isolate/.test(map), '.pp-map-container isolates Leaflet stacking');
assert.ok(/position:\s*relative/.test(map), '.pp-map-container is positioned');
assert.ok(/z-index:\s*0\b/.test(map), '.pp-map-container sits at z-index 0');

console.log('prop-popout-menu-over-map-test: ok');
