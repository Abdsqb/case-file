/**
 * Points.jsx — the small pieces every screen of points shares.
 *
 *   <Reveal open={…}>…</Reveal>      opens by unfolding and closes by folding,
 *                                    rather than snapping in and out; what was
 *                                    inside stays drawn while it folds away
 *   <PointDate value="2026-12-12" onChange={(iso) => …} />
 *                                    a date, picked from a month of points: the
 *                                    day chosen in brackets, today marked, and
 *                                    how much is already due on each day
 *   <PointSelect value options onChange />          a choice from a list
 *   <PointSelect menu placeholder="FILE UNDER…" … /> the same list as a menu:
 *                                    picking one is an action, nothing stays chosen
 *
 * The browser's own date field and select cannot be drawn in this language,
 * so these replace them. Reduce motion (the setting, or the system's) makes
 * every one of them open and close at once.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSetting } from '../lib/settings.js';
import '../points.css';

const cx = (...p) => p.filter(Boolean).join(' ');

/** Whether motion is held still: the app's setting, or the system's. */
export const still = () => typeof document !== 'undefined'
  && (document.documentElement.classList.contains('motion-reduced') || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/* ------------------------------------------------------------------ *
 * presence: gone → opening → open → leaving → gone
 * ------------------------------------------------------------------ */

/* The element is first drawn closed; its closed look is computed (the
   measure below) before the class that opens it goes on, so the change is a
   transition rather than a jump. Closing keeps it drawn until the fold ends. */
function usePhase(open, ref, ms) {
  const [phase, setPhase] = useState(open ? 'open' : 'gone');
  useLayoutEffect(() => {
    if (open) {
      if (phase === 'open' || phase === 'opening') return;
      if (still()) { setPhase('open'); return; }
      ref.current?.getBoundingClientRect();
      setPhase('opening');
    } else if (phase !== 'gone') {
      setPhase(still() ? 'gone' : 'leaving');
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (phase !== 'opening' && phase !== 'leaving') return undefined;
    const t = setTimeout(() => setPhase(phase === 'opening' ? 'open' : 'gone'), ms);
    return () => clearTimeout(t);
  }, [phase, ms]);
  return phase;
}

/**
 * Something that comes and goes (a toast, a note): while it is going, the
 * last value is held for `ms` so it can fade out instead of vanishing.
 *   const [shown, leaving] = usePresence(toast)
 */
export function usePresence(value, ms = 240) {
  const [held, setHeld] = useState(value || null);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (value) { setHeld(value); setLeaving(false); return undefined; }
    if (still()) { setHeld(null); setLeaving(false); return undefined; }
    setLeaving(true);
    const t = setTimeout(() => { setHeld(null); setLeaving(false); }, ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return [value || held, !value && leaving];
}

/** Unfolds open, folds shut. While folding it keeps showing what it last held. */
export function Reveal({ open, children, className, ms = 420 }) {
  const ref = useRef(null);
  const last = useRef(children);
  if (open) last.current = children;
  const phase = usePhase(!!open, ref, ms);
  if (!open && phase === 'gone') return null;
  return (
    <div
      ref={ref}
      className={cx('rv', open && phase !== 'gone' && 'is-open', open && phase === 'open' && 'is-settled', className)}
      inert={open ? undefined : true}
    >
      <div className="rv__in">{open ? children : last.current}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Pop: a panel hung from the control that opened it
 * ------------------------------------------------------------------ */

/* Drawn into the screen's root (.cd, which fills the window), so a column
   that scrolls or clips cannot cut it off. Below its control if it fits,
   above if not; kept on the screen. A press anywhere else, or Esc, closes it. */
export function Pop({ anchorRef, open, onClose, children, className, label, width = 252, align = 'start' }) {
  const ref = useRef(null);
  const phase = usePhase(open, ref, 260);
  const [pos, setPos] = useState(null);
  const shown = open || phase !== 'gone';

  const place = useCallback(() => {
    const a = anchorRef.current;
    if (!a) return;
    const r = a.getBoundingClientRect();
    const W = window.innerWidth, H = window.innerHeight;
    const h = ref.current?.offsetHeight || 320;
    const up = H - r.bottom - 16 < h && r.top - 16 > H - r.bottom;
    let left = align === 'end' ? r.right - width : r.left - 2;
    left = Math.max(12, Math.min(left, W - width - 12));
    const top = up ? r.top - 10 - h : r.bottom + 10;
    setPos({ left: Math.round(left), top: Math.round(Math.max(12, Math.min(top, H - h - 12))), up });
  }, [anchorRef, width, align]);

  useLayoutEffect(() => { if (shown) place(); }, [shown, place]);

  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => {
      if (ref.current?.contains(e.target) || anchorRef.current?.contains(e.target)) return;
      onClose();
    };
    const key = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      anchorRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [open, onClose, place, anchorRef]);

  if (!shown) return null;
  const host = anchorRef.current?.closest('.cd') || document.body;
  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      className={cx('cd-ui pp', pos?.up && 'is-up', open && phase !== 'gone' && 'is-open', className)}
      style={{ left: pos ? pos.left : -9999, top: pos ? pos.top : -9999, width }}
    >
      {children}
    </div>,
    host,
  );
}

/* ------------------------------------------------------------------ *
 * dates
 * ------------------------------------------------------------------ */

const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const MON3 = MONTHS.map((m) => m.slice(0, 3));
const DAY3 = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const pad2 = (n) => String(n).padStart(2, '0');
export const isoDay = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseDay = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};
const midnight = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const plusDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const same = (a, b) => !!a && !!b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const daysFrom = (a, b) => Math.round((midnight(b) - midnight(a)) / 86400000);

/** 'TODAY', 'TOMORROW', 'FRI 12 DEC', with the year when it is not this one. */
export function dayText(d, today = midnight()) {
  const n = daysFrom(today, d);
  if (n === 0) return 'TODAY';
  if (n === 1) return 'TOMORROW';
  if (n === -1) return 'YESTERDAY';
  return `${DAY3[d.getDay()]} ${d.getDate()} ${MON3[d.getMonth()]}${d.getFullYear() !== today.getFullYear() ? ` ${d.getFullYear()}` : ''}`;
}
const inText = (d, today) => {
  const n = daysFrom(today, d);
  if (n === 0) return 'TODAY';
  if (n > 0) return n === 1 ? 'IN 1 DAY' : `IN ${n} DAYS`;
  return n === -1 ? '1 DAY AGO' : `${-n} DAYS AGO`;
};

/**
 * A date, as YYYY-MM-DD ('' for none). `marks` is a Map of YYYY-MM-DD → how
 * many entries are already due that day, drawn as points under the number.
 */
export function PointDate({ value, onChange, label = 'Date', empty = 'NO DATE', disabled, marks, clearable = true, className, align = 'start' }) {
  const weekStart = Number(useSetting('weekStart', 1)) === 0 ? 0 : 1;
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  const sel = parseDay(value);
  const today = midnight();
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={cx('cd-l pd-trigger', sel && 'is-set', open && 'is-open', className)}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${label}: ${sel ? dayText(sel, today) : 'none'}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="pd-ico" aria-hidden="true" />
        {sel ? dayText(sel, today) : empty}
      </button>
      <Pop anchorRef={btn} open={open} onClose={close} label={label} width={258} align={align}>
        <DateGrid
          value={sel}
          today={today}
          weekStart={weekStart}
          marks={marks}
          clearable={clearable}
          onPick={(d) => { setOpen(false); onChange?.(d ? isoDay(d) : ''); }}
        />
      </Pop>
    </>
  );
}

function DateGrid({ value, today, weekStart, marks, clearable, onPick }) {
  const [month, setMonth] = useState(() => { const b = value || today; return new Date(b.getFullYear(), b.getMonth(), 1); });
  const [cursor, setCursor] = useState(() => value || today);
  const [dir, setDir] = useState(0);
  const grid = useRef(null);
  const first = useRef(true);

  const toMonth = (d, from) => {
    if (d.getFullYear() === month.getFullYear() && d.getMonth() === month.getMonth()) return;
    setDir(d > from ? 1 : -1);
    setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
  };
  const shift = (n) => {
    const m = new Date(month.getFullYear(), month.getMonth() + n, 1);
    const last = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
    setDir(n);
    setMonth(m);
    setCursor(new Date(m.getFullYear(), m.getMonth(), Math.min(cursor.getDate(), last)));
  };
  const move = (n) => { const c = plusDays(cursor, n); setCursor(c); toMonth(c, cursor); };

  /* The day under the cursor takes the focus when the panel opens, and as the
     arrows move it; not when the month arrows were clicked with a mouse. */
  useEffect(() => {
    const g = grid.current;
    if (!g) return;
    if (!first.current && !g.contains(document.activeElement)) return;
    first.current = false;
    g.querySelector(`[data-d="${isoDay(cursor)}"]`)?.focus({ preventScroll: true });
  }, [cursor, month]);

  const onKey = (e) => {
    if (!grid.current?.contains(e.target)) return;
    const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (e.key in steps) { e.preventDefault(); move(steps[e.key]); }
    else if (e.key === 'PageUp') { e.preventDefault(); shift(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); shift(1); }
    else if (e.key === 'Home') { e.preventDefault(); move(-((cursor.getDay() - weekStart + 7) % 7)); }
    else if (e.key === 'End') { e.preventDefault(); move(6 - ((cursor.getDay() - weekStart + 7) % 7)); }
  };

  const cells = useMemo(() => {
    const lead = (month.getDay() - weekStart + 7) % 7;
    const n = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const out = [];
    for (let i = 0; i < lead; i += 1) out.push(null);
    for (let d = 1; d <= n; d += 1) out.push(new Date(month.getFullYear(), month.getMonth(), d));
    while (out.length % 7) out.push(null);
    return out;
  }, [month, weekStart]);
  const dows = Array.from({ length: 7 }, (_, i) => DAY3[(weekStart + i) % 7].slice(0, 2));
  const nextMon = plusDays(today, ((8 - today.getDay()) % 7) || 7);
  const quick = [['TODAY', today], ['TOMORROW', plusDays(today, 1)], ['NEXT MON', nextMon], ['+1 WEEK', plusDays(today, 7)]];

  return (
    <div className="pd" onKeyDown={onKey}>
      <div className="pd-quick">
        {quick.map(([k, d]) => (
          <button key={k} type="button" className={cx('cd-l cd-toggle', same(d, value) && 'is-on')} onClick={() => onPick(d)}>{k}</button>
        ))}
      </div>
      <div className="pd-head">
        <button type="button" className="cd-l pd-nav" onClick={() => shift(-1)} aria-label="Previous month">‹</button>
        <span className="cd-l cd-bright pd-month" aria-live="polite">{MONTHS[month.getMonth()]} {month.getFullYear()}</span>
        <button type="button" className="cd-l pd-nav" onClick={() => shift(1)} aria-label="Next month">›</button>
      </div>
      <div className="pd-dow" aria-hidden="true">{dows.map((d, i) => <span key={i} className="cd-l">{d}</span>)}</div>
      <div
        ref={grid}
        key={`${month.getFullYear()}-${month.getMonth()}`}
        className={cx('pd-grid', dir > 0 && 'is-next', dir < 0 && 'is-prev')}
        role="grid"
        aria-label={`${MONTHS[month.getMonth()]} ${month.getFullYear()}`}
      >
        {cells.map((d, i) => {
          if (!d) return <span key={`p${i}`} className="pd-pad" />;
          const k = isoDay(d);
          const n = marks?.get?.(k) || 0;
          const on = same(d, value);
          return (
            <button
              key={k}
              type="button"
              data-d={k}
              style={{ '--i': i }}
              className={cx('pd-day', on && 'is-sel', same(d, today) && 'is-today', d < today && 'is-past')}
              tabIndex={same(d, cursor) ? 0 : -1}
              aria-pressed={on}
              aria-current={same(d, today) ? 'date' : undefined}
              aria-label={`${dayText(d, today)}${n ? `, ${n} due` : ''}`}
              onClick={() => onPick(d)}
            >
              <span className="pd-n">{d.getDate()}</span>
              <span className="pd-load" style={{ '--n': Math.min(4, n) }} />
            </button>
          );
        })}
      </div>
      <div className="pd-foot">
        <span className="cd-l">{value ? <><span className="cd-bright">{dayText(value, today)}</span> · {inText(value, today)}</> : <span className="cd-dim">NO DATE SET</span>}</span>
        {clearable && value ? <button type="button" className="cd-l pd-clear" onClick={() => onPick(null)}>CLEAR</button> : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * a choice from a list
 * ------------------------------------------------------------------ */

/**
 * options: [{ value, label, hint?, dot?, group?, on? }]
 * A select: the trigger reads the chosen one's label. A menu (menu): it
 * always reads `placeholder`, and `on` marks options that are ticked. `multi`
 * keeps the list open after a pick, for ticking several in a row.
 */
export function PointSelect({ value, options, onChange, label, placeholder = 'CHOOSE…', menu = false, multi = false, disabled, className, width = 240, align = 'start' }) {
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  const cur = menu ? null : options.find((o) => String(o.value) === String(value));
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={cx('cd-l ps-trigger', open && 'is-open', menu && 'is-menu', className)}
        disabled={disabled || !options.length}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="ps-text">{cur ? cur.label : placeholder}</span>
        <span className="ps-caret" aria-hidden="true" />
      </button>
      <Pop anchorRef={btn} open={open} onClose={close} label={label} width={width} align={align} className="pp--list">
        <OptionList options={options} value={cur ? cur.value : undefined} multi={multi} onPick={(v) => { if (!multi) setOpen(false); onChange?.(v); }} />
      </Pop>
    </>
  );
}

function OptionList({ options, value, multi, onPick }) {
  const at = options.findIndex((o) => (value !== undefined ? String(o.value) === String(value) : o.on));
  const [act, setAct] = useState(Math.max(0, at));
  const list = useRef(null);
  useEffect(() => { list.current?.querySelectorAll('.ps-opt')[act]?.focus({ preventScroll: true }); }, [act]);
  useEffect(() => { list.current?.querySelectorAll('.ps-opt')[act]?.scrollIntoView({ block: 'nearest' }); }, [act]);
  const onKey = (e) => {
    const n = options.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAct((a) => Math.min(n - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAct((a) => Math.max(0, a - 1)); }
    else if (e.key === 'Home') { e.preventDefault(); setAct(0); }
    else if (e.key === 'End') { e.preventDefault(); setAct(n - 1); }
    else if (e.key.length === 1 && /\S/.test(e.key)) {
      const k = e.key.toLowerCase();
      for (let s = 1; s <= n; s += 1) {
        const i = (act + s) % n;
        if (String(options[i].label).trim().toLowerCase().startsWith(k)) { setAct(i); break; }
      }
    }
  };
  return (
    <div ref={list} className="ps-list" role="listbox" aria-multiselectable={multi || undefined} onKeyDown={onKey}>
      {options.map((o, i) => {
        const on = value !== undefined ? String(o.value) === String(value) : !!o.on;
        return (
          <button
            key={String(o.value)}
            type="button"
            role="option"
            aria-selected={on}
            style={{ '--i': Math.min(i, 14) }}
            className={cx('ps-opt', on && 'is-on', o.group && 'is-group')}
            tabIndex={i === act ? 0 : -1}
            onClick={() => { setAct(i); onPick(o.value); }}
          >
            {o.dot ? <span className="ps-mark is-dot" style={{ background: o.dot }} /> : <span className="ps-mark" />}
            <span className="ps-label">{o.label}</span>
            {o.hint ? <span className="cd-l ps-hint">{o.hint}</span> : <span />}
          </button>
        );
      })}
    </div>
  );
}
