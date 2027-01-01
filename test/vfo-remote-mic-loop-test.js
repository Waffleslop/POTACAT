// #1346 (OH7DSQ): driving a remote shack, the VFO window's PTT also built its
// local mic chain (mic -> TX EQ -> this PC's output), so the operator heard
// their own voice in the headset. In remote mode the press only keys: main
// sends the mic down the link (handleRemotePtt -> keyRemoteShack), the same
// as HOLD TO TALK. Source guard on renderer/vfo-popout.html pttStart.
'use strict';
const { readSrc } = require('./_src');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'vfo-popout.html'), 'utf8').replace(/\r\n/g, '\n');
const main = readSrc(path.join(root, 'main.js')).replace(/\r\n/g, '\n');

const start = html.indexOf('async function pttStart()');
assert.ok(start > 0, 'pttStart found');
const end = html.indexOf('\nfunction ', start + 10);
const fn = html.slice(start, end > 0 ? end : undefined);

// The remote branch comes before any microphone or audio context is opened.
const remoteAt = fn.indexOf('if (s.remoteShack) {');
const micAt = fn.indexOf('getUserMedia(');
const ctxAt = fn.indexOf('new AudioContext(');
assert.ok(remoteAt > 0, 'pttStart checks remote mode');
assert.ok(micAt > remoteAt && ctxAt > remoteAt, 'mic and audio context only after the remote check');

// The remote branch opens nothing: it ends at "} else {" with no mic or graph inside.
const elseAt = fn.indexOf('} else {', remoteAt);
const remoteBranch = fn.slice(remoteAt, elseAt);
assert.ok(elseAt > remoteAt, 'remote branch closes before the local chain');
for (const bad of ['getUserMedia', 'AudioContext', 'setSinkId', 'TxEqChain.wire', 'createMediaStreamSource']) {
  assert.ok(!remoteBranch.includes(bad), `remote branch must not use ${bad}`);
}
// Both the mic and the graph sit inside the else branch (the local radio).
const localBranch = fn.slice(elseAt, fn.indexOf('} catch (e) {', elseAt));
for (const need of ['getUserMedia', 'setSinkId', 'TxEqChain.wire']) assert.ok(localBranch.includes(need), `local branch keeps ${need}`);

// The key-down still happens for every press, after the try.
assert.ok(/\n  window\.api\.nakedPtt\(true\);/.test(fn), 'the press still keys');

// Main: in remote mode a VFO window press keys the shack, which opens the
// mic into the link.
assert.ok(/if \(isRemoteMode\(\)\) \{ keyRemoteShack\(state\); return; \}/.test(main), 'handleRemotePtt keys the shack in remote mode');
assert.ok(/remoteAudioClientWin\.webContents\.send\('rac-ptt', on\)/.test(main), 'keyRemoteShack opens the link mic');

console.log('vfo-remote-mic-loop-test: ok');
