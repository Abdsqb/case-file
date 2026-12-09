/**
 * make-icon.mjs — draws the app's mark and writes every icon file.
 *
 * The mark: a folder tab over three entries, each shorter and fainter than the
 * one above, all of it in points on the screens' black. Seeded, so the same
 * points come out every time.
 *
 *   node scripts/make-icon.mjs
 *
 * Writes public/favicon.svg, then renders the PNGs with headless Chrome
 * (CHROME=path overrides where it looks):
 *   icon-192.png, icon-512.png      rounded tile, transparent corners
 *   icon-maskable-512.png           full bleed, the mark inside Android's safe circle
 *   apple-touch-icon.png            full bleed square; iOS rounds it
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const INK = '#ECECE8';
const BG = '#050506';
const PUBLIC = resolve(import.meta.dirname, '..', 'public');

function rng(s) {
  return () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const f1 = (n) => (Math.round(n * 10) / 10).toString();
const dot = (x, y, s, a) => `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(s)}" height="${f1(s)}" opacity="${a.toFixed(2)}"/>`;

/** The points of the mark, in a 100 x 100 box. */
function mark() {
  const r = rng(3);
  const out = [];
  // A faint haze across the tile.
  for (let i = 0; i < 20; i++) out.push(dot(8 + r() * 84, 8 + r() * 84, 0.6, 0.15 + r() * 0.25));
  // The folder: a tab on the left, the body below it.
  const inFolder = (x, y) => (y >= 31 && y <= 45 && x >= 26 && x <= 74) || (y >= 24 && y < 31 && x >= 26 && x <= 52);
  for (let i = 0; i < 900; i++) {
    const x = 24 + r() * 52, y = 22 + r() * 25;
    if (inFolder(x, y)) out.push(dot(x, y, 0.6 + r() * 0.7, 0.55 + r() * 0.45));
  }
  // The entries.
  [[48, 0.85], [36, 0.55], [24, 0.3]].forEach(([w, a], k) => {
    for (let i = 0; i < w * 6; i++) out.push(dot(26 + r() * w, 52 + k * 11 + r() * 4, 0.9, a * (0.6 + r() * 0.4)));
  });
  return out.join('');
}

/** rounded: the tile's corners are cut (transparent). scale: the mark's size about the centre. */
function svg({ rounded = true, scale = 1, size } = {}) {
  const dims = size ? ` width="${size}" height="${size}"` : '';
  const tile = rounded ? `<rect width="100" height="100" rx="22" fill="${BG}"/>` : `<rect width="100" height="100" fill="${BG}"/>`;
  const t = scale === 1 ? '' : ` transform="translate(${50 - 50 * scale} ${50 - 50 * scale}) scale(${scale})"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"${dims}>${tile}<g fill="${INK}"${t}>${mark()}</g></svg>`;
}

writeFileSync(join(PUBLIC, 'favicon.svg'), `${svg({ size: 64 })}\n`);

const chrome = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const tmp = mkdtempSync(join(tmpdir(), 'case-icon-'));
const render = (name, px, opts) => {
  const html = join(tmp, `${name}.html`);
  writeFileSync(html, `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${svg({ ...opts, size: px })}`);
  execFileSync(chrome, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--default-background-color=00000000', `--window-size=${px},${px}`,
    `--screenshot=${join(PUBLIC, name)}`, `file:///${html.replace(/\\/g, '/')}`,
  ], { stdio: 'ignore' });
};

render('icon-192.png', 192, { rounded: true });
render('icon-512.png', 512, { rounded: true });
// Android crops a maskable icon to a circle as small as 80% of the tile; the
// mark's far corners sit 38 from the centre at full size, so a little under it fits.
render('icon-maskable-512.png', 512, { rounded: false, scale: 0.95 });
render('apple-touch-icon.png', 180, { rounded: false, scale: 0.9 });
rmSync(tmp, { recursive: true, force: true });
console.log('icons written to', PUBLIC);
