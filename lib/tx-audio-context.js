// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// A fresh transmit audio output for every JTCAT over (GitHub #1196).
//
// JTCAT's FT8/FT4 transmit audio and its Tune tone play through one Web Audio
// AudioContext with setSinkId(the rig's output). Until #1196 that context was
// built once and reused for every later over. On Linux, Chromium plays it
// through the PulseAudio API (pipewire-pulse). When the system mixer moved or
// broke POTACAT's stream, every later over keyed the radio with no audio until
// POTACAT was restarted: setSinkId with the same id does nothing, so nothing
// ever reopened the stream. SSTV already closes its context after each picture
// and recovers; FT8 did not.
//
// The rule here:
//   - After each over (and after a Tune), the context is closed and the next
//     one is built and given its sink WHILE IDLE (prebuild). The next over takes
//     a ready context, so the transmit start path pays nothing for the rebuild:
//     there is only about 360 ms between tx-start and source.start.
//   - An AudioContext 'error', a 'statechange' to 'interrupted' or an
//     unexpected 'closed', and a media devicechange mark the context dirty.
//     While idle that rebuilds it at once; during an over it waits for the over
//     to end (never cut a playing over).
//   - 'suspended' is not trouble. A new context can start suspended or report
//     it after setSinkId, and the start path resumes it. Until 1.14.11 it
//     counted, so each new output that reported it was rebuilt 250 ms later,
//     about four times a second with no end; the USB output reopened that often
//     and overs reached the radio seconds late (Xiegu G90 on a USB interface,
//     2026-12-17).
//   - Rebuilds for trouble while idle are capped: MAX_TROUBLE_REBUILDS in a row,
//     each waiting longer, then none until the next over or Tune, which builds
//     its own if the context is still dirty. No cause can make a rebuild loop.
//   - The first over after start-up builds its context on demand, exactly as
//     before. Nothing is opened for an operator who never transmits.
//   - The caller keeps its own setSinkId call on the start path: with a
//     prebuilt context on the same id it costs nothing, and its failure is
//     still the refusal (a configured output that will not open never falls back
//     to the default). This module never decides what is transmitted, when PTT
//     keys, or the TX level.
//
// Holders: the FT8 over ('ft8') and the Tune tone ('tune') share the context.
// It is closed only when nobody holds it, so a Tune and an over never cut each
// other.
//
// Pure: the AudioContext factory and the timer are handed in. Dual-mode: Node
// `require()` gets module.exports; the browser gets window.TxAudioContext.
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TxAudioContext = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // After an over ends (the release comes 150 ms after the last sample was
  // scheduled, and PTT is already released): a short pause so the device has
  // played out before the old stream closes. The gap to the next tx-start is
  // about 2 s for FT8, 1.8 s for FT4 and at least 0.6 s for FT2, so 100 ms plus
  // a build fits. An over that comes while the build is still running waits for
  // it, which is never longer than building on the start path.
  var REFRESH_AFTER_OVER_MS = 100;
  // A burst of devicechange events (a USB hub, a Bluetooth headset) rebuilds once.
  var REFRESH_AFTER_TROUBLE_MS = 250;
  // Trouble rebuilds in a row while idle before they stop until the next over,
  // and how long each later one waits (the first waits REFRESH_AFTER_TROUBLE_MS).
  var MAX_TROUBLE_REBUILDS = 3;
  var TROUBLE_BACKOFF_MS = [250, 2000, 10000];

  // Pure decision: does the next over need a context built now, on the start path?
  // Only when there is no usable one and nobody else is using the current one.
  function needsBuildNow(o) {
    o = o || {};
    if (!o.hasCtx || o.state === 'closed') return true;
    if (o.holders > 0) return false; // shared with a running Tune/over: never pull it out from under it
    return !!o.dirty;
  }

  // Pure decision: is this statechange trouble? Our own close is filtered by the
  // caller (the context is no longer current). 'running' is the normal state and
  // 'suspended' is not trouble: the start path resumes it (see the header).
  function isTroubleState(state) {
    return state === 'interrupted' || state === 'closed';
  }

  // Pure decision: how long to wait before trouble rebuild number n (0-based)
  // while idle; -1 = no more until the next over or Tune.
  function troubleDelayMs(n, firstMs) {
    if (!(n >= 0) || n >= MAX_TROUBLE_REBUILDS) return -1;
    if (n === 0) return firstMs != null ? firstMs : TROUBLE_BACKOFF_MS[0];
    return TROUBLE_BACKOFF_MS[Math.min(n, TROUBLE_BACKOFF_MS.length - 1)];
  }

  function create(opts) {
    opts = opts || {};
    var makeCtx = opts.create;
    var schedule = opts.schedule || function (fn, ms) { return setTimeout(fn, ms); };
    var cancel = opts.cancel || function (t) { clearTimeout(t); };
    var log = opts.log || function () {};
    var afterOverMs = opts.refreshAfterOverMs != null ? opts.refreshAfterOverMs : REFRESH_AFTER_OVER_MS;
    var afterTroubleMs = opts.refreshAfterTroubleMs != null ? opts.refreshAfterTroubleMs : REFRESH_AFTER_TROUBLE_MS;

    var st = {
      ctx: null,        // the context the next over gets
      pending: null,    // a context being prebuilt (sink not applied yet)
      building: null,   // Promise for that prebuild
      dirty: false,
      used: false,      // an over or Tune has run: only then prebuild
      sinkId: '',
      holders: {},
      timer: null,
      troubleRebuilds: 0, // idle rebuilds for trouble since the last over or Tune
      troubleCapLogged: false,
      stats: { created: 0, prebuilt: 0, onDemand: 0, closed: 0 },
    };

    function holderCount() { return Object.keys(st.holders).length; }

    function attach(ctx) {
      var onTrouble = function (why) {
        if (ctx !== st.ctx && ctx !== st.pending) return; // a retired context closing
        markDirty(why);
      };
      try {
        if (typeof ctx.addEventListener === 'function') {
          ctx.addEventListener('error', function () { onTrouble('error'); });
          ctx.addEventListener('statechange', function () {
            if (isTroubleState(ctx.state)) onTrouble('went ' + ctx.state);
          });
        }
      } catch (e) { /* a context without events still works; it just is not watched */ }
      return ctx;
    }

    function make() {
      var ctx = attach(makeCtx());
      st.stats.created++;
      return ctx;
    }

    function retire(ctx) {
      if (!ctx) return;
      st.stats.closed++;
      try {
        var p = ctx.close && ctx.close();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      } catch (e) { /* already closed */ }
    }

    function scheduleRefresh(ms) {
      if (st.timer) return;
      st.timer = schedule(function () { st.timer = null; refresh(); }, ms);
    }

    // Close the current context and build the next one with its sink, while idle.
    function refresh() {
      if (holderCount() > 0 || !st.used || st.building) return;
      var old = st.ctx;
      st.ctx = null;
      st.dirty = false;
      retire(old);
      var c;
      try { c = make(); } catch (e) {
        log('could not prebuild the transmit audio output (' + ((e && e.message) || e) + '); the next transmission opens one');
        return;
      }
      st.pending = c;
      var sink = st.sinkId;
      st.building = (async function () {
        if (sink && typeof c.setSinkId === 'function') {
          try { await c.setSinkId(sink); } catch (e) {
            // The start path's own setSinkId owns the refusal; nothing to do here.
          }
        }
        // Never await resume(): a resume that never settles must not hold up a transmission.
        try {
          if (c.state === 'suspended' && typeof c.resume === 'function') {
            var r = c.resume();
            if (r && typeof r.catch === 'function') r.catch(function () {});
          }
        } catch (e) {}
      })().then(function () {
        st.building = null;
        st.pending = null;
        st.ctx = c;
        st.stats.prebuilt++;
      });
      return st.building;
    }

    function markDirty(why) {
      if (!st.ctx && !st.pending) return;
      var wasDirty = st.dirty;
      st.dirty = true;
      // One line per cause, not one per event of a burst.
      if (!wasDirty || !st.troubleCapLogged) log('transmit audio output ' + why + '; a fresh output opens before the next transmission');
      if (holderCount() > 0) return;
      var wait = troubleDelayMs(st.troubleRebuilds, afterTroubleMs);
      if (wait < 0) {
        if (!st.troubleCapLogged) {
          st.troubleCapLogged = true;
          log('transmit audio output: ' + MAX_TROUBLE_REBUILDS + ' rebuilds in a row while idle; no more until the next transmission, which opens a fresh one');
        }
        return;
      }
      if (st.timer) return;
      st.troubleRebuilds++;
      scheduleRefresh(wait);
    }

    // The over (or Tune) starts. Returns the context to play on.
    async function acquire(holder, sinkId) {
      st.used = true;
      st.troubleRebuilds = 0;
      st.troubleCapLogged = false;
      if (typeof sinkId === 'string') st.sinkId = sinkId;
      if (st.building) await st.building;
      if (st.timer && holderCount() === 0 && st.dirty) { cancel(st.timer); st.timer = null; }
      if (needsBuildNow({ hasCtx: !!st.ctx, state: st.ctx && st.ctx.state, dirty: st.dirty, holders: holderCount() })) {
        retire(st.ctx);
        st.ctx = make();
        st.dirty = false;
        st.stats.onDemand++;
      }
      st.holders[holder] = true;
      return st.ctx;
    }

    // The over (or Tune) has ended. Once nobody holds the context it is closed
    // and the next one is prebuilt, off the transmit start path.
    function release(holder) {
      if (!st.holders[holder]) return false;
      delete st.holders[holder];
      if (holderCount() === 0) scheduleRefresh(afterOverMs);
      return true;
    }

    return {
      acquire: acquire,
      release: release,
      markDirty: markDirty,
      refresh: refresh,
      current: function () { return st.ctx; },
      isHeld: function (holder) { return holder ? !!st.holders[holder] : holderCount() > 0; },
      stats: function () { return Object.assign({}, st.stats); },
    };
  }

  return {
    create: create,
    needsBuildNow: needsBuildNow,
    isTroubleState: isTroubleState,
    troubleDelayMs: troubleDelayMs,
    MAX_TROUBLE_REBUILDS: MAX_TROUBLE_REBUILDS,
    REFRESH_AFTER_OVER_MS: REFRESH_AFTER_OVER_MS,
    REFRESH_AFTER_TROUBLE_MS: REFRESH_AFTER_TROUBLE_MS,
  };
});
