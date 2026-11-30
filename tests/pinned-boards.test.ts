// Daily and Voyage boards, pinned byte for byte. A day's board is generated on first use and then
// cached, so any change to the generator's random streams would hand players who open a day later a
// different board from the one everyone else played. These hashes were taken on main before the
// weekly challenge's generator changes, and must never move.
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { generateLevel } from '@/game/generate';
import { buildVoyageLevel, PREBUILT } from '@/game/voyage';

const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

describe('pinned boards', () => {
  test.each([
    ['2026-11-10', '007ea9bd35746fc8e82e36e74dcb87aae572d7e0a6d4b2feadb8680aefb9c032', 'c58480026e92648a154062b06ecd019590bdf87928e0036729b15f5bda8da9f4'],
    ['2026-11-29', 'f113910ace3aeddbd1ab42305958317a9b3572ce4dfb87b95b12c459c727b636', 'ae244dd33116eecf9f03eca128545fca1aba1b9b3ed016ee6c39a755d97707be'],
    ['2026-12-04', '00b107ae2ffd20b450181e3af8622c4614ef91f80c221d325c3d53c3cd80196d', '482e09f544b6954899501bc650cc2d4540dede739836f90798ebd645c9711c1c'],
    ['2027-03-15', '635bde60d87a2e6b3e006d738a5ed90d57a08983e2f713db1c627107dc2f29e8', '62f84fbb33894e28235d05efa682e2df8673b42c89d59cafd7eec42756c6b614'],
  ])('daily %s, without and with a seed secret', (day, plain, secret) => {
    expect(sha(generateLevel(day))).toBe(plain);
    expect(sha(generateLevel(day, 'pin-secret'))).toBe(secret);
  }, 120000);

  test.each([
    [1, '23d16359445ebe7f64f612c2aaba650513c0f7eb7f34fe6dcfbd721c74604364'],
    [PREBUILT + 1, '431354f89b5ba5c9b5963020e846b65c4ad9e9c965f259fbc7b056888369bab1'],
    [PREBUILT + 7, '9ac79d68bf5d3cb3502eba0070372b474984fe63e7fa72882aabc811e0a4f19e'],
  ])('Voyage level %i', (n, hash) => {
    expect(sha(buildVoyageLevel(n))).toBe(hash);
  }, 120000);
});
