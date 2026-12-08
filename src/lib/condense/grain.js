/**
 * grain.js — the hairlines, in points.
 *
 * Every divider on the screens of points (a column's rows, a head's rule, a
 * panel's edge) is drawn as a fine run of points rather than a solid line, in
 * the same grain as the lattice's lines: a point every ~2px, a little off the
 * line, brighter and dimmer stretches along it. They are not on the canvas and
 * take no part in a morph: one image, drawn once here, with a run of points
 * along each of its four edges, laid over the CSS borders as a border-image
 * (condense.css, "Dividers"). Its width there is a multiple of each side's
 * own border width, so a side with no border draws nothing and the layout
 * does not move; without the image the solid line is still there.
 *
 *   --grain      faint, for the rows (the ink-4 lines)
 *   --grain-hi   strong, for a head's rule (the ink-3 lines)
 *
 * Set once, on <html>, when this module loads.
 */

import { gauss, rng } from './engine.js';

const S = 2;          // drawn at twice the size, for sharp points on a dense screen
export const GRAIN_EDGE = 3 * S;   // image px across each edge (3 css px)
const RUN = 512 * S;  // image px along an edge before it repeats

function edges(peak, seed) {
  const E = GRAIN_EDGE, L = RUN + 2 * E;
  const c = document.createElement('canvas');
  c.width = L; c.height = L;
  const x = c.getContext('2d');
  x.fillStyle = 'rgb(236,236,232)';
  const r = rng(seed);
  /* One run along an edge: `along` maps a distance down the run and an offset
     across it to a point in the image. */
  const run = (along) => {
    const k1 = 7, k2 = 19, p1 = r() * 6.283, p2 = r() * 6.283;   // whole cycles, so it repeats without a seam
    const gap = 2.1 * S;
    for (let p = 0; p < RUN; p += gap) {
      const t = (p + r() * 0.8 * gap) % RUN;
      const u = (t / RUN) * 6.283;
      const wave = 0.62 + 0.26 * Math.sin(u * k1 + p1) + 0.12 * Math.sin(u * k2 + p2);
      const off = E / 2 + gauss(r) * 0.45 * S;
      const sz = (0.7 + r() * 0.7) * S;
      x.globalAlpha = Math.min(1, peak * (0.35 + 0.65 * r()) * wave);
      const [px, py] = along(t, off);
      x.fillRect(px - sz / 2, py - sz / 2, sz, sz);
    }
  };
  x.save(); x.beginPath(); x.rect(E, 0, RUN, E); x.clip(); run((t, o) => [E + t, o]); x.restore();              // top
  x.save(); x.beginPath(); x.rect(E, L - E, RUN, E); x.clip(); run((t, o) => [E + t, L - E + o]); x.restore();  // bottom
  x.save(); x.beginPath(); x.rect(0, E, E, RUN); x.clip(); run((t, o) => [o, E + t]); x.restore();              // left
  x.save(); x.beginPath(); x.rect(L - E, E, E, RUN); x.clip(); run((t, o) => [L - E + o, E + t]); x.restore();  // right
  return `url(${c.toDataURL('image/png')})`;
}

if (typeof document !== 'undefined') {
  try {
    const root = document.documentElement.style;
    root.setProperty('--grain', edges(0.55, 101));
    root.setProperty('--grain-hi', edges(0.95, 202));
  } catch { /* no canvas: the solid lines stay */ }
}
