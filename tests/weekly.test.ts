// The weekly challenge: its calendar, the generator (deterministic, solvable, harder than a daily
// board), the server rules (two shots, one set per week, the same anti-cheat checks), its own
// leaderboard scope, and the share text.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { orbitClock, trace } from '@/game/engine';
import { generateWeekly, piecesOn, weeklyFeatures, weeklyPairs, ORBIT_PERIOD, WEEKLY_ATTEMPTS, WEEKLY_TUNING, type Feature } from '@/game/generate';
import { MAX_SHOTS, WEEKLY_SHOTS, shareUrl, shotsFor, weekOfKey, weekStart, weeklyKey, weeklyNumber, weeklyShareText } from '@/game/rules';
import { previewForPage, previewFromImageQuery, previewImagePath, previewPageUrl, previewText } from '@/game/preview';
import { MemoryStore, setStoreForTests } from '@/server/store';
import { applyHelper, cachedOrBuilt, forgetLevelsForTests, leaderboard, levelFor, levelsToWarm, parsePlacement, resolveDay, shoot, today, voyage } from '@/server/game';
import * as todayRoute from '@/app/api/today/route';
import * as shotRoute from '@/app/api/shot/route';
import * as helperRoute from '@/app/api/helper/route';
import * as cronRoute from '@/app/api/cron/route';

const W1 = '2026-11-28'; // Saturday: Weekly #1
const NOW = ORBIT_PERIOD * 1000 * 10_000_000; // the shared orbit clock reads 0, long after any board was opened
const setToday = (day: string) => { process.env.ORBIT_DAY = day; };
afterEach(() => { delete process.env.ORBIT_DAY; });

describe('weekly calendar', () => {
  test('a week starts on Saturday (UTC) and is numbered from 28 November 2026', () => {
    expect(weekStart('2026-11-28')).toBe('2026-11-28'); // Saturday
    expect(weekStart('2026-11-30')).toBe('2026-11-28'); // Monday
    expect(weekStart('2026-12-04')).toBe('2026-11-28'); // Friday
    expect(weekStart('2026-12-05')).toBe('2026-12-05');
    expect(weekStart('2027-01-01')).toBe('2026-12-26');
    expect(weeklyNumber('2026-11-28')).toBe(1);
    expect(weeklyNumber('2026-12-05')).toBe(2);
    expect(weeklyNumber('2027-11-27')).toBe(53);
    expect(weeklyKey(W1)).toBe('week-2026-11-28');
    expect(weekOfKey('week-2026-11-28')).toBe(W1);
    for (const k of ['week-2026-11-29', '2026-11-28', 'week-x', 'voyage-3']) expect(weekOfKey(k)).toBeNull();
  });
});

describe('weekly generator', () => {
  const weeks = [W1, '2026-12-05', '2026-12-12'];
  const built = new Map(weeks.map((w) => [w, generateWeekly(w)]));

  test('is deterministic: the same week (and secret) always gives the same board', () => {
    expect(JSON.stringify(generateWeekly(W1))).toBe(JSON.stringify(built.get(W1)));
    expect(JSON.stringify(built.get('2026-12-05')!.level)).not.toBe(JSON.stringify(built.get(W1)!.level));
    const secret = generateWeekly(W1, 'test-secret');
    expect(JSON.stringify(generateWeekly(W1, 'test-secret'))).toBe(JSON.stringify(secret));
    expect(JSON.stringify(secret.level)).not.toBe(JSON.stringify(built.get(W1)!.level));
    expect(weeklyFeatures(W1)).toEqual(weeklyFeatures(W1));
  }, 120000);

  test('every week is solvable by the same solver checks as the daily puzzle', () => {
    for (const [w, g] of built) {
      const L = g.level;
      expect(L).toMatchObject({ day: weeklyKey(w), number: weeklyNumber(w), weekly: weeklyNumber(w) });
      // the starting spot and the solution are both accepted by the server; the start misses, the solution wins
      expect(() => parsePlacement(L, { moon: L.moon.start, angle: L.moon.startAngle }, []), w).not.toThrow();
      expect(() => parsePlacement(L, g.solution, []), w).not.toThrow();
      expect(trace(L, { moon: L.moon.start, angle: L.moon.startAngle }).result, w).not.toBe('hit');
      const sol = trace(L, { ...g.solution, t: 0 });
      expect(sol.result, w).toBe('hit');
      // the winning beam bounces off the moon's own mirror, and the solver found at least 3 winning shots
      expect(sol.rays.find((r) => r.result === 'hit')!.pts.some((p) => p.bounce && !p.fixed), w).toBe(true);
      expect(g.solutions, w).toBeGreaterThanOrEqual(3);
    }
  });

  test('is harder than a daily board: a smaller beacon, two pieces, more planets, fewer shots', () => {
    for (const [w, g] of built) {
      expect(g.level.target.r, w).toBe(WEEKLY_TUNING.targetR);
      expect(g.level.target.r, w).toBeLessThan(1.5); // the daily beacon
      const pieces = weeklyFeatures(w);
      expect(pieces.length).toBe(2);
      expect(new Set(pieces).size).toBe(2);
      expect(pieces).not.toContain('plain');
      expect(g.level.bodies.filter((b) => b.kind === 'planet').length, w).toBe(WEEKLY_TUNING.planets);
      expect(shotsFor(g.level)).toBe(WEEKLY_SHOTS);
    }
    expect(WEEKLY_SHOTS).toBeLessThan(MAX_SHOTS);
    expect(shotsFor({})).toBe(MAX_SHOTS);
  });
});

describe('weekly challenge on the server', () => {
  let store: MemoryStore;
  beforeEach(() => { store = new MemoryStore(); setStoreForTests(store); setToday('2026-11-30'); });
  const aimed = (pid: string, p: unknown) => shoot(pid, p, weeklyKey(W1), { moves: 3 }, NOW);

  test('only this week can be played, from its first Saturday', () => {
    expect(resolveDay('week')).toEqual({ day: 'week-2026-11-28', ranked: true, week: W1 });
    expect(resolveDay('week', '2026-12-05')).toMatchObject({ day: 'week-2026-12-05', week: '2026-12-05' });
    expect(() => resolveDay('week', '2026-11-27')).toThrow('starts on Saturday 28 November');
    // a week's key is accepted only while it is the current week: an ended week is a 409 (reload), a later one is not out
    expect(resolveDay('week-2026-11-28')).toEqual({ day: 'week-2026-11-28', ranked: true, week: W1 });
    expect(() => resolveDay('week-2026-11-21')).toThrow('has ended');
    expect(() => resolveDay('week-2026-11-28', '2026-12-05')).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => resolveDay('week-2026-12-05')).toThrow('not out yet');
    expect(() => resolveDay('week-2026-11-29')).toThrow('Unknown puzzle'); // not a Saturday
  });

  test('a board loaded on Friday cannot spend a shot or a helper on the next week: 409, and nothing is stored', async () => {
    setToday('2026-12-04'); // Friday of Weekly #1
    const t = await today('f', 'week');
    expect(t.level.day).toBe('week-2026-11-28');
    const miss = { moon: t.level.moon.start, angle: t.level.moon.startAngle };
    setToday('2026-12-05'); // Saturday 00:00 UTC has passed: Weekly #2 is out
    // the page sends the week it loaded (level.day)
    await expect(shoot('f', miss, t.level.day, { moves: 3 }, NOW)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('has ended') });
    await expect(applyHelper('f', 'scanner', t.level.day)).rejects.toMatchObject({ status: 409 });
    // a bare "week" (a page from before this rule) is refused too, rather than landing on the new week
    await expect(shoot('f', miss, 'week', { moves: 3 }, NOW)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Reload') });
    await expect(applyHelper('f', 'scanner', 'week')).rejects.toMatchObject({ status: 409 });
    // nothing at all under the new week, and the old week's game is untouched
    const keys = [...store.plays.keys(), ...store.shotCounters.keys(), ...store.meta.keys(), ...store.done];
    expect(keys.filter((k) => k.includes('week-2026-12-05'))).toEqual([]);
    expect(store.weekBoards.size).toBe(0);
    expect(store.shotCounters.size).toBe(0);
    expect(await store.getPlay('week-2026-11-28', 'f')).toMatchObject({ shots: [], helpers: [], status: 'playing' });
    // after a reload the page has the new week's key, which plays
    const fresh = await today('f', 'week');
    expect(fresh.level.day).toBe('week-2026-12-05');
    expect(await shoot('f', { moon: fresh.level.moon.start, angle: fresh.level.moon.startAngle }, fresh.level.day, { moves: 3 }, NOW)).toMatchObject({ shot: 1 });
  }, 180000);

  test('three weekly shots at once: exactly two are spent, the third is refused', async () => {
    const { level } = await levelFor(weeklyKey(W1));
    const miss = { moon: level.moon.start, angle: level.moon.startAngle };
    const all = await Promise.allSettled([0, 1, 2].map(() => shoot('c', miss, weeklyKey(W1), { moves: 3 }, NOW)));
    const ok = all.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof shoot>>>).value);
    const refused = all.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason);
    expect(ok.map((r) => r.shot).sort()).toEqual([1, 2]);
    expect(ok.map((r) => r.status).sort()).toEqual(['lost', 'playing']);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ status: 409 });
    expect((await store.getPlay(weeklyKey(W1), 'c')).shots).toHaveLength(2);
    expect(store.weekBoards.get(W1)?.size).toBe(1);
  }, 120000);

  test('a weekly win leaves the streak, the games count and the all-time board as they were', async () => {
    // a pilot with a daily history: 4 games, 1700 points, a 3-day streak (best 5)
    store.allBoard.set('h', 1700);
    store.games.set('h', 4);
    store.streaks.set('h', { current: 3, best: 5, last: '2026-11-29' });
    store.dayBoards.set('2026-11-29', new Map([['h', 1000]]));
    const before = JSON.stringify([[...store.allBoard], [...store.games], [...store.streaks], [...store.dayBoards].map(([d, m]) => [d, [...m]])]);
    const g = await levelFor(weeklyKey(W1));
    await today('h', 'week', NOW - 60_000);
    const r = await shoot('h', g.solution, weeklyKey(W1), { moves: 4 }, NOW + ORBIT_PERIOD * 1000);
    expect(r).toMatchObject({ result: 'hit', status: 'won', score: 1000, streak: { current: 3, best: 5 } });
    expect(store.weekBoards.get(W1)?.get('h')).toBe(1000);
    expect(JSON.stringify([[...store.allBoard], [...store.games], [...store.streaks], [...store.dayBoards].map(([d, m]) => [d, [...m]])])).toBe(before);
    const all = await leaderboard('h', 'all');
    expect(all.me).toMatchObject({ score: 1700, games: 4, best: 5 });
    expect((await today('h')).me.streak).toEqual({ current: 3, best: 5 });
  }, 120000);

  test('two shots, one set per player for the whole week, its own board and no streak', async () => {
    const { level } = await levelFor(weeklyKey(W1));
    expect(level.weekly).toBe(1);
    const t = await today('w', 'week');
    expect(t.level.day).toBe('week-2026-11-28');
    expect(t.archive).toBe(false);
    const miss = { moon: level.moon.start, angle: level.moon.startAngle };
    expect(await aimed('w', miss)).toMatchObject({ shot: 1, status: 'playing', name: expect.any(String) }); // a generated name, as today
    expect(await aimed('w', miss)).toMatchObject({ shot: 2, status: 'lost' });
    await expect(aimed('w', miss)).rejects.toThrow("This week's challenge is already finished.");
    // a new day in the same week is still the same challenge, already played
    setToday('2026-12-03');
    await expect(aimed('w', miss)).rejects.toMatchObject({ status: 409 });
    expect((await today('w', 'week')).me.play).toMatchObject({ status: 'lost', shots: [expect.any(String), expect.any(String)] });
    // on the week board, not on the day or all-time boards, and the streak is untouched
    const board = await leaderboard('w', 'week');
    expect(board).toMatchObject({ scope: 'week', week: 1, players: 1, me: { rank: 1, score: 0, you: true } });
    expect(store.dayBoards.size).toBe(0);
    expect(store.allBoard.size).toBe(0);
    expect((await today('w')).me.streak).toEqual({ current: 0, best: 0 });
    expect((await leaderboard('w', 'day')).players).toBe(0);
  }, 120000);

  test('a win scores like the daily puzzle, after the same anti-cheat checks', async () => {
    const g = await levelFor(weeklyKey(W1));
    await today('p', 'week', NOW - 5_000); // opens the board 5 s before NOW (the too-fast check counts from here)
    // not aimed on the board, or aimed too fast: turned away without using a shot
    await expect(shoot('p', g.solution, weeklyKey(W1), { moves: 0 }, NOW)).rejects.toThrow('looks like a script');
    await expect(shoot('p', g.solution, weeklyKey(W1), { moves: 2 }, NOW)).rejects.toMatchObject({ status: 403 });
    await applyHelper('p', 'scanner', weeklyKey(W1));
    // one orbit later (the moons are back where the solution needs them), well after opening the board
    const r = await shoot('p', g.solution, weeklyKey(W1), { moves: 3 }, NOW + ORBIT_PERIOD * 1000);
    expect(r).toMatchObject({ shot: 1, result: 'hit', status: 'won', score: 1000 - 150 });
    expect(store.weekBoards.get(W1)?.get('p')).toBe(850);
    const board = await leaderboard('p', 'week');
    expect(board.top[0]).toMatchObject({ rank: 1, score: 850, you: true });
    // next Saturday's board starts empty
    expect((await leaderboard('p', 'week', '2026-12-05')).players).toBe(0);
  }, 120000);
});

describe('cold generation', () => {
  let store: MemoryStore;
  beforeEach(() => { store = new MemoryStore(); setStoreForTests(store); forgetLevelsForTests(); setToday('2026-11-30'); });

  test('a cold level is built once: a second server waits on the cache (Redis lock) instead of building it too', async () => {
    const DAY = '2026-11-16';
    const set = vi.spyOn(store, 'setCached');
    const a = levelFor(DAY);
    forgetLevelsForTests(); // the second request lands on another server: no shared memory, only the store
    const b = levelFor(DAY);
    const [ga, gb] = await Promise.all([a, b]);
    expect(JSON.stringify(gb)).toBe(JSON.stringify(ga));
    expect(set.mock.calls.filter(([k]) => k === `level:v5:${DAY}`)).toHaveLength(1);
    expect(store.locks.size).toBe(0); // let go once built
  }, 120000);

  test('a slow cold build does not put the page\'s moon clock behind: `now` is the time the answer leaves, and its shots are accepted', async () => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      // the store read and build take 45 s (a cold weekly board on a slow server)
      const get = store.getCached.bind(store);
      vi.spyOn(store, 'getCached').mockImplementation(async (k) => { clock += 45_000; return get(k); });
      const t = await today('slow', 'week');
      expect(t.now).toBe(clock);
      // the page fires at once, with the moons where its clock (server now + elapsed) shows them
      const miss = { moon: t.level.moon.start, angle: t.level.moon.startAngle, t: orbitClock(t.level, t.now) };
      expect(await shoot('slow', miss, t.level.day, { moves: 1 }, clock)).toMatchObject({ shot: 1 });
      // Voyage levels past the prebuilt ones are built on first use too
      const name = store.getName.bind(store);
      vi.spyOn(store, 'getName').mockImplementation(async (p) => { clock += 45_000; return name(p); });
      expect((await voyage('slow')).now).toBe(clock);
    } finally {
      vi.restoreAllMocks();
    }
  }, 180000);

  test('while another server holds the lock, a request waits, and gives up with 503 rather than building', async () => {
    await store.lock('level:v5:x', 'other-server', 50);
    const build = vi.fn(() => { throw new Error('must not build'); });
    await expect(cachedOrBuilt('level:v5:x', build, 600)).rejects.toMatchObject({ status: 503 });
    expect(build).not.toHaveBeenCalled();
    // and when the other server's level shows up in the cache while waiting, that one is used
    const lvl = await levelFor('2026-11-17');
    forgetLevelsForTests();
    await store.lock('level:v5:2026-11-17', 'other-server', 50);
    expect(JSON.stringify(await cachedOrBuilt('level:v5:2026-11-17', build, 600))).toBe(JSON.stringify(lvl));
  }, 120000);

  test('the cron warms next week\'s challenge from Thursday as well as Friday', () => {
    expect(levelsToWarm('2026-12-02')).toEqual(['2026-12-02', '2026-12-03', 'week-2026-11-28']); // Wednesday
    expect(levelsToWarm('2026-12-03')).toEqual(['2026-12-03', '2026-12-04', 'week-2026-11-28', 'week-2026-12-05']); // Thursday
    expect(levelsToWarm('2026-12-04')).toEqual(['2026-12-04', '2026-12-05', 'week-2026-11-28', 'week-2026-12-05']); // Friday
    expect(levelsToWarm('2026-12-05')).toEqual(['2026-12-05', '2026-12-06', 'week-2026-12-05']); // Saturday
    expect(levelsToWarm('2026-11-20')).toEqual(['2026-11-20', '2026-11-21']); // before the first week
  });

  test('the routes that may build a level allow 60 s', () => {
    for (const route of [todayRoute, shotRoute, helperRoute, cronRoute]) expect((route as { maxDuration?: number }).maxDuration).toBe(60);
  });

  test('the slowest weeks stay within the attempt budget and still have two pieces', () => {
    // before the budget these took 27 s, 67 s and 35 s (up to 480 attempts) on the dev container
    for (const w of ['2026-12-05', '2026-12-19', '2026-12-26']) {
      const t0 = Date.now();
      const g = generateWeekly(w);
      const ms = Date.now() - t0;
      expect(g.attempts, w).toBeLessThanOrEqual(WEEKLY_ATTEMPTS);
      expect(ms, `${w} took ${ms} ms`).toBeLessThan(40_000);
      expect(piecesOn(g.level).length, w).toBeGreaterThanOrEqual(2);
      expect(g.level.weekly).toBe(weeklyNumber(w));
    }
  }, 120000);

  test('never a weekly board with fewer than two pieces: another pair is picked, or it fails loudly', () => {
    const never = ['nope' as Feature, 'blackhole' as Feature]; // a piece the generator cannot place
    const g = generateWeekly(W1, '', { pairs: [never, ['wormhole', 'blackhole']] });
    expect(piecesOn(g.level)).toEqual(expect.arrayContaining(['wormhole', 'blackhole']));
    expect(g.level).toMatchObject({ day: weeklyKey(W1), weekly: 1 });
    // pinned: the week's own pair comes first, then every other pair once
    const pairs = weeklyPairs(W1);
    expect(pairs[0]).toEqual(weeklyFeatures(W1));
    expect(pairs).toHaveLength(21);
    expect(new Set(pairs.map((p) => [...p].sort().join('+'))).size).toBe(21);
    // nothing fits: an error, not a board with one piece or none
    expect(() => generateWeekly(W1, '', { pairs: [never], attempts: 20 })).toThrow('two pieces');
    expect(() => generateWeekly(W1, '', { pairs: [never, never, never], attempts: WEEKLY_ATTEMPTS })).toThrow('two pieces');
  }, 120000);
});

describe('weekly share text and link preview', () => {
  test('share text is marked Weekly #N, has two squares and links to the weekly challenge', () => {
    expect(weeklyShareText({ number: 3, shots: ['rock', 'hit'], score: 700, helpers: [] }))
      .toBe('ORBIT Weekly #3 🌌\n🟥🟩  700 pts\nno helpers\nhttps://orbitpuzzle.com/?ref=share&week=3');
    expect(weeklyShareText({ number: 1, shots: ['rock', 'absorbed'], score: 0, helpers: ['scanner'] }))
      .toBe('ORBIT Weekly #1 🌌\n🟥🟥  beacon dark\nhelpers 📡\nhttps://orbitpuzzle.com/?ref=share&week=1');
    expect(weeklyShareText({ number: 2, shots: ['hit'], score: 1000, helpers: [] }).split('\n')[1]).toBe('🟩⬛  1000 pts');
    expect(shareUrl({ kind: 'weekly', n: 3 })).toBe('https://orbitpuzzle.com/?ref=share&week=3');
  });

  test('?week= gets its own preview, like the daily puzzle', () => {
    const today = '2026-12-09'; // Weekly #2
    const p = previewForPage({ week: '2' }, today);
    expect(p).toEqual({ kind: 'weekly', week: '2026-12-05', number: 2 });
    expect(previewForPage({ week: '' }, today)).toEqual(p); // any number previews this week's
    expect(previewText(p)).toMatchObject({ headline: 'Weekly #2', sub: 'Week of Saturday, 5 December 2026' });
    expect(previewText(p).title).toContain('Weekly #2');
    expect(previewPageUrl(p)).toBe('https://orbitpuzzle.com/?week=2');
    const url = new URL(previewImagePath(p), 'https://x');
    expect(url.searchParams.get('mode')).toBe('weekly');
    expect(previewFromImageQuery(url.searchParams, today)).toEqual(p);
    // a week that has not started, a day that is not a Saturday, or before the first week: no image
    for (const q of ['mode=weekly&week=2026-12-12', 'mode=weekly&week=2026-12-06', 'mode=weekly&week=2026-11-21', 'mode=weekly']) {
      expect(previewFromImageQuery(new URLSearchParams(q), today), q).toBeNull();
    }
    // before the first weekly challenge, ?week= previews today's puzzle
    expect(previewForPage({ week: '1' }, '2026-11-27').kind).toBe('daily');
  });
});
