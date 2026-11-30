// A small in-memory stand-in for the Upstash Redis client: just the commands RedisStore uses, with
// every round trip recorded (a pipeline's exec is one round trip holding all its commands). Lets the
// tests run the real RedisStore code without a network or the real database.
type Cmd = { cmd: string; key: string; args: unknown[] };
type Z = Map<string, number>;

export class FakeRedis {
  data = new Map<string, unknown>();
  trips: Cmd[][] = [];

  private str(key: string) { return this.data.get(key) as string | number | undefined; }
  private hash(key: string, make = false) {
    let h = this.data.get(key) as Record<string, unknown> | undefined;
    if (!h && make) { h = {}; this.data.set(key, h); }
    return h;
  }
  private zset(key: string, make = false) {
    let z = this.data.get(key) as Z | undefined;
    if (!z && make) { z = new Map(); this.data.set(key, z); }
    return z;
  }
  private sorted(key: string) {
    return [...(this.zset(key) ?? new Map()).entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
  }

  /** Runs one command; `trip` is the round trip it belongs to. */
  private run(trip: Cmd[], cmd: string, key: string, args: unknown[]): unknown {
    trip.push({ cmd, key, args });
    switch (cmd) {
      case 'get': return this.str(key) ?? null;
      case 'set': {
        const [value, opts] = args as [unknown, { nx?: boolean } | undefined];
        if (opts?.nx && this.data.has(key)) return null;
        this.data.set(key, value);
        return 'OK';
      }
      case 'del': return this.data.delete(key) ? 1 : 0;
      case 'incr': { const n = Number(this.str(key) ?? 0) + 1; this.data.set(key, n); return n; }
      case 'expire': return this.data.has(key) ? 1 : 0;
      case 'mget': return [key, ...(args as string[])].map((k) => this.str(k) ?? null);
      case 'hset': { const h = this.hash(key, true)!; Object.assign(h, args[0]); return Object.keys(args[0] as object).length; }
      case 'hsetnx': { const h = this.hash(key, true)!; const [f, v] = args as [string, unknown]; if (f in h) return 0; h[f] = v; return 1; }
      case 'hget': return this.hash(key)?.[args[0] as string] ?? null;
      case 'hdel': { const h = this.hash(key); if (h) delete h[args[0] as string]; return 1; }
      case 'hgetall': { const h = this.hash(key); return h && Object.keys(h).length ? { ...h } : null; }
      case 'hmget': { const h = this.hash(key) ?? {}; return Object.fromEntries((args as string[]).map((f) => [f, h[f] ?? null])); }
      case 'hincrby': { const h = this.hash(key, true)!; const [f, by] = args as [string, number]; h[f] = Number(h[f] ?? 0) + by; return h[f]; }
      case 'zadd': { const { score, member } = args[0] as { score: number; member: string }; this.zset(key, true)!.set(member, score); return 1; }
      case 'zincrby': { const [by, member] = args as [number, string]; const z = this.zset(key, true)!; z.set(member, (z.get(member) ?? 0) + by); return z.get(member); }
      case 'zcard': return this.zset(key)?.size ?? 0;
      case 'zrevrank': { const i = this.sorted(key).findIndex(([m]) => m === args[0]); return i < 0 ? null : i; }
      case 'zrange': {
        const [from, to, opts] = args as [number, number, { rev?: boolean; withScores?: boolean }];
        if (!opts?.rev) throw new Error('FakeRedis: only rev zrange');
        const rows = this.sorted(key).slice(from, to + 1);
        return opts.withScores ? rows.flatMap(([m, s]) => [m, s]) : rows.map(([m]) => m);
      }
    }
    throw new Error(`FakeRedis: ${cmd} is not supported`);
  }

  private direct(cmd: string) {
    return async (key: string, ...args: unknown[]) => { const trip: Cmd[] = []; this.trips.push(trip); return this.run(trip, cmd, key, args); };
  }
  get = this.direct('get'); set = this.direct('set'); del = this.direct('del'); incr = this.direct('incr'); expire = this.direct('expire');
  mget = this.direct('mget'); hset = this.direct('hset'); hsetnx = this.direct('hsetnx'); hget = this.direct('hget'); hdel = this.direct('hdel');
  hgetall = this.direct('hgetall'); hmget = this.direct('hmget'); hincrby = this.direct('hincrby'); zadd = this.direct('zadd');
  zincrby = this.direct('zincrby'); zcard = this.direct('zcard'); zrevrank = this.direct('zrevrank'); zrange = this.direct('zrange');

  pipeline() {
    const queued: [string, string, unknown[]][] = [];
    const p: Record<string, unknown> = {
      exec: async () => { const trip: Cmd[] = []; this.trips.push(trip); return queued.map(([c, k, a]) => this.run(trip, c, k, a)); },
    };
    for (const c of ['get', 'set', 'del', 'incr', 'expire', 'hset', 'hsetnx', 'hget', 'hgetall', 'hmget', 'hincrby', 'zadd', 'zincrby']) {
      p[c] = (key: string, ...args: unknown[]) => { queued.push([c, key, args]); return p; };
    }
    return p;
  }

  /** Every command so far, as "cmd key". */
  log() { return this.trips.flat().map((c) => `${c.cmd} ${c.key}`); }
}
