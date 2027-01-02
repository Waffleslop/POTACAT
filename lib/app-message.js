// @ts-check
/**
 * The messages at the bottom right of the main window: how long one stays and how it looks (#1590).
 * A message stays for the time its caller asks for; one that is sticky stays until it is clicked. No time
 * asked for: DEFAULT_MS. The fade is timed to match, so the style sheet can never end a message early.
 * Dual-mode: require() in tests, window.AppMessage in the main window.
 */
(function (/** @type {any} */ root, /** @type {() => any} */ factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppMessage = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_MS = 2200;

  /**
   * @param {{ warn?: boolean, sticky?: boolean, long?: boolean, duration?: number }} [opts]
   * @returns {{ className: string, ms: number, fade: string }} ms: 0 = until it is clicked. fade: the animation's own length, '' = the style sheet's
   */
  function look(opts) {
    const o = opts || {};
    const asked = Number(o.duration) > 0 ? Number(o.duration) : 0;
    const long = !o.warn && !o.sticky && (o.long || asked > DEFAULT_MS); // the slower fade; a warning has its own
    return {
      className: 'log-toast' + (o.warn ? ' warn' : '') + (o.sticky ? ' sticky' : '') + (long ? ' long' : ''),
      ms: o.sticky ? 0 : asked || DEFAULT_MS,
      fade: asked && !o.sticky ? asked + 'ms' : '',
    };
  }

  /** What the main process sent ('app-notice') as showLogToast() options. @param {any} data */
  function noticeOptions(data) {
    return { warn: !!data.warn, sticky: !!data.sticky, keep: !!data.sticky, clears: !!data.clears, duration: data.duration || 5000 };
  }

  /**
   * The message to put back when a new one is over: one the main process said stays until it is clicked. Not when
   * the new one says it is settled (`clears`) or is one of these itself.
   * @param {any} shown the message on screen now @param {{ keep?: boolean, clears?: boolean }} [opts] the new one's @returns {any} null: none
   */
  function comesBack(shown, opts) {
    if (!shown || (opts && (opts.clears || opts.keep))) return null;
    return shown.keep ? shown : shown.under || null;
  }


  /** What the message says. Some senders call it `text` and mark a warning with kind: 'warn' (#1591). @param {any} data @returns {any} null: nothing to show */
  function notice(data) {
    const message = data && (data.message || data.text);
    return message ? { ...data, message, warn: !!data.warn || data.kind === 'warn' } : null;
  }

  return { look, notice, noticeOptions, comesBack, DEFAULT_MS };
});
