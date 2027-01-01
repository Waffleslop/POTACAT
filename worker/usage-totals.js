/**
 * The daily count behind telemetry.potacat.com: yesterday's active installs, last month's, and the two
 * ready-made answers the public pages are served from.
 *
 * Cloudflare allows one run 1,000 KV operations. Reading up to 100 keys in one get is one operation; reading
 * them one by one is 100. Until 2026-10-20 this read one key at a time, one per install and one per past day.
 * The run of 2026-10-22 passed 1,000 and stopped before it wrote the answers, and so did every run after it
 * (the day's own count is written early and was never missed). So: many keys at once, always, through readAll().
 *
 * A day or a month that was missed is counted by a later run, for as long as its markers are kept (90 days).
 */

export const VALID_SOURCES = ['pota', 'sota', 'wwff', 'llota'];
export const DAY_TTL = 7776000;      // 90 days in seconds
const SUMMARY_TTL = 63072000;        // 730 days (~2 years) in seconds
const KEYS_PER_READ = 100;           // the most one get() takes
const MARKER_DAYS = DAY_TTL / 86400;
const MONTHS_BACK = 3;               // no marker is older than that

/** Format a Date as YYYY-MM-DD */
export function fmtDate(d) {
  return d.toISOString().slice(0, 10);
}

function daysBefore(now, n) {
  return fmtDate(new Date(now.getTime() - n * 86400000));
}

/** The names of ALL keys with a prefix (1,000 come per list). */
async function listNames(kv, prefix) {
  const names = [];
  let cursor;
  do {
    const page = await kv.list(cursor ? { prefix, cursor } : { prefix });
    for (const k of page.keys) names.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

/** Many keys, 100 to a get: a Map of name to value, without the names that hold nothing. */
async function readAll(kv, names, type) {
  const out = new Map();
  for (let i = 0; i < names.length; i += KEYS_PER_READ) {
    const part = await kv.get(names.slice(i, i + KEYS_PER_READ), type);
    for (const [name, value] of part) if (value != null) out.set(name, value);
  }
  return out;
}

/** "day:2026-10-20:<id>" to "<id>" */
function idOf(marker) {
  return marker.split(':').slice(2).join(':');
}

/** How many of these installs run each version, and each system. */
function breakdown(ids, users) {
  const versions = {};
  const platforms = {};
  for (const id of ids) {
    const r = users.get(`user:${id}`);
    if (!r) continue;
    versions[r.version] = (versions[r.version] || 0) + 1;
    platforms[r.os] = (platforms[r.os] || 0) + 1;
  }
  return { versions, platforms };
}

/** Yesterday, and any earlier day that has markers and no count yet. Returns what it wrote, by key. */
async function countDays(kv, now, users, totals) {
  const have = new Set(await listNames(kv, 'summary:'));
  const wrote = new Map();
  for (let n = MARKER_DAYS - 1; n >= 1; n--) {
    const day = daysBefore(now, n);
    if (n > 1 && have.has(`summary:${day}`)) continue;
    const ids = (await listNames(kv, `day:${day}:`)).map(idOf);
    if (n > 1 && !ids.length) continue;
    // What an install runs now is not what it ran on a day long past: only yesterday has the split and totals.
    const count = n === 1 ? { dau: ids.length, ...breakdown(ids, users), ...totals } : { dau: ids.length };
    await kv.put(`summary:${day}`, JSON.stringify(count), { expirationTtl: SUMMARY_TTL });
    wrote.set(`summary:${day}`, count);
  }
  return wrote;
}

/** Each month that is over and has no count yet. Returns what it wrote, by key. */
async function countMonths(kv, now, users) {
  const have = new Set(await listNames(kv, 'summary-month:'));
  const wrote = new Map();
  // The first day whose markers are all still there.
  const wholeFrom = daysBefore(now, MARKER_DAYS - 1);
  for (let n = MONTHS_BACK; n >= 1; n--) {
    const month = fmtDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1))).slice(0, 7);
    if (have.has(`summary-month:${month}`)) continue;
    const ids = new Set((await listNames(kv, `day:${month}-`)).map(idOf));
    if (!ids.size) continue;
    const count = { mau: ids.size, ...(n === 1 ? breakdown(ids, users) : { versions: {}, platforms: {} }) };
    // Its first markers are gone: say from which day it is whole, so it is not read as a full month.
    if (wholeFrom > `${month}-01`) count.countedFrom = wholeFrom;
    await kv.put(`summary-month:${month}`, JSON.stringify(count), { expirationTtl: SUMMARY_TTL });
    wrote.set(`summary-month:${month}`, count);
  }
  return wrote;
}

/** Every stored day or month under a prefix, oldest first, as [date, value]. A key can take a minute to show
 *  in a list, or to read as its new value, so what this run wrote is added here. */
async function history(kv, prefix, wrote) {
  const all = await readAll(kv, await listNames(kv, prefix), 'json');
  for (const [name, value] of wrote) all.set(name, value);
  return [...all].map(([name, value]) => [name.slice(prefix.length), value])
    .sort((a, b) => a[0].localeCompare(b[0]));
}

/** Who was active today, and in the seven days that end today. */
async function activeNow(kv, now) {
  const week = new Set();
  let today = 0;
  for (let n = 0; n < 7; n++) {
    const names = await listNames(kv, `day:${daysBefore(now, n)}:`);
    if (n === 0) today = names.length;
    for (const name of names) week.add(idOf(name));
  }
  return { today, week: week.size };
}

/** The sums over every install seen in the last 90 days. */
function installTotals(now, users) {
  const weekAgo = now.getTime() - 7 * 86400000;
  let totalSeconds = 0;
  let totalSessions = 0;
  let activeLastWeek = 0;
  for (const r of users.values()) {
    totalSeconds += r.totalSeconds || 0;
    totalSessions += r.totalSessions || 0;
    if (new Date(r.lastSeen).getTime() > weekAgo) activeLastWeek++;
  }
  return { activeLastWeek, totalSessions, totalHours: Math.round(totalSeconds / 3600) };
}

/** The whole daily run. kv is the TELEMETRY namespace. */
export async function runDailyTotals(kv, now) {
  const counters = ['global:qsos', 'global:respots',
    ...VALID_SOURCES.flatMap((s) => [`global:qsos:${s}`, `global:respots:${s}`])];
  const counted = await readAll(kv, counters, 'text');
  const total = (name) => parseInt(counted.get(name) || '0', 10);
  const totals = { totalQsos: total('global:qsos'), totalRespots: total('global:respots') };
  const perSource = (name) => Object.fromEntries(VALID_SOURCES.map((s) => [s, total(`${name}:${s}`)]));

  const userNames = await listNames(kv, 'user:');
  const users = await readAll(kv, userNames, 'json');

  const newDays = await countDays(kv, now, users, totals);
  const newMonths = await countMonths(kv, now, users);

  const daily = (await history(kv, 'summary:', newDays)).map(([date, v]) => ({ date, dau: v.dau || 0 }));
  const monthly = (await history(kv, 'summary-month:', newMonths)).map(([month, v]) => (
    { month, mau: v.mau || 0, ...(v.countedFrom ? { countedFrom: v.countedFrom } : {}) }));
  const active = await activeNow(kv, now);
  const all = breakdown([...users.keys()].map((name) => name.slice('user:'.length)), users);
  const installs = installTotals(now, users);
  // When these were counted, so that totals that stand still can be seen to.
  const updatedAt = now.toISOString();

  await kv.put('cache:timeseries', JSON.stringify({
    daily,
    monthly,
    current: { totalUsers: userNames.length, activeToday: active.today, activeThisWeek: active.week, ...all, ...totals },
    updatedAt,
  }));
  await kv.put('cache:stats', JSON.stringify({
    totalUsers: userNames.length,
    ...installs,
    totalQsos: totals.totalQsos,
    qsos: perSource('global:qsos'),
    totalRespots: totals.totalRespots,
    respots: perSource('global:respots'),
    ...all,
    updatedAt,
  }, null, 2));
}
