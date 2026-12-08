# Orbit traffic, December 2026: why visits fell

Investigated 8 Dec 2026 (factory task mx5v1yge-itpeg4). **Nothing on the site is broken. The traffic was Meta ads, and it stopped when the ads were paused.**

## The drop

Vercel Web Analytics, production, visitors counted per day and summed:

| Week | Visitors | Page views |
| --- | --- | --- |
| 24–30 Nov | 128 | 142 |
| 1–7 Dec | 23 | 27 |

That is −82% visitors, −81% page views. Since 1 Dec the site gets 2–4 visitors a day (1 so far on 8 Dec).

## What the traffic was made of

Weekly visitors by referrer (weeks start Monday):

| Referrer | 9 Nov | 16 Nov | 23 Nov | 30 Nov | 7 Dec (partial) |
| --- | --- | --- | --- | --- | --- |
| m.facebook.com | 44 | 98 | 74 | 0 | 0 |
| facebook.com | 8 | 15 | 9 | 0 | 0 |
| l.facebook.com | 2 | 8 | 1 | 0 | 0 |
| instagram.com | 7 | 7 | 4 | 0 | 0 |
| **Meta, total** | **61** | **128** | **88** | **0** | **0** |
| direct (no referrer) | 120 | 89 | 43 | 34 | 5 |
| google.com | 2 | 1 | 0 | 1 | 0 |
| bing.com | 1 | 0 | 7 | 1 | 0 |
| itch.io, CrazyGames, others | 14 | 1 | 3 | 0 | 0 |

By device, mobile visitors went 87 → 132 → 106 → **5** → **0**. Meta ads run in the Facebook and Instagram apps, and many in-app browser visits arrive with no referrer, so part of the "direct" mobile traffic was ads too. Desktop held steadier (106 → 84 → 34 → 30 → 5).

Day by day, `m.facebook.com` was 18, 16, 20, 15 visitors on 23–26 Nov, then **5 on 27 Nov and 0 every day since 28 Nov**. That matches the ads being paused around 26 Nov (campaigns wind down over a day). The direct bump on 29–30 Nov (18 and 16 visitors, almost all desktop) came the weekend six pull requests shipped (#23–#28), most likely the owner and review sessions trying them; it is gone by 1 Dec.

Organic search was never a channel: google.com sent 0–2 visitors a week in every week we can see.

The sister site ChessParty fell 91% the same week for the same reason (ChessParty#23).

## What was checked and found working

Checked on production (`orbitpuzzle.com` and `orbit-xi-eight-25.vercel.app`, current `main` at d4638a0):

- `npm run verify:live`: 16/16 PASS (home page, `/api/today`, weekly challenge, link previews, all four leaderboards).
- Home, `?day=`, `?voyage=`, `?week=` and `?ref=share` all answer 200 and render the game on an emulated iPhone 13 (with `navigator.webdriver` hidden, PostHog, Vercel Analytics and Meta requests blocked so the check counted nowhere). No page errors. Home loads in about 3.5 s cold on that profile, under 1 s warm. `/api/voyage?n=3` answers 403 for a new player, which is the locked-level rule; the page falls back to level 1.
- Vercel runtime errors, last 7 days: none.
- No `noindex` on real pages (only on the 404 page, as normal). `robots.txt` is Cloudflare's managed content-signals file: comments only, no `Disallow`, so it blocks nothing. There is no `sitemap.xml` and no canonical link, but there never was, so neither is a regression.
- Commits since 25 Nov (#19–#28) add the Meta Pixel, PostHog, sharing, previews, reminders and the weekly challenge. #28 fixed a home-page metadata error on 30 Nov, after the drop had already happened (Meta referrers hit 0 on 28 Nov) and with no runtime errors recorded since.

One real bug turned up while this pull request ran CI, and it is fixed here. It did not cause the drop. When a board is built cold (a weekly challenge nobody has opened yet, or a Voyage level past the 60 prebuilt ones), `/api/today` and `/api/voyage` told the page the server time from *before* the build. If the build took more than 10 seconds, the page's moon clock ran behind the server's for the rest of the visit, and every shot was refused with "The moons have moved since you aimed". The cron builds the weekly challenge ahead of time, so on production this could only hit the first player of a cold board on a slow server. CI hit it on a slow runner (`verify` on this PR, weekly browser check: 409). The time is now read after the build, and a unit test in `tests/weekly.test.ts` reproduces a 45-second build (red before the fix, green after).

Not available to this investigation: Meta ad spend by day (the ads connector's monthly quota was used up), Google Search Console (not connected), PostHog (no access from here). The Vercel referrer and device numbers above are enough to explain the drop on their own.

## Why it fell

Paid Meta traffic was most of Orbit's audience: in the week of 23 Nov, 88 visitors came with a Meta referrer out of about 140 (daily visitors summed), plus some of the mobile "direct" ones; in the week of 16 Nov it was 128 Meta visitors. When the ads were paused, that traffic went to zero within two days. What is left (about 3 visitors a day) is the organic baseline, and it was small before the ads too.

## Proposal: one free channel to replace the ads — Google search

**Make every Orbit puzzle findable on Google.** It costs nothing, needs no outreach and no action from the owner, and is measured with what is already in place (`google.com` as a referrer in Vercel Web Analytics, and page views in PostHog).

Why search: Orbit already has hundreds of pages worth indexing (every past daily puzzle at `?day=YYYY-MM-DD`, 60+ Voyage levels at `?voyage=N`, the weekly challenge), and people search for "daily puzzle game" and "laser puzzle" every day. Today Google has no map of those pages and sends 0–2 visitors a week.

What to build (one follow-up pull request):

1. `src/app/sitemap.ts`: today's page, every past day since puzzle #1, the Voyage levels and the current weekly challenge, each with its own address and `lastModified`.
2. `src/app/robots.ts`: `Allow: /` plus `Sitemap: https://orbitpuzzle.com/sitemap.xml`. Cloudflare's managed robots.txt adds its content signals in front of the site's own file, so the two combine.
3. A self-referencing canonical link per address in `generateMetadata` (`page.tsx`), so `?ref=share` and other tracking variants count as the same page.
4. A short, crawlable text description per page (title "Orbit #29: daily light-bending puzzle, 8 December 2026" and one line about the day's pieces), which the link previews already compute.
5. A verify check that `/sitemap.xml` lists past days and that `robots.txt` names it.

How to judge it: weekly `google.com` visitors in Vercel Web Analytics, from 0–2 now. Search takes weeks to pick up a new sitemap, so look at it four and eight weeks after the deploy.
