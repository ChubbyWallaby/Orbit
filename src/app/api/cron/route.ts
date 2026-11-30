import type { NextRequest } from 'next/server';
import { levelFor, levelsToWarm } from '@/server/game';
import { utcDay } from '@/game/rules';

// a cold weekly challenge takes several seconds to build (see WEEKLY_ATTEMPTS)
export const maxDuration = 60;

// Called by Vercel Cron shortly after midnight UTC so the first player of the day
// does not wait for the level generator. Also prepares tomorrow's level, and the weekly challenge
// (this week's, and from Thursday next week's, which comes out on Saturday).
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const warm = levelsToWarm(utcDay());
  // one after another: generation is CPU work, so running them side by side would not be quicker
  for (const day of warm) await levelFor(day);
  return Response.json({ warmed: warm });
}
