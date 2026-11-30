// RedisStore, the production store, run against an in-memory stand-in for the Upstash client
// (tests/fake-redis.ts): the weekly challenge's board writes and reads, and that a finished game is
// written in one round trip. Nothing here reaches a real Redis.
import type { Redis } from '@upstash/redis';
import { afterEach, describe, expect, test } from 'vitest';
import { RedisStore, setStoreForTests } from '@/server/store';
import { forgetLevelsForTests, levelFor, leaderboard, shoot } from '@/server/game';
import { weeklyKey } from '@/game/rules';
import { ORBIT_PERIOD } from '@/game/generate';
import { FakeRedis } from './fake-redis';

const W1 = '2026-11-28';
const WK = weeklyKey(W1);
const NOW = ORBIT_PERIOD * 1000 * 10_000_000;
const make = () => { const fake = new FakeRedis(); return { fake, store: new RedisStore(fake as unknown as Redis) }; };
afterEach(() => { delete process.env.ORBIT_DAY; });

describe('RedisStore and the weekly board', () => {
  test('a finished weekly game goes on the week board in the same round trip as its result, and on nothing else', async () => {
    const { fake, store } = make();
    expect(await store.finish(WK, 'p1', 'won', 850, false, W1)).toBe(true);
    // the "finished once" guard (SET NX), then one pipeline with everything else
    expect(fake.trips).toHaveLength(2);
    expect(fake.trips[0].map((c) => `${c.cmd} ${c.key}`)).toEqual([`set orbit:done:${WK}:p1`]);
    expect(fake.trips[1].map((c) => `${c.cmd} ${c.key}`)).toEqual([
      `hset orbit:play:${WK}:p1`,
      'hset orbit:player:p1:history',
      `zadd orbit:lb:week:${W1}`,
      `expire orbit:lb:week:${W1}`,
    ]);
    // nothing on the day or all-time boards, the games count or the streak
    expect(fake.log().filter((l) => /lb:day|lb:all|lb:games|lb:best|:streak/.test(l))).toEqual([]);
    // a second finish writes nothing
    expect(await store.finish(WK, 'p1', 'lost', 0, false, W1)).toBe(false);
    expect(fake.trips).toHaveLength(3);
  });

  test('board("week") reads that week\'s board: ranks, names, the pilot\'s own row and the player count', async () => {
    const { fake, store } = make();
    await store.setName('p1', 'Vega 1111');
    await store.setName('p2', 'Orion 2222');
    await store.finish(WK, 'p1', 'won', 700, false, W1);
    await store.finish(WK, 'p2', 'won', 1000, false, W1);
    await store.finish(WK, 'p3', 'lost', 0, false, W1); // no name: shown as Unknown pilot
    const b = await store.board('week', W1, 'p1');
    expect(b.players).toBe(3);
    expect(b.top.map((e) => [e.rank, e.name, e.score, e.you])).toEqual([[1, 'Orion 2222', 1000, false], [2, 'Vega 1111', 700, true], [3, 'Unknown pilot', 0, false]]);
    expect(b.me).toMatchObject({ rank: 2, score: 700, you: true });
    expect(b.around).toEqual([]);
    // the next week's board is another key, still empty
    expect(await store.board('week', '2026-12-05', 'p1')).toMatchObject({ players: 0, top: [], me: null });
    expect(fake.data.has(`orbit:lb:week:${W1}`)).toBe(true);
    expect(fake.data.has('orbit:lb:day:2026-11-28')).toBe(false);
  });

  test('two weekly misses through the game write the result and the week board together', async () => {
    const { fake, store } = make();
    setStoreForTests(store);
    forgetLevelsForTests();
    process.env.ORBIT_DAY = '2026-11-30';
    const { level } = await levelFor(WK);
    const miss = { moon: level.moon.start, angle: level.moon.startAngle };
    expect(await shoot('w', miss, WK, { moves: 3 }, NOW)).toMatchObject({ shot: 1, status: 'playing' });
    expect(await shoot('w', miss, WK, { moves: 3 }, NOW)).toMatchObject({ shot: 2, status: 'lost' });
    const finishTrip = fake.trips.find((t) => t.some((c) => c.cmd === 'zadd'))!;
    expect(finishTrip.map((c) => `${c.cmd} ${c.key}`)).toEqual(expect.arrayContaining([`hset orbit:play:${WK}:w`, `zadd orbit:lb:week:${W1}`]));
    expect(fake.trips.filter((t) => t.some((c) => c.cmd === 'zadd'))).toHaveLength(1);
    expect(await leaderboard('w', 'week')).toMatchObject({ scope: 'week', week: 1, players: 1, me: { rank: 1, score: 0, you: true } });
  }, 120000);
});
