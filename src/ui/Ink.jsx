/**
 * Ink.jsx — the layer that draws the screens' words, lines, marks and charts
 * in points (lib/condense/ink.js).
 *
 * While it is on, the screen's own text keeps its place, its caret and its
 * selection but not its fill (`html[data-ink]` in condense.css), and this
 * reads the page again whenever anything on it changes: words, rows, a panel
 * opening, a fade or a slide finishing, the window's size, the fonts
 * arriving, the pointer moving onto something that lights up. Each read
 * re-forms the points (see ink.js), and when nothing moves the layer stands
 * still and costs nothing.
 *
 * Scrolling and panning take a quicker way: the points of whatever moved go
 * with it on the spot, and a read follows a little later for what came into
 * view.
 *
 * It sits outside the screens, so it is not remounted when the screen
 * changes: what was written on one screen re-forms into what is written on
 * the next.
 *
 * A second one draws the notes pad and today's to-do (App.jsx): its own
 * canvas just above those windows, so the windows' black still covers the
 * screen's points under them. Its tags are `html[data-ink-win]`.
 */

import { useEffect, useRef } from 'react';
import { Ink, read } from '../lib/condense/ink.js';
import { giveWords } from '../lib/condense/handoff.js';

const SPACING_MS = 60;    // reads come no closer than this while things keep changing
const MOVING_MS = 140;    // nor this, while something scrolls or pans (its points already follow)
const EVENTS = ['transitionend', 'animationend', 'animationstart', 'transitionrun', 'input', 'focusin', 'focusout', 'pointerover', 'pointerout'];

export default function InkLayer({ on, roots: ROOTS = '.cd', flag = 'ink', className = 'ink-layer', give = true }) {
  const ref = useRef(null);

  useEffect(() => {
    if (!on) return undefined;
    const canvas = ref.current;
    const ink = new Ink(canvas);
    const paper = document.createElement('canvas');
    const html = document.documentElement;
    html.dataset[flag] = 'on';

    let last = 0, timer = 0, raf = 0, gone = false, pop = false;
    const fit = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      ink.resize(window.innerWidth, window.innerHeight, dpr);
      paper.width = ink.W; paper.height = ink.H;
    };
    const now = () => {
      raf = 0; timer = 0;
      if (gone) return;
      last = performance.now();
      const roots = document.querySelectorAll(ROOTS);
      if (!roots.length) { ink.clear(); return; }
      ink.setHomes(read(roots, paper, ink.dpr, soon), pop);
      pop = false;
    };
    // Changes come in bursts: read at the next frame, then no more often than the spacing.
    const soon = () => {
      if (raf || timer) return;
      const wait = (pop ? MOVING_MS : SPACING_MS) - (performance.now() - last);
      if (wait > 0) timer = setTimeout(() => { timer = 0; raf = requestAnimationFrame(now); }, wait);
      else raf = requestAnimationFrame(now);
    };
    const moved = (el) => { if (el && ink.moved(el)) { pop = true; return true; } return false; };

    fit();
    const mo = new MutationObserver((records) => {
      let other = false;
      for (const r of records) {
        // A pan or zoom writes a transform: its words follow it now.
        if (r.type === 'attributes' && r.attributeName === 'style' && moved(r.target)) continue;
        other = true;
      }
      if (other) pop = false;
      soon();
    });
    const watch = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'value', 'placeholder', 'hidden', 'aria-hidden', 'disabled'] };
    mo.observe(document.getElementById('root') || document.body, watch);
    const onScroll = (e) => { moved(e.target); soon(); };
    const onResize = () => { fit(); soon(); };
    const opts = { capture: true, passive: true };
    window.addEventListener('resize', onResize);
    document.addEventListener('scroll', onScroll, opts);
    for (const t of EVENTS) document.addEventListener(t, soon, opts);
    document.fonts?.ready.then(soon);
    document.fonts?.addEventListener?.('loadingdone', soon);
    soon();

    return () => {
      gone = true;
      mo.disconnect();
      window.removeEventListener('resize', onResize);
      document.removeEventListener('scroll', onScroll, opts);
      for (const t of EVENTS) document.removeEventListener(t, soon, opts);
      document.fonts?.removeEventListener?.('loadingdone', soon);
      clearTimeout(timer); cancelAnimationFrame(raf);
      ink.stop();
      if (give) giveWords(ink.points());   // into the next screen's points
      delete html.dataset[flag];
      for (const el of paper.inked || []) el.removeAttribute('data-inked');
      for (const el of paper.pseudos || []) el.removeAttribute('data-ink-pseudo');
      for (const el of paper.grounds || []) el.removeAttribute('data-ink-bg');
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [on, ROOTS, flag, give]);

  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
