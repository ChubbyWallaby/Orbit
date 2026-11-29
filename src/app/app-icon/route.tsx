// Home-screen icons for the web app manifest: /app-icon?size=192|512 (add &maskable=1 for the
// version with a safe margin that Android may crop to a circle). A sun with a ring and a beacon.
import { ImageResponse } from 'next/og';
import type { NextRequest } from 'next/server';

const SIZES = new Set([180, 192, 512]);

export function GET(req: NextRequest) {
  const size = Number(req.nextUrl.searchParams.get('size'));
  if (!SIZES.has(size)) return new Response('Unknown size.', { status: 404 });
  const maskable = req.nextUrl.searchParams.get('maskable') === '1';
  const u = size / 100; // drawn on a 100-unit grid
  const art = maskable ? 0.72 : 1; // maskable icons keep everything inside the central 80% circle
  const s = (n: number) => n * u * art;
  const off = (size - size * art) / 2;
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', position: 'relative', background: '#05060c' }}>
        <div style={{ position: 'absolute', left: off + s(14), top: off + s(14), width: s(72), height: s(72), borderRadius: s(72), border: `${Math.max(2, s(2.5))}px solid rgba(169,216,255,0.45)`, display: 'flex' }} />
        <div style={{ position: 'absolute', left: off + s(32), top: off + s(32), width: s(36), height: s(36), borderRadius: s(36), background: 'radial-gradient(circle at 40% 40%, #fff3c4, #ffcf70 45%, #c9661f)', boxShadow: `0 0 ${s(14)}px #ffcf70`, display: 'flex' }} />
        <div style={{ position: 'absolute', left: off + s(72), top: off + s(16), width: s(13), height: s(13), borderRadius: s(13), background: '#5cf2c0', boxShadow: `0 0 ${s(8)}px #5cf2c0`, display: 'flex' }} />
      </div>
    ),
    { width: size, height: size, headers: { 'Cache-Control': 'public, max-age=604800' } },
  );
}
