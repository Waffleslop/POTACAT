// The supporter list, and the DXpeditions being announced, uploading and on the
// air, with the two Club Log requests that sat among them. Moved out of main.js
// as it was (no 'use strict': main.js has none). Started once by main.js, which
// hands it the owners of the variables below. The lists belong to
// this file; main.js asks for them with meta(), dials() and lastPayload().
const { jtcatDxpeditionDials } = require('../lib/dxpedition-dials');

module.exports = function startExpeditions({ windows, settingsOwner, serverOwner, app }) {
let win = null;
let settings = null;
let remoteServer = null;
let jtcatPopoutWin = null;
windows.watch('main', (w) => { win = w; });
settingsOwner.watch((s) => { settings = s; });
serverOwner.watch((rs) => { remoteServer = rs; });
windows.watch('jtcat', (w) => { jtcatPopoutWin = w; });

let donorCallsigns = new Set(); // supporter callsigns from potacat.com
let expeditionCallsigns = new Set(); // active DX expeditions from Club Log + danplanet iCal
let expeditionMeta = new Map(); // callsign -> { entity, startDate, endDate, description }

function fetchDonorList() {
  const https = require('https');
  const req = https.get('https://api.potacat.com/v1/supporters', (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const arr = JSON.parse(body);
        if (!Array.isArray(arr)) return;
        donorCallsigns = new Set(arr.map(cs => cs.toUpperCase()));
        if (win && !win.isDestroyed()) {
          win.webContents.send('donor-callsigns', [...donorCallsigns]);
        }
        if (remoteServer && remoteServer.running) {
          remoteServer.broadcastDonorCallsigns([...donorCallsigns]);
        }
      } catch { /* silently ignore parse errors */ }
    });
  });
  req.on('error', () => { /* silently ignore — no internet is fine */ });
}

// --- DX Expeditions (Club Log + potacat community feed) ---
//
// Two complementary sources:
//   - Club Log: callsigns that have uploaded logs in the last 7 days.
//     Signal = "this op is actually on the air right now."
//   - POTACAT community feed (Cloudflare Worker aggregator):
//     callsigns announced across DX-World, DXNews, NG3K. Signal =
//     "this op is planning to be / currently active per the
//     DXpedition press." Includes per-call metadata (title, link,
//     contributing sources for corroboration weight).
//
// Replaces the danplanet iCal path (lib/dxcal.js) which was very thin
// in coverage. The community feed picks up where the iCal didn't.

const POTACAT_DXP_FEED = 'https://dxpeditions.potacat.com/feeds/dxpeditions.json';

function fetchPotacatExpeditions() {
  return new Promise((resolve) => {
    const https = require('https');
    const req = https.get(
      POTACAT_DXP_FEED,
      { headers: { 'User-Agent': `POTACAT-Desktop/${app.getVersion ? app.getVersion() : '0'}` } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            // Schema v1: { version, generated, count, sources, records: [{ call, title, link, publishedAt, firstSeen, source }] }
            if (!parsed || !Array.isArray(parsed.records)) {
              resolve([]);
              return;
            }
            resolve(parsed.records);
          } catch {
            resolve([]);
          }
        });
      },
    );
    req.on('error', () => resolve([]));
    // Defensive timeout — the worker is fast (KV reads + edge cache) but
    // network can stall. 10s is generous; we'd rather have stale
    // expeditionCallsigns than a hung fetch.
    req.setTimeout(10000, () => { try { req.destroy(); } catch { /* noop */ } });
  });
}

// Derive a clean "entity" + structured fields from a worker record.
//
// Source-specific title/description shapes:
//   NG3K title:       "Country: <dates> -- CALL -- QSL via: MGR"
//   NG3K desc:        "<dates> -- Country -- CALL -- QSL: X -- Source: Y -- By <ops>; <bands>; <modes>; <ctx>"
//   DX-World title:   "CALL — Country" or "Country – CALL"
//   DX-World desc:    free-form first paragraph of the post
//   DXNews title:     "CALL Country. From DXNews.com"
//   DXNews desc:      first paragraph, "X will be active as CALL from <place>"
//
// NG3K's description is the most structured; the regex below pulls
// operator(s) / bands / modes / QSL info. For the other sources we hand
// the raw description to the renderer so it can still surface useful
// text on hover even without per-field parsing.
function _summarizePotacatRecord(rec) {
  const title = rec.title || '';
  const description = rec.description || '';
  let entity = '';

  // NG3K
  let m = title.match(/^([^:]+):\s*[^-]+--\s*[A-Z0-9/]+/);
  if (m) entity = m[1].trim();
  if (!entity) {
    m = title.match(/^[A-Z0-9/]+\s+[–—-]\s+(.+?)(?:,|$)/);
    if (m) entity = m[1].trim();
  }
  if (!entity) {
    m = title.match(/^[A-Z0-9/]+\s+(.+?)\.\s+From\s+DXNews/i);
    if (m) entity = m[1].trim();
  }

  // Structured pulls from NG3K description (best-effort, regex-based).
  let operators = '';
  let bands = '';
  let modes = '';
  let qsl = '';
  let dates = '';
  if (description) {
    // NG3K date field is the leading "Mar 25-May 31, 2026" before the
    // first "--". Captures month-day ranges within one line.
    const dm = description.match(/^([A-Z][a-z]+\s+\d+-[A-Z][a-z]+\s+\d+,?\s*\d{4})/);
    if (dm) dates = dm[1].replace(/\s*,\s*/, ', ');
    // "By <ops>" — the operator credit line. Stops at the first ";" or end.
    const om = description.match(/\bBy\s+([^;\.]+?)(?:[;\.]|$)/);
    // NG3K appends the location: "By LA6VM LA9DL LA7X fm Longyearbyen".
    if (om) operators = om[1].replace(/\s+fm\s+.*$/, '').trim();
    // QSL field — NG3K writes "QSL: X" or "QSL via: X".
    const qm = description.match(/QSL(?:\s+via)?:\s*([^-]+?)(?:--|$)/i);
    if (qm) qsl = qm[1].trim();
    // Bands string — NG3K shorthand like "HF", "40-6m", "160-6m". Look
    // for a token after operators that ends in 'm' or is "HF"/"VHF"/"UHF".
    const bm = description.match(/[;,]\s*((?:HF|VHF|UHF|160m|80m|40m|20m|17m|15m|12m|10m|6m|2m|\d+-\d+m))\s*[;,]/i);
    if (bm) bands = bm[1].trim();
    // Modes — comma/space separated list of standard mode names.
    const mm = description.match(/\b(CW|SSB|FM|AM|RTTY|FT8|FT4|JT65|PSK31|EME|SAT|DIGITAL)\b(?:[\s,]+\b(?:CW|SSB|FM|AM|RTTY|FT8|FT4|JT65|PSK31|EME|SAT|DIGITAL)\b){0,5}/);
    // Case-sensitive on purpose: NG3K writes modes in capitals, and its "fm"
    // means "from" ("fm Longyearbyen"), which the old /i flag read as FM.
    if (mm) modes = mm[0].replace(/\s+/g, ' ').trim();
  }

  return {
    // The feed supplies an entity of its own; use it when the title parse finds none.
    entity: entity || rec.entity || '',
    description,
    title,
    operators,
    bands,
    modes,
    qsl,
    dates,
    // Structured window for the Contests view. The feed declares start/end
    // (null as of 2026-10-07); until it fills them, NG3K's date text is parsed
    // (lib/dxpedition-contests.js). DX-World prose stays undated.
    ...(() => {
      if (rec.start) return { startDate: String(rec.start).slice(0, 10), endDate: String(rec.end || rec.start).slice(0, 10) };
      const w = require('../lib/dxpedition-contests').parseDxpDates(dates || (/ng3k/.test(rec.source || '') ? title : ''));
      return w ? { startDate: w.start, endDate: w.end } : { startDate: '', endDate: '' };
    })(),
    sources: rec.source || '',
    link: rec.link || '',
    aliasOf: rec.aliasOf || null,   // bare call split from a slash form (K0CD of FS/K0CD)
  };
}

// ── Club Log QSO upload (lib/clublog.js owns the pure builders) ──────────
// POTACAT's application API key is granted per-app by the Club Log team
// and must stay out of this public repo, so it's served by
// api.potacat.com and cached for the session. settings.clublogApiKey is
// a dev/self-host override.
let _clublogKeyCache = null;
function getClublogApiKey() {
  if (settings.clublogApiKey) return Promise.resolve(settings.clublogApiKey);
  if (_clublogKeyCache) return Promise.resolve(_clublogKeyCache);
  return new Promise((resolve) => {
    const https = require('https');
    const req = https.get('https://api.potacat.com/clublog-key', { timeout: 10000 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        let key = '';
        if (res.statusCode === 200) {
          try { key = String(JSON.parse(body).key || '').trim(); }
          catch { key = body.trim(); }
        }
        // A key is a short token — an HTML error page is not a key.
        if (key && key.length <= 128 && !/[<>\s]/.test(key)) { _clublogKeyCache = key; resolve(key); }
        else resolve('');
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.on('error', () => resolve(''));
  });
}

function postToClublog(url, contentType, body) {
  return new Promise((resolve) => {
    const https = require('https');
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) },
      timeout: 60000,
    }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => resolve({ status: 0, body: e.message }));
    req.write(body);
    req.end();
  });
}

// Realtime per-QSO uploads: lib/clublog-outbox.js (initClublogOutbox), #142.

function fetchClubLogExpeditions() {
  return new Promise((resolve) => {
    const https = require('https');
    const req = https.get('https://clublog.org/expeditions.php?api=1', (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const arr = JSON.parse(body);
          const cutoff = Date.now() - 7 * 24 * 3600000;
          const calls = [];
          for (const entry of arr) {
            const lastQso = new Date(entry[1] + 'Z').getTime();
            if (lastQso >= cutoff) calls.push(entry[0].toUpperCase());
          }
          resolve(calls);
        } catch { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
  });
}

// Which tracked DXpedition calls are being spotted (PSKReporter, RBN, DX
// cluster, POTA/SOTA/WWFF) — api.potacat.com's on-air collector, one request
// for every feed call. Feeds the Contests view's "on air" rows. Cached 5 min.
let _dxpActivity = { at: 0, calls: {} };
function fetchDxpeditionActivity() {
  if (Date.now() - _dxpActivity.at < 5 * 60 * 1000) return Promise.resolve(_dxpActivity.calls);
  return new Promise((resolve) => {
    const https = require('https');
    const req = https.get('https://api.potacat.com/v1/dxpeditions/spots.json',
      { headers: { 'User-Agent': `POTACAT-Desktop/${app.getVersion ? app.getVersion() : '0'}` }, timeout: 10000 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            if (res.statusCode === 200 && j && j.calls && typeof j.calls === 'object') _dxpActivity = { at: Date.now(), calls: j.calls };
          } catch { /* keep the last good copy */ }
          resolve(_dxpActivity.calls);
        });
      });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(_dxpActivity.calls));
  });
}

let _jtcatDxpDials = [];
function sendJtcatDxpeditions() {
  if (jtcatPopoutWin && !jtcatPopoutWin.isDestroyed()) jtcatPopoutWin.webContents.send('jtcat-dxpeditions', _jtcatDxpDials);
}

async function fetchExpeditions() {
  const [clubLogResult, potacatResult] = await Promise.allSettled([
    fetchClubLogExpeditions(),
    fetchPotacatExpeditions(),
  ]);

  const merged = new Set();
  const meta = new Map();

  // Club Log: bare callsigns of ops who uploaded logs in the last 7 days.
  // Tag each with source='clublog' in meta so the renderer can offer
  // per-source visibility toggles in the Spots dropdown alongside the
  // community-feed sources. POTACAT-side merge below may overwrite the
  // metadata with a richer entry; in that case we union the source list.
  if (clubLogResult.status === 'fulfilled') {
    for (const cs of clubLogResult.value) {
      const upper = String(cs).toUpperCase();
      merged.add(upper);
      meta.set(upper, { entity: '', description: '', startDate: '', endDate: '', sources: 'clublog', link: '' });
    }
  }

  // POTACAT community feed: structured records with title / source list /
  // link / publishedAt. Richer than Club Log; supplies the tooltip text
  // and the "in N feeds" corroboration signal.
  // An operator's home call listed beside the operation's slash call (K0CD of
  // FS/K0CD) is not the operation: labelling it would mark their ordinary spots
  // from home DXP or CONTEST (lib/dxpedition-contests.js findAliases).
  const dxpAliases = potacatResult.status === 'fulfilled'
    ? require('../lib/dxpedition-contests').findAliases(potacatResult.value) : new Map();
  if (potacatResult.status === 'fulfilled') {
    for (const rec of potacatResult.value) {
      if (!rec || !rec.call) continue;
      const upper = String(rec.call).toUpperCase();
      if (dxpAliases.has(upper)) continue;
      merged.add(upper);
      const summary = _summarizePotacatRecord(rec);
      // If we already have a Club Log entry, merge the sources lists so the
      // renderer's per-source visibility toggles can see ALL contributing
      // feeds. Worker title/entity/link beat Club Log's empty fields.
      const prev = meta.get(upper);
      if (prev) {
        const prevSources = new Set(String(prev.sources || '').split(',').filter(Boolean));
        for (const s of String(summary.sources || '').split(',').filter(Boolean)) prevSources.add(s);
        summary.sources = [...prevSources].sort().join(',');
      }
      meta.set(upper, summary);
    }
  }

  // Contest station or DXpedition (lib/dxpedition-contests.js classifyOperations).
  // The feed announces both; a contest station is labelled CONTEST everywhere
  // and never gets a DXpedition's priority or map pin. A contest call named only
  // inside another announcement ("... contest as CQ3W") is added so its spots
  // are labelled too. Club Log's list is DXpeditions.
  for (const m of meta.values()) if (!m.kind) m.kind = 'dxpedition';
  if (potacatResult.status === 'fulfilled') {
    const kinds = require('../lib/dxpedition-contests').classifyOperations(potacatResult.value);
    // The feed classifies at the source since Worker ea019b3a (2026-10-08):
    // its own kind/contest/viaCall win; the classifier covers records without
    // them (older cached feeds) and contest calls named only inside another
    // announcement (CQ3W), which the feed has no record for.
    for (const rec of potacatResult.value) {
      if (!rec || !rec.call || (rec.kind !== 'contest' && rec.kind !== 'dxpedition')) continue;
      kinds.set(String(rec.call).toUpperCase(), {
        kind: rec.kind,
        contest: rec.contest || (kinds.get(String(rec.call).toUpperCase()) || {}).contest || null,
        ...(rec.viaCall ? { viaCall: String(rec.viaCall).toUpperCase() } : {}),
      });
    }
    for (const [call, k] of kinds) {
      if (dxpAliases.has(call)) continue;
      let m = meta.get(call);
      if (!m) {
        const parent = k.viaCall ? meta.get(k.viaCall) : null;
        m = {
          entity: (parent && parent.entity) || '', description: '', title: '', operators: '', bands: '', modes: '', qsl: '',
          dates: '', startDate: '', endDate: '', sources: (parent && parent.sources) || '', link: (parent && parent.link) || '',
        };
        meta.set(call, m);
        merged.add(call);
      }
      m.kind = k.kind;
      m.contest = k.contest || '';
      if (k.viaCall) m.viaCall = k.viaCall;
    }
  }

  expeditionCallsigns = merged;
  expeditionMeta = meta;
  // DXpedition FT8/FT4 dials for the JTCAT window's band menu (the feed's
  // `freqs`, lib/dxpedition-dials.js).
  if (potacatResult.status === 'fulfilled') {
    _jtcatDxpDials = jtcatDxpeditionDials(potacatResult.value);
    sendJtcatDxpeditions();
  }

  if (win && !win.isDestroyed()) {
    const metadata = {};
    for (const [cs, m] of meta) metadata[cs] = m;
    win.webContents.send('expedition-callsigns', {
      callsigns: [...merged],
      metadata,
    });
  }
  // ECHOCAT too — the web Spots menu has the same DX Expeditions sources (LZ3AW).
  _lastExpeditionPayload = { callsigns: [...merged], metadata: Object.fromEntries(meta) };
  if (remoteServer && typeof remoteServer.setExpeditions === 'function') remoteServer.setExpeditions(_lastExpeditionPayload);
}
// The last list, for a server rebuilt by connectRemote (onRemoteServer below).
let _lastExpeditionPayload = null;

return {
  fetchDonorList, fetchExpeditions, fetchDxpeditionActivity, getClublogApiKey, postToClublog,
  meta: () => expeditionMeta, dials: () => _jtcatDxpDials, lastPayload: () => _lastExpeditionPayload,
};
};
