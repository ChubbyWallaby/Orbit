'use client';
// "Remind me tomorrow" on the result card: the player's streak and what skipping a day costs, a
// calendar file with a daily event (/reminder.ics), and, where the browser offers it, adding the
// game to the home screen. No push server, no email, no account: nothing about the player is kept.
import { useSyncExternalStore } from 'react';
import { reminderHref, streakStakes } from '@/game/reminder';
import type { Streak } from '@/server/store';
import { capture } from './analytics';

/** Chromium's install prompt (not in the DOM typings). */
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };

// The browser fires beforeinstallprompt once, often long before the result card opens, so it is
// caught from the start (listenForInstall, called when the game mounts) and kept here.
let installPrompt: InstallPrompt | null = null;
const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());
let listening = false;
export function listenForInstall() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e as InstallPrompt; notify(); });
  addEventListener('appinstalled', () => { installPrompt = null; notify(); });
}
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

const standalone = () => typeof window !== 'undefined' && (matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true);
/** iPhone and iPad Safari have no install prompt; they get a one-line how-to instead. */
const appleNoPrompt = () => typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent) && !standalone();

// Each kind of event is sent at most once per page load, however often the button is pressed.
const sent = new Set<string>();
function once(key: string, send: () => void) {
  if (sent.has(key)) return;
  sent.add(key);
  send();
}

/** A visit that came from a reminder (the calendar event or the home-screen icon): counted once per page load. */
export function trackReminderVisit() {
  if (typeof window === 'undefined' || new URLSearchParams(location.search).get('ref') !== 'reminder') return;
  once('visit', () => capture('reminder_visit', { via: standalone() ? 'home_screen' : 'link' }));
}

export default function Reminder({ streak, won }: { streak: Streak; won: boolean }) {
  const prompt = useSyncExternalStore(subscribe, () => installPrompt, () => null);
  const onApple = useSyncExternalStore(subscribe, appleNoPrompt, () => false);
  const live = won && streak.current > 0;

  const install = async () => {
    const p = installPrompt;
    if (!p) return;
    installPrompt = null; // a prompt can be shown only once
    notify();
    await p.prompt();
    const { outcome } = await p.userChoice;
    if (outcome === 'accepted') once('home_screen', () => capture('reminder_added', { method: 'home_screen', streak: streak.current }));
  };

  return (
    <div className="reminder">
      <p className="stakes">
        <b>{live ? `🔥 ${streak.current}-day streak` : 'No streak yet'}</b> {streakStakes(streak, won)}
      </p>
      <a className="btn" href={reminderHref(new Date())} onClick={() => once('calendar', () => capture('reminder_added', { method: 'calendar', streak: streak.current }))}>
        Remind me tomorrow
      </a>
      {prompt && <button className="btn" onClick={install}>Add Orbit to your home screen</button>}
      {!prompt && onApple && <p className="hint">Or keep Orbit one tap away: Share, then Add to Home Screen.</p>}
    </div>
  );
}
