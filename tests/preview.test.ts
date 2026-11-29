import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { previewForPage, previewFromImageQuery, previewImagePath, previewPageUrl, previewText } from '@/game/preview';

const TODAY = '2026-11-29';

describe('link previews', () => {
  test('each page address gets its own preview', () => {
    expect(previewForPage({}, TODAY)).toEqual({ kind: 'daily', day: TODAY, number: 20 });
    expect(previewForPage({ ref: 'share' } as never, TODAY)).toEqual({ kind: 'daily', day: TODAY, number: 20 });
    expect(previewForPage({ day: '2026-11-20' }, TODAY)).toEqual({ kind: 'archive', day: '2026-11-20', number: 11 });
    expect(previewForPage({ day: ['2026-11-12', 'x'] }, TODAY)).toEqual({ kind: 'archive', day: '2026-11-12', number: 3 });
    expect(previewForPage({ voyage: '7' }, TODAY)).toEqual({ kind: 'voyage', n: 7 });
    expect(previewForPage({ voyage: '' }, TODAY)).toEqual({ kind: 'voyage', n: undefined });
    expect(previewForPage({ voyage: '-3' }, TODAY)).toEqual({ kind: 'voyage', n: undefined });
  });

  test('a day that is not a playable past day falls back to today', () => {
    for (const day of [TODAY, '2099-01-01', '2026-11-09', '2026-13-40', 'nope']) {
      expect(previewForPage({ day }, TODAY).kind).toBe('daily');
    }
  });

  test('the image address round-trips and rejects anything else', () => {
    for (const p of [previewForPage({}, TODAY), previewForPage({ day: '2026-11-20' }, TODAY), previewForPage({ voyage: '7' }, TODAY), previewForPage({ voyage: '' }, TODAY)]) {
      const url = new URL(previewImagePath(p), 'https://x');
      expect(url.pathname).toBe('/og');
      expect(previewFromImageQuery(url.searchParams, TODAY)).toEqual(p.kind === 'voyage' && !p.n ? { kind: 'voyage' } : p);
    }
    for (const q of ['mode=daily&day=2099-01-01', 'mode=archive&day=2026-11-01', 'mode=daily', 'mode=x&day=2026-11-20', 'mode=voyage&level=0', 'mode=voyage&level=abc', '']) {
      expect(previewFromImageQuery(new URLSearchParams(q), TODAY)).toBeNull();
    }
  });

  test('titles name the puzzle by number, date or level', () => {
    expect(previewText({ kind: 'daily', day: TODAY, number: 20 }).headline).toBe('Daily #20');
    expect(previewText({ kind: 'daily', day: TODAY, number: 20 }).sub).toBe('Sunday, 29 November 2026');
    expect(previewText({ kind: 'archive', day: '2026-11-20', number: 11 }).title).toContain('#11');
    expect(previewText({ kind: 'voyage', n: 7 }).title).toBe('Orbit Voyage, level 7: Black holes');
    expect(previewPageUrl({ kind: 'archive', day: '2026-11-20', number: 11 })).toBe('https://orbitpuzzle.com/?day=2026-11-20');
  });

  test('the preview code never reads a level, so it cannot show the board or the answer', () => {
    for (const f of ['src/game/preview.ts', 'src/app/og/route.tsx']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      for (const i of imports) expect(i, `${f} imports ${i}`).not.toMatch(/engine|generate|voyage-levels|store/);
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/levelFor|voyageLevelFor|target|solution|bodies|station/);
    }
  });
});
