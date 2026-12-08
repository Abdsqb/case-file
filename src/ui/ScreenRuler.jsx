/**
 * ScreenRuler.jsx — the way between full-screen views.
 *
 * Pull down on empty space and a ruler of the other screens hangs from where
 * the pull started. The row follows how far the finger has travelled, not
 * where it is, so a pull that starts low still steps through every screen: the
 * steps shrink to fit the room below the finger. The first stretch picks
 * nothing, so letting go there cancels. The wordmark opens the same list as a
 * menu for a mouse.
 *
 * Each view wires the pull into its own gesture code with screenRuler() and
 * screenAt(); this file draws the list and the wordmark.
 */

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

export function Wordmark({ open, onToggle }) {
  return (
    <button type="button" className="cd-ui cd-brand" onClick={onToggle} aria-expanded={open} title="Other screens (or pull down on empty space)">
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
