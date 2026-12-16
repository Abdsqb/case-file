/**
 * Field.jsx — what every full-screen view stands on.
 *
 * The ground is points (lib/condense/lattice.js): the view says which lines
 * and patches they settle on, and they arrive from wherever the last screen of
 * points left them (lib/condense/handoff.js), so moving between screens is
 * one particle morph. Around them: the ruled frame in the middle, a column
 * either side (or one under it on a tall screen), the wordmark, and the
 * pull-down ruler of screens (ui/ScreenRuler.jsx), started on empty space.
 *
 *   const f = useField({ screen: 'reporting', onGo });
 *   useLattice(f, layout, highlight);    // layout built from f.F, in screen coordinates
 *   <div className={`cd ${f.cls}`} {...f.rootProps}>{f.chrome} … </div>
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Lattice } from '../lib/condense/lattice.js';
import { give } from '../lib/condense/handoff.js';
import ScreenRuler, { Wordmark, menuRuler, screensFor, useMenuKeys } from './ScreenRuler.jsx';
import '../points.css';


/* The frame sits where the cloud's does, with the same columns either side; a
   portrait screen puts the left column under it. */
export function layoutFor(w, h) {
  if (w < 900 || h > w * 1.1) {
    const x0 = 24, x1 = w - 24, y0 = 72;
    const y1 = y0 + Math.min(x1 - x0, Math.round(h * 0.56));
    return { portrait: true, frame: { x0, x1, y0, y1 }, left: { left: 24, top: y1 + 28, width: w - 48, maxHeight: h - y1 - 48 }, right: null };
  }
  const side = Math.round(Math.min(280, Math.max(196, (w - 560) / 2 - 72)));
  const frame = { x0: 32 + side + 40, x1: w - 32 - side - 40, y0: 60, y1: h - 60 };
  return {
    portrait: false,
    frame,
    left: { left: 32, top: frame.y0, width: side, maxHeight: frame.y1 - frame.y0 },
    right: { right: 32, top: frame.y0, width: side, maxHeight: frame.y1 - frame.y0 },
  };
}

/** A view's lattice layout with every number rounded, so equal layouts compare equal. */
export const roundLayout = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));

/** Where the points settle (see lattice.js setLayout), and which rect is lit. */
export function useLattice(field, layout, highlight = null) {
  const sig = layout ? JSON.stringify(layout) : '';
  useLayoutEffect(() => { if (layout) field.lat.current?.setLayout(layout); }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const hiSig = highlight ? JSON.stringify(highlight) : '';
  useEffect(() => { field.lat.current?.highlight(highlight); }, [hiSig]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function useField({ screen, onGo }) {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useLayoutEffect(() => {
    const on = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  const L = layoutFor(size.w, size.h);

  /* ---- the points ---- */
  const canvasRef = useRef(null);
  const lat = useRef(null);
  const [arriving, setArriving] = useState(false);
  useLayoutEffect(() => {
    const l = new Lattice(canvasRef.current);
    lat.current = l;
    l.resize(window.innerWidth, window.innerHeight);
    l.start();
    let t = 0;
    if (l.snap) { setArriving(true); t = setTimeout(() => setArriving(false), 1200); }
    return () => { clearTimeout(t); give(l.snapshot()); l.stop(); };
  }, []);
  useLayoutEffect(() => { lat.current?.resize(size.w, size.h); }, [size.w, size.h]);

  /* ---- the way out: the menu of screens, from the wordmark ---- */
  const list = screensFor(screen);
  const [views, setViews] = useState(null);
  // A press anywhere off the open menu closes it.
  const onPointerDown = (ev) => { if (views?.menu && !ev.target.closest('.cd-views, .cd-brand')) setViews(null); };
  useMenuKeys({ views, setViews, list, onGo });

  const chrome = (
    <>
      <canvas ref={canvasRef} className="cd-canvas" aria-hidden="true" />
      <Wordmark open={!!views?.menu} onToggle={() => setViews((v) => (v ? null : menuRuler()))} />
      <ScreenRuler ruler={views} list={list} onGo={(id) => { setViews(null); onGo?.(id); }} onHover={(k) => setViews((cur) => (cur ? { ...cur, pick: k } : cur))} />
    </>
  );

  return {
    size, L, F: L.frame, lat, arriving, views,
    cls: `fs${L.portrait ? ' is-portrait' : ''}${views ? ' is-views' : ''}${arriving ? ' is-arriving' : ''}`,
    rootProps: { onPointerDown },
    chrome,
  };
}
