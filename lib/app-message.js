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
    return { warn: !!data.warn, sticky: !!data.sticky, duration: data.duration || 5000 };
  }

  return { look, noticeOptions, DEFAULT_MS };
});
