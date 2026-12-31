#!/usr/bin/env node
'use strict';
// A DX cluster login that fails says why: in Settings > Spots, the terminal
// window and the log, and its dot is not green. The real client and the real
// main/spot-feeds.js run against a stand-in server on this computer. No real
// cluster is ever contacted.
// Run: node test/cluster-login-reason-test.js
const assert = require('assert');
const net = require('net');
const { DxClusterClient, NEEDS_PASSWORD, NOT_ACCEPTED, TRY_AGAIN, PASSWORD_WAIT_MS, PROMPT_SETTLE_MS = 1500 } = require('../lib/dxcluster');
const ClusterNodeStatus = require('../lib/cluster-node-status');
const { ownedValue, ownedValues } = require('../lib/owned-value');

const SPOT = 'DX de W3LPL:     14025.0  JA1ABC       CW 15 dB              1234Z\r\n';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10)) if (f()) return;
  assert.fail('never: ' + what);
}
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

/** A node: `onLine(sock, text, n)` for each line it gets, n counted from 1. */
async function withNode({ greet = 'login: ', onLine = (_s, _t, _n) => {} }, run) {
  const node = { got: [], connections: 0, socks: new Set() };
  const server = net.createServer((sock) => {
    node.connections++;
    node.socks.add(sock);
    let n = 0;
    sock.on('error', () => {});
    sock.on('data', (d) => {
      for (const t of d.toString().split('\r\n').filter(Boolean)) { node.got.push(t); onLine(sock, t, ++n); }
    });
    if (greet) sock.write(greet);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r()));
  try { await run(/** @type {any} */ (server.address()).port, node); } finally {
    for (const s of node.socks) s.destroy();
    await new Promise((r) => server.close(r));
  }
}
/** The real client, with its retry timer held so a test decides when it runs. */
function client() {
  const c = new DxClusterClient();
  const seen = { log: [], status: [], retries: 0 };
  c.on('log', (m) => seen.log.push(m));
  c.on('status', (s) => seen.status.push(s));
  c._scheduleReconnect = () => { seen.retries++; };
  return { c, seen };
}
const refuse = (words) => (sock) => { sock.write(words + '\r\n'); };

test('a plain node with no login check is green as soon as it connects, and stays so', async () => {
  await withNode({}, async (port) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('logged in', () => c._loggedIn);
    assert.strictEqual(c.ready, true);
    assert.deepStrictEqual([c.problem, seen.status.map((s) => s.connected), seen.log], ['', [true], []]);
    c.disconnect();
  });
});

test('a refused login: the node\'s words are kept, the dot stays off through the retries, five tries and no more', async () => {
  await withNode({ onLine: refuse('Sorry, W1AW is not registered here.') }, async (port, node) => {
    const { c, seen } = client();
    for (let i = 1; i <= 5; i++) {
      c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
      await until('ended ' + i, () => c._failedSessions === i);
      assert.strictEqual(c.ready, false);
      assert.ok(c.problem.startsWith('The node refused the login: "Sorry, W1AW is not registered here."'), c.problem);
      assert.ok(/"Login as:"/.test(c.problem) && !/"Password:"/.test(c.problem));
    }
    assert.deepStrictEqual([node.connections, seen.retries], [5, 4], 'the retry policy is as it was');
    assert.ok(c.problem.endsWith(TRY_AGAIN));
    assert.deepStrictEqual(seen.status.map((s) => s.connected).slice(1).filter(Boolean), [], 'never green again after the first refusal');
    assert.ok(seen.log.some((l) => /refused the login: Sorry/.test(l)) && seen.log.some((l) => /Gave up/.test(l)));
    c.disconnect();
    assert.strictEqual(c.problem, '');
  });
});

test('a password asked for after the callsign, and none set: said once, not green, nothing sent, no spot typed into the prompt', async () => {
  await withNode({ onLine: (s) => s.write('password: ') }, async (port, node) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('the prompt', () => c.problem);
    assert.strictEqual(c.problem, NEEDS_PASSWORD);
    assert.strictEqual(c.ready, false);
    assert.strictEqual(seen.status.at(-1).connected, false);
    assert.strictEqual(c.sendSpot({ frequency: '14025', callsign: 'K1ABC', comment: '' }), false);
    await wait(100);
    assert.deepStrictEqual(node.got, ['W1AW']);
    // The node hangs up and the next session is the same: still one log line, still an ordinary retry.
    for (const s of node.socks) s.destroy();
    await until('closed', () => seen.retries === 1);
    c.connect(c._target);
    await until('asked again', () => node.got.length === 2 && c._passwordAsked);
    assert.strictEqual(seen.log.filter((l) => l.includes(NEEDS_PASSWORD)).length, 1);
    c.disconnect();
  });
});

test('a node that asks for the password first and takes the callsign again: no complaint', async () => {
  await withNode({ greet: 'password: ', onLine: (s, _t, n) => { if (n === 1) s.write('W1AW de NODE >\r\n'); else s.write(SPOT); } }, async (port) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('logged in', () => c._loggedIn && c._sessionHealthy);
    assert.deepStrictEqual([c.ready, c.problem, seen.log], [true, '', []]);
    c.disconnect();
  });
});

test('a node that only asks for a password: said after a short wait', async () => {
  await withNode({ greet: 'password: ' }, async (port) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('the wait', () => c.problem === NEEDS_PASSWORD, PASSWORD_WAIT_MS + 2000);
    assert.strictEqual(seen.status.at(-1).connected, false);
    c.disconnect();
  });
});

test('with the password set: green only once it is sent, and it works', async () => {
  await withNode({ onLine: (s, _t, n) => s.write(n === 1 ? 'password: ' : SPOT) }, async (port, node) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'user1', password: 'hunter2' });
    await until('a spot', () => c._sessionHealthy);
    assert.deepStrictEqual(node.got, ['user1', 'hunter2']);
    assert.deepStrictEqual([c.ready, c.problem, seen.status.map((s) => s.connected)], [true, '', [false, true]]);
    c.disconnect();
  });
});

test('a wrong password: refused in words or asked again, and the password is never in the reason or the log', async () => {
  for (const [answer, check] of [
    ['Login failed for HUNTER2 (Hunter2)\r\n', (p) => p.includes('"Login failed for *** (***)"')],
    ['Login failed for hunter2\r\n', (p) => p.includes('"Login failed for ***"') && p.includes('"Login as:" and "Password:"')],
    ['\r\nlogin: ', (p) => p === NOT_ACCEPTED],
  ]) {
    await withNode({ onLine: (s, _t, n) => s.write(n === 1 ? 'password: ' : /** @type {string} */ (answer)) }, async (port, node) => {
      const { c, seen } = client();
      c.connect({ host: '127.0.0.1', port, callsign: 'user1', password: 'hunter2' });
      await until('the reason', () => c.problem);
      assert.ok(/** @type {Function} */ (check)(c.problem), c.problem);
      await wait(50);
      assert.strictEqual(c.ready, false);
      assert.deepStrictEqual(node.got, ['user1', 'hunter2'], 'sent once');
      assert.ok(!/hunter2/i.test(JSON.stringify([seen, c.problem])));
      c.disconnect();
    });
  }
});

test('a login that works after a refusal clears the reason and turns the dot on', async () => {
  let bad = true;
  await withNode({ onLine: (s) => s.write(bad ? 'Already connected\r\n' : SPOT) }, async (port) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('refused', () => seen.retries === 1);
    bad = false;
    c.connect(c._target);
    await until('a spot', () => c._sessionHealthy);
    assert.deepStrictEqual([c.ready, c.problem, seen.status.at(-1).connected], [true, '', true]);
    c.disconnect();
  });
});

const spotGoes = (c) => c.sendSpot({ frequency: '14025', callsign: 'K1ABC', comment: 'x' });
/** Sends each part as its own packet, `gap` ms apart. */
const packets = async (sock, parts, gap = 40) => { for (const p of parts) { sock.write(p); await wait(gap); } };

test('text that only ends like a prompt never holds back a spot: "Your last login: " in its own packet, a welcome line, half a line', async () => {
  for (const password of ['', 'hunter2']) {
    for (const parts of [
      ['Your last login: '],
      ['Welcome\r\n', 'Your last ', 'login: '],
      ['Hello, to change it use set/password:\r\n'],
      ['Hello\r\n', 'login: ', 'yesterday\r\n'],
      ['Hello\r\n', 'pass', 'word: ', 'not set\r\n'],
    ]) {
      await withNode({ onLine: (s, t, n) => { if (password && n === 1) s.write('password: '); else if (!t.startsWith('DX')) packets(s, parts); } }, async (port, node) => {
        const { c, seen } = client();
        c.connect({ host: '127.0.0.1', port, callsign: 'user1', password });
        await until('logged in', () => c._loggedIn);
        await wait(PROMPT_SETTLE_MS + 300);
        assert.deepStrictEqual([c.ready, c.problem, seen.log, spotGoes(c)], [true, '', [], true], JSON.stringify(parts));
        await until('the spot', () => node.got.some((t) => /^DX 14025/.test(t)));
        c.disconnect();
      });
    }
  }
});

test('a password prompt cut in two packets is still found, and a password typed in the terminal clears it on the next line', async () => {
  await withNode({ onLine: (s, t) => { if (t === 'W1AW') packets(s, ['pass', 'word: ']); if (t === 'typed') s.write('Hello W1AW\r\n'); } }, async (port) => {
    const { c, seen } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('the prompt', () => c.problem === NEEDS_PASSWORD);
    assert.strictEqual(spotGoes(c), false);
    c.sendCommand('typed');
    await until('clear', () => c.ready);
    assert.deepStrictEqual([c.problem, seen.status.at(-1).connected, spotGoes(c)], ['', true, true]);
    c.disconnect();
  });
});

test('once the node has talked after the login, a lone prompt may show but a spot still goes', async () => {
  await withNode({ onLine: (s, t) => { if (t === 'W1AW') packets(s, ['Hello W1AW\r\n', 'password: ']); } }, async (port) => {
    const { c } = client();
    c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
    await until('the prompt', () => c.problem === NEEDS_PASSWORD);
    assert.strictEqual(spotGoes(c), true);
    c.disconnect();
  });
});

test('a good login after a refusal counts at the node\'s own prompt or first ordinary line, not at the echo of the callsign', async () => {
  for (const hello of ['W1AW de NODE 31-Dec 1234Z >', 'Hello W1AW, this is NODE\r\n']) {
    let bad = true, sock = null;
    await withNode({ onLine: (s) => { sock = s; s.write(bad ? 'Already connected\r\n' : 'W1AW\r\n'); } }, async (port) => {
      const { c, seen } = client();
      c.connect({ host: '127.0.0.1', port, callsign: 'W1AW' });
      await until('refused', () => seen.retries === 1);
      bad = false; sock = null;
      c.connect(c._target);
      await until('the echo', () => sock && c._loggedIn);
      await wait(60);
      assert.strictEqual(c.ready, false, 'the echo proves nothing');
      /** @type {any} */ (sock).write(hello);
      await until('ready', () => c.ready, 1000);
      assert.deepStrictEqual([c.problem, seen.status.at(-1).connected, c._sessionHealthy], ['', true, false], 'and the retry history is not reset by it');
      c.disconnect();
    });
  }
});

test('an address that takes no connection: after five tries the reason says so', async () => {
  let dead = 0;
  await withNode({}, async (port) => { dead = port; }); // closed again: nothing listens there
  const { c } = client();
  for (let i = 1; i <= 5; i++) {
    c.connect({ host: '127.0.0.1', port: dead, callsign: 'W1AW' });
    await until('failed ' + i, () => c._failedSessions === i, 8000);
  }
  assert.strictEqual(c.problem, 'The node refused the connection. ' + TRY_AGAIN);
  c.disconnect();
});

test('main/spot-feeds.js: the reason reaches the log, the windows get it, ECHOCAT gets "not connected"', async () => {
  await withNode({ onLine: (s) => s.write('password: ') }, async (port) => {
    const log = [], sent = {}, echo = [];
    const windows = ownedValues(['main', 'jtcat', 'log', 'cluster', 'prop']);
    for (const w of ['main', 'log', 'cluster']) windows.set(w, { isDestroyed: () => false, webContents: { send: (ch, d) => { sent[w + ' ' + ch] = d; } } });
    const own = (v) => { const o = ownedValue(); o.set(v); return o; };
    const m = require('../main/spot-feeds')({
      windows, ctyOwner: ownedValue(), serverOwner: own({ running: true, broadcastClusterState: (on) => echo.push(on) }),
      settingsOwner: own({ myCallsign: 'W1AW', enableCluster: true, piAccess: true, clusterNodes: [{ id: 'n1', name: 'Node', host: '127.0.0.1', port, enabled: true }] }),
      currentEvents: () => [], resolveCallsign: () => null, qrz: {}, cwSpeeds: new Map(), _SPOT_HISTORY_CAP: 5, onAirCall: () => 'W1AW', panadapterWantsSource: () => false,
      notifyWatchlistSpot() {}, sendMergedSpots() {}, sendPropStatus() {}, updateRemoteSettings() {}, saveSettings() {}, sendCatLog: (s) => log.push(s),
    });
    m.connectCluster();
    const want = [{ id: 'n1', name: 'Node', host: '127.0.0.1', connected: false, problem: NEEDS_PASSWORD }];
    await until('the reason', () => sent['main cluster-status'] && sent['main cluster-status'].nodes[0] && sent['main cluster-status'].nodes[0].problem);
    assert.deepStrictEqual(sent['main cluster-status'], { nodes: want });
    assert.deepStrictEqual(sent['log cluster-status'], { nodes: want });
    assert.deepStrictEqual(sent['cluster cluster-popout-nodes'], want);
    assert.strictEqual(echo.at(-1), false);
    assert.ok(log.some((l) => l.includes(NEEDS_PASSWORD)), log.join('\n'));
    m.disconnectCluster();
  });
});

test('the row in Settings: the dot and one line of text, gone again when the login works', () => {
  const el = () => {
    const on = new Set(), kids = [];
    return { className: '', textContent: '', kids, on, classList: { toggle: (k, v) => { if (v) on.add(k); else on.delete(k); } }, appendChild: (k) => kids.push(k) };
  };
  const dot = el(), info = el();
  const item = { ownerDocument: { createElement: el }, querySelector: (q) => (q === '.node-status-dot' ? dot : q === '.node-item-info' ? info : info.kids.find((k) => '.' + k.className === q) || null) };
  ClusterNodeStatus.paint(item, undefined);
  assert.deepStrictEqual([[...dot.on], info.kids.length], [[], 0]);
  ClusterNodeStatus.paint(item, { connected: false, problem: NEEDS_PASSWORD });
  ClusterNodeStatus.paint(item, { connected: false, problem: NEEDS_PASSWORD });
  assert.deepStrictEqual([[...dot.on], info.kids.map((k) => k.textContent)], [['problem'], [NEEDS_PASSWORD]]);
  ClusterNodeStatus.paint(item, { connected: true, problem: '' });
  assert.deepStrictEqual([[...dot.on], info.kids[0].textContent], [['connected'], '']);
  assert.strictEqual(ClusterNodeStatus.words({ connected: false, problem: 'x' }), 'x');
  assert.deepStrictEqual([{ connected: true }, { connected: false }, { connected: false, problem: 'x' }].map(ClusterNodeStatus.suffix), ['', ' (offline)', ' (login problem)']);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok  ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e)); }
  }
  console.log(`\nCluster login reason: ${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
