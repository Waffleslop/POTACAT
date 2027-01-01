'use strict';

// One source for what a CW macro's variables mean: the main window.
//
// It holds the activation, the contact list and the report boxes, so
// {MYSTATE}, {PARK}, {RST}, {NR}, {MYGRID}, {op_firstname} and {state} come
// from its cwVarContext (renderer/app.js) wherever the macro is pressed. The
// VFO window filled in only the call and the name, so "5NN {MYSTATE}" went out
// as "5NN" (#1483). The filling itself is CwBanks.expandVars, everywhere.
//
// The values are asked for at each send and never kept here. {NR} is the main
// window's contact count plus one, read then: asking uses no number up.
//
// Pure: the window and the clock are handed in.

const CwBanks = require('./cw-banks');

const ANSWER_MS = 1000;
const NO_GRID_TEXT = 'Not sent: the macro has {MYGRID} and no grid square is set in Settings > Station.';
const NO_ANSWER_TEXT = 'Not sent: the main POTACAT window did not answer. Try again.';

/**
 * Questions to the main window, matched to their answers.
 * @param {{ send: (id: number, call: string) => boolean }} o  false = no window
 */
function createAsker({ send, timeoutMs = ANSWER_MS }) {
  const waiting = new Map();
  let nextId = 1;
  return {
    /** The variables for `call`, or null when the window did not answer. */
    ask(call) {
      return new Promise((resolve) => {
        const id = nextId++;
        const timer = setTimeout(() => { waiting.delete(id); resolve(null); }, timeoutMs);
        waiting.set(id, (vars) => { clearTimeout(timer); waiting.delete(id); resolve(vars && typeof vars === 'object' ? vars : null); });
        let asked = false;
        try { asked = send(id, String(call || '')) !== false; } catch { /* the window went away */ }
        if (!asked) waiting.get(id)(null);
      });
    },
    answer(id, vars) { const done = waiting.get(id); if (done) done(vars); },
  };
}

/**
 * Text from an ECHOCAT device. {call}, {op_firstname} and {state} are filled
 * already (lib/cw-remote-expand.js). Text with none of the main window's
 * variables left in it is sent at once, as it always was. The rest waits for
 * the window's values. Texts leave in the order they came, and a Stop also
 * drops one that is still waiting. refused(why): it was not sent.
 * @param {{ ask: (call: string) => Promise<any>, log?: (line: string) => void }} o
 * @returns {{ send: (text: string, call: string, key: (text: string) => void, refused?: (why: string) => void) => Promise<void>, stop: () => void }}
 */
function createDeviceSender({ ask, log = () => {} }) {
  let tail = null;
  let stops = 0;
  return {
    send(text, call, key, refused = () => {}) {
      const needs = CwBanks.hasWindowVars(text);
      if (!needs && !tail) { key(text); return Promise.resolve(); }
      const mine = stops;
      const run = (tail || Promise.resolve()).then(() => (needs ? ask(call) : null)).then((vars) => {
        if (mine !== stops) return;
        if (!needs) { key(text); return; }
        if (!vars) { log('[CW] ' + NO_ANSWER_TEXT); refused(NO_ANSWER_TEXT); return; }
        const ex = CwBanks.expandVars(text, vars);
        if (ex.missing.length) { log('[CW] ' + NO_GRID_TEXT); refused(NO_GRID_TEXT); return; }
        if (ex.unknown.length) log('[CW] Left out of the macro, not a variable POTACAT knows: ' + ex.unknown.join(' '));
        if (ex.text) key(ex.text);
      }).catch((e) => log('[CW] macro not sent: ' + (e && e.message ? e.message : e)))
        .then(() => { if (tail === run) tail = null; });
      tail = run;
      return run;
    },
    stop() { stops++; },
  };
}

module.exports = { createAsker, createDeviceSender, NO_GRID_TEXT, NO_ANSWER_TEXT, ANSWER_MS };
