'use strict';
/**
 * JTCAT QSO state machine — extracted from main.js so it can be unit-tested
 * without spinning the full Electron app. Behavior is intentionally
 * matched to WSJT-X v2.6+ QSO sequencing; any deliberate departures are
 * called out inline.
 *
 * Phases for `reply` mode (we are answering THEIR CQ):
 *   reply       → we transmit "THEIRCALL MYCALL MYGRID"
 *   r+report    → we received their signal report; transmit "THEIRCALL MYCALL R+rpt"
 *   73          → exchange complete; courtesy 73 goes out, then done
 *   done        → terminal
 *
 * Phases for `cq` mode (we called CQ):
 *   cq          → calling CQ, watching for replies
 *   cq-report   → we got "MYCALL THEIRCALL GRID"; transmit "THEIRCALL MYCALL rpt"
 *   cq-rr73     → we got "MYCALL THEIRCALL R+rpt"; transmit "THEIRCALL MYCALL RR73"
 *   cq-r-report → compressed reply: they answered with a report, we transmit
 *                 "THEIRCALL MYCALL R+rpt" and wait for their RR73/RRR/73
 *   done        → terminal
 *
 * Busy station (they answered someone else): WSJT-X parity. When the
 * station you are calling replies to another operator, WSJT-X just KEEPS
 * CALLING — it does NOT auto-halt — bounded only by its Tx watchdog and
 * the operator's judgement. We mirror the keep-calling, bounded by the
 * per-phase TX cap below. The previous 'waiting' hold phase (v1.5.22) is
 * gone — Casey found the pause annoying and wanted WSJT-X behavior
 * (2026-06-12). A later 50 Hz "QRM guard" auto-halt (e4259ce) was a
 * POTACAT invention mis-attributed to WSJT-X and has been removed
 * (2026-06-29).
 *
 * When a QSO is logged (#807, Casey: "we should only log if we send a 73
 * or hey send a 73. That's the rule."): exactly when OUR RR73/RRR/73 starts
 * going out (main's tx-start dispatch asks txLogsQso), or when THEIR
 * RR73/RRR/73 for this QSO is received (onDone below), whichever is first,
 * once. WSJT-X raises its Log QSO prompt when it sends a message containing
 * 73 (User Guide 2.7.0, 11.2 Button Row, "Log QSO"); POTACAT logs at the
 * START of that transmission rather than after it, so a missed courtesy
 * cycle does not lose the log, and also on receipt of their 73-family
 * message. A QSO that breaks before any 73 is never logged.
 *
 * Departures from WSJT-X:
 *   - Also logs on receiving their RR73/RRR/73 (before our 73 goes out).
 *   - Hard per-phase TX cap: every decode cycle that does not advance the
 *     phase counts toward jtcatMaxQsoAttempts ("max transmissions of the
 *     same message"), whether the partner was heard or not. WSJT-X has no
 *     such cap — only its wall-clock Tx watchdog. Before 2026-07 the
 *     counter reset whenever the partner was heard, so a station that kept
 *     re-sending a non-advancing message (their grid, their report) hung
 *     the QSO forever (Chuck KQ4MHD's report). q._heardThisCycle survives
 *     purely to flavor the give-up message. When the cap trips with
 *     reports exchanged both ways the QSO still ends unlogged, with no 73
 *     sent; the operator is told, and Skip sends the 73 and logs it
 *     (canCloseoutQso / sendFinal73). Until #807 the cap logged and sent
 *     a 73 by itself.
 */

// Shared classifier/formatter (pure JS, dual-mode) — used for nonstandard-call
// bracket rules and callsign-shape checks. Safe here: no DOM/Electron deps.
const JtcatParser = require('../renderer/jtcat-parser');
// #1243: send the courtesy RR73/73 again when they repeat their closing message.
const Rr73Resend = require('./jtcat-rr73-resend');
// #685: which bands offer MSK144 Sh messages (2 m and up).
const Msk144Dials = require('./msk144-dials');

// ARRL Field Day exchange token: <transmitters><class>, 1–32 then A–F (e.g. 6A, 16C, 32F)
const FD_NTX_CLASS = '\\d{1,2}[A-F]';
const FD_SECTION = '[A-Z]{2,3}'; // ARRL/RAC section abbreviation (validated on the wire by the codec)

// Decodes render a hashed call in <brackets> ("<GB13COL>" — or "<...>" when
// unresolved). Strip the brackets before matching so a nonstandard partner
// still advances the QSO; "<...>" degrades to "..." which matches nothing.
function _normText(t) {
  return String(t || '').toUpperCase().replace(/[<>]/g, '');
}

// Courtesy legs (reply-side 73, CQ-side RR73, and both Field Day closers):
// the QSO ends when the courtesy message has actually been TRANSMITTED, not
// after a fixed count of decode cycles. Decode events arrive every period —
// our own TX period included — so "wait one cycle, then tear down" assumed
// the courtesy went out in the very next slot. It does not when the decode
// that advanced the QSO lands after that slot's TX has already started (a
// slow PC, the multi-pass decoder, FT4's 7.5 s cycle with no wait-for-decode
// path): the OLD message goes out once more, the two cycles pass, and the
// QSO is torn down with the 73 never sent (IK4IDF 2026-10-15: "to end the
// QSO I have to double-click the report to start the TX of 73", calling CQ
// and hunting alike). main.js stamps `q._txSentMsg` with the message that
// went out, at the one tx-start dispatch point (after every TX-block guard),
// so the leg holds the QSO open — TX armed, message intact — until that
// stamp names the courtesy message and the transmission has ended. Bounded,
// so a TX that can never go out (SWR latch, another engine owning the radio,
// operator TX off) still closes the QSO as before.
const COURTESY_MAX_WAIT_CYCLES = 4;
function _courtesyPending(q, engine, _qsoLog, label) {
  const sent = !!q.txMsg && q._txSentMsg === q.txMsg;
  if (sent && !(engine && engine._txActive)) return false;
  q._courtesyWaits = (q._courtesyWaits || 0) + 1;
  if (q._courtesyWaits > COURTESY_MAX_WAIT_CYCLES) {
    _qsoLog(`${label} never went out in ${COURTESY_MAX_WAIT_CYCLES} cycles — closing the QSO without it`);
    return false;
  }
  _qsoLog(sent
    ? `${label} on the air — waiting for it to finish`
    : `${label} wait (not transmitted yet — the last TX carried the previous message; cycle ${q._courtesyWaits} of ${COURTESY_MAX_WAIT_CYCLES})`);
  return true;
}

// The courtesy leg is about to close: our RR73/73 went out and the TX ended.
// With the setting on (deps.resendRr73, #1243) and their closing message
// repeated in this cycle, send the courtesy message again instead of closing
// (at most Rr73Resend.MAX_RESENDS per QSO; the QSO is not logged again).
function _resendCourtesy(q, results, setTxMsg, engine, deps, _qsoLog) {
  if (q._txSentMsg !== q.txMsg) return false; // it never went out: nothing to repeat
  const rep = Rr73Resend.resendInLeg(q, results, {
    enabled: !!deps.resendRr73,
    txOn: !(engine && engine._txEnabled === false),
    answersCallers: !!deps.answersCallers,
  });
  if (!rep) return false;
  setTxMsg(q.txMsg);
  _qsoLog(`resend courtesy (${q._rr73Resends} of ${Rr73Resend.MAX_RESENDS}): ${q.call} repeated "${Rr73Resend.closingPayload(rep.text)}", they did not copy "${q.txMsg}"; not logged again`);
  return true;
}

// Closing the courtesy leg: remember the slot it went out in, so a resend
// after the close (main.js watch, #1243) goes out in the same slot.
function _noteCloseSlot(q, engine) {
  if (engine && (engine._txSlot === 'even' || engine._txSlot === 'odd')) q._closeSlot = engine._txSlot;
}

/**
 * True when a decode is addressed TO us: first token is OUR call, and the
 * second is the partner's (when known). The old contains-both-calls matchers
 * were order-blind, so a decode of our OWN transmission ("AD9AR N3VD -11" —
 * an IC-7300 with MONI on loops TX audio back over USB and the decoder
 * happily decodes it) matched as the partner's response; the optional-R
 * report regex then read our own report back and auto-logged sent==rcvd with
 * no QSO actually completed (N3VD, 8-in-a-row, 2026-07-10). Their messages
 * to us are always "MYCALL THEIRCALL …", so anchoring the order is exact.
 */
function _addressedToUs(text, myCall, theirCall) {
  const tokens = _normText(text).trim().split(/\s+/);
  if (tokens[0] !== _normText(myCall)) return false;
  return !theirCall || tokens[1] === _normText(theirCall);
}

/**
 * A compound (DXpedition / multi-answer) message packs two QSOs into one
 * transmission: "K3SBP RR73; AI5MM <AF0E> -14". The sender's call appears
 * only in the SECOND half (hashed, in brackets), so a plain "our call then
 * theirs" match misses our half. Returns OUR half when it starts with our
 * call and the message came from the station we're working, else null.
 * WSJT-X Fox/Hound sends these, and so do ordinary operators running a
 * multi-answer mode (K3SBP 2026-09-26: AF0E's RR73 to us rode on his report
 * to AI5MM, and POTACAT kept sending R-02).
 */
function _compoundSegmentForUs(text, myCall, theirCall) {
  const t = _normText(text);
  if (t.indexOf(';') < 0) return null;
  const segs = t.split(';').map((s) => s.trim()).filter(Boolean);
  if (segs.length !== 2) return null;
  const me = _normText(myCall);
  const mine = segs.find((s) => s.split(/\s+/)[0] === me);
  if (!mine) return null;
  if (!theirCall) return mine;
  const them = _normText(theirCall);
  // Sender: the second half's second token ("B <SENDER> -NN"); our half's
  // second token also names them when our half is the report one.
  const sender = (segs[1].split(/\s+/)[1] || '');
  const mineSecond = (mine.split(/\s+/)[1] || '');
  const same = (a, b) => !!a && !!b && (a === b || a.split('/').includes(b) || b.split('/').includes(a));
  return (same(sender, them) || same(mineSecond, them)) ? mine : null;
}

// Directed message with WSJT-X bracket rules for nonstandard calls; falls back
// to the plain legacy form if the formatter refuses (e.g. both calls
// nonstandard — the codec would reject that TX anyway).
function _directedMsg(theirCall, myCall, payload) {
  return JtcatParser.formatDirectedMsg(theirCall, myCall, payload)
    || (theirCall + ' ' + myCall + ' ' + payload);
}

function formatReport(db) {
  const v = Math.round(db || 0);
  return v >= 0
    ? '+' + String(v).padStart(2, '0')
    : '-' + String(Math.abs(v)).padStart(2, '0');
}

function _reEsc(call) {
  return String(call || '').replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&');
}

function advanceJtcatQso(q, results, setTxMsg, onDone, deps) {
  if (!q || q.phase === 'done' || q.phase === 'idle') return;
  deps = deps || {};
  const engine = deps.engine || {};
  const log = deps.log || (() => {});
  const myCall = q.myCall;
  const _phaseBefore = q.phase;
  function _qsoLog(action, extra) {
    try {
      const head = `[JTCAT QSO] phase=${_phaseBefore}${q.phase !== _phaseBefore ? '->' + q.phase : ''} call=${q.call || '-'} mode=${q.mode} results=${results.length}`;
      log(extra ? `${head} ${action} ${extra}` : `${head} ${action}`);
    } catch { /* ignore log errors */ }
  }

  // ARRL Field Day uses a class+section exchange in place of grid/report and
  // exchanges no dB signal report, so the QSO is one message shorter in each
  // direction. Handled in dedicated functions to keep the (hardware-validated)
  // standard flow untouched. q.fd is set by the caller when FD mode is active;
  // q.myExch holds our own exchange, e.g. "2A EMA".
  if (q.fd) {
    if (q.mode === 'cq') return advanceFdCqQso(q, results, setTxMsg, onDone, engine, _qsoLog, deps.skipCall);
    return advanceFdReplyQso(q, results, setTxMsg, onDone, engine, _qsoLog);
  }

  // MSK144 (#685): its own profile, so nothing below can change for FT8/FT4/FT2.
  if (q.msk144) return advanceMsk144Qso(q, results, setTxMsg, onDone, deps, engine, _qsoLog);

  if (q.mode === 'cq') {
    // Courtesy RR73 leg — holds until the RR73 has actually been transmitted
    // (_courtesyPending), then tears down.
    if (q.phase === 'cq-rr73') {
      if (_courtesyPending(q, engine, _qsoLog, 'courtesy RR73')) return;
      if (_resendCourtesy(q, results, setTxMsg, engine, deps, _qsoLog)) return;
      _noteCloseSlot(q, engine);
      q.phase = 'done';
      if (engine) {
        engine._txEnabled = false;
        if (typeof engine.setTxMessage === 'function') engine.setTxMessage('');
        if (typeof engine.setTxSlot === 'function') engine.setTxSlot('auto');
      }
      _qsoLog('QSO done (courtesy RR73 sent)');
      return;
    }

    if (q.phase === 'cq') {
      // deps.skipCall lets the caller veto an answerer it has already worked.
      // Run mode needs this: without it a worked station answering a later CQ
      // gets worked again, so the band never actually "drains" and the pause
      // below could never trigger. A reply to us is `MYCALL THEIRCALL …`, so
      // their call is the second token. No skipCall (manual/hunt paths) keeps
      // the original take-the-first-answerer behavior.
      const skipCall = typeof deps.skipCall === 'function' ? deps.skipCall : null;
      let skipped = 0;
      const reply = results.find((d) => {
        const t = _normText(d.text);
        if (t.indexOf(myCall) < 0 || t.startsWith('CQ ')) return false;
        if (skipCall) {
          const their = t.split(/\s+/)[1];
          if (their && skipCall(their)) { skipped++; return false; }
        }
        return true;
      });
      if (!reply) {
        _qsoLog('no advance', skipped
          ? `(${skipped} answerer(s) already worked, skipped)`
          : `(no decode containing ${myCall} that isn't a CQ)`);
        return;
      }
      const replyNorm = _normText(reply.text);
      const m = replyNorm.match(
        new RegExp(myCall.replace(/[/]/g, '\\/') + '\\s+([A-Z0-9/]+)\\s+([A-R]{2}\\d{2})', 'i'),
      );
      // RR73 satisfies [A-R]{2}\d{2} but is not a grid (WSJT-X reserves it as
      // the impossible locator for exactly this reason) — a straggler RR73
      // from a finished QSO must not start a phantom new one.
      if (m && m[2].toUpperCase() !== 'RR73') {
        q.call = m[1];
        q.grid = m[2];
        const rpt = formatReport(reply.db);
        q.sentReport = rpt;
        q.txMsg = _directedMsg(q.call, myCall, rpt);
        q.phase = 'cq-report';
        if (engine && typeof engine.setRxFreq === 'function') engine.setRxFreq(reply.df);
        setTxMsg(q.txMsg);
        _qsoLog('advance to cq-report', `("${reply.text}" -> tx "${q.txMsg}")`);
        return;
      }
      // Compressed-reply variant (no Step-2 grid): some ops auto-sequence
      // straight to a signal report — "<MyCall> <TheirCall> <±NN>". We
      // ack with R+report (combines acknowledging their report with
      // sending our report of them) and jump straight to the courtesy
      // cycle. WSJT-X auto-sequencer does the same when its operator
      // disables Tx1. K3SBP report 2026-06-01 — KB2ELA sat there
      // sending -12 for a minute while we kept CQing because the
      // grid-only matcher above silently dropped them. The negative
      // lookbehind on `(?<!R)` keeps R+report decodes (Step 3 of the
      // standard flow) from being mis-classified as compressed Step 2.
      const text = replyNorm.trim();
      const parts = text.split(/\s+/);
      const isReport = parts.length >= 3
        && parts[0] === myCall.toUpperCase()
        && /^[+-]\d{2}$/.test(parts[2])
        && !/^R[+-]\d{2}$/.test(parts[2]);
      if (isReport) {
        q.call = parts[1];
        q.grid = '';
        q.report = parts[2];
        const ourRpt = formatReport(reply.db);
        q.sentReport = ourRpt;
        q.txMsg = _directedMsg(q.call, myCall, 'R' + ourRpt);
        // Not logged yet: our R+report is only half the exchange. They have
        // not heard our report until they answer it with RR73/RRR/73, the
        // same point the reply side logs at (droidbot2's log, 2026-11-01:
        // a station that never heard the R+report was in the log anyway).
        q.phase = 'cq-r-report';
        if (engine && typeof engine.setRxFreq === 'function') engine.setRxFreq(reply.df);
        setTxMsg(q.txMsg);
        _qsoLog('advance to cq-r-report (compressed reply, not logged until they confirm)', `("${reply.text}" -> tx "${q.txMsg}")`);
        return;
      }
      // Bare two-call reply — "<MyCall> <TheirCall>" with no grid and no
      // report. This is a NONSTANDARD-call station answering our CQ: type-4
      // and hash-first type-1 messages have no room for a locator, so their
      // Tx1 is just the two calls (WSJT-X model QSO: "<PJ4/K1ABC> W9XYZ").
      // Standard stations always send a grid or report, so this branch only
      // fires for them. Advance exactly like a grid reply, with grid unknown.
      const isBare = parts.length === 2
        && parts[0] === myCall.toUpperCase()
        && JtcatParser.looksLikeCallsign(parts[1]);
      if (isBare) {
        q.call = parts[1];
        q.grid = '';
        const rpt = formatReport(reply.db);
        q.sentReport = rpt;
        q.txMsg = _directedMsg(q.call, myCall, rpt);
        q.phase = 'cq-report';
        if (engine && typeof engine.setRxFreq === 'function') engine.setRxFreq(reply.df);
        setTxMsg(q.txMsg);
        _qsoLog('advance to cq-report (bare nonstandard reply)', `("${reply.text}" -> tx "${q.txMsg}")`);
        return;
      }
      _qsoLog('no advance', `(decode "${reply.text}" matched ${myCall} but didn't parse <call> <grid>, <call> <±NN>, or bare <call>)`);
      return;
    }

    if (q.phase === 'cq-r-report') {
      // Compressed reply: we sent R+report and wait for their confirmation.
      const resp = results.find((d) => _addressedToUs(d.text, myCall, q.call));
      if (!resp) {
        _qsoLog('no advance', `(no decode addressed ${myCall} ${q.call})`);
        return;
      }
      const t = _normText(resp.text);
      if (/\s(RR73|RRR|73)\s*$/.test(t)) {
        q.txMsg = _directedMsg(q.call, myCall, '73');
        q.phase = 'cq-rr73';
        q._closeOn = Rr73Resend.closingPayload(resp.text);
        setTxMsg(q.txMsg);
        onDone();
        _qsoLog('advance to courtesy 73 + log (compressed reply confirmed)', `("${resp.text}" -> tx "${q.txMsg}")`);
        return;
      }
      // Their report again: they did not hear our R+report yet. Keep sending it.
      q._heardThisCycle = true;
      _qsoLog('heard but no advance', `(decode "${resp.text}" — waiting for RR73/RRR/73)`);
      return;
    }

    if (q.phase === 'cq-report') {
      // Addressed-to-us only — an order-blind contains-both-calls match let
      // our own echoed TX ("THEIRCALL MYCALL -NN") advance and log here.
      const resp = results.find((d) => _addressedToUs(d.text, myCall, q.call));
      if (!resp) {
        _qsoLog('no advance', `(no decode addressed ${myCall} ${q.call})`);
        return;
      }
      const rptM = _normText(resp.text).match(/R?([+-]\d{2})/);
      if (!rptM) {
        q._heardThisCycle = true;
        _qsoLog('heard but no advance', `(decode "${resp.text}" had no R-report yet)`);
        return;
      }
      q.report = rptM[1];
      q.txMsg = _directedMsg(q.call, myCall, 'RR73');
      q.phase = 'cq-rr73';
      q._closeOn = Rr73Resend.closingPayload(resp.text);
      setTxMsg(q.txMsg);
      // Not logged here: the log happens when the RR73 goes on the air
      // (txLogsQso, #807). Halting before it goes out leaves it unlogged.
      _qsoLog('advance to cq-rr73 (logs when the RR73 goes out)', `("${resp.text}" -> tx "${q.txMsg}")`);
      return;
    }
    return;
  }

  // --- Reply mode ---
  const theirCall = q.call;

  if (q.phase === '73') {
    // Courtesy 73 leg — holds until the 73 has actually been transmitted.
    if (_courtesyPending(q, engine, _qsoLog, 'courtesy 73')) return;
    if (_resendCourtesy(q, results, setTxMsg, engine, deps, _qsoLog)) return;
    _noteCloseSlot(q, engine);
    q.phase = 'done';
    if (engine) {
      engine._txEnabled = false;
      if (typeof engine.setTxMessage === 'function') engine.setTxMessage('');
      if (typeof engine.setTxSlot === 'function') engine.setTxSlot('auto');
    }
    _qsoLog('QSO done (courtesy 73 sent)');
    return;
  }

  const resp = results.find((d) => {
    const t = _normText(d.text);
    // Hound: first-token-only. The fox's RR73 segment omits its own call
    // ("K3SBP RR73; W2ABC <KH7Z> -04") and its sign-off may be the compound
    // form while we track the base call — requiring token[2]==theirCall
    // would drop both. Own echoes still can't pass: our hound TX starts
    // with the FOX's call, never ours.
    if (q.hound) {
      if (t.indexOf(';') >= 0) return t.split(';').some((s) => _addressedToUs(s, myCall, null));
      return _addressedToUs(t, myCall, null);
    }
    // A compound message from our partner: only its half for us counts.
    if (t.indexOf(';') >= 0) return !!_compoundSegmentForUs(t, myCall, theirCall);
    // Addressed-to-us only (see _addressedToUs) — with Skip Grid our own
    // echoed opener "THEIRCALL MYCALL -NN" carries a report and would
    // otherwise advance the reply phase with our own report as theirs.
    return _addressedToUs(t, myCall, theirCall);
  });
  if (!resp) {
    // No decode for us. Are they working someone else? WSJT-X parity:
    // keep calling them anyway (tail-end) — WSJT-X does NOT auto-halt when
    // the DX answers another op; it keeps transmitting until the operator
    // stops or its Tx watchdog fires. We bound it with the per-phase TX cap
    // (jtcatMaxQsoAttempts) instead — every non-advancing cycle counts,
    // busy or silent. (The old 50 Hz "QRM guard" abort was a POTACAT
    // invention, not real WSJT-X behavior — removed 2026-06-29.)
    const busy = results.find((d) => {
      const t = _normText(d.text);
      if (t.startsWith('CQ ')) return false;
      if (t.indexOf(myCall) >= 0) return false;
      const parts = t.split(/\s+/);
      return parts.length >= 2 && parts[1] === theirCall;
    });
    if (busy) {
      const otherStation = _normText(busy.text).split(/\s+/)[0] || '';
      _qsoLog('no advance', `(${theirCall} is working ${otherStation || 'another station'} — still calling)`);
      return;
    }
    _qsoLog('no advance', `(no decode containing ${myCall}+${theirCall} -- decoder probably missed their reply this cycle)`);
    return;
  }
  let text = _normText(resp.text);

  // Hound mode: a Fox dual message packs two QSOs into one transmission —
  // "K1ABC RR73; W9XYZ <KH1/KH7Z> -08". Parse only OUR segment so the other
  // hound's report/RR73 can't advance our QSO.
  if (q.hound && text.indexOf(';') >= 0) {
    const seg = text.split(';').map((s) => s.trim()).find((s) => s.indexOf(myCall) >= 0) || '';
    if (!seg) {
      _qsoLog('no advance', '(fox dual message not addressed to us)');
      return;
    }
    text = seg;
  } else if (text.indexOf(';') >= 0) {
    // Not a hound: our half of a compound message (matched above).
    text = _compoundSegmentForUs(text, myCall, theirCall) || text;
  }

  if (q.phase === 'reply') {
    // Hound: fox can jump straight to RR73 (we missed the report cycle, or a
    // dual-message pairing). Log and stop TX — hounds send NO 73 courtesy;
    // the fox has already moved on to the next caller.
    if (q.hound && /\bRR73\b/.test(text)) {
      onDone();
      _fdTeardown(q, engine);
      _qsoLog('hound QSO done (RR73 direct)', `("${resp.text}")`);
      return;
    }
    const rptM = text.match(/[R]?([+-]\d{2})/);
    if (!rptM) {
      _qsoLog('no advance', `(decode "${resp.text}" had no signal report yet)`);
      return;
    }
    q.report = rptM[1];
    const ourRpt = formatReport(resp.db);
    if (text.indexOf('R' + rptM[1]) >= 0 || text.indexOf('R+') >= 0 || text.indexOf('R-') >= 0) {
      // Their R+report acks a report we already sent (Skip Grid opener, or a
      // shortened flow) — preserve what we actually transmitted; only fall
      // back to a fresh estimate if we somehow never sent one.
      q.sentReport = q.sentReport || ourRpt;
      q.txMsg = _directedMsg(theirCall, myCall, 'RR73');
      q.phase = '73';
      q._closeOn = Rr73Resend.closingPayload(text);
      setTxMsg(q.txMsg);
      // Logged when the RR73 goes on the air (txLogsQso, #807), not here.
      _qsoLog('advance to 73 (logs when the RR73 goes out)', `("${resp.text}" had R-report -> tx "${q.txMsg}")`);
    } else {
      // We're about to transmit R+ourRpt — that IS our sent report.
      q.sentReport = ourRpt;
      q.txMsg = _directedMsg(theirCall, myCall, 'R' + ourRpt);
      q.phase = 'r+report';
      // Hound rule: when the Fox answers, the hound's TX moves to the
      // frequency the Fox called on (nominally 300–540 Hz) for the R+rpt leg.
      if (q.hound && engine && typeof engine.setTxFreq === 'function' && resp.df) {
        engine.setTxFreq(resp.df);
      }
      setTxMsg(q.txMsg);
      _qsoLog('advance to r+report', `("${resp.text}" -> tx "${q.txMsg}")`);
    }
    return;
  }

  if (q.phase === 'r+report') {
    if (/\bRR73\b/.test(text) || /\bRRR\b/.test(text) || /\s73$/.test(text)) {
      if (q.hound) {
        // Hound: log and stop — no 73 courtesy; the fox is already working
        // the next caller and a 73 would just waste a slot in the pileup.
        onDone();
        _fdTeardown(q, engine);
        _qsoLog('hound QSO done (RR73)', `("${resp.text}")`);
        return;
      }
      q.txMsg = _directedMsg(theirCall, myCall, '73');
      q.phase = '73';
      q._closeOn = Rr73Resend.closingPayload(text);
      setTxMsg(q.txMsg);
      if (!q._logged) onDone(); // their RR73/RRR/73 received: log now
      _qsoLog('advance to 73 + log (their 73 received)', `("${resp.text}" had RR73 -> tx "${q.txMsg}")`);
    } else {
      q._heardThisCycle = true;
      _qsoLog('heard but no advance', `(decode "${resp.text}" — still waiting for RR73)`);
    }
  }
}

function _fdTeardown(q, engine) {
  q.phase = 'done';
  if (engine) {
    engine._txEnabled = false;
    if (typeof engine.setTxMessage === 'function') engine.setTxMessage('');
    if (typeof engine.setTxSlot === 'function') engine.setTxSlot('auto');
  }
}

/**
 * Field Day, CQ side (we called "CQ FD MYCALL GRID"). Sequence:
 *   Tx1 CQ FD K1ABC FN42         (our opening CQ, built by caller)
 *   Tx2 K1ABC W9XYZ 6A WI        (answerer's exchange — we receive this)
 *   Tx3 W9XYZ K1ABC R 2B EMA     (our R + exchange — we send this; log here)
 *   Tx4 K1ABC W9XYZ RR73         (answerer confirms — we receive this)
 * No dB report is exchanged. Phases: cq → cq-rr73 → done.
 */
function advanceFdCqQso(q, results, setTxMsg, onDone, engine, _qsoLog, skipCall) {
  const myCall = q.myCall;

  if (q.phase === 'cq-rr73') {
    // We've sent our R+exchange and logged. Hold until it has actually been
    // transmitted, then close out (their RR73 in Tx4 needs no further
    // transmission from us).
    if (_courtesyPending(q, engine, _qsoLog, 'FD R+exchange')) return;
    _fdTeardown(q, engine);
    _qsoLog('FD QSO done (CQ side)');
    return;
  }

  if (q.phase === 'cq') {
    const reply = results.find((d) => {
      const t = (d.text || '').toUpperCase();
      return t.indexOf(myCall) >= 0 && !t.startsWith('CQ ')
        && !(typeof skipCall === 'function' && skipCall(_normText(t).trim().split(/\s+/)[1] || ''));
    });
    if (!reply) {
      _qsoLog('no advance', `(no FD reply containing ${myCall})`);
      return;
    }
    // Answerer's exchange: "MYCALL THEIRCALL <ntx><class> <section>" (no R)
    const re = new RegExp('^' + _reEsc(myCall) + '\\s+([A-Z0-9/]+)\\s+(' + FD_NTX_CLASS + ')\\s+(' + FD_SECTION + ')$', 'i');
    const m = (reply.text || '').toUpperCase().trim().match(re);
    if (!m) {
      _qsoLog('no advance', `(FD decode "${reply.text}" matched ${myCall} but not <call> <class> <section>)`);
      return;
    }
    q.call = m[1];
    q.theirClass = m[2];
    q.theirSection = m[3];
    q.theirExch = m[2] + ' ' + m[3];
    q.txMsg = q.call + ' ' + myCall + ' R ' + q.myExch;
    q.phase = 'cq-rr73';
    if (engine && typeof engine.setRxFreq === 'function') engine.setRxFreq(reply.df);
    setTxMsg(q.txMsg);
    onDone(); // both exchanges in hand — log now
    _qsoLog('advance to cq-rr73 + log (FD)', `("${reply.text}" -> tx "${q.txMsg}")`);
    return;
  }
}

/**
 * Field Day, S&P side (we answer someone's "CQ FD"). Sequence:
 *   Tx1 CQ FD K1ABC FN42         (their CQ)
 *   Tx2 K1ABC W9XYZ 6A WI        (our exchange — sent on QSO start by caller)
 *   Tx3 W9XYZ K1ABC R 2B EMA     (their R + exchange — we receive this)
 *   Tx4 K1ABC W9XYZ RR73         (we confirm — we send this; log as it goes out)
 * Phases: reply → 73 → done.
 */
function advanceFdReplyQso(q, results, setTxMsg, onDone, engine, _qsoLog) {
  const myCall = q.myCall;
  const theirCall = q.call;

  if (q.phase === '73') {
    if (_courtesyPending(q, engine, _qsoLog, 'FD courtesy 73')) return;
    _fdTeardown(q, engine);
    _qsoLog('FD QSO done (S&P side)');
    return;
  }

  const resp = results.find((d) => _addressedToUs(d.text, myCall, theirCall));
  if (!resp) {
    // WSJT-X parity: if they're working someone else, just keep calling
    // (no auto-halt — see the standard reply path).
    const busy = results.find((d) => {
      const t = (d.text || '').toUpperCase();
      if (t.startsWith('CQ ')) return false;
      if (t.indexOf(myCall) >= 0) return false;
      const parts = t.split(/\s+/);
      return parts.length >= 2 && parts[1] === theirCall;
    });
    if (busy) {
      const otherStation = (busy.text || '').toUpperCase().split(/\s+/)[0] || '';
      _qsoLog('no advance', `(${theirCall} is working ${otherStation || 'another station'} — still calling)`);
      return;
    }
    _qsoLog('no advance', `(no FD decode containing ${myCall}+${theirCall})`);
    return;
  }

  const text = (resp.text || '').toUpperCase();
  if (q.phase === 'reply') {
    // Their R + exchange: "MYCALL THEIRCALL R <ntx><class> <section>"
    const m = text.match(new RegExp('\\bR\\s+(' + FD_NTX_CLASS + ')\\s+(' + FD_SECTION + ')\\b'));
    if (m) {
      q.theirClass = m[1];
      q.theirSection = m[2];
      q.theirExch = m[1] + ' ' + m[2];
      q.txMsg = theirCall + ' ' + myCall + ' RR73';
      q.phase = '73';
      setTxMsg(q.txMsg);
      // Logged when the RR73 goes on the air (txLogsQso, #807).
      _qsoLog('advance to 73 (FD, logs when the RR73 goes out)', `("${resp.text}" -> tx "${q.txMsg}")`);
      return;
    }
    // They already rolled to RR73/RRR (we missed their R+exch) — still close out.
    if (/\bRR73\b/.test(text) || /\bRRR\b/.test(text)) {
      q.txMsg = theirCall + ' ' + myCall + ' 73';
      q.phase = '73';
      setTxMsg(q.txMsg);
      onDone();
      _qsoLog('advance to 73 + log (FD, late RR73)', `("${resp.text}" -> tx "${q.txMsg}")`);
      return;
    }
    q._heardThisCycle = true;
    _qsoLog('heard but no advance', `(FD decode "${resp.text}" — waiting for R+exchange)`);
    return;
  }
}

// ─── MSK144 profile (#685, spec docs MSK144_JTCAT_SPEC_2026-12-09 sections 1, 5, 8) ───
//
// Meteor scatter. The engine hands one decode batch per receive cycle holding
// every ping decoded in it (late ones from the cycle before included), and one
// ping copy is the whole message, so ANY decode in the batch advances.
// WSJT-X model QSO (vhf-features.adoc:283-288):
//   CQ K1ABC FN42 / K1ABC W9XYZ EN37 / W9XYZ K1ABC +02 / K1ABC W9XYZ R+03 /
//   W9XYZ K1ABC RRR / K1ABC W9XYZ 73
// RRR is the roger (never RR73). NA VHF contest form "R FN42" is accepted in
// place of the R-report (make-qso.adoc:156-166); their RR73 is accepted too.
// Unlike FT8's one-shot RR73, our RRR repeats each TX cycle until their 73 (or
// RRR/RR73) is heard, bounded by the profile cap: MS needs many overs for one
// ping. The QSO is logged when the RRR first goes out (txLogsQso), as for FT8.
// Then one courtesy 73; with "Tx until 73 is received" on, the 73 repeats
// until their 73 is heard, at most MSK144_TX_UNTIL_73_MAX transmissions.
// Sh messages (profile.sh): the R-report, RRR and 73 legs go out as
// "<HISCALL MYCALL> payload" (to, from: the pair the 12-bit hash is made of),
// the report snapped to the Sh set. Brackets are stripped by _normText, so a
// received Sh "<MYCALL HISCALL> R+03" reads like the standard message.
// Phases stay the FT8 names (UI and ECHOCAT know them): the CQ side's RRR and
// 73 legs are both 'cq-rr73', the reply side's both '73'; q._mskLeg says
// which ('rrr' or '73').

const MSK144_MAX_TRIES = 20;           // per phase (spec question 5)
const MSK144_TX_UNTIL_73_MAX = 10;     // WSJT-X vhf-features.adoc:327-333
const MSK144_SH_REPORTS = [-3, 0, 3, 6, 10, 13, 16]; // W/lib/genmsk40.f90:12-14
const MSK144_SNR_MIN = -8;             // mskrtd.f90:207-208
const MSK144_SNR_MAX = 24;

/**
 * The MSK144 profile for a QSO, or null for every other mode. main.js puts the
 * result on the QSO as q.msk144; its presence alone switches the profile.
 * @param {object} o { mode, band, sh, txUntil73, maxTries }
 *   sh        the operator's Sh setting; honoured only where shOffered(band)
 *   txUntil73 the operator's "Tx until 73 is received" setting
 *   maxTries  optional per-phase try cap (default MSK144_MAX_TRIES)
 */
function msk144Profile(o) {
  if (!o || String(o.mode || '').toUpperCase() !== 'MSK144') return null;
  const n = parseInt(o.maxTries, 10);
  return {
    band: String(o.band || ''),
    sh: !!o.sh && Msk144Dials.shOffered(o.band),
    txUntil73: !!o.txUntil73,
    maxTries: (Number.isFinite(n) && n >= 1) ? n : MSK144_MAX_TRIES,
  };
}

/** Per-phase try caps for this QSO: the MSK144 profile's, else the FT8 ones passed in. */
function tryCaps(q, caps) {
  const c = caps || {};
  if (q && q.msk144) {
    const m = q.msk144.maxTries || MSK144_MAX_TRIES;
    return { maxCq: m, maxQso: m };
  }
  return { maxCq: c.maxCq, maxQso: c.maxQso };
}

/** The roger word this QSO's partner owes us: RRR in MSK144, RR73 elsewhere. */
function rogerWord(q) {
  return q && q.msk144 ? 'RRR' : 'RR73';
}

/** Our report of a received MSK144 decode, clamped to the decoder's -8..+24. */
function msk144Report(db) {
  const v = Math.round(Number(db) || 0);
  return formatReport(Math.max(MSK144_SNR_MIN, Math.min(MSK144_SNR_MAX, v)));
}

/** A report snapped to the nearest Sh value (-03 +00 +03 +06 +10 +13 +16); a tie takes the lower. */
function snapShReport(db) {
  const v = Number(db) || 0;
  let best = MSK144_SH_REPORTS[0];
  for (const r of MSK144_SH_REPORTS) if (Math.abs(r - v) < Math.abs(best - v)) best = r;
  return formatReport(best);
}

/** "<HISCALL MYCALL> payload": an Sh message, the pair in "to from" order. */
function shMessage(theirCall, myCall, payload) {
  return '<' + String(theirCall || '').toUpperCase() + ' ' + String(myCall || '').toUpperCase() + '> ' + payload;
}

// One of our messages. shLeg: the R-report, RRR and 73 legs go out as Sh when the profile says so.
function _mskMsg(q, payload, shLeg) {
  if (shLeg && q.msk144 && q.msk144.sh) return shMessage(q.call, q.myCall, payload);
  return _directedMsg(q.call, q.myCall, payload);
}

// What a decode addressed to us says. Rank orders the legs so the furthest one
// in the batch wins (late pings of an earlier leg can share a batch with a new one).
const _MSK_RANK = { bare: 1, grid: 1, report: 2, rreport: 3, rgrid: 3, rrr: 4, rr73: 5, '73': 5 };
function _mskClassify(text, myCall, theirCall) {
  const t = _normText(text).trim().split(/\s+/);
  if (t.length < 2 || t[0] !== _normText(myCall)) return null;
  if (theirCall && t[1] !== _normText(theirCall)) return null;
  const rest = t.slice(2);
  let out = null;
  if (rest.length === 0) out = JtcatParser.looksLikeCallsign(t[1]) ? { kind: 'bare' } : null;
  else if (rest.length === 1) {
    const w = rest[0];
    if (w === 'RRR') out = { kind: 'rrr' };
    else if (w === 'RR73') out = { kind: 'rr73' };
    else if (w === '73') out = { kind: '73' };
    else if (/^[+-]\d{2}$/.test(w)) out = { kind: 'report', report: w };
    else if (/^R[+-]\d{2}$/.test(w)) out = { kind: 'rreport', report: w.slice(1) };
    else if (/^[A-R]{2}\d{2}$/.test(w)) out = { kind: 'grid', grid: w };
  } else if (rest.length === 2 && rest[0] === 'R' && /^[A-R]{2}\d{2}$/.test(rest[1]) && rest[1] !== 'RR73') {
    out = { kind: 'rgrid', grid: rest[1] };
  }
  if (!out) return null;
  out.call = t[1];
  out.rank = _MSK_RANK[out.kind];
  return out;
}

function _mskBest(results, myCall, theirCall) {
  let best = null;
  for (const d of results) {
    const c = _mskClassify(d.text, myCall, theirCall);
    if (c && (!best || c.rank > best.rank)) { best = c; best.d = d; }
  }
  return best;
}

// Close an MSK144 QSO: done, TX off, message cleared.
function _mskClose(q, engine, _qsoLog, why) {
  _noteCloseSlot(q, engine);
  _fdTeardown(q, engine);
  _qsoLog(`QSO done (${why})`);
}

// Holding a repeating leg (our RRR, or our 73 with Tx until 73): has one more
// transmission of q.txMsg gone out and ended since the last look? The engine's
// _lastTxPeriodKey (stamped at the tx-start dispatch, with q._txSentMsg) tells
// one transmission from the next. Returns 'counted', 'wait' (on the air, or not
// sent yet) or 'stuck' (TX has not carried it for COURTESY_MAX_WAIT_CYCLES).
function _mskTxTick(q, engine) {
  if (engine && engine._txActive) return 'wait';
  const key = (engine && engine._lastTxPeriodKey) || '';
  if (q._txSentMsg === q.txMsg && key && key !== q._mskCountedKey) {
    q._mskCountedKey = key;
    q._mskIdle = 0;
    return 'counted';
  }
  q._mskIdle = (q._mskIdle || 0) + 1;
  return q._mskIdle > COURTESY_MAX_WAIT_CYCLES ? 'stuck' : 'wait';
}

// Start a leg that repeats or waits for its own TX.
function _mskStartLeg(q, leg, payload, setTxMsg) {
  q._mskLeg = leg;
  q._mskSent = 0;
  q._mskIdle = 0;
  q._courtesyWaits = 0;
  q.txMsg = _mskMsg(q, payload, true);
  q.phase = q.mode === 'cq' ? 'cq-rr73' : '73';
  setTxMsg(q.txMsg);
}

function _mskLegs(q, best, setTxMsg, onDone, engine, _qsoLog) {
  const p = q.msk144;
  const txOff = !!(engine && engine._txEnabled === false);

  if (q._mskLeg === 'rrr') {
    if (best && best.rank >= 4) {
      // Their 73 (or RR73/RRR): the roger got through. Logged already if our
      // RRR went out; if it never did, their message logs it now.
      if (!q._logged) onDone();
      _mskStartLeg(q, '73', '73', setTxMsg);
      _qsoLog('advance to courtesy 73 (their ' + best.kind.toUpperCase() + ' received)', `("${best.d.text}" -> tx "${q.txMsg}")`);
      return;
    }
    if (txOff) { _mskClose(q, engine, _qsoLog, 'TX is off, RRR not repeated'); return; }
    const tick = _mskTxTick(q, engine);
    if (tick === 'counted') {
      q._mskSent++;
      if (q._mskSent >= p.maxTries) {
        _mskClose(q, engine, _qsoLog, `RRR sent ${q._mskSent} times, no 73 heard; TX stopped`);
        return;
      }
      _qsoLog('RRR again', `(${q._mskSent} of ${p.maxTries}, waiting for their 73)`);
      return;
    }
    if (tick === 'stuck') { _mskClose(q, engine, _qsoLog, `RRR not transmitted in ${COURTESY_MAX_WAIT_CYCLES} cycles`); return; }
    _qsoLog('RRR wait', best ? `(heard "${best.d.text}")` : '');
    return;
  }

  // Courtesy 73. First transmission: the FT8 rule (held until it has gone out).
  if (!q._mskSent) {
    if (_courtesyPending(q, engine, _qsoLog, 'courtesy 73')) return;
    if (!p.txUntil73 || q._got73) { _mskClose(q, engine, _qsoLog, 'courtesy 73 sent'); return; }
    if (txOff) { _mskClose(q, engine, _qsoLog, 'courtesy 73 sent, TX is off'); return; }
    q._mskSent = 1;
    q._mskCountedKey = (engine && engine._lastTxPeriodKey) || '';
    q._mskIdle = 0;
    _qsoLog('Tx until 73: 73 again', `(1 of ${MSK144_TX_UNTIL_73_MAX}, no 73 from ${q.call} yet)`);
    return;
  }
  // Tx until 73 is received.
  if (q._got73) { _mskClose(q, engine, _qsoLog, `their 73 heard after ${q._mskSent} of our 73s`); return; }
  if (txOff) { _mskClose(q, engine, _qsoLog, 'TX is off, 73 not repeated'); return; }
  const tick = _mskTxTick(q, engine);
  if (tick === 'counted') {
    q._mskSent++;
    if (q._mskSent >= MSK144_TX_UNTIL_73_MAX) {
      _mskClose(q, engine, _qsoLog, `Tx until 73: ${q._mskSent} tries, no 73 heard; TX stopped`);
      return;
    }
    _qsoLog('Tx until 73: 73 again', `(${q._mskSent} of ${MSK144_TX_UNTIL_73_MAX})`);
    return;
  }
  if (tick === 'stuck') { _mskClose(q, engine, _qsoLog, `73 not transmitted in ${COURTESY_MAX_WAIT_CYCLES} cycles`); return; }
}

function advanceMsk144Qso(q, results, setTxMsg, onDone, deps, engine, _qsoLog) {
  const myCall = q.myCall;
  const p = q.msk144;
  // The R-report we send: snapped to the Sh set when it goes out as Sh.
  const ourRReport = (db) => (p.sh ? snapShReport(db) : msk144Report(db));

  if (q.mode === 'cq' && q.phase === 'cq') {
    const skipCall = typeof deps.skipCall === 'function' ? deps.skipCall : null;
    let reply = null;
    for (const d of results) {
      if (_normText(d.text).startsWith('CQ ')) continue;
      const c = _mskClassify(d.text, myCall, null);
      if (!c || c.rank > 2) continue;
      if (skipCall && skipCall(c.call)) continue;
      reply = c; reply.d = d;
      break;
    }
    if (!reply) { _qsoLog('no advance', `(no answer to our CQ)`); return; }
    q.call = reply.call;
    if (engine && typeof engine.setRxFreq === 'function') engine.setRxFreq(reply.d.df);
    if (reply.kind === 'report') {
      // Compressed reply: they sent a report straight away. Our R-report next.
      q.grid = '';
      q.report = reply.report;
      q.sentReport = ourRReport(reply.d.db);
      q.txMsg = _mskMsg(q, 'R' + q.sentReport, true);
      q.phase = 'cq-r-report';
      setTxMsg(q.txMsg);
      _qsoLog('advance to cq-r-report', `("${reply.d.text}" -> tx "${q.txMsg}")`);
      return;
    }
    q.grid = reply.grid || '';
    q.sentReport = msk144Report(reply.d.db);
    q.txMsg = _mskMsg(q, q.sentReport, false);
    q.phase = 'cq-report';
    setTxMsg(q.txMsg);
    _qsoLog('advance to cq-report', `("${reply.d.text}" -> tx "${q.txMsg}")`);
    return;
  }

  const best = _mskBest(results, myCall, q.call);
  if (best && (best.kind === '73' || best.kind === 'rr73')) q._got73 = true;

  if (q.phase === 'cq-rr73' || q.phase === '73') {
    _mskLegs(q, best, setTxMsg, onDone, engine, _qsoLog);
    return;
  }

  if (!best) { _qsoLog('no advance', `(no decode addressed ${myCall} ${q.call})`); return; }

  // Their 73-family message: the QSO is complete from their side. Log, courtesy 73.
  const toCourtesy = () => {
    if (!q._logged) onDone();
    _mskStartLeg(q, '73', '73', setTxMsg);
    _qsoLog('advance to courtesy 73 + log (their ' + best.kind.toUpperCase() + ' received)', `("${best.d.text}" -> tx "${q.txMsg}")`);
  };
  // Their R-report or "R GRID": answer RRR (logs when it goes out).
  const toRoger = () => {
    if (best.kind === 'rreport') q.report = best.report;
    else if (!q.grid) q.grid = best.grid;
    if (best.kind === 'rgrid') q._mskContest = true;
    _mskStartLeg(q, 'rrr', 'RRR', setTxMsg);
    _qsoLog('advance to RRR (logs when it goes out)', `("${best.d.text}" -> tx "${q.txMsg}")`);
  };

  if (q.phase === 'cq-report') {
    if (best.rank >= 4) return toCourtesy();
    if (best.rank === 3) return toRoger();
    q._heardThisCycle = true;
    _qsoLog('heard but no advance', `("${best.d.text}", waiting for their R-report)`);
    return;
  }
  if (q.phase === 'cq-r-report' || q.phase === 'r+report') {
    if (best.rank >= 4) return toCourtesy();
    q._heardThisCycle = true;
    _qsoLog('heard but no advance', `("${best.d.text}", waiting for RRR)`);
    return;
  }
  if (q.phase === 'reply') {
    if (best.rank >= 4) return toCourtesy();
    if (best.rank === 3) {
      // Their R-report acks a report we sent with our opener, if any; the
      // contest "R GRID" exchanges no report (txLogsQso: q._mskContest).
      if (best.kind === 'rreport') q.sentReport = q.sentReport || msk144Report(best.d.db);
      return toRoger();
    }
    if (best.kind === 'report') {
      q.report = best.report;
      q.sentReport = ourRReport(best.d.db);
      q.txMsg = _mskMsg(q, 'R' + q.sentReport, true);
      q.phase = 'r+report';
      setTxMsg(q.txMsg);
      _qsoLog('advance to r+report', `("${best.d.text}" -> tx "${q.txMsg}")`);
      return;
    }
    _qsoLog('no advance', `("${best.d.text}" had no report yet)`);
  }
}

/**
 * Can Skip finish this QSO with a 73 (sendFinal73)? Also flags the retry
 * cap's "not logged" notice. True only when signal reports were exchanged BOTH ways:
 * reply-side r+report — we have their report (q.report) and transmitted ours
 * (q.sentReport); only their RR73 is missing. CQ-side cq-report does NOT
 * qualify (q.report is still null — sending RR73 would falsely acknowledge a
 * report we never received, and there is no complete QSO to log).
 * Hound excluded: the fox never acked our R+rpt, so the fox won't log —
 * logging locally manufactures a likely-busted contact against the
 * DXpedition log, and hounds send no 73 by design. FD excluded: its
 * post-log phases self-terminate, and a capped FD 'reply' has no received
 * exchange to log.
 */
function canCloseoutQso(q) {
  if (!q || q.fd || q.hound || !(q.report && q.sentReport)) return false;
  // CQ side, compressed reply: they sent their report, we sent R+report —
  // the same position as the reply side's r+report.
  if (q.mode === 'cq') return q.phase === 'cq-r-report';
  return q.mode === 'reply' && q.phase === 'r+report';
}

/**
 * Clicking a different station while a QSO is running abandons that QSO.
 * Log it only if it was already COMPLETE: their R-report arrived and our
 * RR73 went on the air ('cq-rr73' with _txSentMsg, #807). Holding their signal report is not enough. On the reply
 * side that is the moment we send R+report, and the QSO is only valid once
 * they acknowledge it with RR73/RRR. level_death / jgedmond 2026-10-31 to
 * 11-01: "JTCat will suddenly log the previous station even though we did
 * not finish a qso at all", every time, from the window and from GridTracker.
 * The completed case is normally logged on entry to 'cq-rr73' already, so
 * _logged keeps this from ever logging twice.
 */
function replaceLogsQso(q, newCall) {
  if (!q || !q.call || q._logged) return false;
  if (newCall && q.call.toUpperCase() === String(newCall).toUpperCase()) return false;
  // #807: complete means our RR73 actually went out (its TX start normally
  // logged it already; this catches a log that did not happen then). An
  // RR73 that was only queued is a QSO halted before the 73: not logged.
  return q.phase === 'cq-rr73' && txLogsQso(q, q._txSentMsg);
}

/**
 * What answering a new caller does to a QSO that is already running (#519).
 *   'keep' nothing to abandon: no QSO, it is over, it has no station yet (a
 *          CQ or Run shell), or the click is the same station again
 *   'log'  it was complete (replaceLogsQso): log it, then let it go
 *   'drop' it was unfinished: let it go, never log it
 */
function supersedeQso(q, newCall) {
  if (!q || !q.call || q.phase === 'done' || q.phase === 'idle') return 'keep';
  if (newCall && q.call.toUpperCase() === String(newCall).toUpperCase()) return 'keep';
  return replaceLogsQso(q, newCall) ? 'log' : 'drop';
}

/**
 * There is one transmitter, so a reply started from any surface supersedes
 * the QSO running on EVERY surface: the JTCAT window (and GridTracker, which
 * answers through it) holds one QSO, ECHOCAT and ECHOCAT Web hold another,
 * and both are advanced on every decode cycle. Clicking B in the window used
 * to leave a QSO with A that Hunt or the phone had started running on the
 * other surface: its auto-sequence kept going, and once the retry cap tripped
 * with reports exchanged both ways the closeout logged A and keyed a 73 to
 * A over the QSO with B (#519, two operators' reports 2026-10-31 to 11-01).
 *
 * `qsos` is { popout, remote }; `own` names the surface the click came from.
 * Returns one entry per QSO to let go: { surface, q, action, clear }. `clear`
 * is true for the other surface, whose object must be dropped now; the
 * click's own surface rebuilds its object in the reply handler.
 */
function supersedeRunningQsos(qsos, newCall, own) {
  const out = [];
  for (const surface of ['popout', 'remote']) {
    const q = qsos && qsos[surface];
    const action = supersedeQso(q, newCall);
    if (action === 'keep') continue;
    out.push({ surface, q, action, clear: surface !== own });
  }
  return out;
}

/**
 * Skip on a reply QSO the other station never answered abandons that station
 * instead of advancing the ladder. KB2UXB 2026-10-26: AA5SG never answered,
 * and two presses of Skip walked reply -> R-report -> RR73, putting an
 * exchange on the air that never happened. Only a QSO holding their report
 * has a next step to skip to; without it, Skip means "stop calling them".
 * Field Day keeps its own ladder.
 */
function skipAbandonsQso(q) {
  return !!q && q.mode === 'reply' && !q.fd && !q.report
    && (q.phase === 'reply' || q.phase === 'r+report');
}

/**
 * The operator's Skip to the 73 (from the window or the phone), on a QSO with
 * reports exchanged both ways whose RR73 never came: queue our 73 on the
 * existing courtesy-73 leg (holds until the 73 has gone out, then done +
 * engine teardown). Nothing is logged here: the 73 going on the air logs the
 * QSO (txLogsQso), like choosing Tx5 in WSJT-X (#807). Until #807 this was
 * closeoutStalledQso, which logged at once and was also run by the retry cap
 * on its own. Returns false (and does nothing) if the QSO is not eligible.
 */
function sendFinal73(q, setTxMsg, deps) {
  if (!canCloseoutQso(q)) return false;
  const log = (deps && deps.log) || (() => {});
  const from = q.phase;
  q.txMsg = q.msk144 ? _mskMsg(q, '73', true) : _directedMsg(q.call, q.myCall, '73');
  if (q.msk144) { q._mskLeg = '73'; q._mskSent = 0; q._mskIdle = 0; }
  // The CQ ladder's courtesy leg is 'cq-rr73' (it carries whatever courtesy
  // message is set); the reply ladder's is '73'.
  q.phase = q.mode === 'cq' ? 'cq-rr73' : '73';
  q._courtesyWaits = 0;
  setTxMsg(q.txMsg);
  log(`[JTCAT QSO] Skip: ${q.call} from ${from}, sending 73 (logs when it goes out)`);
  return true;
}

// The 73-family messages: sending one, or receiving one, completes a QSO.
const FINAL_PAYLOADS = ['RR73', 'RRR', '73'];

/**
 * Does the transmission now starting log this QSO? True when `message` is
 * OUR RR73 / RRR / 73 to this QSO's station, the QSO is not logged yet, and
 * there is an exchange to log (a report either way; Field Day: their
 * exchange). main.js calls it from the tx-start dispatch (jtcatNoteTxSent),
 * after every TX-block guard, for the window's QSO and the phone's. Reached
 * the same way whether the 73 came from the auto-sequence, Skip, or the
 * operator choosing that message: in every case "we send a 73" (#807).
 * Hounds never log on their own TX (they send no 73; the fox's RR73 logs).
 */
function txLogsQso(q, message) {
  if (!q || !q.call || !q.myCall || q._logged || q.hound) return false;
  if (q.phase === 'idle') return false;
  const t = _normText(message).trim().split(/\s+/);
  if (t.length !== 3 || FINAL_PAYLOADS.indexOf(t[2]) < 0) return false;
  if (t[0] !== _normText(q.call) || t[1] !== _normText(q.myCall)) return false;
  if (q.fd) return !!q.theirExch;
  // MSK144 NA VHF contest form ("R FN42", then RRR): grids only, no report.
  if (q.msk144 && q._mskContest) return true;
  return !!(q.report || q.sentReport);
}

/**
 * One give-up message builder shared by all four retry call sites in main.js
 * (popout/remote × single-engine/multi-slice) so the wording can't drift.
 * `kind` is 'abort' or 'unconfirmed'; `heard` flavors the abort (partner kept
 * transmitting vs went silent); `run` marks an unconfirmed QSO Run left.
 */
function giveUpMessage(o) {
  const call = o.call || 'partner';
  const roger = o.roger || 'RR73'; // rogerWord(q): RRR in MSK144
  // Reports were exchanged both ways but their RR73 never came: not logged,
  // no 73 sent (#807). Skip sends the 73 and logs it (jtcatTakeUnconfirmed).
  if (o.kind === 'unconfirmed') {
    return o.run
      ? `Not logged: ${call} never sent ${roger}. Calling CQ again.`
      : `Not logged: ${call} never sent ${roger}. Press Send 73 to log it.`;
  }
  if (o.phase === 'cq') return `CQ: no answer after ${o.max} calls — TX stopped.`;
  if (o.hound) return `Fox ${call} never confirmed after ${o.max} tries — TX stopped, not logged.`;
  return o.heard
    ? `QSO with ${call}: gave up after ${o.max} tries — exchange never completed. TX stopped, not logged.`
    : `QSO with ${call}: gave up after ${o.max} tries — no reply heard. TX stopped, not logged.`;
}

/**
 * Decide what to do when a QSO did NOT advance this decode cycle. Pure +
 * unit-tested so all four decode-handler call sites in main.js (popout +
 * remote, single-engine + multi-slice) share one policy.
 *
 * Hard per-phase cap: EVERY non-advancing cycle counts — heard or not.
 * (Until 2026-07 a heard partner reset the counter, so a station repeating
 * a non-advancing message hung the QSO forever — KQ4MHD.)
 *
 * @param {object} o
 * @param {string} o.phase     current QSO phase ('cq','cq-report','reply',…)
 * @param {number} o.txRetries cycles already spent in this phase
 * @param {number} o.maxCq     CQ-phase ceiling
 * @param {number} o.maxQso    in-QSO ceiling (settings.jtcatMaxQsoAttempts)
 * @param {boolean} o.runMode  Full Auto CQ run mode active for this owner?
 * @param {boolean} o.closeoutEligible  canCloseoutQso(q) — reports exchanged
 * @returns {{retries:number, action:'continue'|'abort'|'rearm', unconfirmed?:true}}
 *   continue → keep transmitting; abort → stop + notify (unlogged);
 *   rearm → drop this QSO and call CQ again (run mode only, in-QSO stall).
 *   `unconfirmed` (at the cap, reports exchanged both ways): the QSO still
 *   ends unlogged with no 73 sent (#807), and the operator is told so.
 */
function decideRetryOutcome(o) {
  const isCq = o.phase === 'cq';
  const retries = (o.txRetries || 0) + 1;
  // Run mode calls CQ indefinitely — never abort on the cq phase.
  if (isCq && o.runMode) return { retries: 0, action: 'continue' };
  const max = isCq ? o.maxCq : o.maxQso;
  if (retries >= max) {
    const out = { retries, action: (o.runMode && !isCq) ? 'rearm' : 'abort' };
    if (o.closeoutEligible) out.unconfirmed = true;
    return out;
  }
  return { retries, action: 'continue' };
}

/**
 * Should run mode stop calling CQ and just listen?
 *
 * Deliberately a sibling of decideRetryOutcome rather than a change to it:
 * that function's "cq + runMode → continue forever" rule is what keeps a CQ
 * from ever aborting, and it stays exactly as it was.
 *
 * BOTH conditions must hold. Unanswered CQs alone would pause on a busy band
 * where the operator is simply not being heard — stations are around, so
 * keeping the CQ going is right. No workable callers alone would pause during
 * a brief lull mid-pileup. It is the combination that means "drained".
 *
 * @param {object} o
 * @param {number} o.unansweredCqs   consecutive CQ transmissions with no answer
 * @param {number} o.maxUnanswered   settings.jtcatRunPauseAfter (0 = never pause)
 * @param {number} o.workableCallers unworked stations calling CQ in this cycle
 * @returns {{action:'continue'|'pause'}}
 */
function decideRunCqPause(o) {
  const max = o.maxUnanswered || 0;
  if (max <= 0) return { action: 'continue' };
  if ((o.unansweredCqs || 0) < max) return { action: 'continue' };
  if ((o.workableCallers || 0) > 0) return { action: 'continue' };
  return { action: 'pause' };
}

/**
 * Gate for the per-phase try counter: a "try" is a TRANSMISSION, not a
 * decode period. Decode events land every period — including the one we
 * transmitted in (whose reply window hasn't been heard yet) and periods
 * where TX was deferred/held — and counting each of those burned the cap
 * twice per QSO cycle: "tries 5" gave up after the 3rd transmission
 * (KQ4MHD 2026-08-04). Count exactly once per TX, on a LATER period so
 * that TX's reply window has been listened to first.
 *
 * @param {object} o
 * @param {string} o.periodKey            the period being evaluated (jtcatPeriodUtc)
 * @param {string} o.txPeriodKey          period of the engine's last real TX ('' = none yet)
 * @param {string} o.lastCountedTxPeriod  txPeriodKey already counted for this QSO
 * @returns {boolean} true when this evaluation should count a try
 */
function shouldCountRetry(o) {
  if (!o.txPeriodKey) return false;                        // never transmitted yet
  if (o.txPeriodKey === o.periodKey) return false;         // TX period's own decode — reply still pending
  if (o.txPeriodKey === o.lastCountedTxPeriod) return false; // this TX already counted
  return true;
}

/**
 * Does a decoded CQ satisfy a hunt filter?
 *
 * The text half is the original rule: 'all' takes any CQ, 'pota'/'sota'/'fd'
 * take the matching CQ modifier.
 *
 * The second half is why this moved out of main.js. POTA/SOTA hunt used to
 * require the decode to literally start "CQ POTA " / "CQ SOTA ", and most
 * activators simply call CQ — the modifier costs characters in a
 * 13-character message and buys the activator nothing, because their hunters
 * came from the spot page, not from the airwaves. So POTA hunt could sit
 * silent through an entire activation it was hearing perfectly (feature
 * request 2026-09-02). The spot list is the same authority a hunter uses by
 * hand, and POTACAT already has it open: a station spotted at a park who is
 * calling CQ on our band is an activator, whatever the message says.
 *
 * `spottedSigs` are the program SIGs (POTA/SOTA/WWFF/...) that the live spot
 * list places this caller at RIGHT NOW — the caller supplies them, so this
 * stays pure. An empty list means "not spotted", which leaves the original
 * text-only behaviour exactly as it was.
 *
 * 'event' (popout "Hunt: Event stations", offered only while an opted-in
 * checklist event is near its window) answers a CQ from a tracked-event
 * station the operator still needs — Route 66 On The Air, 13 Colonies. The
 * caller supplies `eventNeeded` from the same needed / new-slot / worked
 * classification the decode badge shows (lib/event-decode-match.js), so the
 * hunt and the badge can never disagree about who is still wanted. The CQ's
 * wording is irrelevant (an event station calls "CQ", "CQ NA", "CQ POTA" —
 * whatever it likes); being a CQ at all is not.
 *
 * @param {string} text            decoded message
 * @param {string} filterMode      'all' | 'pota' | 'sota' | 'fd' | 'event' | 'wanted-state' | 'wanted-country' | 'new-grid' | 'dx' | 'chase' | 'watchlist'
 * @param {object} [opts]
 * @param {string[]} [opts.spottedSigs]     SIGs this caller is spotted at
 * @param {boolean}  [opts.spottedEnabled]  false = text rule only (setting off)
 * @param {boolean}  [opts.eventNeeded]     this caller is a tracked-event
 *                                          station still needed (event mode)
 * @param {boolean}  [opts.stateWanted]     this caller is in a state still
 *                                          needed (wanted-state mode)
 */
function matchesHuntFilter(text, filterMode, opts) {
  const upper = String(text || '').toUpperCase();
  if (!upper.startsWith('CQ ')) return false;          // never answer a non-CQ
  const mode = filterMode || 'all';
  if (mode === 'all') return true;
  if (mode === 'pota' && upper.startsWith('CQ POTA ')) return true;
  if (mode === 'sota' && upper.startsWith('CQ SOTA ')) return true;
  // Field Day hunt (popout "Hunt: Field Day", seasonal): answer only CQ FD
  // callers — the popout turns jtcatFdMode on alongside, so the reply runs
  // the class+section exchange, not grid/report. Never spot-matched: Field
  // Day is not a spotting program.
  if (mode === 'fd') return upper.startsWith('CQ FD ');
  // Event hunt: the station, not the message, is what qualifies.
  if (mode === 'event') return !!(opts && opts.eventNeeded);
  // Wanted-state hunt (WAS, docs/worked-states-countries-plan.md): the
  // caller supplies `stateWanted` from lib/grid-state.js huntMayAnswer over
  // the worked roster — a CERTAIN state still needed on this band and mode,
  // or a straddling grid whose every state is needed; never a QRZ guess.
  if (mode === 'wanted-state') return !!(opts && opts.stateWanted);
  // Station-based targets (Casey 2026-11-02): main reads each from the flags
  // the decode already carries, the same ones the badges and highlights show.
  // 'wanted-country' = a DXCC still needed under the map's scope; 'dx' = any
  // other continent; 'chase' = whoever the Call dropdown names (everyone when
  // it names nobody); 'watchlist' = a station on the operator's watchlist.
  if (mode === 'wanted-country') return !!(opts && opts.countryWanted);
  // 'new-grid' = a grid not yet worked on this band and mode (level_death,
  // 2026-11-04): the decode's own newGrid flag, as its badge shows.
  if (mode === 'new-grid') return !!(opts && opts.gridWanted);
  if (mode === 'dx') return !!(opts && opts.isDx);
  if (mode === 'chase') return !!(opts && opts.chaseMatch);
  if (mode === 'watchlist') return !!(opts && opts.watched);
  if (mode !== 'pota' && mode !== 'sota') return false;
  const o = opts || {};
  if (o.spottedEnabled === false) return false;
  const want = mode === 'pota' ? 'POTA' : 'SOTA';
  return Array.isArray(o.spottedSigs) && o.spottedSigs.includes(want);
}

module.exports = {
  advanceJtcatQso,
  COURTESY_MAX_WAIT_CYCLES,
  matchesHuntFilter,
  formatReport,
  decideRetryOutcome,
  decideRunCqPause,
  shouldCountRetry,
  canCloseoutQso,
  sendFinal73,
  txLogsQso,
  skipAbandonsQso,
  replaceLogsQso,
  supersedeQso,
  supersedeRunningQsos,
  giveUpMessage,
  // MSK144 profile (#685)
  MSK144_MAX_TRIES,
  MSK144_TX_UNTIL_73_MAX,
  MSK144_SH_REPORTS,
  msk144Profile,
  tryCaps,
  rogerWord,
  msk144Report,
  snapShReport,
  shMessage,
};
