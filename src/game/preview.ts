// Link previews (Open Graph / Twitter cards): what a shared link shows before anyone opens it.
// One image per puzzle: today's or a past day's puzzle by number and date, a Voyage level by number,
// the weekly challenge by number and the Saturday its week started.
// Never anything from the level itself, so a preview cannot give away the board or the answer.
import { LAUNCH_DAY, SITE_URL, WEEKLY_LAUNCH, puzzleNumber, weekStart, weeklyNumber } from './rules';
import { voyageSpec } from './voyage-spec';

export type Preview =
  | { kind: 'daily'; day: string; number: number }
  | { kind: 'archive'; day: string; number: number }
  | { kind: 'voyage'; n?: number }
  | { kind: 'weekly'; week: string; number: number };

export const PREVIEW_SIZE = { width: 1200, height: 630 } as const;
/** Bumped when the image design changes, so caches that kept the old one for a year fetch the new one. */
export const PREVIEW_VERSION = '1';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_VOYAGE = 100000;

const first = (v: string | string[] | null | undefined) => (Array.isArray(v) ? v[0] : v) ?? undefined;
const isDay = (d: string | undefined): d is string => !!d && DAY_RE.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
const voyageN = (raw: string | undefined) => {
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 1 && n <= MAX_VOYAGE ? n : undefined;
};

/**
 * Which preview a page address gets, read the same way as the game reads it: `?day=` (a past day),
 * `?week=` (this week's challenge, whatever the number), `?voyage=` (a level), else today. A day that
 * is not a playable past day falls back to today.
 */
export function previewForPage(q: { day?: string | string[]; voyage?: string | string[]; week?: string | string[] }, today: string): Preview {
  const day = first(q.day);
  if (isDay(day) && day >= LAUNCH_DAY && day < today) return { kind: 'archive', day, number: puzzleNumber(day) };
  if (q.week !== undefined && weekStart(today) >= WEEKLY_LAUNCH) return { kind: 'weekly', week: weekStart(today), number: weeklyNumber(weekStart(today)) };
  if (q.voyage !== undefined) return { kind: 'voyage', n: voyageN(first(q.voyage)) };
  return { kind: 'daily', day: today, number: puzzleNumber(today) };
}

/** The image route's address for a preview (relative; metadataBase makes it absolute). */
export function previewImagePath(p: Preview): string {
  const q = new URLSearchParams({ mode: p.kind });
  if (p.kind === 'weekly') q.set('week', p.week);
  else if (p.kind !== 'voyage') q.set('day', p.day);
  else if (p.n) q.set('level', String(p.n));
  q.set('v', PREVIEW_VERSION);
  return `/og?${q}`;
}

/** Reads the image route's query back. null for anything that is not a real puzzle (or not out yet). */
export function previewFromImageQuery(q: URLSearchParams, today: string): Preview | null {
  const mode = q.get('mode');
  if (mode === 'voyage') {
    const raw = q.get('level');
    if (raw === null) return { kind: 'voyage' };
    const n = voyageN(raw);
    return n ? { kind: 'voyage', n } : null;
  }
  if (mode === 'weekly') {
    // a Saturday from the first week to this one
    const week = q.get('week') ?? undefined;
    if (!isDay(week) || weekStart(week) !== week || week < WEEKLY_LAUNCH || week > weekStart(today)) return null;
    return { kind: 'weekly', week, number: weeklyNumber(week) };
  }
  const day = q.get('day') ?? undefined;
  if (!isDay(day) || day < LAUNCH_DAY || day > today) return null;
  if (mode === 'daily') return { kind: 'daily', day, number: puzzleNumber(day) };
  if (mode === 'archive') return { kind: 'archive', day, number: puzzleNumber(day) };
  return null;
}

const longDate = (day: string) => new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortDate = (day: string) => new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The words on the image and in the page's title tags. */
export function previewText(p: Preview): { title: string; eyebrow: string; headline: string; sub: string; alt: string } {
  if (p.kind === 'voyage') {
    const chapter = p.n ? voyageSpec(p.n).chapter : undefined;
    return {
      title: p.n ? `Orbit Voyage, level ${p.n}${chapter ? `: ${chapter}` : ''}` : 'Orbit Voyage: an endless run of light-bending puzzles',
      eyebrow: 'Orbit Voyage',
      headline: p.n ? `Level ${p.n}` : 'Voyage',
      sub: chapter ?? 'Levels that get harder as you go',
      alt: p.n ? `Orbit Voyage level ${p.n}${chapter ? `, ${chapter}` : ''}` : 'Orbit Voyage',
    };
  }
  if (p.kind === 'weekly') {
    return {
      title: `Orbit Weekly #${p.number}: this week’s harder light-bending puzzle`,
      eyebrow: 'Orbit · weekly challenge',
      headline: `Weekly #${p.number}`,
      sub: `Week of ${longDate(p.week)}`,
      alt: `Orbit weekly challenge #${p.number}, week of ${longDate(p.week)}`,
    };
  }
  if (p.kind === 'archive') {
    return {
      title: `Orbit #${p.number} (${shortDate(p.day)}): a daily light-bending puzzle`,
      eyebrow: 'Orbit · from the archive',
      headline: `Daily #${p.number}`,
      sub: longDate(p.day),
      alt: `Orbit daily puzzle #${p.number}, ${longDate(p.day)}`,
    };
  }
  return {
    title: `Orbit #${p.number}: today’s light-bending puzzle`,
    eyebrow: 'Orbit · daily puzzle',
    headline: `Daily #${p.number}`,
    sub: longDate(p.day),
    alt: `Orbit daily puzzle #${p.number}, ${longDate(p.day)}`,
  };
}

/** The page a preview belongs to, without tracking parameters (og:url). */
export function previewPageUrl(p: Preview): string {
  if (p.kind === 'archive') return `${SITE_URL}/?day=${p.day}`;
  if (p.kind === 'voyage') return p.n ? `${SITE_URL}/?voyage=${p.n}` : `${SITE_URL}/?voyage`;
  if (p.kind === 'weekly') return `${SITE_URL}/?week=${p.number}`;
  return `${SITE_URL}/`;
}
