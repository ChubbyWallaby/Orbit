import { Suspense } from 'react';
import type { Metadata } from 'next';
import { connection } from 'next/server';
import { io } from 'next/cache';
import { currentDay } from '@/server/game';
import { PREVIEW_SIZE, previewForPage, previewImagePath, previewPageUrl, previewText } from '@/game/preview';
import Game from './Game';

type Props = { searchParams: Promise<{ [key: string]: string | string[] | undefined }> };

/**
 * Link previews per address: today's puzzle (/), a past day (?day=), a Voyage level (?voyage=) or the weekly challenge (?week=)
 * each get their own title and image (src/app/og/route.tsx). Nothing about the board is shown.
 */
export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const query = await searchParams;
  // Today comes from the clock (`new Date()`). With Cache Components a prerender of this page (at
  // build time or for a prefetch, where searchParams can already be known) must not read the clock:
  // `io()` stops the prerender here, and at request time it resolves at once, so a visitor still gets
  // the preview for the day of their request.
  await io();
  const p = previewForPage(query, currentDay());
  const text = previewText(p);
  const image = { url: previewImagePath(p), ...PREVIEW_SIZE, alt: text.alt, type: 'image/png' };
  return {
    openGraph: { title: text.title, url: previewPageUrl(p), images: [image] },
    twitter: { card: 'summary_large_image', title: text.title, images: [image] },
  };
}

// The metadata above depends on the address, so the page is rendered per request; this marker says
// that is intended (Cache Components) while the game itself stays in the prerendered shell.
async function Connection() {
  await connection();
  return null;
}

export default function Page() {
  return (
    <>
      <Game />
      <Suspense><Connection /></Suspense>
    </>
  );
}
