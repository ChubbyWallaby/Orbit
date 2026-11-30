// Browser checks of the key flows, against local production builds with the in-memory store.
// Run through `npm run verify` (or `npm run verify:e2e`), which makes the two builds first:
//   .next                    the normal build, no analytics key
//   .next-verify-analytics   the same app built with a fake PostHog key pointing at a local mock
// Every check prints PASS, or FAIL with a one-line reason; the script exits 1 if any failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ANALYTICS_DIST, MOCK_HOST, MOCK_PORT, ROOT, assert, cleanEnv, loadPlaywright, reporter, startServer } from './lib.mjs';

const PORT = Number(process.env.VERIFY_PORT || 3301);
const PORT_PH = PORT + 1;

const APP = `http://localhost:${PORT}`;
const APP_PH = `http://localhost:${PORT_PH}`;
const NAME_RE = /^(Nova|Comet|Quasar|Pulsar|Nebula|Meteor|Photon|Zenith|Orion|Vega) \d{4,6}$/;
const voyageLevels = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/game/voyage-levels.json'), 'utf8'));
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
/** The Saturday (UTC) the week of `day` started on: the weekly challenge's week (as in rules.ts). */
const weekStart = (day) => { const d = new Date(day + 'T00:00:00Z'); return utcDay(new Date(d.getTime() - ((d.getUTCDay() + 1) % 7) * 86400000)); };

const { chromium, devices } = loadPlaywright();
const r = reporter();
const servers = [];
let browser;

// ---- page helpers ----

/**
 * Stands in for the phone's share sheet. `none`: the browser has none (as desktop Chrome);
 * `ok`: sharing works; `abort`: the pilot closes the sheet; `hold`: the sheet stays open until
 * window.__release() is called. As in real browsers, a call while a sheet is open is refused. Calls land in window.__shares,
 * clipboard writes in window.__copies. window.__shareMode can be changed later.
 */
function shareSheet(mode) {
  window.__shareMode = mode; window.__shares = []; window.__copies = [];
  Object.defineProperty(Navigator.prototype, 'share', {
    configurable: true,
    value: mode === 'none' ? undefined : async function share(data) {
      window.__shares.push(JSON.parse(JSON.stringify(data)));
      if (window.__sharePending) throw new DOMException('An earlier share has not yet completed.', 'InvalidStateError');
      if (window.__shareMode === 'abort') throw new DOMException('Share canceled', 'AbortError');
      if (window.__shareMode === 'hold') {
        window.__sharePending = true;
        await new Promise((res) => { window.__release = res; });
        window.__sharePending = false;
      }
    },
  });
  const c = navigator.clipboard;
  if (c) { const write = c.writeText.bind(c); c.writeText = (t) => { window.__copies.push(t); return write(t); }; }
}
const shares = (page) => page.evaluate(() => ({ shares: window.__shares, copies: window.__copies, search: location.search }));
const SITE = 'https://orbitpuzzle.com';

/** A brand-new visitor: fresh cookies and storage, on a phone (most players are). */
async function visitor(base, { init, share = 'none', viewport } = {}) {
  const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 1, baseURL: base, permissions: ['clipboard-read', 'clipboard-write'], ...(viewport ? { viewport } : {}) });
  // a real phone exposes neither webdriver nor userAgentData (whose brands say HeadlessChrome here);
  // posthog-js drops every event from a browser that looks automated
  // Playwright also hands a page that is unloading (navigating away) the desktop HeadlessChrome user
  // agent, so PostHog would drop the page leave as a bot; a phone keeps its own user agent throughout
  await ctx.addInitScript((ua) => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
    Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined });
    Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => ua });
  }, devices['iPhone 13'].userAgent);
  await ctx.addInitScript(shareSheet, share);
  if (init) await ctx.addInitScript(init.fn, init.arg);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

const fireButton = (page) => page.getByRole('button', { name: 'Fire', exact: true });

async function openPuzzle(page, url, metaText) {
  await page.goto(url);
  await fireButton(page).waitFor({ timeout: 30000 });
  await page.locator('.meta', { hasText: metaText }).first().waitFor({ timeout: 30000 });
}

/** Turns the moon mirror with the dial (counts as aiming) and fires. Returns the server's answer. */
async function fireAt(page, angle, endpoint) {
  await page.locator('#mirror').fill(String(angle));
  const btn = fireButton(page);
  await page.waitForFunction(() => !document.querySelector('.btn.fire:disabled'));
  const respP = page.waitForResponse((x) => x.url().includes(endpoint) && x.request().method() === 'POST', { timeout: 20000 });
  await btn.click();
  const resp = await respP;
  const body = await resp.json().catch(() => ({}));
  // the beam animation runs while the button is disabled; wait for it to finish
  await page.waitForFunction(() => !document.querySelector('.btn.fire:disabled'), null, { timeout: 20000 });
  return { status: resp.status(), body, request: resp.request().postDataJSON() };
}

/**
 * Plays today's (or an archive day's) puzzle to the end with misses. A hit this early would be turned
 * away as too fast (403) without using a shot, so a different angle is tried then.
 */
async function playToEnd(page, endpoint = '/api/shot') {
  const answers = [];
  let angle = 3;
  for (let tries = 0; tries < 12; tries++) {
    angle = (angle + 47) % 360;
    const a = await fireAt(page, angle, endpoint);
    answers.push(a);
    if (a.status === 403) continue;
    assert(a.status === 200, `shot answered ${a.status}: ${a.body.error ?? ''}`);
    if (a.body.status !== 'playing') return answers;
  }
  throw new Error('the game did not finish after 12 tries');
}

const pageJson = (page, url) => page.evaluate((u) => fetch(u, { headers: { 'x-orbit-pid': localStorage.getItem('orbit:pid') ?? '' } }).then((x) => x.json()), url);

// ---- streak reminder: calendar file, web app manifest, icons ----

/** Checks a calendar file: one VEVENT, repeating daily, linking to ?ref=reminder (and starting when asked). */
function checkIcs(ics, start) {
  assert(ics.endsWith('\r\n') && !/[^\r]\n/.test(ics), 'lines do not end in CRLF');
  const lines = ics.replace(/\r\n[ \t]/g, '').split('\r\n').filter(Boolean);
  assert(lines[0] === 'BEGIN:VCALENDAR' && lines.at(-1) === 'END:VCALENDAR', 'not one VCALENDAR');
  assert(lines.includes('VERSION:2.0'), 'no VERSION:2.0');
  const events = lines.filter((l) => l === 'BEGIN:VEVENT').length;
  assert(events === 1 && lines.filter((l) => l === 'END:VEVENT').length === 1, `${events} VEVENTs, not 1`);
  const rrule = lines.filter((l) => l.startsWith('RRULE:'));
  assert(rrule.length === 1 && rrule[0] === 'RRULE:FREQ=DAILY', `RRULE is ${rrule.join(' | ') || 'missing'}`);
  assert(lines.includes(`URL:${SITE}/?ref=reminder`), `URL is ${lines.find((l) => l.startsWith('URL:')) ?? 'missing'}`);
  assert(lines.some((l) => l.startsWith('UID:')) && lines.some((l) => /^DTSTAMP:\d{8}T\d{6}Z$/.test(l)), 'no UID or DTSTAMP');
  if (start) assert(lines.includes(`DTSTART:${start.date.replace(/-/g, '')}T${start.time.replace(':', '')}00`), `DTSTART is ${lines.find((l) => l.startsWith('DTSTART')) ?? 'missing'}, expected ${start.date} ${start.time}`);
}

async function reminderFiles() {
  await r.check('reminder: /reminder.ics is a valid calendar file with one daily event linking to ?ref=reminder', async () => {
    const res = await fetch(`${APP}/reminder.ics?date=2030-01-02&time=19:00`);
    assert(res.status === 200, `answered ${res.status}`);
    assert(/^text\/calendar/.test(res.headers.get('content-type') ?? ''), `content-type is ${res.headers.get('content-type')}`);
    checkIcs(await res.text(), { date: '2030-01-02', time: '19:00' });
    // made-up values cannot add lines to the file
    const bad = await (await fetch(`${APP}/reminder.ics?date=${encodeURIComponent('x\r\nBEGIN:VEVENT')}&time=${encodeURIComponent('9\r\nRRULE:FREQ=HOURLY')}`)).text();
    checkIcs(bad);
  });

  await r.check('reminder: the web app manifest is valid, linked from the page, and its icons are PNGs of the stated size', async () => {
    const html = await (await fetch(APP + '/')).text();
    const href = html.match(/<link rel="manifest" href="([^"]+)"/)?.[1];
    assert(href, 'the page has no <link rel="manifest">');
    const res = await fetch(APP + href);
    assert(res.status === 200, `${href} answered ${res.status}`);
    const m = await res.json();
    assert(m.name && m.short_name, 'no name or short_name');
    assert(m.start_url === '/?ref=reminder', `start_url is ${m.start_url}`);
    assert(['standalone', 'fullscreen', 'minimal-ui'].includes(m.display), `display is ${m.display}`);
    const any = m.icons.filter((i) => (i.purpose ?? 'any').includes('any')).map((i) => i.sizes);
    assert(any.includes('192x192') && any.includes('512x512'), `icons are ${any.join(', ')}; installing needs 192x192 and 512x512`);
    for (const icon of m.icons) {
      const img = await fetch(new URL(icon.src, APP));
      assert(img.status === 200 && img.headers.get('content-type') === 'image/png', `${icon.src} answered ${img.status} ${img.headers.get('content-type')}`);
      const png = Buffer.from(await img.arrayBuffer());
      const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
      assert(png.subarray(1, 4).toString() === 'PNG' && size === icon.sizes, `${icon.src} is ${size}, the manifest says ${icon.sizes}`);
    }
    const apple = html.match(/<link rel="apple-touch-icon" href="([^"]+)"/)?.[1];
    assert(apple && (await fetch(new URL(apple.replaceAll('&amp;', '&'), APP))).status === 200, 'no working apple-touch-icon');
  });
}

/** Presses Remind me tomorrow and returns the downloaded calendar file and the link it came from. */
async function remindMe(page) {
  const link = page.locator('.card').getByRole('link', { name: 'Remind me tomorrow' });
  await link.waitFor({ timeout: 5000 });
  // Promise.all handles both, so a missing download is a failed check, not an unhandled rejection
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), link.click()]);
  const file = await dl.path();
  return { ics: fs.readFileSync(file, 'utf8'), href: await link.getAttribute('href') };
}

// ---- link previews (no browser: what a link-preview crawler fetches) ----

const FB_BOT = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const metaTag = (html, attr, key) => html.match(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`))?.[1]?.replaceAll('&amp;', '&');

/** og:image and twitter:image of a page, read as a crawler sees them; both must sit in <head>. */
async function previewTags(url, ua = FB_BOT) {
  const res = await fetch(APP + url, { headers: { 'user-agent': ua } });
  assert(res.status === 200, `${url} answered ${res.status}`);
  const html = await res.text();
  const head = ua === FB_BOT ? html.slice(0, html.indexOf('</head>')) : html;
  const og = metaTag(head, 'property', 'og:image'), tw = metaTag(head, 'name', 'twitter:image');
  assert(og, `${url}: no og:image${ua === FB_BOT ? ' in <head>' : ''}`);
  assert(tw, `${url}: no twitter:image${ua === FB_BOT ? ' in <head>' : ''}`);
  assert(og === tw, `${url}: og:image ${og} and twitter:image ${tw} differ`);
  assert(metaTag(head, 'name', 'twitter:card') === 'summary_large_image', `${url}: twitter:card is not summary_large_image`);
  return new URL(og);
}

/** Fetches a preview image from the local app and checks it is a 1200x630 PNG with a long cache life. */
async function checkImage(imageUrl) {
  assert(imageUrl.origin === SITE, `image is not on ${SITE}: ${imageUrl}`);
  const res = await fetch(APP + imageUrl.pathname + imageUrl.search);
  assert(res.status === 200, `${imageUrl.pathname}${imageUrl.search} answered ${res.status}`);
  assert(res.headers.get('content-type') === 'image/png', `content-type is ${res.headers.get('content-type')}`);
  const cache = res.headers.get('cache-control') ?? '';
  assert(/public/.test(cache) && /max-age=\d{5,}/.test(cache), `cache-control is "${cache}"`);
  const png = Buffer.from(await res.arrayBuffer());
  assert(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'not a PNG');
  const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert(w === 1200 && h === 630, `image is ${w}x${h}, not 1200x630`);
}

async function linkPreviews() {
  const today = utcDay(), yesterday = utcDay(new Date(Date.now() - 86400000));
  const shapes = [
    { name: 'today (/ and /?ref=share)', urls: ['/', '/?ref=share'], q: { mode: 'daily', day: today } },
    { name: 'a past day (?day=)', urls: [`/?day=${yesterday}`, `/?ref=share&day=${yesterday}`], q: { mode: 'archive', day: yesterday } },
    { name: 'a Voyage level (?voyage=)', urls: ['/?voyage=7', '/?ref=share&voyage=7'], q: { mode: 'voyage', level: '7' } },
    { name: 'the weekly challenge (?week=)', urls: ['/?week=1', '/?ref=share&week=1'], q: { mode: 'weekly', week: weekStart(today) } },
  ];
  for (const s of shapes) {
    await r.check(`link preview: ${s.name} carries og:image and twitter:image for its own 1200x630 PNG`, async () => {
      let img;
      for (const url of s.urls) {
        img = await previewTags(url);
        assert(img.pathname === '/og', `${url}: og:image points at ${img.pathname}, not /og`);
        for (const [k, v] of Object.entries(s.q)) assert(img.searchParams.get(k) === v, `${url}: og:image has ${k}=${img.searchParams.get(k)}, expected ${v}`);
        // a full browser gets the same tags (streamed into the page rather than the head)
        const plain = await previewTags(url, devices['iPhone 13'].userAgent);
        assert(plain.href === img.href, `${url}: a browser gets ${plain.href}, a crawler ${img.href}`);
      }
      await checkImage(img);
    });
  }
  await r.check('link preview: puzzles that are not out yet, or do not exist, get no image', async () => {
    for (const q of [`mode=daily&day=${utcDay(new Date(Date.now() + 2 * 86400000))}`, 'mode=archive&day=2020-01-01', 'mode=voyage&level=0', `mode=weekly&week=${weekStart(utcDay(new Date(Date.now() + 7 * 86400000)))}`, 'mode=weekly&week=2020-01-04', 'mode=nope']) {
      const res = await fetch(`${APP}/og?${q}`);
      assert(res.status === 404, `/og?${q} answered ${res.status}, not 404`);
    }
    const img = await previewTags('/?day=2099-01-01');
    assert(img.searchParams.get('mode') === 'daily', `a future ?day= previews ${img.search}, not today`);
  });
}

// ---- server output: a page can answer 200 while the server logs an error for it ----

/**
 * Opens every page shape and the preview image on both apps, then fails if either server printed an
 * error (for example Next.js complaining that `new Date()` was read while prerendering the metadata).
 */
async function serverOutput() {
  const today = utcDay(), yesterday = utcDay(new Date(Date.now() - 86400000));
  const urls = ['/', '/?ref=share', `/?day=${yesterday}`, `/?ref=share&day=${yesterday}`, '/?week=1', `/?week=week-${today}`, '/?voyage=7', `/og?mode=daily&day=${today}`, `/og?mode=archive&day=${yesterday}`];
  await r.check('server: /, ?day=, ?week=, ?voyage= and /og print no errors on either app', async () => {
    const apps = servers.filter((s) => s.name.startsWith('app'));
    const before = apps.map((s) => s.errors().length);
    for (const base of [APP, APP_PH]) {
      for (const url of urls) {
        for (const ua of [FB_BOT, devices['iPhone 13'].userAgent]) {
          const res = await fetch(base + url, { headers: { 'user-agent': ua } });
          assert(res.status === 200, `${base}${url} answered ${res.status}`);
          await res.arrayBuffer();
        }
      }
    }
    await new Promise((res) => setTimeout(res, 1500)); // errors can be printed just after the answer
    const found = apps.flatMap((s, i) => s.errors().slice(before[i]).map((e) => `${s.name}: ${e}`));
    assert(!found.length, `${found.length} server error(s), first: ${found[0]}`);
  });
}

// ---- the checks ----

async function dailyFlows() {
  const { ctx, page, errors } = await visitor(APP);
  let firstName = null, finished = false;

  await r.check('new visitor fires a shot with no name and gets a generated pilot name', async () => {
    // through a shared result's link: ref=share must not get in the way
    await openPuzzle(page, '/?ref=share', 'Daily #');
    assert(!(await page.locator('#pilot').count()), 'a name form was shown before the first shot');
    const a = await fireAt(page, 50, '/api/shot');
    assert(a.status === 200, `the shot was answered ${a.status}: ${a.body.error ?? ''}`);
    assert(a.body.shot === 1, `expected shot 1, got ${a.body.shot}`);
    assert(NAME_RE.test(a.body.name ?? ''), `no generated pilot name in the shot answer (got ${JSON.stringify(a.body.name)})`);
    firstName = a.body.name;
    assert(/^[0-9a-f-]{36}$/.test((await page.evaluate(() => localStorage.getItem('orbit:pid'))) ?? ''), 'no player id kept by the page');
  });

  await r.check('a finished game appears on the day leaderboard', async () => {
    assert(firstName, 'needs the first check');
    const answers = await playToEnd(page);
    assert(answers.at(-1).body.status !== 'playing', 'game not finished');
    finished = true;
    await page.locator('#resTitle').waitFor({ timeout: 15000 });
    await page.locator('.card').getByRole('button', { name: 'Leaderboard' }).click();
    await page.getByRole('tab', { name: /^Today/ }).click();
    const me = page.locator('tr.you');
    await me.waitFor({ timeout: 10000 });
    const row = await me.innerText();
    assert(row.includes(firstName), `the day board's own row reads "${row.replace(/\s+/g, ' ')}", not ${firstName}`);
    const board = await pageJson(page, '/api/leaderboard?scope=day');
    assert(board.me?.name === firstName, `the day board API has me = ${JSON.stringify(board.me)}`);
    await page.getByRole('button', { name: 'Close' }).click();
  });

  await r.check('the pilot name can be changed from the result card', async () => {
    assert(finished, 'needs a finished game');
    const fresh = 'Ace' + crypto.randomInt(1e6, 1e7);
    await page.getByRole('button', { name: 'Your result' }).click();
    await page.locator('#resTitle').waitFor();
    await page.locator('.card').getByRole('button', { name: 'Change name' }).click();
    await page.locator('#pilot').fill(fresh);
    const saved = page.waitForResponse((x) => x.url().includes('/api/player'));
    await page.getByRole('button', { name: 'Save name' }).click();
    const resp = await saved;
    assert(resp.status() === 200, `saving the name answered ${resp.status()}`);
    await page.locator('#pilot').waitFor({ state: 'detached' });
    const board = await pageJson(page, '/api/leaderboard?scope=day');
    assert(board.me?.name === fresh, `the day board still shows ${board.me?.name}, not ${fresh}`);
    await page.getByRole('button', { name: 'Your result' }).click();
    const text = await page.locator('.card').innerText();
    assert(text.includes(`On the leaderboard as ${fresh}`), 'the result card does not show the new name');
  });

  await r.check('share: with no share sheet, Copy result copies the result with a ref=share link', async () => {
    assert(finished, 'needs a finished game');
    if (!(await page.locator('#resTitle').isVisible())) await page.getByRole('button', { name: 'Your result' }).click();
    const card = page.locator('.card');
    assert(!(await card.getByRole('button', { name: 'Share', exact: true }).count()), 'a Share button is shown in a browser with no share sheet');
    await card.getByRole('button', { name: 'Copy result' }).click();
    await card.getByRole('button', { name: 'Copied' }).waitFor({ timeout: 5000 });
    const { copies, search } = await shares(page);
    assert(copies.length === 1, `expected one clipboard write, got ${copies.length}`);
    const lines = copies[0].split('\n');
    assert(lines[0].startsWith('ORBIT #') && lines.at(-1) === `${SITE}/?ref=share`, `copied text ends with "${lines.at(-1)}", not ${SITE}/?ref=share`);
    assert(copies[0] === (await card.locator('.share').innerText()).trim(), 'the copied text is not the text on the card');
    assert(new URLSearchParams(search).get('ref') === 'share', `the address lost ref=share (now "${search}")`);
    await page.mouse.click(5, 5); // the result card closes on a click outside it
  });

  await r.check('reminder: the result card shows the streak and what a skipped day costs, and Remind me tomorrow downloads a daily event', async () => {
    assert(finished, 'needs a finished game');
    await page.getByRole('button', { name: 'Your result' }).click();
    const box = page.locator('.card .reminder');
    await box.waitFor({ timeout: 5000 });
    const text = await box.innerText();
    // all three daily shots miss here (the solution is secret), so the streak is 0
    assert(text.includes('No streak yet') && text.includes('Light the beacon tomorrow to start a new streak.'), `the reminder box reads "${text.replace(/\s+/g, ' ')}"`);
    const { ics, href } = await remindMe(page);
    const local = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 1); return { date: d.toLocaleDateString('sv-SE'), time: String(new Date().getHours()).padStart(2, '0') + ':00' }; });
    checkIcs(ics, local);
    assert(href === `/reminder.ics?date=${local.date}&time=${encodeURIComponent(local.time)}`, `the button links to ${href}`);
    // an iPhone has no install prompt: it gets the how-to line instead of a button
    assert(text.includes('Add to Home Screen') && !(await box.getByRole('button').count()), 'the iPhone how-to is missing, or an install button is shown with no install prompt');
    await page.mouse.click(5, 5);
  });

  await r.check('the daily flow raised no page errors', async () => assert(!errors.length, errors[0]));
  await ctx.close();
}

async function archiveFlow() {
  const day = utcDay(new Date(Date.now() - 86400000));
  const { ctx, page, errors } = await visitor(APP, { share: 'ok' });
  let shot = false;
  await r.check('archive: a past day loads and accepts a shot', async () => {
    // through a shared archive result's link
    await openPuzzle(page, `/?ref=share&day=${day}`, 'Archive · Daily #');
    const a = await fireAt(page, 120, '/api/shot');
    assert(a.status === 200, `the archive shot was answered ${a.status}: ${a.body.error ?? ''}`);
    assert(a.request.day === day, `the shot was not sent for ${day} (sent ${a.request.day})`);
    assert(a.body.shot === 1 && a.body.play?.shots?.length === 1, `expected one shot used, got ${JSON.stringify(a.body.play?.shots)}`);
    // archive games are not ranked: the day board stays empty for this pilot
    const board = await pageJson(page, '/api/leaderboard?scope=day');
    assert(!board.me, 'an archive shot put the pilot on today\'s board');
    shot = true;
  });

  await r.check('share: an archive result opens the share sheet with a ref=share&day= link', async () => {
    assert(shot, 'needs the archive check');
    await playToEnd(page);
    const card = page.locator('.card');
    await page.locator('#resTitle').waitFor({ timeout: 15000 });
    await card.getByRole('button', { name: 'Share', exact: true }).click();
    await page.waitForFunction(() => window.__shares.length > 0, null, { timeout: 5000 });
    const { shares: s, copies } = await shares(page);
    assert(s.length === 1, `the share sheet was opened ${s.length} times`);
    assert(s[0].url === `${SITE}/?ref=share&day=${day}`, `shared url is ${s[0].url}`);
    assert(s[0].text.startsWith('ORBIT #') && s[0].text.includes('(archive)') && !s[0].text.includes('orbitpuzzle.com'), `shared text is ${JSON.stringify(s[0].text)}`);
    assert(!copies.length, 'the clipboard was written as well as the share sheet');
    assert(!errors.length, 'page error: ' + errors[0]);
  });

  await r.check('share: a double tap opens one share sheet and copies nothing', async () => {
    assert(shot, 'needs the archive result');
    const before = (await shares(page)).shares.length;
    await page.evaluate(() => { window.__shareMode = 'hold'; });
    const btn = page.locator('.card').getByRole('button', { name: 'Share', exact: true });
    await btn.dblclick();
    await page.waitForTimeout(500);
    const held = await shares(page);
    await page.evaluate(() => window.__release?.());
    await page.waitForTimeout(300);
    assert(held.shares.length - before === 1, `a double tap opened the share sheet ${held.shares.length - before} times`);
    assert(!(await shares(page)).copies.length, 'a double tap fell back to the clipboard');
    assert(!errors.length, 'page error: ' + errors[0]);
  });
  await ctx.close();
}

async function voyageFlow() {
  let voyagePage = null, win = null;
  await r.check('voyage: level 1 loads, accepts a miss, then a real win clears it', async () => {
    const { level, solution } = voyageLevels[0];
    // start with the moon where the known solution puts it, mirror turned away
    const init = { fn: ([key, p]) => { if (!sessionStorage.getItem('verify:seeded')) { localStorage.setItem(key, p); sessionStorage.setItem('verify:seeded', '1'); } }, arg: [`orbit:placement:${level.day}`, JSON.stringify({ moon: solution.moon, angle: (solution.angle + 180) % 360, satellite: null })] };
    const { ctx, page, errors } = await visitor(APP, { init, share: 'abort' });
    const opened = Date.now();
    await openPuzzle(page, '/?ref=share&voyage=1', 'Voyage · Level 1');
    const miss = await fireAt(page, (solution.angle + 180) % 360, '/api/voyage');
    assert(miss.status === 200, `the Voyage shot was answered ${miss.status}: ${miss.body.error ?? ''}`);
    assert(miss.body.status === 'playing' && miss.body.shots?.length === 1, `expected one shot and still playing, got ${JSON.stringify(miss.body.shots)}`);
    // wins sooner than 10 s after opening a level are turned away as scripts
    const wait = 10500 - (Date.now() - opened);
    if (wait > 0) await page.waitForTimeout(wait);
    const w = await fireAt(page, solution.angle, '/api/voyage');
    win = w.body;
    assert(w.status === 200, `the winning shot was answered ${w.status}: ${w.body.error ?? ''}`);
    assert(win.status === 'won' && win.unlocked === 2, `expected a win opening level 2, got ${win.status} / unlocked ${win.unlocked}`);
    await page.locator('#voyTitle', { hasText: 'Level 1 cleared' }).waitFor({ timeout: 10000 });
    assert(!errors.length, 'page error: ' + errors[0]);
    voyagePage = { ctx, page, errors };
  });

  await r.check('share: a closed share sheet does nothing; a Voyage share has a ref=share&voyage= link', async () => {
    assert(voyagePage, 'needs a cleared Voyage level');
    const { page, errors } = voyagePage;
    const btn = page.locator('.card').getByRole('button', { name: 'Share', exact: true });
    await btn.click(); // the sheet is closed (AbortError)
    await page.waitForTimeout(500);
    let st = await shares(page);
    assert(st.shares.length === 1, `the share sheet was opened ${st.shares.length} times`);
    assert(!st.copies.length, 'closing the share sheet fell back to the clipboard');
    assert(await btn.isVisible() && await page.locator('#voyTitle').isVisible(), 'closing the share sheet changed the result card');
    await page.evaluate(() => { window.__shareMode = 'ok'; });
    await btn.click();
    await page.waitForFunction(() => window.__shares.length > 1, null, { timeout: 5000 });
    st = await shares(page);
    const last = st.shares.at(-1);
    assert(last.url === `${SITE}/?ref=share&voyage=1`, `shared url is ${last.url}`);
    assert(last.text === 'ORBIT Voyage · level 1 🚀\n' + '★'.repeat(win.stars) + '☆'.repeat(3 - win.stars), `shared text is ${JSON.stringify(last.text)}`);
    assert(new URLSearchParams(st.search).get('ref') === 'share' && new URLSearchParams(st.search).get('voyage') === '1', `the address is now "${st.search}"`);
    assert(!errors.length, 'page error: ' + errors[0]);
  });
  await voyagePage?.ctx.close();
}

// ---- the weekly challenge ----

async function weeklyFlow() {
  await r.check('weekly: offered next to today\'s puzzle, two shots, then a Weekly #N result card, share text and its own board', async () => {
    const { ctx, page, errors } = await visitor(APP);
    await openPuzzle(page, '/', 'Daily #');
    const chip = page.getByRole('button', { name: /^Weekly #\d+ challenge/ });
    await chip.waitFor({ timeout: 10000 });
    const n = Number((await chip.textContent()).match(/\d+/)[0]);
    await chip.click();
    // the first visit of the week waits for the generator (several boards are tried)
    await fireButton(page).waitFor({ timeout: 60000 });
    await page.locator('.meta', { hasText: `Weekly #${n} · week of` }).first().waitFor({ timeout: 60000 });
    assert(new URLSearchParams(new URL(page.url()).search).get('week') === String(n), `the address is ${page.url()}, not ?week=${n}`);
    assert(await page.locator('.pips .pip').count() === 2, `the weekly challenge shows ${await page.locator('.pips .pip').count()} shots, not 2`);
    const answers = await playToEnd(page);
    const sent = answers.filter((a) => a.status === 200);
    // each shot names the week the page loaded, so a shot fired after Saturday 00:00 UTC cannot land on the next week
    const weekKey = `week-${weekStart(utcDay())}`;
    assert(sent.length === 2 && sent.every((a) => a.request.day === weekKey), `expected two shots sent for day=${weekKey}, got ${sent.map((a) => a.request.day).join(', ')}`);
    assert(sent[1].body.status === 'lost', `after two misses the game is ${sent[1].body.status}, not lost`);
    await page.locator('#resTitle', { hasText: `Weekly #${n}` }).waitFor({ timeout: 15000 });
    assert(await page.locator('.card .facts', { hasText: '2/2' }).count() === 1, 'the result card does not say 2/2 shots');
    // the share text, copied as is (no share sheet in this browser)
    const text = (await page.locator('.card .share').textContent()).trim();
    const lines = text.split('\n');
    assert(lines[0] === `ORBIT Weekly #${n} 🌌`, `share text starts ${JSON.stringify(lines[0])}`);
    assert(lines[1].startsWith('🟥🟥 '), `share text squares ${JSON.stringify(lines[1])}`);
    assert(lines.at(-1) === `${SITE}/?ref=share&week=${n}`, `share link is ${lines.at(-1)}`);
    await page.locator('.card').getByRole('button', { name: 'Copy result', exact: true }).click();
    await page.waitForFunction(() => window.__copies.length > 0, null, { timeout: 5000 });
    assert((await shares(page)).copies[0] === text, 'Copy result did not copy the text on the card');
    // a third shot is refused: one set of shots per player per week
    const post = (day) => page.evaluate((d) => fetch('/api/shot', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-orbit-pid': localStorage.getItem('orbit:pid') }, body: JSON.stringify({ day: d, placement: { moon: { x: 0, z: 0 }, angle: 0 }, moves: 1 }) }).then(async (x) => ({ status: x.status, error: (await x.json()).error })), day);
    const again = await post(weekKey);
    assert(again.status === 409 && /already finished/.test(again.error), `a third weekly shot was answered ${again.status} ${again.error}`);
    // a shot for last week (a board left open over Saturday 00:00 UTC), or for a bare "week", is told the week has ended
    const lastWeek = `week-${weekStart(utcDay(new Date(Date.now() - 7 * 86400000)))}`;
    for (const d of [lastWeek, 'week']) {
      const old = await post(d);
      assert(old.status === 409 && /has ended/.test(old.error), `a shot for ${d} was answered ${old.status} ${old.error}, not 409 "has ended"`);
    }
    // the week board lists the pilot; the day board does not
    const week = await pageJson(page, '/api/leaderboard?scope=week');
    assert(week.scope === 'week' && week.week === n && week.me?.you && week.me.score === 0, `the week board has ${JSON.stringify(week.me)} for the pilot (week ${week.week})`);
    const day = await pageJson(page, '/api/leaderboard?scope=day');
    assert(!day.me, 'the weekly game put the pilot on today\'s board');
    // the result card's Leaderboard opens on the This week tab, with the pilot's row
    await page.locator('.card').getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await page.getByRole('tab', { name: /This week/, selected: true }).waitFor({ timeout: 10000 });
    await page.locator('tr.you').waitFor({ timeout: 10000 });
    // the week board shows rank, pilot and points: games played and the best streak are daily figures
    const heads = (await page.locator('.card.board thead th').allTextContents()).map((t) => t.trim());
    assert(JSON.stringify(heads) === JSON.stringify(['#', 'Pilot', 'Points']), `the week board's columns are ${heads.join(', ')}`);
    assert(await page.locator('.card.board tr.you td').count() === 3, 'the pilot\'s row on the week board does not have 3 cells');
    assert(!errors.length, 'page error: ' + errors[0]);
    await ctx.close();
  });
}

// ---- the header on small phones ----

async function phoneHeader() {
  const yesterday = utcDay(new Date(Date.now() - 86400000));
  for (const width of [360, 320]) {
    await r.check(`phone header: at ${width} px, Leaderboard and More puzzles stay on screen, the links are at least 24 px tall, and the header Leaderboard chip opens the board on /, ?week= and ?day=`, async () => {
      const { ctx, page, errors } = await visitor(APP, { viewport: { width, height: Math.round(width * 2) } });
      for (const [url, metaText] of [['/', 'Daily #'], ['/?week=1', 'Weekly #'], [`/?day=${yesterday}`, 'Archive']]) {
        await page.goto(url);
        await fireButton(page).waitFor({ timeout: 60000 });
        await page.locator('.meta', { hasText: metaText }).first().waitFor({ timeout: 60000 });
        const header = page.locator('header.top');
        for (const name of ['Leaderboard', 'More puzzles']) {
          const box = await header.getByRole('button', { name, exact: true }).boundingBox();
          assert(box, `${url}: the header has no ${name} chip`);
          assert(box.x >= 0 && box.x + box.width <= width + 0.5, `${url} at ${width} px: the ${name} chip spans ${Math.round(box.x)} to ${Math.round(box.x + box.width)} px, off screen`);
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert(overflow <= 0, `${url} at ${width} px: the page is ${overflow} px wider than the screen`);
        for (const link of await header.locator('.meta-link').all()) {
          const b = await link.boundingBox();
          assert(b && b.height >= 24, `${url} at ${width} px: "${(await link.textContent()).trim()}" is ${b && Math.round(b.height)} px tall, under 24`);
          assert(b.x + b.width <= width + 0.5, `${url} at ${width} px: "${(await link.textContent()).trim()}" runs off screen`);
        }
        // a real tap on the chip (not a click through anything covering it) opens the board
        await header.getByRole('button', { name: 'Leaderboard', exact: true }).tap();
        await page.locator('#lbTitle').waitFor({ timeout: 10000 });
        await page.locator('.card.board').getByRole('button', { name: 'Close', exact: true }).click();
        await page.locator('#lbTitle').waitFor({ state: 'detached', timeout: 10000 });
      }
      assert(!errors.length, 'page error: ' + errors[0]);
      await ctx.close();
    });
  }
}

// ---- analytics ----

function decodeBody(buf) {
  if (!buf) return '';
  let txt;
  try { txt = zlib.gunzipSync(buf).toString(); } catch { txt = buf.toString('latin1'); }
  if (txt.startsWith('data=')) try { txt += '\n' + Buffer.from(decodeURIComponent(txt.slice(5)), 'base64').toString(); } catch { /* not base64 */ }
  return txt;
}

async function analyticsOn(mockLog) {
  const { ctx, page } = await visitor(APP_PH, { share: 'abort' });
  const toMock = [];
  ctx.on('request', async (req) => {
    if (new URL(req.url()).host !== MOCK_HOST) return;
    toMock.push({ url: req.url(), headers: await req.allHeaders().catch(() => req.headers()), body: decodeBody(req.postDataBuffer()) });
  });
  const typed = 'Typed' + crypto.randomInt(1e6, 1e7);
  let pid = null, events = [], logged = [], played = false;
  const readMock = () => {
    logged = fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    events = [];
    for (const l of logged) try { const j = JSON.parse(l.body); for (const e of Array.isArray(j) ? j : j.batch ?? [j]) if (e?.event) events.push(e); } catch { /* not an event batch */ }
  };
  const hashed = () => crypto.createHash('sha256').update('orbit-posthog-v1:' + pid).digest('hex');

  await r.check('analytics build: a full visit plays through (game, rename, leaderboard, leave, return)', async () => {
    await openPuzzle(page, '/', 'Daily #');
    await playToEnd(page);
    await page.locator('#resTitle').waitFor({ timeout: 15000 });
    // a closed share sheet, then a double tap on Share: result_shared must be sent once
    const shareBtn = page.locator('.card').getByRole('button', { name: 'Share', exact: true });
    await shareBtn.click();
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.__shareMode = 'hold'; });
    await shareBtn.dblclick();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__release?.());
    await page.waitForTimeout(300);
    // Remind me tomorrow pressed twice, then the browser's install prompt (a stand-in) accepted: one reminder_added each
    await remindMe(page);
    await remindMe(page);
    await page.evaluate(() => {
      const e = new Event('beforeinstallprompt', { cancelable: true });
      e.prompt = async () => { window.__prompted = (window.__prompted ?? 0) + 1; };
      e.userChoice = Promise.resolve({ outcome: 'accepted' });
      dispatchEvent(e);
    });
    await page.locator('.card').getByRole('button', { name: 'Add Orbit to your home screen' }).click();
    await page.locator('.card').getByRole('button', { name: 'Add Orbit to your home screen' }).waitFor({ state: 'detached', timeout: 5000 });
    assert(await page.evaluate(() => window.__prompted) === 1, 'the install prompt was not shown exactly once');
    // rename from the result card, typing into the name field (autocapture must not record it)
    await page.locator('.card').getByRole('button', { name: 'Change name' }).click();
    await page.locator('#pilot').fill(typed);
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.locator('#pilot').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await page.locator('#lbTitle').waitFor();
    await page.getByRole('button', { name: 'Close' }).click();
    pid = await page.evaluate(() => localStorage.getItem('orbit:pid'));
    assert(pid && /^[0-9a-f-]{36}$/.test(pid), 'no player id kept by the page');
    // the page leave PostHog sends on pagehide (a real navigation does not deliver it in headless Chromium)
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await page.waitForTimeout(1500);
    // a returning visit in the same browser
    const again = await ctx.newPage();
    await again.goto('/');
    await again.locator('.meta', { hasText: 'Daily #' }).first().waitFor({ timeout: 30000 });
    await again.waitForTimeout(2500); // PostHog sends in batches
    // a visit from the reminder (calendar event or home-screen icon), then a move to another puzzle in the same page
    const reminded = await ctx.newPage();
    await reminded.goto('/?ref=reminder');
    await reminded.locator('.meta', { hasText: 'Daily #' }).first().waitFor({ timeout: 30000 });
    await reminded.evaluate(() => { history.pushState(null, '', '/?ref=reminder&voyage=1'); dispatchEvent(new Event('orbit:navigate')); });
    await reminded.locator('.meta', { hasText: 'Voyage' }).first().waitFor({ timeout: 30000 });
    // PostHog batches events; leaving the page sends what is queued (as for the first visit above)
    await reminded.waitForTimeout(1000);
    await reminded.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await reminded.waitForTimeout(2500);
    readMock();
    // control: the events really went out, and the check can read them
    assert(toMock.length > 0 && events.length > 0, 'no event reached the analytics host at all, so the analytics checks prove nothing');
    played = true;
  });

  await r.check('with a fake PostHog key, the raw player id never reaches the analytics host', async () => {
    assert(played, 'needs the full visit');
    const leaks = [
      ...toMock.filter((x) => (x.url + JSON.stringify(x.headers) + x.body).includes(pid)).map((x) => 'browser request ' + new URL(x.url).pathname),
      ...logged.filter((l) => JSON.stringify(l).includes(pid)).map((l) => 'received ' + l.path),
    ];
    assert(!leaks.length, `the raw player id was sent to the analytics host: ${leaks[0]}`);
    const game = events.filter((e) => ['first_shot', 'shot', 'puzzle_finished', 'name_set', 'leaderboard_viewed'].includes(e.event));
    assert(game.length && game.every((e) => (e.properties?.distinct_id ?? e.distinct_id) === hashed()), 'game events are not identified by the hashed player id');
  });

  await r.check('analytics: every game event arrives with app=orbit and the right details', async () => {
    assert(played, 'needs the full visit');
    const names = events.map((e) => e.event);
    for (const want of ['$pageview', 'puzzle_viewed', 'first_shot', 'shot', 'puzzle_finished', 'result_shared', 'name_set', 'leaderboard_viewed', '$pageleave']) assert(names.includes(want), `the analytics host never got ${want} (got ${[...new Set(names)].join(', ')})`);
    const noApp = events.filter((e) => e.properties?.app !== 'orbit');
    assert(!noApp.length, 'events without app=orbit: ' + noApp.map((e) => e.event).join(', '));
    const shots = events.filter((e) => e.event === 'shot').map((e) => e.properties.attempt);
    assert(shots.join() === '1,2,3', `shot attempts were ${shots.join() || 'none'}, not 1,2,3`);
    const fin = events.find((e) => e.event === 'puzzle_finished').properties;
    assert(fin.attempts === 3 && fin.mode === 'daily' && fin.result === 'lost' && typeof fin.time_taken_s === 'number', `puzzle_finished props ${JSON.stringify({ attempts: fin.attempts, mode: fin.mode, result: fin.result, time_taken_s: fin.time_taken_s })}`);
    assert(events.find((e) => e.event === 'name_set').properties.renamed === true, 'name_set does not say it was a rename of the generated name');
    const shared = events.filter((e) => e.event === 'result_shared');
    assert(shared.length === 1 && shared[0].properties.method === 'share', `a closed sheet and a double-tapped share sent ${shared.length} result_shared (${shared.map((e) => e.properties.method).join(', ')}), not one with method share`);
  });

  await r.check('analytics: reminder_added and a visit from a reminder are each sent once', async () => {
    assert(played, 'needs the full visit');
    const added = events.filter((e) => e.event === 'reminder_added').map((e) => e.properties.method).sort();
    assert(added.join() === 'calendar,home_screen', `reminder_added was sent for [${added.join(', ')}], not once for calendar and once for home_screen`);
    const visits = events.filter((e) => e.event === 'reminder_visit');
    assert(visits.length === 1 && visits[0].properties.via === 'link', `reminder_visit was sent ${visits.length} times (${visits.map((e) => e.properties.via).join(', ')}), not once; pages seen: ${[...new Set(events.filter((e) => e.event === '$pageview').map((e) => new URL(e.properties.$current_url).search))].join(' ')}`);
    assert((visits[0].properties.$current_url ?? '').includes('ref=reminder'), `reminder_visit came from ${visits[0].properties.$current_url}`);
    assert((visits[0].properties.distinct_id ?? visits[0].distinct_id) === hashed(), 'reminder_visit is not identified by the hashed player id');
  });

  await r.check('analytics: a returning visit is recognised by the same hashed id', async () => {
    assert(played, 'needs the full visit');
    const views = events.filter((e) => e.event === '$pageview');
    assert(views.length >= 2, `expected a page view for each visit, got ${views.length}`);
    const id = views.at(-1).properties?.distinct_id ?? views.at(-1).distinct_id;
    assert(id === hashed(), `the second visit's page view has distinct id ${String(id).slice(0, 16)}…, not the hashed player id`);
  });

  await r.check('analytics: a typed pilot name is never sent, and nothing else is stored', async () => {
    assert(played, 'needs the full visit');
    const withName = logged.filter((l) => JSON.stringify(l).includes(typed));
    assert(!withName.length, `the typed name reached the analytics host (${withName.map((l) => l.path).join(', ')})`);
    const cookies = (await ctx.cookies()).map((c) => c.name);
    assert(cookies.every((c) => c === 'orbit_pid'), 'a cookie other than orbit_pid was set: ' + cookies.join(', '));
    const keys = await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)]);
    assert(keys.every((k) => k.startsWith('orbit:')), 'non-game browser storage used: ' + keys.filter((k) => !k.startsWith('orbit:')).join(', '));
  });
  await ctx.close();
}

/** Makes the page hidden or visible again, as a phone does when the player switches apps and back. */
const setVisibility = (page, state) => page.evaluate((st) => {
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => st });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => st === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);

/**
 * Time on site: each way of leaving a page sends one $pageleave, by beacon, with how long the page
 * was viewed. Each case is a fresh visitor on the analytics build; only the requests the mock host
 * received for that visit are counted (matched by its session id).
 */
async function pageLeaves(mockLog) {
  const received = () => fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    const x = JSON.parse(l);
    try { const j = JSON.parse(x.body); return (Array.isArray(j) ? j : j.batch ?? [j]).filter((e) => e?.event).map((e) => ({ ...e, req: x })); } catch { return []; }
  });
  const sid = (e) => e.properties?.$session_id;
  /**
   * Opens today's puzzle in a new browser, does `leave`, and returns that visit's $pageleave events.
   *
   * They are read from both ends: what the stand-in host received, and the beacons the browser sent
   * to it (Playwright's request events, type `ping`). On a closing tab the page sends two beacons at
   * once (PostHog's queue and the $pageleave), and headless Chromium now and then drops the second
   * one on the way while tearing the page down: the page sent it (seen in the request events and by
   * the page's own sendBeacon, which returned true), but it never reached the host, however long the
   * check waited. That made CI fail at random (0 $pageleave sent), so a beacon the page really sent
   * counts, whichever end it is seen at, once (by its event uuid).
   */
  async function leaveBy(leave) {
    const before = new Set(received().map(sid));
    // what happened while leaving, printed if the check fails: the page's own pagehide, visibility
    // changes and sendBeacon results, and the requests the browser sent to the analytics host
    const t0 = Date.now();
    const trace = [];
    const note = (m) => trace.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${m}`);
    const { ctx, page } = await visitor(APP_PH, { init: { fn: () => {
      const tell = (m) => { try { window.__leaveTrace?.(m); } catch { /* page going away */ } };
      const send = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (u, d) => { const ok = send(u, d); tell(`sendBeacon ${new URL(u, location.href).pathname} -> ${ok}`); return ok; };
      addEventListener('pagehide', () => tell('pagehide'));
      document.addEventListener('visibilitychange', () => tell(`visibility ${document.visibilityState}`));
    } } });
    await page.exposeBinding('__leaveTrace', (_src, m) => note(`page: ${m}`));
    page.on('close', () => note('tab closed'));
    const sentBeacons = [];
    ctx.on('request', (req) => {
      if (req.method() !== 'POST' || new URL(req.url()).host !== MOCK_HOST) return;
      note(`request ${req.resourceType()} ${new URL(req.url()).pathname}`);
      if (req.resourceType() !== 'ping') return;
      const text = decodeBody(req.postDataBuffer()).split('\n').at(-1);
      try {
        const j = JSON.parse(text);
        for (const e of Array.isArray(j) ? j : j.batch ?? [j]) if (e?.event) sentBeacons.push({ ...e, req: { headers: {}, beacon: true } });
      } catch { /* not an event batch */ }
    });
    await page.goto('/');
    await page.locator('.meta', { hasText: 'Daily #' }).first().waitFor({ timeout: 30000 });
    let session = null;
    for (let i = 0; i < 40 && !session; i++) {
      await page.waitForTimeout(250);
      session = sid(received().find((e) => e.event === '$pageview' && !before.has(sid(e))) ?? {});
    }
    assert(session, 'the page view never reached the analytics host, so this check proves nothing');
    await page.waitForTimeout(1200); // a page view of more than a second, so its duration is not zero
    const mine = () => {
      const seen = new Map();
      for (const e of [...received(), ...sentBeacons]) {
        if (e.event !== '$pageleave' || sid(e) !== session) continue;
        const key = e.uuid ?? JSON.stringify(e.properties);
        // the host's copy carries the request's sec-fetch-mode, so it wins when both ends saw it
        if (!seen.has(key) || seen.get(key).req.beacon) seen.set(key, e);
      }
      return [...seen.values()];
    };
    note('leaving');
    await leave(page, mine);
    // give the beacon time to land; longer if none has been seen yet (a slow runner)
    await new Promise((res) => setTimeout(res, 2000));
    for (let i = 0; i < 20 && !mine().length; i++) await new Promise((res) => setTimeout(res, 250));
    await ctx.close().catch(() => {});
    return Object.assign(mine(), { trace });
  }
  /** Closes the tab with its unload handlers run, and waits until it is really closed (slow runners take a while). */
  const closeTab = (page) => Promise.all([page.waitForEvent('close', { timeout: 20000 }), page.close({ runBeforeUnload: true })]);
  function expectLeaves(leaves, n, how) {
    assert(leaves.length === n, `${how}: ${leaves.length} $pageleave sent, not ${n} (${(leaves.trace ?? []).join('; ')})`);
    for (const e of leaves) {
      assert(e.properties?.app === 'orbit', `${how}: $pageleave without app=orbit`);
      assert(typeof e.properties?.$prev_pageview_duration === 'number' && e.properties.$prev_pageview_duration >= 1, `${how}: $pageleave has no page view duration (${e.properties?.$prev_pageview_duration})`);
      // a beacon to another host is a no-cors request (PostHog's fetch and XHR sends are cors ones);
      // one seen only in the browser is a beacon by its request type
      assert(e.req.beacon || e.req.headers['sec-fetch-mode'] === 'no-cors', `${how}: $pageleave was not sent by beacon (a ${e.req.headers['sec-fetch-mode']} request, ${e.req.headers['content-type']})`);
    }
  }
  await r.check('time on site: closing the tab sends one $pageleave by beacon, with the time on the page', async () => {
    expectLeaves(await leaveBy(closeTab), 1, 'tab closed');
  });
  await r.check('time on site: going to another site sends one $pageleave by beacon', async () => {
    expectLeaves(await leaveBy((page) => page.goto(`http://${MOCK_HOST}/another-site`)), 1, 'went to another site');
  });
  await r.check('time on site: a page put in the background (phone) sends one $pageleave by beacon, one more after a return, none extra when then closed', async () => {
    const leaves = await leaveBy(async (page, mine) => {
      await setVisibility(page, 'hidden'); // the player switches to another app
      await page.waitForTimeout(1500);
      expectLeaves(mine(), 1, 'put in the background');
      await setVisibility(page, 'visible'); // comes back,
      await page.waitForTimeout(300);
      await setVisibility(page, 'hidden'); // switches away again,
      await page.waitForTimeout(1500);
      await closeTab(page); // and the phone closes the page while it is hidden
    });
    expectLeaves(leaves, 2, 'background, return, background, then closed');
  });
}

// ---- run ----

async function main() {
  for (const dir of ['.next', ANALYTICS_DIST]) {
    if (!fs.existsSync(path.join(ROOT, dir, 'BUILD_ID'))) {
      console.log(`FAIL  e2e: no production build in ${dir}. Run npm run verify (or npm run verify:e2e), which builds it.`);
      process.exit(1);
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-verify-'));
  const mockLog = path.join(tmp, 'posthog.jsonl');
  const next = path.join(ROOT, 'node_modules/.bin/next');
  try {
    servers.push(await startServer('mock PostHog', process.execPath, [path.join(import.meta.dirname, 'mock-posthog.mjs'), mockLog, String(MOCK_PORT)], { env: cleanEnv(), url: `http://${MOCK_HOST}/ping` }));
    servers.push(await startServer('app (no analytics key)', next, ['start', '-p', String(PORT)], { env: cleanEnv(), url: APP + '/' }));
    servers.push(await startServer('app (fake analytics key)', next, ['start', '-p', String(PORT_PH)], { env: cleanEnv({ ORBIT_DIST_DIR: ANALYTICS_DIST }), url: APP_PH + '/' }));
    fs.writeFileSync(mockLog, ''); // forget the readiness ping
    // safety: both apps must be on the in-memory store, never a real Redis (e.g. from .env.local)
    // a read of the board makes each app pick its store, and say so in its log
    await Promise.all([APP, APP_PH].map((u) => fetch(u + '/api/leaderboard').catch(() => null)));
    for (let i = 0; i < 20 && !servers.slice(1).every((s) => s.memoryStore()); i++) await new Promise((res) => setTimeout(res, 100));
    for (const s of servers.slice(1)) if (!s.memoryStore()) throw new Error(`${s.name} is not using the in-memory store: a Redis URL reached it (check .env.local); stopping before any shot is fired`);
  } catch (e) {
    console.log('FAIL  e2e: could not start the local servers: ' + e.message.split('\n')[0]);
    console.log(e.message);
    for (const s of servers) s.stop();
    process.exit(1);
  }

  browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  // everything a visitor of the no-key build loads must come from the site itself
  const external = new Set();
  const watch = browser.newContext.bind(browser);
  browser.newContext = async (opts) => {
    const ctx = await watch(opts);
    if (opts?.baseURL === APP) ctx.on('request', (req) => { const u = new URL(req.url()); if (u.host !== `localhost:${PORT}`) external.add(u.host); });
    return ctx;
  };
  try {
    await serverOutput();
    await linkPreviews();
    await reminderFiles();
    await dailyFlows();
    await archiveFlow();
    await voyageFlow();
    await weeklyFlow();
    await phoneHeader();
    await r.check('with no analytics key, no request leaves the site', async () => {
      assert(!external.size, `requests went to ${[...external].join(', ')}`);
      const sent = fs.readFileSync(mockLog, 'utf8').trim();
      assert(!sent, 'the mock analytics host received requests from the no-key build');
    });
    await analyticsOn(mockLog);
    await pageLeaves(mockLog);
    await r.check('server: neither app printed an error during the whole run', async () => {
      const found = servers.filter((s) => s.name.startsWith('app')).flatMap((s) => s.errors().map((e) => `${s.name}: ${e}`));
      assert(!found.length, `${found.length} server error(s), first: ${found[0]}`);
    });
  } finally {
    await browser.close();
    for (const s of servers) s.stop();
  }
  process.exit(r.summary('browser checks') ? 0 : 1);
}

main().catch((e) => { console.log('FAIL  e2e crashed: ' + e.message); for (const s of servers) s.stop(); process.exit(1); });
