#!/usr/bin/env node
'use strict';
/**
 * #1188: a serial CAT radio that never answers (wrong baud, wrong COM port,
 * radio off) was reported as "RADIO LINK LOST ... (USB/serial dropped?)" ten
 * seconds after the port opened, which sends the operator looking for a cable
 * fault. A link with no reply since the port opened says so and names the
 * checks; a link that did answer and then went silent keeps the lost wording.
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const path = require('path');
const { readSrc } = require('./_src');
const { RigController } = require('../lib/rig-controller');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${e.message}`); }
}

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

function serialRig() {
  const transport = new EventEmitter();
  transport.connect = () => {};
  transport.disconnect = () => {};
  transport.write = () => {};
  transport._target = { path: 'COM5', baudRate: 9600 };
  const codec = new EventEmitter();
  codec.setTransmit = () => {};
  const rig = new RigController({ brand: 'Kenwood', protocol: 'kenwood', caps: {}, cw: {} }, transport, codec);
  const logs = [];
  const statuses = [];
  rig.on('log', (m) => logs.push(m));
  rig.on('status', (s) => statuses.push(s));
  return { rig, transport, codec, logs, statuses };
}

function goStale(rig) {
  clock += RigController.POLL_STALE_MS + 1000;
  rig._checkPollStaleness();
}

console.log('\n=== #1188: a radio that never answered is not a dropped link ===');

test('port opens, radio never replies: never-answered status and log naming baud, port and cable', () => {
  const { rig, transport, logs, statuses } = serialRig();
  transport.emit('connect');
  goStale(rig);
  const down = statuses[statuses.length - 1];
  assert.strictEqual(down.connected, false);
  assert.strictEqual(down.stale, true);
  assert.strictEqual(down.neverAnswered, true, 'status must say the radio never answered');
  const line = logs.find((l) => /not answered/i.test(l));
  assert.ok(line, 'expected a never-answered log line, got: ' + logs.join(' | '));
  assert.ok(/baud/i.test(line) && /COM5/.test(line) && /cable/i.test(line), line);
  assert.ok(!logs.some((l) => /dropped|no longer reachable/i.test(l)), logs.join(' | '));
  assert.ok(down.advice && /baud/i.test(down.advice), 'status carries the advice for the app notice');
  transport.emit('close');
});

test('radio answered, then went silent: keeps the link-lost report', () => {
  const { rig, transport, codec, logs, statuses } = serialRig();
  transport.emit('connect');
  clock += 1000;
  codec.emit('frequency', 14074000);
  goStale(rig);
  const down = statuses[statuses.length - 1];
  assert.strictEqual(down.connected, false);
  assert.strictEqual(down.stale, true);
  assert.ok(!down.neverAnswered, 'a radio that answered is a lost link');
  assert.ok(logs.some((l) => /treating the radio link as DOWN/.test(l)), logs.join(' | '));
  assert.ok(!logs.some((l) => /not answered since/i.test(l)), logs.join(' | '));
  transport.emit('close');
});

test('answered in an earlier session, port reopened, no reply since: never answered', () => {
  const { rig, transport, codec, statuses } = serialRig();
  transport.emit('connect');
  codec.emit('frequency', 14074000);
  transport.emit('close');
  clock += 5000;
  transport.emit('connect');
  goStale(rig);
  assert.strictEqual(statuses[statuses.length - 1].neverAnswered, true);
  transport.emit('close');
});

test('main.js shows the never-answered line instead of "USB/serial dropped"', () => {
  const src = readSrc(path.join(__dirname, '..', 'main.js'));
  const i = src.indexOf("'[CAT] RADIO LINK LOST — the rig is no longer reachable (USB/serial dropped?). '");
  assert.ok(i > 0, 'link-lost line still present');
  const block = src.slice(i - 1200, i + 2600);
  assert.ok(/s\.neverAnswered/.test(block), 'the link-lost branch checks s.neverAnswered');
  assert.ok(/s\.advice/.test(block), 'and shows the advice');
});

Date.now = realNow;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
