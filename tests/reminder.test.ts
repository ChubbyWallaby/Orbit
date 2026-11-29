import { describe, expect, test } from 'vitest';
import { REMINDER_URL, nextDay, reminderHref, reminderIcs, reminderStart, streakStakes } from '@/game/reminder';
import manifest from '@/app/manifest';

const NOW = new Date('2026-11-29T18:42:10Z');

/** Unfolds an iCalendar file into its content lines (RFC 5545 section 3.1). */
const unfold = (ics: string) => ics.replace(/\r\n[ \t]/g, '').split('\r\n').filter(Boolean);

describe('reminder calendar file', () => {
  const ics = reminderIcs({ date: '2026-11-30', time: '19:00' }, NOW);
  const lines = unfold(ics);

  test('is one calendar with exactly one daily repeating event linking to ?ref=reminder', () => {
    expect(lines[0]).toBe('BEGIN:VCALENDAR');
    expect(lines.at(-1)).toBe('END:VCALENDAR');
    expect(lines).toContain('VERSION:2.0');
    expect(lines.some((l) => l.startsWith('PRODID:'))).toBe(true);
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(1);
    expect(lines.filter((l) => l === 'END:VEVENT')).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('RRULE:'))).toEqual(['RRULE:FREQ=DAILY']);
    expect(lines).toContain(`URL:${REMINDER_URL}`);
    expect(REMINDER_URL).toBe('https://orbitpuzzle.com/?ref=reminder');
    expect(lines.find((l) => l.startsWith('DESCRIPTION:'))).toContain('https://orbitpuzzle.com/?ref=reminder');
  });

  test('starts on the asked day and time, floating, with a stable UID and a UTC stamp', () => {
    expect(lines).toContain('DTSTART:20261130T190000');
    expect(lines).toContain('DTSTAMP:20261129T184210Z');
    expect(lines.filter((l) => l.startsWith('UID:'))).toHaveLength(1);
    expect(reminderIcs({ date: '2026-12-01', time: '07:00' }, NOW)).toContain(lines.find((l) => l.startsWith('UID:')));
  });

  test('every line ends in CRLF and fits 75 octets; every BEGIN has its END', () => {
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    for (const l of ics.split('\r\n')) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
    const stack: string[] = [];
    for (const l of lines) {
      if (l.startsWith('BEGIN:')) stack.push(l.slice(6));
      if (l.startsWith('END:')) expect(stack.pop()).toBe(l.slice(4));
    }
    expect(stack).toEqual([]);
  });

  test('bad or missing input falls back to tomorrow at 09:00', () => {
    expect(reminderStart({}, NOW)).toEqual({ date: '2026-11-30', time: '09:00' });
    expect(reminderStart({ date: '2026-02-30', time: '25:00' }, NOW)).toEqual({ date: '2026-11-30', time: '09:00' });
    expect(reminderStart({ date: 'x\r\nBEGIN:VEVENT', time: '9:00\r\nRRULE:FREQ=HOURLY' }, NOW)).toEqual({ date: '2026-11-30', time: '09:00' });
    expect(reminderStart({ date: '2027-01-05', time: '06:30' }, NOW)).toEqual({ date: '2027-01-05', time: '06:30' });
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
  });

  test('the button asks for the local date tomorrow at the current local hour', () => {
    const local = new Date(2026, 11, 31, 21, 37); // 31 Dec, 21:37 local
    const u = new URL(reminderHref(local), 'https://x');
    expect(u.pathname).toBe('/reminder.ics');
    expect(Object.fromEntries(u.searchParams)).toEqual({ date: '2027-01-01', time: '21:00' });
  });
});

describe('streak stakes', () => {
  test('says what a skipped day costs', () => {
    expect(streakStakes({ current: 4, best: 9 }, true)).toBe('Skip tomorrow and your 4-day streak goes back to 0.');
    expect(streakStakes({ current: 9, best: 9 }, true)).toBe('Skip tomorrow and your 9-day streak, your best ever, goes back to 0.');
    expect(streakStakes({ current: 1, best: 1 }, true)).toBe('Skip tomorrow and your 1-day streak goes back to 0.');
    expect(streakStakes({ current: 0, best: 5 }, false)).toBe('Light the beacon tomorrow to start a new streak.');
  });
});

describe('web app manifest', () => {
  const m = manifest();
  test('can be installed and opens the puzzle as a reminder visit', () => {
    expect(m.name).toBeTruthy();
    expect(m.short_name).toBe('Orbit');
    expect(m.start_url).toBe('/?ref=reminder');
    expect(m.display).toBe('standalone');
    expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/);
    const sizes = (m.icons ?? []).filter((i) => i.type === 'image/png' && i.purpose !== 'maskable').map((i) => i.sizes);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect((m.icons ?? []).some((i) => i.purpose === 'maskable')).toBe(true);
  });
});
