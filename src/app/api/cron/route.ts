import type { NextRequest } from 'next/server';
import { levelFor } from '@/server/game';
import { utcDay, weekStart, weeklyKey } from '@/game/rules';

// Called by Vercel Cron shortly after midnight UTC so the first player of the day
// does not wait for the level generator. Also prepares tomorrow's level, and the weekly challenge
// (this week's, and on Fridays next week's, which comes out on Saturday).
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const today = utcDay();
  const tomorrow = utcDay(new Date(Date.now() + 86400000));
  const weeks = [...new Set([weeklyKey(weekStart(today)), weeklyKey(weekStart(tomorrow))])];
  await Promise.all([levelFor(today), levelFor(tomorrow), ...weeks.map(levelFor)]);
  return Response.json({ warmed: [today, tomorrow, ...weeks] });
}
