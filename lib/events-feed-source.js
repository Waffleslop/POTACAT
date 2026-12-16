'use strict';
/**
 * Where the events feed comes from.
 *
 * Normally https://potacat.com/events/active.json. POTACAT_EVENTS_URL replaces
 * it for a preview: another https URL, a file:// URL, or a plain file path
 * (absolute, or relative to the folder POTACAT was started from). A preview
 * feed is read on launch and on every refetch like the real one, but it never
 * reads or writes the events cache, so a profile used for a preview goes back
 * to the real feed as soon as the variable is gone. Run it in its own profile
 * (`npm start -- --user-data-dir=<dir>`): see docs/events-feed-preview.md.
 *
 * Anything else (http://, an empty value) is refused and the real feed is used,
 * with a line in the log saying so.
 *
 * Pure: main.js passes process.env.POTACAT_EVENTS_URL and process.cwd().
 */

const path = require('path');
const { fileURLToPath } = require('url');

const DEFAULT_EVENTS_URL = 'https://potacat.com/events/active.json';

/**
 * The one rule for a preview source, shared by the events feed and the Cloud
 * announcements poll (lib/cloud-announcements.js).
 * @param {string|undefined} value  the environment variable's value
 * @param {string} [cwd]            folder a relative path is read from
 * @param {{ defaultUrl: string, envName: string }} opts
 * @returns {{ kind: 'default'|'https'|'file', url?: string, file?: string, preview: boolean, error?: string }}
 */
function resolveFeedSource(value, cwd, opts) {
  const { defaultUrl, envName } = opts;
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return { kind: 'default', url: defaultUrl, preview: false };
  if (/^https:\/\//i.test(v)) return { kind: 'https', url: v, preview: true };
  if (/^file:\/\//i.test(v)) {
    try { return { kind: 'file', file: fileURLToPath(v), preview: true }; }
    catch (e) { return { kind: 'default', url: defaultUrl, preview: false, error: `${envName} is not a usable file URL (${e.message})` }; }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    return { kind: 'default', url: defaultUrl, preview: false, error: `${envName} must be an https URL or a file path` };
  }
  return { kind: 'file', file: path.resolve(cwd || process.cwd(), v), preview: true };
}

/**
 * @param {string|undefined} value  POTACAT_EVENTS_URL
 * @param {string} [cwd]            folder a relative path is read from
 */
function resolveEventsFeedSource(value, cwd) {
  return resolveFeedSource(value, cwd, { defaultUrl: DEFAULT_EVENTS_URL, envName: 'POTACAT_EVENTS_URL' });
}

/** The one log line for a preview source. */
function previewLogLine(src) {
  if (!src || !src.preview) return '';
  return `[events] PREVIEW feed in use (POTACAT_EVENTS_URL): ${src.kind === 'file' ? src.file : src.url}. The events cache is not read or written.`;
}

module.exports = { resolveFeedSource, resolveEventsFeedSource, previewLogLine, DEFAULT_EVENTS_URL };
