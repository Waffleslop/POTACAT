'use strict';
// #1174: a radio that loops TX audio back to the decoder (IC-7300 + MONI) hands
// us our own over. The echo guard drops a decode equal to the TX message, but
// HALT clears that message before the decode of the slot just sent arrives, so
// the echo showed as a received line. The engine now remembers what went on the
// air for that slot. Checks: the echo after HALT is dropped; another station in
// the same batch and in the next slot is shown; the memory ends with its slot.

const assert = require('assert');
const Module = require('module');

const origLoad = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'worker_threads') {
    return {
      Worker: class FakeWorker {
        on() {}
        postMessage() {}
        terminate() {}
      },
    };
  }
  return origLoad.apply(this, arguments);
};
const { Ft8Engine } = require('../lib/ft8-engine');
Module.prototype.require = origLoad;

const CYCLE = 15000;
const SLOT = 1800000000000 - (1800000000000 % (CYCLE * 2)); // an even FT8 slot start
const MSG = 'AD9AR N3VD -11';

const realNow = Date.now;
let fakeNow = 0;
Date.now = () => fakeNow;

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); } catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
}

function armedEngine() {
  const e = new Ft8Engine();
  e._running = true;
  e._txEnabled = true;
  e._mode = 'FT8';
  e._txMessage = MSG;
  e._txSamples = new Float32Array(4);
  e._txEncodedMsg = MSG;
  e._txEncodedFreq = e._txFreq;
  e._txEncodedShift = e._txShiftNow();
  e._txSlot = 'even';
  return e;
}

let jobId = 1000;
function decodeFor(e, periodStartMs, texts) {
  const id = ++jobId;
  e._decodeJobPeriods.set(id, periodStartMs);
  e._decodeJobSlots.set(id, 'even');
  let got = null;
  const fn = (d) => { got = d; };
  e.on('decode', fn);
  e._onWorkerMessage({
    type: 'decode-result',
    id,
    results: texts.map((text, i) => ({ text, db: -2, dt: 0.1, df: 300 + i * 400 })),
  });
  e.removeListener('decode', fn);
  return got ? got.results.map((r) => r.text) : null;
}

function sendOverThenHalt(e, fire) {
  let sent = null;
  e.on('tx-start', (p) => { sent = p.message; });
  fire();
  if (e._txEndTimer) { clearTimeout(e._txEndTimer); e._txEndTimer = null; }
  assert.strictEqual(sent, MSG, 'the over went out');
  e.txComplete();
  e.setTxMessage(''); // HALT, Cancel QSO and ECHOCAT halt all do this
}

try {
  // Boundary TX: the tick fires just before the slot, audio lands in it.
  check('boundary TX: own echo after HALT is dropped, other station shown', () => {
    const e = armedEngine();
    fakeNow = SLOT - 2;
    sendOverThenHalt(e, () => e._onTxBoundary());
    fakeNow = SLOT + CYCLE + 900; // that slot's decode arrives after HALT
    const shown = decodeFor(e, SLOT, [MSG, 'N3VD AD9AR R-05']);
    assert.deepStrictEqual(shown, ['N3VD AD9AR R-05']);
  });

  check('a genuine decode in the next slot is still shown', () => {
    const e = armedEngine();
    fakeNow = SLOT - 2;
    sendOverThenHalt(e, () => e._onTxBoundary());
    fakeNow = SLOT + 2 * CYCLE + 900;
    const shown = decodeFor(e, SLOT + CYCLE, ['N3VD AD9AR R-05', 'CQ W1AW FN31']);
    assert.deepStrictEqual(shown, ['N3VD AD9AR R-05', 'CQ W1AW FN31']);
  });

  check('the remembered message expires after its slot (same text later is shown)', () => {
    const e = armedEngine();
    fakeNow = SLOT - 2;
    sendOverThenHalt(e, () => e._onTxBoundary());
    for (const p of [SLOT + CYCLE, SLOT + 2 * CYCLE, SLOT + 4 * CYCLE]) {
      fakeNow = p + CYCLE + 900;
      assert.deepStrictEqual(decodeFor(e, p, [MSG]), [MSG], 'slot ' + (p - SLOT) / CYCLE);
    }
  });

  check('immediate (mid-slot) TX: the echo after HALT is dropped too', () => {
    const e = armedEngine();
    fakeNow = SLOT + 300;
    let fired = false;
    sendOverThenHalt(e, () => { fired = e.tryImmediateTx(); });
    assert.ok(fired);
    fakeNow = SLOT + CYCLE + 900;
    assert.deepStrictEqual(decodeFor(e, SLOT, [MSG, 'CQ W1AW FN31']), ['CQ W1AW FN31']);
  });

  check('no TX at all: nothing is filtered', () => {
    const e = new Ft8Engine();
    fakeNow = SLOT + CYCLE + 900;
    assert.deepStrictEqual(decodeFor(e, SLOT, [MSG]), [MSG]);
  });
} finally {
  Date.now = realNow;
}

console.log(`\njtcat-echo-after-halt: ${passed} passed`);
