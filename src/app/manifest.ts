import type { MetadataRoute } from 'next';
import { REMINDER_URL } from '@/game/reminder';

/**
 * Lets the game be added to the home screen (browsers that offer it on their own, or the result
 * card's button where the browser supports the install prompt). Opening it from there counts as a
 * reminder visit (ref=reminder). No service worker and no notifications.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Orbit: a daily light-bending puzzle',
    short_name: 'Orbit',
    description: 'A new space puzzle every day. Bend the laser, light the beacon.',
    start_url: new URL(REMINDER_URL).pathname + new URL(REMINDER_URL).search,
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#05060c',
    theme_color: '#05060c',
    icons: [
      { src: '/app-icon?size=192', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/app-icon?size=512', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/app-icon?size=512&maskable=1', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
