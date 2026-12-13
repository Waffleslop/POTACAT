'use strict';
/**
 * #1177: where does phone voice go missing before it reaches main?
 *
 * On the direct routes (Icom Network, SmartSDR direct, TCI, SCU-LAN10) the
 * ECHOCAT audio bridge (renderer/remote-audio.html) taps the phone's microphone
 * with an AudioWorklet (renderer/dax-tx-worklet.js) in a 24 kHz AudioContext:
 * one 128-sample quantum per message, about 187.5 a second, forwarded to main
 * over IPC. An IC-7300MK2 on the LAN got about 118 a second (63% of real time)
 * and main filled the rest with silence. Two places can lose them:
 *   1. the bridge's audio engine does not render every quantum (the worklet
 *      thread falls behind; missed quanta are never rendered later), or
 *   2. the worklet renders them all but the bridge window's main thread gets
 *      them late (a message backlog), and they arrive after the over.
 * The bridge counts both for each over and main logs one line with this.
 *
 * Inputs (all counts for one over, from PTT press to release in the bridge):
 *   wallMs     wall-clock length of the over in the bridge
 *   sampleRate the tap's AudioContext rate (24000)
 *   quantum    frames per worklet quantum (128)
 *   rendered   quanta the worklet rendered between the two edges
 *   posted     of those, quanta that had input and were posted
 *   delivered  messages the bridge's main thread got while the over lasted
 *   late       messages that reached it after the release (dropped)
 *   endLagMs   time from asking the worklet for its count at release to the
 *              answer arriving: how far the message queue ran behind
 */

const VERDICTS = {
  short: 'too short to judge',
  render: 'the bridge audio engine rendered short (worklet quanta missing): the audio thread, not the message path',
  input: 'the worklet ran but had no input for part of the over',
  backlog: 'the worklet rendered in full but the bridge window got the audio late (message backlog)',
  full: 'the bridge forwarded the audio at full rate; any shortfall is after the bridge',
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function pct(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

/** { verdict, expected, renderedPct, deliveredPct, line } for one over. */
function voiceTapOverSummary(s) {
  const o = s || {};
  const wallMs = num(o.wallMs);
  const rate = num(o.sampleRate) || 24000;
  const quantum = num(o.quantum) || 128;
  const rendered = num(o.rendered);
  const posted = num(o.posted);
  const delivered = num(o.delivered);
  const late = num(o.late);
  const endLagMs = num(o.endLagMs);
  const expected = (wallMs / 1000) * rate / quantum;
  const renderedPct = pct(rendered, expected);
  const deliveredPct = pct(delivered, expected);

  let verdict;
  if (expected < 50) verdict = 'short';             // under about a quarter second
  else if (rendered < expected * 0.9) verdict = 'render';
  else if (posted < rendered * 0.9) verdict = 'input';
  else if (delivered < expected * 0.9) verdict = 'backlog';
  else verdict = 'full';

  const line = `TX tap (#1177): ${(wallMs / 1000).toFixed(2)} s held; worklet rendered ${rendered} quanta`
    + ` (${expected > 0 ? renderedPct + '%' : '-'} of real time at ${rate} Hz), ${posted} with input;`
    + ` bridge forwarded ${delivered} (${expected > 0 ? deliveredPct + '%' : '-'}), ${late} arrived after release;`
    + ` message lag at release ${Math.round(endLagMs)} ms. ${VERDICTS[verdict]}`;
  return { verdict, expected, renderedPct, deliveredPct, line };
}

module.exports = { voiceTapOverSummary, VERDICTS };
