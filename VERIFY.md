# Verification

Everything here runs automatically. Nothing needs testing by hand.

| Command | When | What it touches |
| --- | --- | --- |
| `npm run verify` | before every merge (CI runs it on each pull request) | only this machine: local builds, in-memory store, a local stand-in for PostHog |
| `npm run verify:e2e` | the builds and browser checks only (quicker while working on the UI) | same as above |
| `npm run verify:live` | after a deploy, or any time | the live site, **read-only** (GET requests only) |

Each check prints `PASS`, or `FAIL` with a one-line reason, and the command exits non-zero if anything failed. `verify` takes about 5 minutes, most of it the unit tests.

## `npm run verify`

Steps, in order (`scripts/verify/run.mjs`):

| Step | Proves |
| --- | --- |
| type check (`tsc --noEmit`) | the TypeScript compiles with `strict` on |
| lint (`eslint --max-warnings=0`) | Next.js and React lint rules pass, with no warnings |
| unit tests (`vitest run`, `tests/game.test.ts`, `tests/preview.test.ts`, `tests/reminder.test.ts`, `tests/weekly.test.ts`) | scoring, the puzzle calendar and share text; the level generator is deterministic and every day is solvable; the physics of each piece (black holes, repulsors, splitters, wormholes, mirrors, relays, twin stations, orbiting moons); the server game: names, generated names, unique names, the moon-clock, aiming and too-fast script checks, helpers, archive and Voyage rules, leaderboards, streaks, the player id cookie and header; which link preview each address gets, and that the preview code never reads a level; the reminder calendar file (one daily event, CRLF lines of at most 75 octets, bad input cannot add lines), the streak wording and the web app manifest; the weekly challenge: weeks start on Saturday (UTC) and are numbered from 28 Nov 2026, its generator is deterministic (same week and secret, same board), every week tested passes the daily solver checks (the start misses, the solution wins off the moon's mirror, at least 3 winning shots) and is harder (smaller beacon, two pieces, two planets, two shots), only this week can be played, two shots and one set per player per week, the same anti-cheat checks (no aiming, too fast), its own `week` board (not the day or all-time board, no streak), the `Weekly #N` share text and its link preview |
| production build, fake analytics key | the app builds with `NEXT_PUBLIC_POSTHOG_KEY` set (a fake key, with a local mock as the PostHog host). Kept in `.next-verify-analytics/` |
| production build | `next build` succeeds as on Vercel, with no keys set. Kept in `.next/` |
| browser checks (`scripts/verify/e2e.mjs`) | the link previews, the reminder files and the flows below, against `next start` of both builds; the flows in headless Chromium on a phone-sized screen |

The browser checks run the production builds with every Redis, analytics, pixel and Vercel variable set to an empty string. They are blanked, not removed: Next.js fills in missing variables from `.env.local` and `.env`, so a removed one would come back with a developer's real credentials. As a safety check, both apps must print that they are using the in-memory store after their first request; if either does not (a Redis URL reached it), the run stops before any shot is fired. Every check starts as a brand-new visitor (fresh cookies and storage).

| Browser check | Proves |
| --- | --- |
| link preview: today (`/` and `/?ref=share`) carries og:image and twitter:image for its own 1200x630 PNG | fetched as Facebook's crawler (`facebookexternalhit`), the page has `og:image` and `twitter:image` in its `<head>`, both the same `https://orbitpuzzle.com/og?mode=daily&day=<today>` image, and `twitter:card` is `summary_large_image`; a phone browser gets the same tags; that image, fetched from the local app, is a PNG of 1200x630 with a public `Cache-Control` of at least a day |
| link preview: a past day (`?day=`) … | the same for `/?day=<yesterday>` and `/?ref=share&day=<yesterday>`, with `mode=archive&day=<yesterday>` |
| link preview: a Voyage level (`?voyage=`) … | the same for `/?voyage=7` and `/?ref=share&voyage=7`, with `mode=voyage&level=7` |
| link preview: the weekly challenge (`?week=`) … | the same for `/?week=1` and `/?ref=share&week=1`, with `mode=weekly&week=<this week's Saturday>` |
| link preview: puzzles that are not out yet, or do not exist, get no image | `/og` answers 404 for a day after tomorrow, a day before launch, level 0, next week's or a 2020 weekly challenge, and an unknown mode; a page opened with a future `?day=` previews today |
| reminder: /reminder.ics is a valid calendar file with one daily event linking to ?ref=reminder | answered as `text/calendar`; one VCALENDAR with exactly one VEVENT, `RRULE:FREQ=DAILY`, `URL:https://orbitpuzzle.com/?ref=reminder`, a UID, a UTC DTSTAMP, CRLF line ends, and DTSTART on the asked day and time; made-up values (with line breaks) still give one valid event |
| reminder: the web app manifest is valid, linked from the page, and its icons are PNGs of the stated size | the page links `manifest.webmanifest`; it has a name, `start_url` `/?ref=reminder`, `display: standalone` and 192x192 and 512x512 icons, and every icon it lists is a PNG of exactly that size; the apple-touch-icon answers |
| new visitor fires a shot with no name and gets a generated pilot name | the home page loads today's puzzle with no name form in the way; turning the mirror and pressing Fire is accepted by `/api/shot`; the answer carries a generated name like `Nova 4821`; the page keeps a player id |
| a finished game appears on the day leaderboard | playing all three shots (misses) finishes the game and opens the result card; the card's Leaderboard button opens the board, and the Today tab shows the pilot's own row with their generated name; `/api/leaderboard?scope=day` agrees |
| the pilot name can be changed from the result card | Your result → Change name → Save name saves the new name; the day board shows it and the result card says "On the leaderboard as …" |
| reminder: the result card shows the streak and what a skipped day costs, and Remind me tomorrow downloads a daily event | after the game, the result card's reminder box shows the streak line (0 here: daily games are three misses); Remind me tomorrow links to `/reminder.ics` with the browser's own date tomorrow and current hour, and the file it downloads passes the calendar checks above with that DTSTART; on an iPhone (no install prompt) the Add to Home Screen how-to is shown and no install button |
| the daily flow raised no page errors | no uncaught JavaScript error during the three checks above |
| archive: a past day loads and accepts a shot | `/?day=<yesterday>` loads that day (header says Archive); a shot is sent for that day and counted; it does not put the pilot on today's board |
| voyage: level 1 loads, accepts a miss, then a real win clears it | `/?voyage=1` loads; a miss is accepted; after the 10 s minimum, the known solution (from `voyage-levels.json`) aimed with the dial wins, opens level 2 and shows "Level 1 cleared". This also proves the anti-script checks let a real win through |
| share: with no share sheet, Copy result copies the result with a ref=share link | in a browser without `navigator.share`, the result card's button reads Copy result (no Share button), copies exactly the text on the card, and its last line is `https://orbitpuzzle.com/?ref=share`. The game was opened from `/?ref=share`, and the address still has it |
| share: an archive result opens the share sheet with a ref=share&day= link | with a share sheet (a stand-in for the phone's), the archive day opened from `/?ref=share&day=<yesterday>` loads and plays as that day; its result card's Share button opens the sheet once with url `…/?ref=share&day=<yesterday>` and the result text (marked archive) without the link; nothing goes to the clipboard |
| share: a double tap opens one share sheet and copies nothing | a second tap while the sheet is still open (which a real browser refuses) does not open a second sheet or fall back to the clipboard |
| share: a closed share sheet does nothing; a Voyage share has a ref=share&voyage= link | Voyage opened from `/?ref=share&voyage=1`; closing the sheet (AbortError) changes nothing and does not fall back to the clipboard; sharing then sends url `…/?ref=share&voyage=1` and the stars text; the address keeps `ref=share` |
| weekly: offered next to today's puzzle, two shots, then a Weekly #N result card, share text and its own board | today's page has a `Weekly #N challenge` link under the puzzle's date; it opens `?week=N` with two shot pips; two misses (sent with `day: week`) finish the game; the result card is titled `Weekly #N`, says 2/2 shots, and its share text starts `ORBIT Weekly #N 🌌` and ends with `https://orbitpuzzle.com/?ref=share&week=N` (Copy result copies exactly that); a third shot is refused (409); `/api/leaderboard?scope=week` has the pilot for week N and the day board does not; the card's Leaderboard opens on This week with the pilot's row |
| with no analytics key, no request leaves the site | across every check above (the build without a key), the browser made no request to any other host, and the mock PostHog host received nothing |
| analytics build: a full visit plays through | on the build with the key: a daily game to the end, Remind me tomorrow pressed twice, a stand-in install prompt accepted, a rename from the result card (typing into the name field), the leaderboard, leaving the page, then a second visit in the same browser, then a third opened from `/?ref=reminder` that moves on to a Voyage level. Control: events must have reached the mock host, or every analytics check fails as meaningless |
| with a fake PostHog key, the raw player id never reaches the analytics host | the raw player id appears in no URL, header or (decoded) body of any request to the analytics host; game events (shots, finish, rename, leaderboard) carry the one-way SHA-256 hash as the distinct id |
| analytics: every game event arrives with app=orbit and the right details | `$pageview`, `puzzle_viewed`, `first_shot`, `shot`, `puzzle_finished`, `name_set`, `leaderboard_viewed` and `$pageleave` all arrive, every event has `app: "orbit"`, `shot` attempts are 1, 2, 3, `puzzle_finished` has 3 attempts, mode, result and a time taken, `name_set` says it was a rename; a closed share sheet followed by a double-tapped share sends exactly one `result_shared` (method `share`) |
| analytics: reminder_added and a visit from a reminder are each sent once | `reminder_added` arrives exactly twice: once with method `calendar` (for two presses) and once with method `home_screen` (the accepted install prompt); `reminder_visit` arrives exactly once, from the `?ref=reminder` page, with `via: link` and the hashed id, and not again when that page moves to another puzzle; the visits without `ref=reminder` send none |
| analytics: a returning visit is recognised by the same hashed id | the second visit's page view carries the same hashed id as the first visit's game |
| analytics: a typed pilot name is never sent, and nothing else is stored | the name typed into the field appears in no request to the analytics host; no cookie other than `orbit_pid` and no browser storage outside `orbit:` keys |
| time on site: closing the tab sends one `$pageleave` by beacon, with the time on the page | a fresh visitor opens today's puzzle and the tab is really closed (`page.close` with unload handlers run): the mock host gets exactly one `$pageleave` for that visit, sent by `sendBeacon` (a `no-cors` request: PostHog's fetch and XHR sends are `cors`), with `app: "orbit"` and a `$prev_pageview_duration` of at least a second |
| time on site: going to another site sends one `$pageleave` by beacon | the same, when the page really navigates to another site |
| time on site: a page put in the background (phone) sends one `$pageleave` by beacon, one more after a return, none extra when then closed | the page becomes hidden (what a phone tells a page when the player switches apps): one `$pageleave` arrives; it comes back, is hidden again (a second one), then the tab is closed while hidden: no third. Hidden is a stand-in (see Not covered) |

Every browser visitor hides what makes PostHog drop events as a bot: `navigator.webdriver`, `navigator.userAgentData` (whose brands say HeadlessChrome) and, because Playwright gives a page that is unloading the desktop HeadlessChrome user agent, `navigator.userAgent`, which stays the phone's.

The mock PostHog host listens on `127.0.0.1`, a different host name from the app (`localhost`), as the real PostHog host is: browsers send cookies per host, not per port, so this keeps the `orbit_pid` cookie out of its requests exactly as in production.

Ports used: 3301 and 3302 (the two apps) and 3999 (mock PostHog). Override with `VERIFY_PORT` and `VERIFY_MOCK_PORT`. Playwright and Chromium must be installed (they are in the dev container; CI installs them).

## `npm run verify:live`

`scripts/verify/live.mjs`. Only `GET` requests, without cookies, to `https://orbitpuzzle.com` (the public domain, read from `SITE_URL` in `src/game/rules.ts`) and `https://orbit-xi-eight-25.vercel.app`. Point it elsewhere with `LIVE_URL="https://a https://b"`. Every request carries one fixed, clearly fake player id (`c0dec0de-0000-4000-8000-00000000f00d`, in the `x-orbit-pid` header the site already accepts), so runs never mint new player ids.

| Live check | Proves |
| --- | --- |
| home page answers 200 with the game | the site is up and serves the Orbit page |
| `/api/today` returns today's level and the player id | 200; the level is today's (UTC) with the right puzzle number and has bodies, a station and a beacon; the fixed player id comes back with a game and a streak, and no new cookie is set; the server clock is within a minute |
| (only with `LIVE_NEW_VISITOR=1`) `/api/today` gives a brand-new visitor a player id and cookie | a request with no id gets a fresh valid player id, a fresh unnamed game, and the `orbit_pid` cookie set `Secure; SameSite=None; Partitioned`. Off by default because it mints one new player id per address, as any first visit does |
| `/api/today?day=week` returns this week's challenge | 200; the level is `week-<this week's Saturday>` with the right weekly number, has bodies, a station and a beacon smaller than the daily one; the fixed player id comes back, no cookie is set, and the game is ranked with at most 2 shots |
| `?week=` has a link preview with its own 1200x630 PNG | `/?week=1` carries an `og:image` with `mode=weekly&week=<Saturday>`, and that image answers as a 1200x630 PNG |
| `/api/leaderboard?scope=day`, `all`, `voyage`, `week` answer 200 | each board answers with its scope, a top list of rows with name, score and rank, and a player count; the week board names the week of its day |

It never fires a shot, helper or name, so it never writes to the leaderboard. The only thing it can leave is the note `/api/today` keeps for any player id that opens a day's board (when it was first seen, used by the too-fast check): one per UTC day (and one per week for the weekly challenge) for the fixed id, however often the checks run, expiring after 400 days. Leaving even that out would need the server to skip the note for one public id, which would let anyone use that id to dodge the too-fast check, so it is not done.

## Not covered

- **What a phone does with the calendar file and the install prompt.** The file is checked as text and the button's download in Chromium; whether iOS, Android or a desktop calendar app offers to add it, and whether reminders ring, is not tested. The install prompt is a stand-in event: real installation is not tested.
- **The real share sheet.** `navigator.share` is replaced by a stand-in that records what it is given; what each phone or app does with the text and link is not tested.
- **Real devices and browsers.** The browser checks use headless Chromium with an iPhone-sized screen and software WebGL. Safari, Firefox, real GPUs and touch dragging are not tested. The moon is never dragged: it is placed through the page's saved placement and aimed with the mirror dial.
- **A phone really putting the page in the background.** Headless Chromium cannot hide a page (minimising or freezing it leaves it `visible`), so the check makes the page report `hidden` and sends it the `visibilitychange` event a phone sends. Whether iOS Safari or Android Chrome deliver the beacon at that moment is not tested.
- **What the 3D scene looks like.** No screenshot comparison; a broken render that still lets you fire would pass.
- **Winning the weekly challenge in the browser.** As for the daily puzzle, its solution is secret, so the browser plays two misses; weekly wins, scores and the anti-cheat checks are unit tested.
- **Winning today's puzzle in the browser.** The daily solution is secret, so daily browser games are three misses. Daily wins, scores and helpers are covered by the unit tests; a real browser win is covered in Voyage.
- **Helpers, practice mode and the Mirror satellite in the browser** (unit tests only).
- **Redis.** Locally the in-memory store stands in for Upstash; `RedisStore` is exercised only by the live checks, which read and never write.
- **Real PostHog and the Meta Pixel.** PostHog is a local mock (which events arrive and what they carry, not PostHog's processing). The Meta Pixel is not loaded in any check (its id is not set), so only "nothing external without keys" is checked for it.
- **How each app draws a link preview.** The tags and the image are checked; how Facebook, X or WhatsApp crop and cache them is not. The image's look is not compared to a reference.
- **Cron** (`/api/cron`), **iframe embedding** (only the cookie attributes, live) and **orbiting moons in the browser** (Voyage level 1 has none; the moon clock is unit tested).
- **The Voyage too-fast check for a brand-new visitor.** Found while proving the checks: `GET /api/voyage` gives no player id to a visitor who has none, so the server never notes when they opened the level, and their first Voyage win is only checked for aiming, not for time. The browser check therefore cannot show the 10 s rule working for a new visitor (the unit tests cover it for a known player). Left as is, since the anti-cheat code is out of scope here.
- **A new visitor in production, by default.** Without `LIVE_NEW_VISITOR=1` the live checks do not prove that a new visitor gets a player id and a third-party-safe cookie in production; the unit tests cover the cookie attributes and the local browser checks cover new visitors.
- **Live writes.** By design, `verify:live` cannot tell whether shots or names work in production; that is what `verify` checks before the merge.
