/**
 * ScreenRuler.jsx — the way between full-screen views.
 *
 * The wordmark (CASE FILE, top left) opens a menu of the other screens; it is
 * the only way in. While it is open the screen behind steps far back
 * (html[data-menu]), and ↑ ↓ Enter and Esc work in it (useMenuKeys).
 */

import { useEffect, useRef } from 'react';
import { NAV } from './nav.js';

/* The screens, in the order the ruler lists them (the current one left out). */
const ORDER = ['dashboard', 'calendar', 'plan', 'reporting', 'studyplan', 'cases', 'settings'];
export const SCREEN_GAP = 44;

export const screensFor = (current) => ORDER.filter((id) => id !== current).map((id) => NAV.find((n) => n.id === id)).filter(Boolean);

/** The ruler opened from the wordmark, as a menu. */
export const menuRuler = () => ({ x: 32, top: 92, y0: 62, pick: -1, menu: true });

/** Which row of a menu the pointer is on: the nearest by height, while it is
    over the list's column; -1 away from it. */
export function menuPick(r, px, py, n) {
  if (px < r.x - 40 || px > r.x + 260 || py < r.top - SCREEN_GAP * 0.75 || py > r.top + (n - 0.25) * SCREEN_GAP) return -1;
  return Math.max(0, Math.min(n - 1, Math.round((py - r.top) / SCREEN_GAP)));
}

export const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* no vibration */ } };

/**
 * The open menu: the row under the pointer lights, ↑ ↓ move, Enter goes, Esc
 * closes. Listens in the capture phase so a screen's own keys (the calendar's
 * months, the dashboard's Esc) wait while the menu is open.
 */
export function useMenuKeys({ views, setViews, list, onGo }) {
  const live = useRef(null);
  live.current = { views, list, onGo };
  useEffect(() => {
    const step = (d) => setViews((v) => {
      if (!v?.menu) return v;
      const n = live.current.list.length;
      return { ...v, pick: v.pick < 0 ? (d > 0 ? 0 : n - 1) : (v.pick + d + n) % n };
    });
    const go = (k) => { const { list: l, onGo: to } = live.current; setViews(null); if (l[k]) to?.(l[k].id); };
    const onMove = (e) => {
      const v = live.current.views;
      if (!v?.menu) return;
      const pick = menuPick(v, e.clientX, e.clientY, live.current.list.length);
      if (pick !== v.pick) { setViews((cur) => (cur?.menu ? { ...cur, pick } : cur)); if (pick >= 0) buzz(3); }
    };
    const onKey = (e) => {
      const v = live.current.views;
      if (!v?.menu) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopImmediatePropagation();
        step(e.key === 'ArrowUp' ? -1 : 1); buzz(4);
      } else if (e.key === 'Enter' && v.pick >= 0) {
        e.preventDefault(); e.stopImmediatePropagation();
        go(v.pick);
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopImmediatePropagation();
        setViews(null);
      }
    };
    window.addEventListener('pointermove', onMove, { capture: true, passive: true });
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [setViews]);
}

export function Wordmark({ open, onToggle }) {
  return (
    <button type="button" className="cd-ui cd-brand" onClick={onToggle} aria-expanded={open} title="Other screens">
      CASE FILE<span aria-hidden="true">{open ? '−' : '+'}</span>
    </button>
  );
}

export default function ScreenRuler({ ruler, list, onGo, onHover }) {
  // While the menu is open, everything else on the page steps far back.
  const open = !!ruler?.menu;
  useEffect(() => {
    if (!open) return undefined;
    document.documentElement.dataset.menu = '';
    return () => { delete document.documentElement.dataset.menu; };
  }, [open]);
  if (!ruler) return null;
  const end = ruler.top + (list.length - 1) * SCREEN_GAP;
  return (
    <nav className={`cd-views${ruler.menu ? ' is-menu cd-ui' : ''}`} style={{ left: ruler.x, top: 0 }} aria-label="Screens">
      <div className="cd-views__veil" style={{ top: ruler.y0 - 40, height: end - ruler.y0 + 80 }} />
      <div className="cd-l cd-dim cd-views__head" style={{ top: ruler.y0 - 6 }}>GO TO</div>
      <div className="cd-ruler__line" style={{ top: ruler.y0 + 12, height: end - ruler.y0 - 4 }} />
      {list.map((v, k) => (
        <button
          key={v.id}
          type="button"
          tabIndex={ruler.menu ? 0 : -1}
          className={`cd-l cd-slot cd-views__row${k === ruler.pick ? ' is-on' : ''}`}
          style={{ top: ruler.top + k * SCREEN_GAP }}
          onClick={() => onGo?.(v.id)}
          onPointerEnter={() => { if (ruler.menu) onHover?.(k); }}
        >
          <span className="cd-slot__tick" />{v.label.toUpperCase()}
        </button>
      ))}
    </nav>
  );
}
