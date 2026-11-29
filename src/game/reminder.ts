// "Remind me tomorrow": a calendar file with one event that repeats every day and links to the
// puzzle. Nothing is sent or stored anywhere: the player's own calendar does the reminding.
import { SITE_URL } from './rules';

/** Where a reminder (calendar event or home-screen icon) opens the game, tagged so visits can be counted. */
export const REMINDER_URL = `${SITE_URL}/?ref=reminder`;
/** The same UID every time, so adding the reminder again updates the event instead of doubling it. */
export const REMINDER_UID = 'daily-puzzle-reminder@orbitpuzzle.com';
export const DEFAULT_TIME = '09:00';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** A YYYY-MM-DD the calendar understands, or null. */
function validDate(d: string | null | undefined): string | null {
  const m = d ? DATE_RE.exec(d) : null;
  if (!m) return null;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d ? d : null;
}

/** The day after `day` (YYYY-MM-DD). */
export function nextDay(day: string): string {
  return new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
}

/**
 * The reminder's first day and time of day, as the player's browser asked for it (its own local
 * date and the hour it is there now). Anything missing or malformed falls back to tomorrow (UTC) at 09:00.
 */
export function reminderStart(q: { date?: string | null; time?: string | null }, now = new Date()): { date: string; time: string } {
  return {
    date: validDate(q.date) ?? nextDay(now.toISOString().slice(0, 10)),
    time: q.time && TIME_RE.test(q.time) ? q.time : DEFAULT_TIME,
  };
}

/** The address the result card's button opens: the player's local date tomorrow, at the current local hour. */
export function reminderHref(local: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const today = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
  return `/reminder.ics?${new URLSearchParams({ date: nextDay(today), time: `${pad(local.getHours())}:00` })}`;
}

// RFC 5545: text values escape \ ; , and newlines; lines end in CRLF and fold at 75 octets.
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const octets = (s: string) => new TextEncoder().encode(s).length;
function fold(line: string): string {
  if (octets(line) <= 75) return line;
  const parts: string[] = [];
  let cur = '';
  for (const ch of line) {
    const limit = parts.length ? 74 : 75; // continuation lines start with a space
    if (octets(cur + ch) > limit) { parts.push(cur); cur = ''; }
    cur += ch;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * The calendar file. The start time is "floating" (no time zone), so the event rings at that time of
 * day wherever the player is. A 5-minute event with an alert at its start, repeating daily.
 */
export function reminderIcs(start: { date: string; time: string }, now = new Date()): string {
  const dt = `${start.date.replace(/-/g, '')}T${start.time.replace(':', '')}00`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//orbitpuzzle.com//Orbit daily reminder//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${REMINDER_UID}`,
    `DTSTAMP:${stamp(now)}`,
    `DTSTART:${dt}`,
    'DURATION:PT5M',
    'RRULE:FREQ=DAILY',
    `SUMMARY:${esc('Orbit: today’s puzzle is ready')}`,
    `DESCRIPTION:${esc(`A new Orbit puzzle is out. Keep your streak going: ${REMINDER_URL}`)}`,
    `URL:${REMINDER_URL}`,
    'TRANSP:TRANSPARENT',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${esc('Orbit: today’s puzzle is ready')}`,
    'TRIGGER:PT0M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** What skipping a day costs, in words for the result card. */
export function streakStakes(streak: { current: number; best: number }, won: boolean): string {
  if (!won || streak.current === 0) return 'Light the beacon tomorrow to start a new streak.';
  const best = streak.current >= streak.best && streak.current > 1 ? ', your best ever,' : '';
  return `Skip tomorrow and your ${streak.current}-day streak${best} goes back to 0.`;
}
