// Server-side game service. All score-affecting decisions happen here.
import { constrainMoon, orbitClock, trace, withDestroyed, SATELLITE_RADIUS, type Level, type Placement, type Vec } from '@/game/engine';
import { generateLevel, generateWeekly, type Generated } from '@/game/generate';
import { HELPER_ORDER, LAUNCH_DAY, MAX_SHOTS, WEEKLY_LAUNCH, WEEKLY_SHOTS, puzzleNumber, scoreFor, utcDay, weekOfKey, weekStart, weeklyKey, weeklyNumber, type HelperId } from '@/game/rules';
import { buildVoyageLevel, PREBUILT, voyageSpec, voyageStars } from '@/game/voyage';
import prebuilt from '@/game/voyage-levels.json';
import { getStore, nameKey, prevDay, type DayResult, type Play, type Streak, type VoyageRow } from './store';

/** Today's UTC day. Outside production, ORBIT_DAY=YYYY-MM-DD lets you play any day for testing. */
export function currentDay(): string {
  const o = process.env.ORBIT_DAY;
  if (o && process.env.VERCEL_ENV !== 'production' && /^\d{4}-\d{2}-\d{2}$/.test(o)) return o;
  return utcDay();
}

export class GameError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export type Me = { name: string | null; play: Play; streak: Streak };
/**
 * `archive`: a past day, played for fun. It does not count for the leaderboards or the streak.
 * `now` is the server's clock, so the page can run the moons' orbit clock in step with it. */
export type TodayPayload = { level: Level; me: Me; archive: boolean; now: number };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Asked for in place of a day when opening a puzzle: this week's challenge, whichever week that is. */
export const WEEK = 'week';
export const WEEK_ENDED = 'This week’s challenge has ended. Reload the page for the new one.';
/**
 * Which puzzle a request is for: today's (ranked) unless a past day, or this week's challenge
 * (ranked on its own board), is asked for. `day` is what the plays are stored under; for the weekly
 * challenge it is week-YYYY-MM-DD and `week` is that Saturday.
 *
 * The weekly challenge is opened with `week` and played with the key of the week the page loaded
 * (week-YYYY-MM-DD). A key is only accepted while it is still the current week: a shot fired after
 * Saturday 00:00 UTC from a board loaded on Friday is turned away (409), never spent on the new week.
 */
export function resolveDay(raw: unknown, now = currentDay()): { day: string; ranked: boolean; week?: string } {
  if (raw === WEEK) {
    const start = weekStart(now);
    if (start < WEEKLY_LAUNCH) throw new GameError('The weekly challenge starts on Saturday 28 November 2026.', 404);
    return { day: weeklyKey(start), ranked: true, week: start };
  }
  const asked = typeof raw === 'string' ? weekOfKey(raw) : null;
  if (asked) {
    const start = weekStart(now);
    if (asked > start) throw new GameError('That puzzle is not out yet.', 404);
    if (asked < start || start < WEEKLY_LAUNCH) throw new GameError(WEEK_ENDED, 409);
    return { day: weeklyKey(start), ranked: true, week: start };
  }
  if (raw === undefined || raw === null || raw === '' || raw === now) return { day: now, ranked: true };
  if (typeof raw !== 'string' || !DAY_RE.test(raw) || Number.isNaN(Date.parse(raw + 'T00:00:00Z'))) throw new GameError('Unknown puzzle.', 404);
  if (raw < LAUNCH_DAY) throw new GameError('Orbit started on 10 November 2026. There are no puzzles before that.', 404);
  if (raw > now) throw new GameError('That puzzle is not out yet.', 404);
  return { day: raw, ranked: false };
}

export function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') throw new GameError('Enter a pilot name.');
  const name = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 16) throw new GameError('Pilot names need 2 to 16 characters.');
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(name)) throw new GameError('Use letters, numbers, spaces, dots, dashes or underscores.');
  return name;
}

let warnedNoSecret = false;
/** Server-only secret mixed into the level seed, so the public generator cannot be run ahead of the server. */
function seedSecret(): string {
  const s = process.env.ORBIT_SEED_SECRET ?? '';
  if (!s && process.env.VERCEL_ENV === 'production' && !warnedNoSecret) {
    warnedNoSecret = true;
    console.error('ORBIT_SEED_SECRET is not set: anyone can generate the daily level and its solution from the public source.');
  }
  return s;
}

/** How long one server may hold the generation lock: longer than the slowest (bounded) generation. */
export const GEN_LOCK_SECONDS = 50;
/** How long a request waits for another server's generation before giving up (under maxDuration, 60 s). */
export const GEN_WAIT_MS = 45_000;
const GEN_POLL_MS = 250;
const LEVEL_TTL = 60 * 60 * 24 * 365 * 5;

/**
 * A level from the cache, or built once. Only the caller that takes the short lock (SET NX) builds it;
 * others wait for it to appear in the cache instead of building it again. If the builder dies, its
 * lock runs out and the next caller builds it.
 */
export async function cachedOrBuilt(key: string, build: () => Generated, waitMs = GEN_WAIT_MS): Promise<Generated> {
  const store = getStore();
  const token = Math.random().toString(36).slice(2);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const hit = await store.getCached(key);
    if (hit) return JSON.parse(hit) as Generated;
    if (await store.lock(key, token, GEN_LOCK_SECONDS)) {
      try {
        const again = await store.getCached(key); // built by someone else while we were waiting
        if (again) return JSON.parse(again) as Generated;
        const fresh = build();
        // kept for years: past days stay playable in the archive, the same as everyone played them
        await store.setCached(key, JSON.stringify(fresh), LEVEL_TTL);
        return fresh;
      } finally {
        await store.unlock(key, token);
      }
    }
    if (Date.now() >= deadline) throw new GameError('The puzzle is still being prepared. Try again in a moment.', 503);
    await new Promise((res) => setTimeout(res, GEN_POLL_MS));
  }
}

// Each day's level is generated once, then cached in memory and in the store (generation can take seconds).
const memo = new Map<string, Promise<Generated>>();
/** Forgets the in-memory copies, as a fresh server would (tests). */
export const forgetLevelsForTests = () => memo.clear();
export function levelFor(day: string): Promise<Generated> {
  let g = memo.get(day);
  if (!g) {
    g = (async () => {
      const week = weekOfKey(day);
      // v5: moons orbit
      return cachedOrBuilt(`level:v5:${day}`, () => (week ? generateWeekly(week, seedSecret()) : generateLevel(day, seedSecret())));
    })();
    g.catch(() => memo.delete(day));
    memo.set(day, g);
    if (memo.size > 8) memo.delete(memo.keys().next().value as string);
  }
  return g;
}

const emptyPlay = (): Play => ({ shots: [], helpers: [], status: 'playing', score: 0, destroyed: [] });

/** The player's game on `day`. A play that has expired but is in the history stays finished. */
async function playFor(day: string, pid: string): Promise<Play> {
  const store = getStore();
  const play = await store.getPlay(day, pid);
  if (play.status !== 'playing' || play.shots.length) return play;
  const done = (await store.getHistory(pid, [day]))[day];
  return done ? { ...play, status: done.status, score: done.score } : play;
}

export async function today(pid: string | null, rawDay?: unknown, at?: number): Promise<TodayPayload> {
  const { day, ranked } = resolveDay(rawDay);
  const { level } = await levelFor(day);
  const store = getStore();
  const play: Play = pid ? await playFor(day, pid) : emptyPlay();
  const name = pid ? await store.getName(pid) : null;
  // the streak is about today: an archive day shows the streak as it stands now
  const streak = pid ? await store.getStreak(pid, currentDay()) : { current: 0, best: 0 };
  // read the clock only now: a cold board can take many seconds to build, and the page sets its moon
  // clock from this, so a time from the start of the request would leave every shot "moons have moved"
  const now = at ?? Date.now();
  if (pid && play.status === 'playing') await store.markSeen(day, pid, now);
  return { level, me: { name, play, streak }, archive: !ranked, now };
}

export type ArchiveDay = { day: string; number: number } & ({ status: 'open' } | DayResult);
/** Every past day, newest first, with how this player did. */
export async function archive(pid: string | null) {
  const days: string[] = [];
  for (let d = prevDay(currentDay()); d >= LAUNCH_DAY; d = prevDay(d)) days.push(d);
  const done = pid ? await getStore().getHistory(pid, days) : {};
  const list: ArchiveDay[] = days.map((day) => ({ day, number: puzzleNumber(day), ...(done[day] ?? { status: 'open' as const }) }));
  return { days: list };
}

export async function setName(pid: string, raw: unknown) {
  const name = cleanName(raw);
  const store = getStore();
  // one pilot per name, so the leaderboard never shows the same name twice
  if (!(await store.claimName(pid, name))) throw new GameError('That pilot name is already taken. Pick another one.', 409);
  const old = await store.getName(pid);
  await store.setName(pid, name);
  if (old && nameKey(old) !== nameKey(name)) await store.releaseName(pid, old);
  // Voyage progress made before picking a name joins the Voyage board now
  await syncVoyageScore(pid, await store.getVoyage(pid));
  return name;
}

const PILOT_WORDS = ['Nova', 'Comet', 'Quasar', 'Pulsar', 'Nebula', 'Meteor', 'Photon', 'Zenith', 'Orion', 'Vega'];
/**
 * A pilot without a name gets one when they first play today's puzzle, so new visitors can play
 * straight away and still appear on the leaderboard. They can change it any time.
 */
export async function autoName(pid: string, rand: () => number = Math.random): Promise<string> {
  const store = getStore();
  for (let i = 0; i < 20; i++) {
    const digits = i < 10 ? 4 : 6; // widen the range if the short names are crowded
    const n = Math.floor(rand() * 9 * 10 ** (digits - 1)) + 10 ** (digits - 1);
    const name = `${PILOT_WORDS[Math.floor(rand() * PILOT_WORDS.length)]} ${n}`;
    if (await store.claimName(pid, name)) {
      await store.setName(pid, name);
      return name;
    }
  }
  throw new GameError('Could not give you a pilot name. Try again.', 503);
}

/** Today's puzzle needs a pilot name (for the leaderboard), given automatically if missing; archive days and Voyage only need a player id. */
async function playerFor(pid: string | null, ranked: boolean) {
  if (!pid) throw new GameError('Could not tell who you are. Reload the page and try again.', 401);
  if (ranked && !(await getStore().getName(pid))) await autoName(pid);
  return pid;
}
const finishedText = (ranked: boolean, week?: string) => (week ? "This week's challenge is already finished." : ranked ? "Today's puzzle is already finished." : 'You already finished this puzzle.');

/**
 * A shot or helper names the puzzle the page loaded. For the weekly challenge that is the week's key:
 * a bare `week` (from a page loaded before this rule) could land on a newer week, so it is refused.
 */
function resolvePlay(rawDay: unknown) {
  if (rawDay === WEEK) throw new GameError(WEEK_ENDED, 409);
  return resolveDay(rawDay);
}

export async function applyHelper(pidIn: string | null, helper: unknown, rawDay?: unknown) {
  const { day, ranked, week } = resolvePlay(rawDay);
  const pid = await playerFor(pidIn, ranked);
  // only helpers on offer today can be picked (the retired Ghost moon is refused)
  if (typeof helper !== 'string' || !(HELPER_ORDER as string[]).includes(helper)) throw new GameError('Unknown helper.');
  const store = getStore();
  const play = await playFor(day, pid);
  if (play.status !== 'playing') throw new GameError(finishedText(ranked, week), 409);
  const helpers = await store.addHelper(day, pid, helper as HelperId);
  return { helpers, name: await store.getName(pid) };
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const dist = (a: Vec, b: Vec) => Math.hypot(a.x - b.x, a.z - b.z);

export function parsePlacement(level: Level, raw: unknown, helpers: HelperId[]): Placement {
  const p = raw as Placement;
  if (!p || typeof p !== 'object' || !p.moon || !finite(p.moon.x) || !finite(p.moon.z) || !finite(p.angle)) {
    throw new GameError('Invalid shot.');
  }
  const angle = ((Math.round(p.angle) % 360) + 360) % 360;
  const moon = { x: p.moon.x, z: p.moon.z };
  if (dist(constrainMoon(level, moon), moon) > 0.01) throw new GameError('The moon cannot sit there.');
  let satellite: Placement['satellite'] = null;
  if (p.satellite) {
    if (!helpers.includes('satellite')) throw new GameError('Unlock the mirror satellite first.', 403);
    const s = p.satellite;
    if (!finite(s.x) || !finite(s.z) || !finite(s.angle)) throw new GameError('Invalid shot.');
    const pos = { x: s.x, z: s.z };
    if (dist(constrainMoon(level, pos, SATELLITE_RADIUS), pos) > 0.01 || dist(pos, moon) < level.moon.r + 1.6) {
      throw new GameError('The satellite cannot sit there.');
    }
    satellite = { ...pos, angle: ((Math.round(s.angle) % 360) + 360) % 360 };
  }
  // where the orbiting moons are: any moment is fair, since the player could wait for it
  if (!level.orbitPeriod) return { moon, angle, satellite };
  const t = p.t ?? 0;
  if (!finite(t) || t < 0 || t >= level.orbitPeriod) throw new GameError('Invalid shot.');
  return { moon, angle, satellite, t: Math.round(t * 100) / 100 };
}

/** How far (in orbit seconds) a shot's moon clock may be from the server's: network delay and clock drift. */
export const CLOCK_SLACK = 10;
/** A win sooner than this after first seeing the board is faster than a person can aim. */
export const MIN_SOLVE_MS = 20_000;

/** The page's details about how a shot was aimed, sent alongside the placement. */
export type ShotProof = { moves?: unknown; slow?: unknown };

/**
 * The moons must be where they really are when the shot is fired: the orbit clock the page shows is
 * the server's (slowed to half for reduced motion). A shot may also repeat the frozen moment of the
 * previous shot, which the page does when you fire again without moving anything.
 */
export function checkClock(level: Level, t: number | undefined, slow: boolean, now: number, lastT: number | null) {
  const P = level.orbitPeriod;
  if (!P || t === undefined) return;
  if (lastT !== null && Math.abs(t - lastT) < 0.005) return;
  const gap = Math.abs(t - orbitClock(level, now, slow ? 0.5 : 1));
  if (Math.min(gap, P - gap) > CLOCK_SLACK) throw new GameError('The moons have moved since you aimed. Check your line and fire again.', 409);
}

/** Why a winning shot looks automated, or null. */
export function suspicion(proof: ShotProof, seen: number | null, now: number, minMs = MIN_SOLVE_MS): string | null {
  const moves = proof.moves;
  // the moon never starts on a winning spot, so a real win always needs at least one drag or turn
  if (typeof moves !== 'number' || !Number.isFinite(moves) || moves < 1) return 'no-aiming';
  if (seen !== null && now - seen < minMs) return 'too-fast';
  return null;
}

export const SCRIPT_MESSAGES: Record<string, string> = {
  'no-aiming': 'Shot rejected: it was not aimed on the board, so it looks like a script. Drag the moon and turn its mirror yourself, then fire.',
  'too-fast': 'Shot rejected: that was aimed faster than a pilot can, so it looks like a script. Take a moment to line it up, then fire again.',
};

export async function shoot(pidIn: string | null, raw: unknown, rawDay?: unknown, proof: ShotProof = {}, now = Date.now()) {
  const { day, ranked, week } = resolvePlay(rawDay);
  const pid = await playerFor(pidIn, ranked);
  const store = getStore();
  const { level } = await levelFor(day);
  const play = await playFor(day, pid);
  if (play.status !== 'playing') throw new GameError(finishedText(ranked, week), 409);
  // the weekly challenge has one shot fewer, and one set of shots per player for the whole week
  const maxShots = week ? WEEKLY_SHOTS : MAX_SHOTS;
  const placement = parsePlacement(level, raw, play.helpers);
  const meta = await store.getShotMeta(day, pid);
  checkClock(level, placement.t, proof.slow === true, now, meta.lastT);
  const res = trace(withDestroyed(level, play.destroyed), placement);
  // a winning shot that looks scripted is turned away before it counts (misses are never checked)
  if (res.result === 'hit') {
    const why = suspicion(proof, meta.seen, now);
    if (why) {
      console.warn(`[orbit] rejected automated-looking shot: day=${day} pid=${pid} reason=${why}`);
      throw new GameError(SCRIPT_MESSAGES[why], 403);
    }
  }
  const shot = await store.reserveShot(day, pid);
  if (shot > maxShots) throw new GameError(week ? 'No shots left this week.' : ranked ? 'No shots left today.' : 'No shots left on this puzzle.', 409);
  await store.recordShot(day, pid, shot, res.result, placement.t);
  // the energized laser blows up every asteroid the beam hits; they stay gone for later shots
  const destroyed = play.helpers.includes('energized') ? res.rocksHit : [];
  if (destroyed.length) await store.addDestroyed(day, pid, destroyed);
  let score = 0;
  let status: Play['status'] = 'playing';
  if (res.result === 'hit') {
    score = scoreFor(shot, play.helpers);
    status = 'won';
  } else if (shot === maxShots) status = 'lost';
  if (status !== 'playing') {
    // the weekly challenge has its own board (written with the result, in one go): it adds nothing
    // to the day or all-time boards or the streak
    await store.finish(day, pid, status, score, ranked && !week, week);
  }
  return { shot, result: res.result, bounces: res.bounces, hitName: res.hitName, destroyed, score, status, play: await store.getPlay(day, pid), streak: await store.getStreak(pid, currentDay()), name: await store.getName(pid) };
}

// ---- Voyage ----

/** Voyage levels are numbered from 1 with no end. */
export function voyageNumber(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 100000) throw new GameError('Unknown level.', 404);
  return n;
}

// The first levels are built ahead (voyage-levels.json); later ones are built once, then kept in the store.
const voyageMemo = new Map<number, Promise<Generated>>();
export function voyageLevelFor(n: number): Promise<Generated> {
  if (n <= (prebuilt as unknown[]).length) return Promise.resolve((prebuilt as Generated[])[n - 1]);
  let g = voyageMemo.get(n);
  if (!g) {
    g = (async () => {
      const store = getStore();
      const key = `voyage:v1:${n}`;
      const hit = await store.getCached(key);
      if (hit) return JSON.parse(hit) as Generated;
      const fresh = buildVoyageLevel(n);
      await store.setCached(key, JSON.stringify(fresh), 60 * 60 * 24 * 365 * 5);
      return fresh;
    })();
    g.catch(() => voyageMemo.delete(n));
    voyageMemo.set(n, g);
    if (voyageMemo.size > 8) voyageMemo.delete(voyageMemo.keys().next().value as number);
  }
  return g;
}
/** Levels past the prebuilt ones that should be made before anyone gets there. */
export const voyageToWarm = (n: number) => (n + 1 > PREBUILT ? [n + 1] : []);

export type VoyageInfo = { chapter: string; scanner: boolean; pieces: string[] };
const voyageInfo = (n: number): VoyageInfo => {
  const s = voyageSpec(n);
  return { chapter: s.chapter, scanner: s.scanner, pieces: s.features.filter((f) => f !== 'plain') };
};
/** `now` is the server's clock, for the moons' orbit clock (as in TodayPayload). */
export type VoyagePayload = { level: Level; n: number; unlocked: number; stars: Record<number, number>; shots: string[]; info: VoyageInfo; now: number; name: string | null };

/** Voyage levels are quicker than a daily puzzle, so a win is only too fast under 10 seconds. */
export const VOYAGE_MIN_SOLVE_MS = 10_000;
const totalStars = (stars: Record<number, number>) => Object.values(stars).reduce((a, b) => a + b, 0);
/** Named pilots with progress are on the Voyage board (unnamed ones join when they pick a name). */
async function syncVoyageScore(pid: string, row: VoyageRow) {
  const store = getStore();
  if (row.unlocked > 1 && (await store.getName(pid))) await store.setVoyageScore(pid, totalStars(row.stars), row.unlocked - 1);
}

/** A Voyage level (by default the furthest one open) and the player's progress. */
export async function voyage(pid: string | null, rawN?: unknown, at?: number): Promise<VoyagePayload> {
  const row = pid ? await getStore().getVoyage(pid) : null;
  const unlocked = row?.unlocked ?? 1;
  const n = voyageNumber(rawN, unlocked);
  if (n > unlocked) throw new GameError(`Clear level ${unlocked} first.`, 403);
  const { level } = await voyageLevelFor(n);
  const name = pid ? await getStore().getName(pid) : null;
  // after the (possibly cold) build, for the same reason as in today()
  const now = at ?? Date.now();
  // an attempt that ended (a hit, or every shot used) is over: the level starts fresh
  const a = row?.attempt;
  const shots = a && a.n === n && a.shots.length < MAX_SHOTS && !a.shots.includes('hit') ? a.shots : [];
  // remember when the level was first opened, to turn away wins faster than a pilot can aim
  if (pid && row && row.seen?.n !== n) await getStore().setVoyage(pid, { ...row, seen: { n, ms: now } });
  return { level, n, unlocked, stars: row?.stars ?? {}, shots, info: voyageInfo(n), now, name };
}

export async function voyageShot(pidIn: string | null, rawN: unknown, raw: unknown, proof: ShotProof = {}, now = Date.now()) {
  const pid = await playerFor(pidIn, false);
  const store = getStore();
  const row = await store.getVoyage(pid);
  const n = voyageNumber(rawN, row.unlocked);
  if (n > row.unlocked) throw new GameError(`Clear level ${row.unlocked} first.`, 403);
  const { level } = await voyageLevelFor(n);
  const placement = parsePlacement(level, raw, []);
  // the same checks as today's puzzle, now that Voyage has a leaderboard
  checkClock(level, placement.t, proof.slow === true, now, row.attempt.n === n ? row.attempt.lastT ?? null : null);
  const res = trace(level, placement);
  if (res.result === 'hit') {
    const why = suspicion(proof, row.seen?.n === n ? row.seen.ms : null, now, VOYAGE_MIN_SOLVE_MS);
    if (why) {
      console.warn(`[orbit] rejected automated-looking Voyage shot: level=${n} pid=${pid} reason=${why}`);
      throw new GameError(SCRIPT_MESSAGES[why], 403);
    }
  }
  const prev = row.attempt.n === n ? row.attempt.shots : [];
  const shots = prev.length >= MAX_SHOTS || prev.includes('hit') ? [] : [...prev];
  shots.push(res.result);
  let status: Play['status'] = 'playing';
  let stars = 0;
  if (res.result === 'hit') {
    status = 'won';
    stars = voyageStars(shots.length);
    row.stars[n] = Math.max(row.stars[n] ?? 0, stars);
    row.unlocked = Math.max(row.unlocked, n + 1);
  } else if (shots.length >= MAX_SHOTS) status = 'lost';
  row.attempt = { n, shots, ...(placement.t === undefined ? {} : { lastT: placement.t }) };
  await store.setVoyage(pid, row);
  if (status === 'won') await syncVoyageScore(pid, row);
  return { result: res.result, bounces: res.bounces, hitName: res.hitName, shots, status, stars, best: row.stars[n] ?? 0, unlocked: row.unlocked, starsByLevel: row.stars };
}

/**
 * What the daily cron prepares: today, tomorrow, this week's challenge and, from Thursday, next
 * week's (it comes out on Saturday; two chances in case one run fails or times out).
 */
export function levelsToWarm(today: string): string[] {
  const later = (n: number) => new Date(Date.parse(today + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const weeks = [...new Set([today, later(1), later(2)].map(weekStart))].filter((w) => w >= WEEKLY_LAUNCH).map(weeklyKey);
  return [today, later(1), ...weeks];
}

export async function leaderboard(pid: string | null, scope: unknown, day = currentDay()) {
  if (scope === WEEK) {
    // this week's challenge: the board of the week that started on the last Saturday
    const start = weekStart(day);
    return { scope: WEEK, day, week: weeklyNumber(start), ...(await getStore().board('week', start, pid)) };
  }
  const s = scope === 'all' ? 'all' : scope === 'voyage' ? 'voyage' : 'day';
  return { scope: s, day, ...(await getStore().board(s, day, pid)) };
}
