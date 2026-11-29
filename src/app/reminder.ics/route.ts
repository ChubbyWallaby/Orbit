// The "Remind me tomorrow" calendar file: one event repeating daily, linking to /?ref=reminder.
//   /reminder.ics?date=2026-11-30&time=19:00   (the player's local date and time of day; both optional)
// Served rather than built in the page because phones (iOS above all) only offer "Add to Calendar"
// for a real address answered with text/calendar. Nothing about the player is read or kept.
import type { NextRequest } from 'next/server';
import { reminderIcs, reminderStart } from '@/game/reminder';

export function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const body = reminderIcs(reminderStart({ date: q.get('date'), time: q.get('time') }));
  return new Response(body, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="orbit-reminder.ics"',
      'Cache-Control': 'private, no-store',
    },
  });
}
