// `npm run verify:live`: READ-ONLY smoke checks against the live site.
// Only GET requests to /, /og, /api/today (also ?day=week, this week's challenge) and /api/leaderboard.
// It never fires a shot, sets a name or writes to the leaderboard.
//
// Every request carries one fixed player id (VERIFY_PID, sent as the x-orbit-pid header the site
// already accepts), so the checks never mint new player ids. The only thing they can leave is the
// one note /api/today keeps for any id that opens a day's board ("first seen at"): one per UTC day
// (and one per week for the weekly challenge) for this id, however often the checks run, and never a
// score, name or leaderboard row.
//
//   npm run verify:live                                       # the public domain and the Vercel deployment
//   LIVE_URL=https://example.vercel.app npm run verify:live   # one or more other addresses, space-separated
//   LIVE_NEW_VISITOR=1 npm run verify:live                    # also check a brand-new visitor gets an id and
//                                                             # cookie (mints one new player id per address)
//
// Prints PASS, or FAIL with a one-line reason, per check; exits 1 if any failed.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, assert, reporter } from './lib.mjs';

// the public domain, as the game itself uses it (src/game/rules.ts SITE_URL), plus the Vercel deployment
const SITE_URL = fs.readFileSync(path.join(ROOT, 'src/game/rules.ts'), 'utf8').match(/SITE_URL = '([^']+)'/)?.[1];
const DEFAULT_URLS = [SITE_URL, 'https://orbit-xi-eight-25.vercel.app'].filter(Boolean);
const urls = (process.env.LIVE_URL?.trim() ? process.env.LIVE_URL.trim().split(/\s+/) : DEFAULT_URLS).map((u) => u.replace(/\/$/, ''));
const RULES = fs.readFileSync(path.join(ROOT, 'src/game/rules.ts'), 'utf8');
const LAUNCH_DAY = RULES.match(/LAUNCH_DAY = '([^']+)'/)?.[1];
const WEEKLY_LAUNCH = RULES.match(/WEEKLY_LAUNCH = '([^']+)'/)?.[1];
const WEEKLY_SHOTS = Number(RULES.match(/WEEKLY_SHOTS = (\d+)/)?.[1]);
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
/** The player id of these checks. Clearly not random, and the same on every run. */
export const VERIFY_PID = 'c0dec0de-0000-4000-8000-00000000f00d';
const NEW_VISITOR = process.env.LIVE_NEW_VISITOR === '1';
/** The Saturday (UTC) a day's week started on, and that week's challenge number (as in rules.ts). */
const weekStart = (day) => { const d = new Date(day + 'T00:00:00Z'); return utcDay(new Date(d.getTime() - ((d.getUTCDay() + 1) % 7) * 86400000)); };
const weeklyNumber = (start) => Math.round((Date.parse(start + 'T00:00:00Z') - Date.parse(WEEKLY_LAUNCH + 'T00:00:00Z')) / (7 * 86400000)) + 1;
const puzzleNumber = (day) => Math.round((Date.parse(day + 'T00:00:00Z') - Date.parse(LAUNCH_DAY + 'T00:00:00Z')) / 86400000) + 1;

async function get(url, { asNewVisitor = false } = {}) {
  // no cookies are ever sent; the fixed verify id goes in the header unless a new visitor is wanted
  const headers = { 'user-agent': 'orbit-verify-live/1 (read-only smoke check)', ...(asNewVisitor ? {} : { 'x-orbit-pid': VERIFY_PID }) };
  const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(20000), headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

const r = reporter();
for (const base of urls) {
  console.log(`\n${base}`);
  await r.check(`${base}: home page answers 200 with the game`, async () => {
    const res = await get(base + '/');
    assert(res.status === 200, `home answered ${res.status}`);
    assert(/<title>Orbit<\/title>/.test(res.text), 'home page has no <title>Orbit</title>');
  });

  await r.check(`${base}: /api/today returns today's level and the player id`, async () => {
    const before = utcDay();
    const res = await get(base + '/api/today');
    const after = utcDay();
    assert(res.status === 200, `/api/today answered ${res.status}${res.json?.error ? ': ' + res.json.error : ''}`);
    const j = res.json;
    assert(j?.level, '/api/today has no level');
    assert([before, after].includes(j.level.day), `/api/today serves ${j.level.day}, not today (${after})`);
    assert(j.level.number === puzzleNumber(j.level.day), `level number ${j.level.number}, expected ${puzzleNumber(j.level.day)}`);
    assert(Array.isArray(j.level.bodies) && j.level.bodies.length > 0 && j.level.emitter && j.level.target, 'the level has no bodies, station or beacon');
    assert(j.pid === VERIFY_PID, `the player id sent in the header came back as ${JSON.stringify(j.pid)}`);
    assert(Array.isArray(j.me?.play?.shots) && j.me.streak, 'no game or streak for the player');
    assert(!res.headers.get('set-cookie'), 'a cookie was set for a known player id (a new id was minted?)');
    assert(typeof j.now === 'number' && Math.abs(j.now - Date.now()) < 60000, 'the server clock in /api/today is more than a minute off');
  });

  if (NEW_VISITOR) {
    await r.check(`${base}: /api/today gives a brand-new visitor a player id and cookie`, async () => {
      const res = await get(base + '/api/today', { asNewVisitor: true });
      assert(res.status === 200, `/api/today answered ${res.status}`);
      const j = res.json;
      assert(/^[0-9a-f-]{36}$/.test(j?.pid ?? '') && j.pid !== VERIFY_PID, `no new player id for a new visitor (pid=${JSON.stringify(j?.pid)})`);
      assert(j.me?.play?.shots?.length === 0 && j.me.name === null, 'a new visitor is not shown a fresh, unnamed game');
      const cookie = res.headers.get('set-cookie') ?? '';
      assert(cookie.includes(`orbit_pid=${j.pid}`), 'the player id cookie is not set to the returned id');
      assert(/Secure/i.test(cookie) && /SameSite=none/i.test(cookie) && /Partitioned/i.test(cookie), 'the player id cookie is not Secure; SameSite=None; Partitioned (embeds would lose it)');
    });
  }

  await r.check(`${base}: /api/today?day=week returns this week's challenge`, async () => {
    const res = await get(base + '/api/today?day=week');
    const weeks = [weekStart(utcDay(new Date(Date.now() - 60000))), weekStart(utcDay())]; // around Saturday midnight either week is fine
    assert(res.status === 200, `/api/today?day=week answered ${res.status}${res.json?.error ? ': ' + res.json.error : ''}`);
    const L = res.json?.level;
    assert(L, 'no level');
    const week = weeks.find((w) => L.day === `week-${w}`);
    assert(week, `serves ${L.day}, not this week's (week-${weeks.at(-1)})`);
    assert(L.weekly === weeklyNumber(week) && L.number === L.weekly, `weekly number ${L.weekly}/${L.number}, expected ${weeklyNumber(week)}`);
    assert(Array.isArray(L.bodies) && L.bodies.length > 0 && L.emitter && L.target, 'the level has no bodies, station or beacon');
    assert(L.target.r < 1.5, `the beacon is not smaller than the daily one (r=${L.target.r})`);
    const j = res.json;
    assert(j.pid === VERIFY_PID && !res.headers.get('set-cookie'), 'the fixed player id did not come back, or a cookie was set');
    assert(j.archive === false && Array.isArray(j.me?.play?.shots) && j.me.play.shots.length <= WEEKLY_SHOTS, `not a ranked game of at most ${WEEKLY_SHOTS} shots`);
  });

  await r.check(`${base}: ?week= has a link preview with its own 1200x630 PNG`, async () => {
    const res = await get(`${base}/?week=1`);
    assert(res.status === 200, `answered ${res.status}`);
    const og = res.text.match(/<meta property="og:image" content="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&');
    assert(og && /mode=weekly&week=\d{4}-\d{2}-\d{2}/.test(og), `og:image is ${og ?? 'missing'}`);
    const img = await fetch(base + new URL(og).pathname + new URL(og).search, { signal: AbortSignal.timeout(20000) });
    const buf = Buffer.from(await img.arrayBuffer());
    assert(img.status === 200 && buf.subarray(1, 4).toString() === 'PNG', `the image answered ${img.status} ${img.headers.get('content-type')}`);
    assert(buf.readUInt32BE(16) === 1200 && buf.readUInt32BE(20) === 630, `the image is ${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`);
  });

  for (const scope of ['day', 'all', 'voyage', 'week']) {
    await r.check(`${base}: /api/leaderboard?scope=${scope} answers 200`, async () => {
      const res = await get(`${base}/api/leaderboard?scope=${scope}`);
      assert(res.status === 200, `answered ${res.status}${res.json?.error ? ': ' + res.json.error : ''}`);
      const j = res.json;
      assert(j?.scope === scope, `scope is ${j?.scope}`);
      if (scope === 'week') assert(j.week === weeklyNumber(weekStart(j.day)), `week ${j.week} for day ${j.day}`);
      assert(Array.isArray(j.top) && typeof j.players === 'number', 'no top list or player count');
      assert(j.top.every((e) => typeof e.name === 'string' && typeof e.score === 'number' && typeof e.rank === 'number'), 'a leaderboard row is missing its name, score or rank');
    });
  }
}
process.exit(r.summary('live checks') ? 0 : 1);
