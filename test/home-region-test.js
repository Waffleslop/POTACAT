// Home state / province (lib/home-region.js): Canada's provinces and
// territories are offered next to the US states, with no county.
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const HomeRegion = require('../lib/home-region');
const StationCounty = require('../lib/station-county');

const root = path.join(__dirname, '..');
const read = (f) => readSrc(path.join(root, f));

// The 13 provinces and territories, the same codes the activation map uses.
const caCodes = HomeRegion.CA_PROVINCES.map((r) => r[0]);
assert.deepStrictEqual(caCodes, ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT']);
const mapSrc = read('lib/activation-map-data.js');
for (const [c, name] of HomeRegion.CA_PROVINCES) assert.ok(mapSrc.includes(`${c}: '${name}'`), `${c} ${name} matches the activation map`);

assert.ok(HomeRegion.isCanadianProvince('on'));
assert.ok(HomeRegion.isCanadianProvince(' QC '));
assert.ok(!HomeRegion.isCanadianProvince('VA'));
assert.ok(!HomeRegion.isCanadianProvince(''));

// Groups: US states from the county list, sorted, then Canada.
const list = { VA: [['Fairfax', 'Fairfax']], AK: [['Anchorage', 'Anchorage']] };
const groups = HomeRegion.stateGroups(list);
assert.deepStrictEqual(groups.map((g) => g.label), ['United States', 'Canada']);
assert.deepStrictEqual(groups[0].options, [['AK', 'AK'], ['VA', 'VA']]);
assert.deepStrictEqual(groups[1].options[8], ['ON', 'ON Ontario']);
assert.strictEqual(HomeRegion.stateGroups(null)[1].options.length, 13);

assert.deepStrictEqual(HomeRegion.countiesFor(list, 'va'), [['Fairfax', 'Fairfax']]);
assert.deepStrictEqual(HomeRegion.countiesFor(list, 'ON'), []);

// A Canadian home writes MY_STATE (the province) and no MY_CNTY.
const fill = StationCounty.stationLocationFor({ myGridsquare: 'FN25' }, { home: { state: 'ON', county: '', grid: 'FN25dk' } });
assert.deepStrictEqual(fill, { myState: 'ON' });

// The UI: label, script, both selects filled through HomeRegion, county
// saved blank for a province; QRZ fill accepts a province.
const html = read('renderer/index.html');
assert.ok(/Home state \/ province: <select id="set-home-state"/.test(html));
assert.ok(html.includes('<script src="../lib/home-region.js"></script>'));
const app = read('renderer/app.js');
assert.ok(/fillHomeStateSelect\(stSel, list, s\.homeState/.test(app));
// A province leaves the county select on its blank option, so homeCounty saves ''.
assert.ok(/sel\.disabled = province;/.test(app));
const main = read('main.js');
assert.ok(/require\('\.\/lib\/home-region'\)\.isCanadianProvince\(state\)\) return \{ ok: true, state, county: ''/.test(main));

console.log('home-region-test: ok');
