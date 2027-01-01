/**
 * POTACAT — Anonymous Telemetry Worker
 *
 * Cloudflare Worker + KV backend for opt-in usage statistics.
 *
 * What we collect:
 *   - Random anonymous ID (UUID, not tied to any callsign)
 *   - App version
 *   - Operating system (win32, darwin, linux)
 *   - Session duration (seconds)
 *   - Active/idle flag (was the user actually using the app?)
 *   - Aggregate QSO counts (total + per source)
 *   - Aggregate re-spot counts (per source)
 *
 * What we do NOT collect:
 *   - Callsigns, grid squares, IP addresses
 *   - Settings, frequencies, spots, or any radio data
 *   - No tracking, no fingerprinting, no third-party sharing
 *
 * KV Schema:
 *   key: "user:{telemetryId}"           — per-user record (TTL: 90 days)
 *   key: "day:{YYYY-MM-DD}:{userId}"    — daily active presence marker (TTL: 90 days)
 *   key: "summary:{YYYY-MM-DD}"         — daily rollup { dau, versions, platforms, ... } (TTL: 730 days)
 *   key: "summary-month:{YYYY-MM}"      — monthly rollup { mau, versions, platforms } (TTL: 730 days)
 *                                         countedFrom: its first markers were gone; whole from that day
 *   key: "global:respots"               — legacy total (kept for backwards compat)
 *   key: "global:respots:{source}"      — per-source respot counts
 *   key: "global:qsos"                  — total QSOs logged
 *   key: "global:qsos:{source}"         — per-source QSO counts
 */

import { VALID_SOURCES, DAY_TTL, fmtDate, runDailyTotals } from './usage-totals.js';

async function incrementCounter(env, key) {
  const current = parseInt(await env.TELEMETRY.get(key) || '0', 10);
  await env.TELEMETRY.put(key, String(current + 1));
}

// ─── CORS ───────────────────────────────────────────────────────────────────

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ─── Dashboard HTML ─────────────────────────────────────────────────────────

function dashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>POTACAT Telemetry Dashboard</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #1a1a2e; color: #e0e0e0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 24px; }
  h1 { color: #4fc3f7; margin-bottom: 8px; font-size: 1.6em; }
  .subtitle { color: #888; margin-bottom: 24px; font-size: 0.9em; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 32px; }
  .card { background: #16213e; border-radius: 8px; padding: 16px; text-align: center; }
  .card .value { font-size: 2em; font-weight: 700; color: #4ecca3; }
  .card .label { font-size: 0.85em; color: #aaa; margin-top: 4px; }
  .charts { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 32px; }
  .chart-box { background: #16213e; border-radius: 8px; padding: 16px; }
  .chart-box h2 { color: #4fc3f7; font-size: 1.1em; margin-bottom: 12px; }
  .breakdown { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
  .breakdown-box { background: #16213e; border-radius: 8px; padding: 16px; }
  .breakdown-box h2 { color: #4fc3f7; font-size: 1.1em; margin-bottom: 12px; }
  .breakdown-list { list-style: none; }
  .breakdown-list li { display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px solid #1a1a2e; }
  .breakdown-list li span:last-child { color: #4ecca3; font-weight: 600; }
  .loading { text-align: center; padding: 60px; color: #888; }
  .error { color: #e94560; text-align: center; padding: 20px; }
  @media (max-width: 768px) {
    .charts { grid-template-columns: 1fr; }
    .breakdown { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<h1>POTACAT Telemetry</h1>
<p class="subtitle">Anonymous usage statistics — no callsigns, no PII</p>
<div id="content"><div class="loading">Loading data...</div></div>
<script>
(async () => {
  try {
    const res = await fetch('/api/timeseries');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    render(data);
  } catch (err) {
    document.getElementById('content').innerHTML = '<div class="error">Failed to load data: ' + err.message + '</div>';
  }
})();

function render(data) {
  const c = data.current;
  const el = document.getElementById('content');
  el.innerHTML = \`
    <div class="cards">
      <div class="card"><div class="value">\${c.totalUsers}</div><div class="label">Total Users</div></div>
      <div class="card"><div class="value">\${c.activeToday}</div><div class="label">Active Today</div></div>
      <div class="card"><div class="value">\${c.activeThisWeek}</div><div class="label">Active This Week</div></div>
      <div class="card"><div class="value">\${c.totalQsos.toLocaleString()}</div><div class="label">Total QSOs</div></div>
      <div class="card"><div class="value">\${c.totalRespots.toLocaleString()}</div><div class="label">Total Re-spots</div></div>
    </div>
    <div class="charts">
      <div class="chart-box"><h2>Daily Active Users (last 90 days)</h2><canvas id="dauChart"></canvas></div>
      <div class="chart-box"><h2>Monthly Active Users</h2><canvas id="mauChart"></canvas></div>
    </div>
    <div class="breakdown">
      <div class="breakdown-box"><h2>Versions</h2><ul class="breakdown-list" id="versionList"></ul></div>
      <div class="breakdown-box"><h2>Platforms</h2><ul class="breakdown-list" id="platformList"></ul></div>
    </div>
  \`;

  // DAU chart
  if (data.daily.length > 0) {
    new Chart(document.getElementById('dauChart'), {
      type: 'line',
      data: {
        labels: data.daily.map(d => d.date.slice(5)), // MM-DD
        datasets: [{
          label: 'DAU',
          data: data.daily.map(d => d.dau),
          borderColor: '#4ecca3',
          backgroundColor: 'rgba(78,204,163,0.1)',
          fill: true,
          tension: 0.3,
          pointRadius: data.daily.length > 30 ? 0 : 3,
        }]
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: '#888', maxTicksLimit: 15 }, grid: { color: '#2a2a4e' } },
          y: { beginAtZero: true, ticks: { color: '#888', precision: 0 }, grid: { color: '#2a2a4e' } }
        }
      }
    });
  }

  // MAU chart
  if (data.monthly.length > 0) {
    new Chart(document.getElementById('mauChart'), {
      type: 'bar',
      data: {
        labels: data.monthly.map(m => m.countedFrom ? [m.month, 'from ' + m.countedFrom.slice(5)] : m.month),
        datasets: [{
          label: 'MAU',
          data: data.monthly.map(m => m.mau),
          backgroundColor: '#4fc3f7',
          borderRadius: 4,
        }]
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: '#888' }, grid: { color: '#2a2a4e' } },
          y: { beginAtZero: true, ticks: { color: '#888', precision: 0 }, grid: { color: '#2a2a4e' } }
        }
      }
    });
  }

  // Version / platform breakdowns
  function fillList(id, obj) {
    const ul = document.getElementById(id);
    const sorted = Object.entries(obj).sort((a, b) => b[1] - a[1]);
    ul.innerHTML = sorted.map(([k, v]) => '<li><span>' + (k || 'unknown') + '</span><span>' + v + '</span></li>').join('');
  }
  fillList('versionList', c.versions);
  fillList('platformList', c.platforms);
}
</script>
</body>
</html>`;
}

// ─── Fetch Handler ──────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // POST /ping — app sends telemetry on launch, heartbeat, and close
    if (request.method === 'POST' && url.pathname === '/ping') {
      try {
        const body = await request.json();
        const { id, version, os, sessionSeconds } = body;
        // active field: true if user was interacting, defaults to true for backwards compat
        const active = body.active !== false;

        // Validate
        if (!id || typeof id !== 'string' || id.length > 64) {
          return new Response('Bad request', { status: 400, headers: corsHeaders });
        }

        const key = `user:${id}`;
        const existing = await env.TELEMETRY.get(key, { type: 'json' });

        const record = existing || { version: '', os: '', lastSeen: '', totalSessions: 0, totalSeconds: 0, currentSessionSeconds: 0 };
        record.version = version || record.version;
        record.os = os || record.os;
        record.lastSeen = new Date().toISOString();
        if (sessionSeconds && typeof sessionSeconds === 'number' && sessionSeconds > 0) {
          // Heartbeat or close ping — add only the delta since last ping
          const capped = Math.min(sessionSeconds, 259200); // cap at 72h per session
          const prev = record.currentSessionSeconds || 0;
          if (capped > prev) {
            record.totalSeconds += capped - prev;
            record.currentSessionSeconds = capped;
          }
        } else {
          // Launch ping — count the session, reset current session tracker
          record.totalSessions += 1;
          record.currentSessionSeconds = 0;
        }

        // Store with 90-day TTL — inactive users auto-disappear
        await env.TELEMETRY.put(key, JSON.stringify(record), { expirationTtl: DAY_TTL });

        // Write daily presence marker if user is active
        if (active) {
          const today = fmtDate(new Date());
          await env.TELEMETRY.put(`day:${today}:${id}`, '1', { expirationTtl: DAY_TTL });
        }

        return new Response('ok', { status: 200, headers: corsHeaders });
      } catch {
        return new Response('Bad request', { status: 400, headers: corsHeaders });
      }
    }

    // POST /qso — app pings after logging a QSO
    if (request.method === 'POST' && url.pathname === '/qso') {
      try {
        let source = null;
        try {
          const body = await request.json();
          if (body.source && VALID_SOURCES.includes(body.source)) {
            source = body.source;
          }
        } catch { /* no body or invalid JSON — just count total */ }

        await incrementCounter(env, 'global:qsos');
        if (source) {
          await incrementCounter(env, `global:qsos:${source}`);
        }
        return new Response('ok', { status: 200, headers: corsHeaders });
      } catch {
        return new Response('Server error', { status: 500, headers: corsHeaders });
      }
    }

    // POST /respot — app pings after a successful re-spot
    if (request.method === 'POST' && url.pathname === '/respot') {
      try {
        let source = null;
        try {
          const body = await request.json();
          if (body.source && VALID_SOURCES.includes(body.source)) {
            source = body.source;
          }
        } catch { /* no body — legacy client, just count total */ }

        await incrementCounter(env, 'global:respots');
        if (source) {
          await incrementCounter(env, `global:respots:${source}`);
        }
        return new Response('ok', { status: 200, headers: corsHeaders });
      } catch {
        return new Response('Server error', { status: 500, headers: corsHeaders });
      }
    }

    // GET /stats — serves cached stats (rebuilt by cron)
    if (request.method === 'GET' && url.pathname === '/stats') {
      const cached = await env.TELEMETRY.get('cache:stats');
      if (cached) {
        return new Response(cached, {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // GET /api/timeseries — serves cached timeseries (rebuilt by cron)
    if (request.method === 'GET' && url.pathname === '/api/timeseries') {
      const cached = await env.TELEMETRY.get('cache:timeseries');
      if (cached) {
        return new Response(cached, {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // GET /dashboard — self-contained HTML dashboard
    if (request.method === 'GET' && url.pathname === '/dashboard') {
      return new Response(dashboardHtml(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    return new Response('Not found', { status: 404, headers: corsHeaders });
  },

  // ─── Cron: the daily count (runs at 05:00 UTC) ─────────────────────────────
  async scheduled(event, env, ctx) {
    await runDailyTotals(env.TELEMETRY, new Date());
  },
};
