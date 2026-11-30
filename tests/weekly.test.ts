// The weekly challenge: its calendar, the generator (deterministic, solvable, harder than a daily
// board), the server rules (two shots, one set per week, the same anti-cheat checks), its own
// leaderboard scope, and the share text.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { trace } from '@/game/engine';
import { generateWeekly, weeklyFeatures, ORBIT_PERIOD, WEEKLY_TUNING } from '@/game/generate';
import { MAX_SHOTS, WEEKLY_SHOTS, shareUrl, shotsFor, weekOfKey, weekStart, weeklyKey, weeklyNumber, weeklyShareText } from '@/game/rules';
import { previewForPage, previewFromImageQuery, previewImagePath, previewPageUrl, previewText } from '@/game/preview';
import { MemoryStore, setStoreForTests } from '@/server/store';
import { applyHelper, leaderboard, levelFor, parsePlacement, resolveDay, shoot, today } from '@/server/game';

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
  const aimed = (pid: string, p: unknown) => shoot(pid, p, 'week', { moves: 3 }, NOW);

  test('only this week can be played, from its first Saturday', () => {
    expect(resolveDay('week')).toEqual({ day: 'week-2026-11-28', ranked: true, week: W1 });
    expect(resolveDay('week', '2026-12-05')).toMatchObject({ day: 'week-2026-12-05', week: '2026-12-05' });
    expect(() => resolveDay('week', '2026-11-27')).toThrow('starts on Saturday 28 November');
    // a week's own key is not something a player can ask for (no past or future weeks)
    expect(() => resolveDay('week-2026-11-21')).toThrow('Unknown puzzle');
  });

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
    await expect(shoot('p', g.solution, 'week', { moves: 0 }, NOW)).rejects.toThrow('looks like a script');
    await expect(shoot('p', g.solution, 'week', { moves: 2 }, NOW)).rejects.toMatchObject({ status: 403 });
    await applyHelper('p', 'scanner', 'week');
    // one orbit later (the moons are back where the solution needs them), well after opening the board
    const r = await shoot('p', g.solution, 'week', { moves: 3 }, NOW + ORBIT_PERIOD * 1000);
    expect(r).toMatchObject({ shot: 1, result: 'hit', status: 'won', score: 1000 - 150 });
    expect(store.weekBoards.get(W1)?.get('p')).toBe(850);
    const board = await leaderboard('p', 'week');
    expect(board.top[0]).toMatchObject({ rank: 1, score: 850, you: true });
    // next Saturday's board starts empty
    expect((await leaderboard('p', 'week', '2026-12-05')).players).toBe(0);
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
