/**
 * ScreenRuler.jsx — the way between full-screen views.
 *
 * Pull down on empty space and a ruler of the other screens hangs from where
 * the pull started. The row follows how far the finger has travelled, not
 * where it is, so a pull that starts low still steps through every screen: the
 * steps shrink to fit the room below the finger. The first stretch picks
 * nothing, so letting go there cancels. The wordmark opens the same list as a
 * menu for a mouse, and so does the keyboard (useAltViews): tap Alt to open or
 * close it, ↑ ↓ and Enter to pick; or hold Alt, step with ↓ ↑ and let go of
 * Alt to go there, as Alt-Tab switches windows.
 *
 * Each view wires the pull into its own gesture code with screenRuler() and
 * screenAt(); this file draws the list and the wordmark.
 */

import { useEffect, useRef } from 'react';
import { NAV } from './nav.js';

/* The screens, in the order the ruler lists them (the current one left out). */
const ORDER = ['dashboard', 'calendar', 'plan', 'reporting', 'studyplan', 'cases', 'settings'];
export const SCREEN_GAP = 44;
const DEAD = 30;

export const screensFor = (current) => ORDER.filter((id) => id !== current).map((id) => NAV.find((n) => n.id === id)).filter(Boolean);

/** The ruler for a pull that started at (x0, y0) on a w × h screen. */
export function screenRuler(x0, y0, w, h, n) {
  const top = Math.max(84, Math.min(y0 + 56, h - 40 - (n - 1) * SCREEN_GAP));
  const step = Math.max(18, Math.min(SCREEN_GAP, (h - 16 - y0 - DEAD) / n));
  return { x: Math.max(40, Math.min(x0 - 10, w - 220)), top, y0: Math.min(y0, top - 24), start: y0, step, pick: -1 };
}

/** Which row the finger at y has reached: -1 for none (let go to cancel). */
export function screenAt(r, y, n) {
  const t = y - r.start - DEAD;
  return t < 0 ? -1 : Math.min(n - 1, Math.floor(t / r.step));
}

/** The ruler opened from the wordmark, as a menu. */
export const menuRuler = () => ({ x: 32, top: 92, y0: 62, pick: -1, menu: true });

export const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* no vibration */ } };

/**
 * The screens from the keyboard. Alt alone (pressed and let go with nothing
 * else) opens the menu or closes it; while it is open ↑ ↓ move and Enter goes.
 * Alt held with ↓ or ↑ steps through the list, and letting go of Alt goes to
 * the one it is on. Alt with any other key is left to the browser (Alt + ←
 * is Back), and AltGr, which types characters, is never taken. Listens in the
 * capture phase so a screen's own arrow keys (the calendar's months) wait
 * while the list is open.
 */
export function useAltViews({ views, setViews, list, onGo }) {
  const live = useRef(null);
  live.current = { views, list, onGo };
  useEffect(() => {
    const s = { down: false, chord: false, stepped: false };
    const step = (d) => setViews((v) => {
      const base = v?.menu ? v : menuRuler();
      const n = live.current.list.length;
      return { ...base, pick: base.pick < 0 ? (d > 0 ? 0 : n - 1) : (base.pick + d + n) % n };
    });
    const go = (k) => { const { list: l, onGo: to } = live.current; setViews(null); if (l[k]) to?.(l[k].id); };
    const isAlt = (e) => e.key === 'Alt' && !e.ctrlKey && !e.metaKey;
    const onDown = (e) => {
      if (e.key === 'Alt') {
        e.preventDefault();               // Windows would otherwise put the focus on the browser's menu
        if (!e.repeat && isAlt(e)) { s.down = true; s.chord = false; s.stepped = false; }
        return;
      }
      if (s.down) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault(); e.stopImmediatePropagation();
          s.stepped = true; step(e.key === 'ArrowUp' ? -1 : 1); buzz(4);
        } else s.chord = true;
        return;
      }
      const v = live.current.views;
      if (!v?.menu) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopImmediatePropagation();
        step(e.key === 'ArrowUp' ? -1 : 1); buzz(4);
      } else if (e.key === 'Enter' && v.pick >= 0) {
        e.preventDefault(); e.stopImmediatePropagation();
        go(v.pick);
      }
    };
    const onUp = (e) => {
      if (e.key !== 'Alt' || !s.down) return;
      s.down = false;
      e.preventDefault();
      if (s.chord) return;
      const v = live.current.views;
      if (s.stepped) { if (v?.menu && v.pick >= 0) go(v.pick); return; }
      if (v && !v.menu) return;           // a pull is under way: leave it be
      setViews(v ? null : menuRuler());
      buzz(4);
    };
    const onBlur = () => { s.down = false; };   // Alt + Tab to another window
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [setViews]);
}

export function Wordmark({ open, onToggle }) {
  return (
    <button type="button" className="cd-ui cd-brand" onClick={onToggle} aria-expanded={open} title="Other screens (Alt, or pull down on empty space)">
      CASE FILE<span aria-hidden="true">{open ? '−' : '+'}</span>
    </button>
  );
}

export default function ScreenRuler({ ruler, list, onGo, onHover }) {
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
