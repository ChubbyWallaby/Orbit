// The link-preview image (Open Graph and Twitter card) for one puzzle, 1200x630 PNG.
//   /og?mode=daily&day=2026-11-29   /og?mode=archive&day=2026-11-12   /og?mode=voyage&level=7
//   /og?mode=weekly&week=2026-11-28 (the Saturday the week started)
// page.tsx points each page address at the right one. It shows the puzzle's number and date (or the
// Voyage level) over a fixed decoration: nothing is read from the level, so no board, target or answer.
import { ImageResponse } from 'next/og';
import type { NextRequest } from 'next/server';
import { currentDay } from '@/server/game';
import { PREVIEW_SIZE, previewFromImageQuery, previewText } from '@/game/preview';

/**
 * The image for an address never changes (a day's number and date are fixed, and the design is
 * versioned with ?v=), so it can be kept for a year by browsers, the CDN and link-preview caches.
 */
const PREVIEW_CACHE = 'public, max-age=31536000, immutable';

const C = { void: '#05060c', ink: '#e4e8f4', dim: '#8a91a8', laser: '#ff4f6e', beacon: '#5cf2c0', mirror: '#a9d8ff', gold: '#ffcf70' };

export async function GET(req: NextRequest) {
  const p = previewFromImageQuery(req.nextUrl.searchParams, currentDay());
  if (!p) return new Response('No such puzzle.', { status: 404, headers: { 'Cache-Control': 'public, max-age=300' } });
  const t = previewText(p);
  const ring = (size: number, color: string) => ({
    position: 'absolute' as const, left: 880 - size / 2, top: 315 - size / 2, width: size, height: size,
    borderRadius: size, border: `2px solid ${color}`, display: 'flex',
  });
  // Satori rotates around the centre, so each beam is placed by its midpoint
  const laser = (x1: number, y1: number, x2: number, y2: number) => {
    const len = Math.hypot(x2 - x1, y2 - y1);
    return <div style={{ position: 'absolute', left: (x1 + x2) / 2 - len / 2, top: (y1 + y2) / 2 - 2, width: len, height: 4, background: C.laser, transform: `rotate(${Math.atan2(y2 - y1, x2 - x1)}rad)`, boxShadow: `0 0 16px ${C.laser}`, display: 'flex' }} />;
  };
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', position: 'relative', background: C.void, color: C.ink, fontFamily: 'Geist' }}>
        {/* a few stars, a sun with orbit rings, a laser bending past it into a beacon: decoration only */}
        {[[120, 90, 3], [300, 540, 2], [520, 70, 2], [640, 560, 3], [760, 120, 2], [1110, 80, 3], [1150, 520, 2], [980, 600, 2], [60, 400, 2]].map(([x, y, s], i) => (
          <div key={i} style={{ position: 'absolute', left: x, top: y, width: s, height: s, borderRadius: s, background: C.ink, opacity: 0.7, display: 'flex' }} />
        ))}
        <div style={ring(460, 'rgba(169,216,255,0.16)')} />
        <div style={ring(320, 'rgba(169,216,255,0.24)')} />
        <div style={{ position: 'absolute', left: 800, top: 235, width: 160, height: 160, borderRadius: 160, background: `radial-gradient(circle at 40% 40%, #fff3c4, ${C.gold} 45%, #c9661f)`, boxShadow: `0 0 90px ${C.gold}`, display: 'flex' }} />
        {laser(650, 132, 812, 228)}
        {laser(812, 228, 1102, 82)}
        <div style={{ position: 'absolute', left: 1080, top: 60, width: 44, height: 44, borderRadius: 44, background: C.beacon, boxShadow: `0 0 50px ${C.beacon}`, display: 'flex' }} />

        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: '0 80px', width: 720, height: '100%' }}>
          <div style={{ fontSize: 30, letterSpacing: 6, textTransform: 'uppercase', color: C.beacon, display: 'flex' }}>{t.eyebrow}</div>
          <div style={{ fontSize: 112, fontWeight: 700, lineHeight: 1.05, marginTop: 18, display: 'flex' }}>{t.headline}</div>
          <div style={{ fontSize: 40, color: C.mirror, marginTop: 14, display: 'flex' }}>{t.sub}</div>
          <div style={{ fontSize: 28, color: C.dim, marginTop: 48, display: 'flex' }}>Bend the laser. Light the beacon.</div>
          <div style={{ fontSize: 28, color: C.dim, marginTop: 6, display: 'flex' }}>orbitpuzzle.com</div>
        </div>
      </div>
    ),
    { ...PREVIEW_SIZE, headers: { 'Cache-Control': PREVIEW_CACHE } },
  );
}
