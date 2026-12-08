/**
 * Condense.jsx — the Now screen.
 *
 * No list. The archive is one cloud (lib/condense/engine.js): the middle is
 * now, distance out is time until due, direction is the case. One entry at a
 * time is condensed out of it, in points, and the hands do the rest:
 *
 *   flick up        done; its points fall to the floor (today's record)
 *   drag down       later; a ruler of days, let go on one
 *   swipe sideways  the next one, or back
 *   hold the cloud  a lens; only what is under it is named; lift on one to pick it
 *   type            one line; the case and the day are read from the words
 *
 * Every change can be undone from the line at the bottom for a few seconds.
 * Keys: ← → next/back, ↑ done, ↓ later (↑↓ pick a day, Enter), Esc, Ctrl+Z.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import '@fontsource-variable/manrope';
import '../condense.css';
import { createTask, deleteTask, updateTask } from '../lib/api.js';
import { Cloud } from '../lib/condense/engine.js';
import { buildModel, dueText, laterSlots, readLine, startOfDay, DAY } from '../lib/condense/model.js';

const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const DONE_KEY = (d) => `casefile:now:done:${d}`;
const LEARNED_KEY = 'casefile:now:learned';
const HOLD_MS = 200;
const MOVE_PX = 10;

const readNum = (k) => { try { return Number(localStorage.getItem(k)) || 0; } catch { return 0; } };
const writeNum = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } };
const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* no vibration */ } };
const short = (s, n = 34) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export default function Condense({ projects, now, onMutate, onExit, onOpenCase }) {
  const rootRef = useRef(null);
  const canvasRef = useRef(null);
  const inputRef = useRef(null);
  const mirrorRef = useRef(null);
  const engine = useRef(null);

  const [size, setSize] = useState({ w: 0, h: 0 });
  const [overrides, setOverrides] = useState({});
  const model = useMemo(() => buildModel(projects, now, overrides), [projects, now, overrides]);
  const [focusId, setFocusId] = useState(null);
  const focus = model.entries.find((e) => e.id === focusId) || null;
  const [bbox, setBbox] = useState(null);
  const [fontReady, setFontReady] = useState(false);

  const [mode, setMode] = useState('focus');       // focus | drag | look | later
  const [upReady, setUpReady] = useState(false);
  const [slot, setSlot] = useState(-1);
  const [lensItems, setLensItems] = useState([]);
  const [text, setText] = useState('');
  const [toast, setToast] = useState(null);         // { text, undo?, error? }
  const [landed, setLanded] = useState(null);       // { x, y, text } after writing
  const [doneToday, setDoneToday] = useState(() => readNum(DONE_KEY(dayKey())));
  const [learned, setLearned] = useState(() => readNum(LEARNED_KEY));

  const slots = useMemo(() => laterSlots(now), [now]);
  const preview = useMemo(() => (text.trim() ? readLine(text, model, now, focus?.caseId) : null), [text, model, now, focus?.caseId]);

  // The latest of everything, for handlers that outlive a render.
  const S = useRef({});
  S.current = { model, focus, mode, slot, slots, size, text };

  /* ------------------------------ the engine ------------------------------ */

  useLayoutEffect(() => {
    const cloud = new Cloud(canvasRef.current);
    engine.current = cloud;
    const fit = () => {
      const w = window.innerWidth, h = window.innerHeight;
      cloud.resize(w, h);
      setSize({ w, h });
    };
    fit();
    cloud.setFloor(readNum(DONE_KEY(dayKey())));
    cloud.start();
    window.addEventListener('resize', fit);
    document.fonts?.load('500 100px "Manrope Variable"').then(() => setFontReady(true), () => setFontReady(true));
    return () => { window.removeEventListener('resize', fit); cloud.stop(); };
  }, []);

  // The data moved: re-plot the cloud.
  useEffect(() => { engine.current?.setModel(model); }, [model]);

  // What is in front, and keeping it right when the data or the size changes.
  const shown = useRef({ id: undefined, title: '', w: 0, h: 0 });
  useEffect(() => {
    const cloud = engine.current;
    if (!cloud || !fontReady || !size.w) return;
    let entry = focus;
    if (!entry && model.entries.length) { entry = model.entries[0]; setFocusId(entry.id); return; }
    const title = entry ? entry.title : 'All clear';
    const last = shown.current;
    let how = null;
    if (last.id === undefined) how = 'emerge';
    else if ((entry?.id ?? null) !== last.id) how = 'emerge';
    else if (title !== last.title || last.w !== size.w || last.h !== size.h) how = 'stay';
    if (!how) return;
    shown.current = { id: entry?.id ?? null, title, w: size.w, h: size.h };
    cloud.show(entry, title, how).then(setBbox);
  }, [focus, model.entries, fontReady, size.w, size.h]);

  /* Overrides are dropped once the server's copy agrees with them. */
  useEffect(() => {
    setOverrides((o) => {
      const ids = Object.keys(o);
      if (!ids.length) return o;
      const live = new Map();
      for (const p of projects || []) for (const t of p.tasks || []) live.set(String(t.id), t);
      let changed = false; const next = { ...o };
      for (const id of ids) {
        const t = live.get(id); const v = o[id];
        const agrees = !t ? v.completed === true
          : (v.completed === undefined || !!t.completed === v.completed) && (v.dueDate === undefined || (t.dueDate ?? null) === v.dueDate);
        if (agrees) { delete next[id]; changed = true; }
      }
      return changed ? next : o;
    });
  }, [projects]);

  const learn = useCallback(() => setLearned((n) => { const v = n + 1; writeNum(LEARNED_KEY, v); return v; }), []);
  const say = useCallback((t) => { setToast(t); clearTimeout(say.t); say.t = setTimeout(() => setToast(null), t.error ? 7000 : 6000); }, []);

  /* -------------------------------- moving -------------------------------- */

  /** Brings an entry forward, folding the current one back into its knot. */
  const bring = useCallback((entry, how = 'swap') => {
    if (!entry) return;
    shown.current = { ...shown.current, id: entry.id, title: entry.title };
    setFocusId(entry.id);
    engine.current.show(entry, entry.title, how).then(setBbox);
  }, []);

  const step = useCallback((dir) => {
    const { model: m, focus: f } = S.current;
    if (!m.entries.length) return;
    const i = Math.max(0, m.entries.findIndex((e) => e.id === f?.id));
    bring(m.entries[(i + dir + m.entries.length) % m.entries.length]);
    buzz(6);
  }, [bring]);

  /** The entry after this one once it has left the queue. */
  const after = (m, e) => {
    const i = m.entries.findIndex((x) => x.id === e.id);
    const rest = m.entries.filter((x) => x.id !== e.id);
    return rest.length ? rest[Math.min(Math.max(0, i), rest.length - 1)] : null;
  };

  const complete = useCallback(() => {
    const { model: m, focus: e } = S.current;
    if (!e) return;
    const next = after(m, e);
    const id = String(e.id);
    setOverrides((o) => ({ ...o, [id]: { ...o[id], completed: true } }));
    shown.current = { ...shown.current, id: next ? next.id : null, title: next ? next.title : 'All clear' };
    setFocusId(next ? next.id : null);
    engine.current.show(next, next ? next.title : 'All clear', 'burst').then(setBbox);
    const key = DONE_KEY(dayKey());
    setDoneToday((n) => { writeNum(key, n + 1); return n + 1; });
    buzz(14);
    updateTask(e.id, { completed: true }).then(() => onMutate?.({ quiet: true })).catch((err) => {
      setOverrides((o) => ({ ...o, [id]: { ...o[id], completed: false } }));
      say({ text: `COULD NOT SAVE · ${String(err.message || err).slice(0, 80)}`, error: true });
    });
    say({
      text: `DONE · ${short(e.title, 40)}`,
      undo: () => {
        setOverrides((o) => ({ ...o, [id]: { ...o[id], completed: false } }));
        setDoneToday((n) => { const v = Math.max(0, n - 1); writeNum(key, v); return v; });
        engine.current.floorCount = Math.max(0, engine.current.floorCount - 1);
        updateTask(e.id, { completed: false }).then(() => onMutate?.({ quiet: true })).catch(() => {});
        setTimeout(() => bring({ ...e }, 'swap'), 0);
      },
    });
  }, [bring, onMutate, say]);

  const postpone = useCallback((choice) => {
    const { model: m, focus: e } = S.current;
    if (!e || !choice) return;
    const id = String(e.id);
    const was = e.due ?? null;
    if ((choice.due ?? null) === was) return;
    const next = after(m, e);
    setOverrides((o) => ({ ...o, [id]: { ...o[id], dueDate: choice.due } }));
    if (next) bring(next, 'swap');
    buzz(10);
    updateTask(e.id, { dueDate: choice.due }).then(() => onMutate?.({ quiet: true })).catch((err) => {
      setOverrides((o) => ({ ...o, [id]: { ...o[id], dueDate: was } }));
      say({ text: `COULD NOT SAVE · ${String(err.message || err).slice(0, 80)}`, error: true });
    });
    say({
      text: `${short(e.title, 32)} · ${choice.label}`,
      undo: () => {
        setOverrides((o) => ({ ...o, [id]: { ...o[id], dueDate: was } }));
        updateTask(e.id, { dueDate: was }).then(() => onMutate?.({ quiet: true })).catch(() => {});
        setTimeout(() => bring({ ...e }, 'swap'), 0);
      },
    });
  }, [bring, onMutate, say]);

  /* ------------------------------- writing -------------------------------- */

  const submit = useCallback(async (ev) => {
    ev?.preventDefault();
    const read = preview;
    if (!read || !read.title || !read.caseId) return;
    const cloud = engine.current;
    const kase = S.current.model.cases.find((c) => c.id === read.caseId);
    const input = inputRef.current.getBoundingClientRect();
    const textW = Math.min(input.width, mirrorRef.current?.offsetWidth || input.width);
    const left = input.left + (input.width - textW) / 2;
    const rn = read.due == null ? 0.96 : Math.min(0.92, 0.17 + 0.165 * Math.sqrt(Math.max(0, (read.due - Date.now()) / DAY) + 0.15));
    const to = cloud.polar(kase ? kase.angle : 0, rn);
    cloud.stream({ x0: left, x1: left + textW, y0: input.top + 6, y1: input.bottom - 8 }, to);
    setText('');
    setLanded({ x: to[0], y: to[1], text: `${read.caseName}${read.due != null ? ` · ${dueText({ due: read.due, dayDiff: Math.round((startOfDay(read.due) - startOfDay(Date.now())) / DAY) }, Date.now()).replace(/^DUE /, '')}` : ''}` });
    clearTimeout(submit.t); submit.t = setTimeout(() => setLanded(null), 3200);
    buzz(10);
    try {
      const made = await createTask(read.caseId, { title: read.title, priority: read.priority, dueDate: read.due });
      onMutate?.({ quiet: true });
      say({
        text: `ADDED · ${short(read.title, 36)}`,
        undo: () => { if (made?.id != null) deleteTask(made.id).then(() => onMutate?.({ quiet: true })).catch(() => {}); },
      });
    } catch (err) {
      setText(text);
      say({ text: `COULD NOT ADD · ${String(err.message || err).slice(0, 80)}`, error: true });
    }
  }, [preview, onMutate, say, text]);

  /* ------------------------------- gestures ------------------------------- */

  const G = useRef(null);
  const inTitle = (x, y) => {
    const b = engine.current?.bbox;
    return b && x > b.x0 - 40 && x < b.x1 + 40 && y > b.y0 - 40 && y < b.y1 + 40;
  };
  const slotAt = (dy) => (dy < 46 ? -1 : Math.min(S.current.slots.length - 1, Math.floor((dy - 46) / 56)));

  const lensUpdate = (x, y) => {
    const cloud = engine.current;
    cloud.moveLens(x, y);
    const found = cloud.near(x, y, cloud.lens.r).slice(0, 5);
    cloud.trackers = found.map((f) => ({ x: f.x, y: f.y, s: Math.max(30, Math.min(52, (cloud.knotR.get(f.e.id) || 10) * 3)) }));
    const key = found.map((f) => f.e.id).join(',');
    if (key !== G.current?.lensKey) {
      if (G.current) G.current.lensKey = key;
      let floorY = -Infinity;
      setLensItems(found.slice().sort((a, b) => a.y - b.y).map((f) => ({ id: f.e.id, title: f.e.title, due: dueText(f.e, Date.now()), late: f.e.dayDiff != null && f.e.dayDiff < 0, x: f.x, y: f.y, s: Math.max(30, Math.min(52, (cloud.knotR.get(f.e.id) || 10) * 3)) })).map((it) => { const top = Math.max(it.y - it.s / 2 - 4, floorY + 34); floorY = top; return { ...it, top }; }));
    }
  };

  const onPointerDown = (ev) => {
    if (ev.button > 0) return;
    if (ev.target.closest('input, button, a, .cd-ui')) return;
    if (G.current) return;
    const x = ev.clientX, y = ev.clientY;
    try { rootRef.current.setPointerCapture(ev.pointerId); } catch { /* a pointer the browser has already let go */ }
    const g = { id: ev.pointerId, x0: x, y0: y, x, y, t0: performance.now(), lastT: performance.now(), lastY: y, lastX: x, vx: 0, vy: 0, on: inTitle(x, y) ? 'title' : 'bg', axis: null, lensKey: '' };
    G.current = g;
    if (S.current.mode === 'focus') {
      g.hold = setTimeout(() => {
        if (G.current !== g || g.axis) return;
        g.axis = 'look';
        engine.current.setLook(true, g.x, g.y);
        setMode('look');
        lensUpdate(g.x, g.y);
        buzz(6);
      }, g.on === 'bg' ? HOLD_MS : HOLD_MS + 160);
    }
  };

  const onPointerMove = (ev) => {
    const g = G.current;
    if (!g || ev.pointerId !== g.id) return;
    const x = ev.clientX, y = ev.clientY, t = performance.now();
    const dtm = Math.max(1, t - g.lastT);
    g.vx = (x - g.lastX) / dtm; g.vy = (y - g.lastY) / dtm; g.lastT = t; g.lastX = x; g.lastY = y; g.x = x; g.y = y;
    const dx = x - g.x0, dy = y - g.y0;
    if (g.axis === 'look') { lensUpdate(x, y); return; }
    if (!g.axis) {
      if (Math.hypot(dx, dy) < MOVE_PX || !S.current.focus) return;
      clearTimeout(g.hold);
      g.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      setMode(g.axis === 'y' && dy > 0 ? 'later' : 'drag');
    }
    const cloud = engine.current;
    if (g.axis === 'x') cloud.setOffset(dx * 0.7, 0);
    else {
      if (dy > 0) {
        if (S.current.mode !== 'later') setMode('later');
        const b = cloud.bbox; const clear = b ? Math.max(0, b.x1 - (S.current.size.w - 250)) : 0;
        cloud.setOffset(-clear, Math.min(dy, 260) * 0.85);
        const s = slotAt(dy);
        if (s !== S.current.slot) { setSlot(s); if (s >= 0) buzz(4); }
        if (upReady) setUpReady(false);
      } else {
        if (S.current.mode !== 'drag') { setMode('drag'); setSlot(-1); }
        cloud.setOffset(0, Math.max(dy, -260) * 0.8);
        const ready = dy < -80;
        if (ready !== upReady) { setUpReady(ready); if (ready) buzz(6); }
      }
    }
  };

  const endGesture = (ev, cancelled = false) => {
    const g = G.current;
    if (!g || (ev && ev.pointerId !== g.id)) return;
    clearTimeout(g.hold);
    G.current = null;
    const cloud = engine.current;
    const dx = g.x - g.x0, dy = g.y - g.y0;
    if (g.axis === 'look') {
      cloud.setLook(false);
      const pick = cancelled ? null : cloud.near(g.x, g.y, 64)[0];
      const cur = S.current.focus;
      if (pick && pick.e.id !== cur?.id) bring(pick.e, 'swap');
      else cloud.expand();
      setLensItems([]);
      setMode('focus');
      return;
    }
    cloud.setOffset(0, 0);
    setMode('focus'); setUpReady(false);
    const chosen = S.current.slot;
    setSlot(-1);
    if (cancelled || !g.axis) return;
    if (g.axis === 'x') {
      if (Math.abs(dx) > 90 || Math.abs(g.vx) > 0.7) { step(dx < 0 ? 1 : -1); learn(); }
      return;
    }
    if (dy < -80 || (g.vy < -0.9 && dy < -30)) { complete(); learn(); return; }
    if (dy > 0 && chosen >= 0) { postpone(S.current.slots[chosen]); learn(); }
  };

  /* --------------------------------- keys --------------------------------- */

  useEffect(() => {
    const onKey = (e) => {
      const typing = e.target instanceof HTMLInputElement;
      const st = S.current;
      if (e.key === 'Escape') {
        if (typing) { if (st.text) setText(''); else e.target.blur(); return; }
        if (st.mode === 'later') { setMode('focus'); setSlot(-1); engine.current.setOffset(0, 0); return; }
        onExit?.();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); toastRef.current?.undo?.(); setToast(null); return; }
      if (typing) return;
      if (st.mode === 'later') {
        if (e.key === 'ArrowDown') { e.preventDefault(); setSlot((s) => Math.min(st.slots.length - 1, s + 1)); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); setSlot((s) => { if (s <= 0) { setMode('focus'); engine.current.setOffset(0, 0); return -1; } return s - 1; }); return; }
        if (e.key === 'Enter') { e.preventDefault(); const choice = st.slots[st.slot]; setMode('focus'); setSlot(-1); engine.current.setOffset(0, 0); postpone(choice); return; }
        return;
      }
      if (e.key === 'ArrowRight') { e.preventDefault(); step(1); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); complete(); return; }
      if (e.key === 'ArrowDown' && st.focus) { e.preventDefault(); const b = engine.current.bbox; setMode('later'); setSlot(1); engine.current.setOffset(b ? -Math.max(0, b.x1 - (st.size.w - 250)) : 0, 40); return; }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) inputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [complete, onExit, postpone, step]);

  const toastRef = useRef(null);
  toastRef.current = toast;

  /* -------------------------------- layout -------------------------------- */

  const i = focus ? model.entries.findIndex((e) => e.id === focus.id) : -1;
  const showHints = learned < 4;
  const quiet = mode !== 'focus';
  const rimLabels = mode === 'look' && engine.current ? model.cases.map((c) => { const [x, y] = engine.current.polar(c.angle, 1.05); return { ...c, x, y, right: Math.cos((c.angle * Math.PI) / 180) >= 0 }; }) : [];
  const rulerX = size.w - 200;
  const rulerTop = Math.max(96, (bbox ? (bbox.y0 + bbox.y1) / 2 : size.h / 2) - 40);
  const rulerStep = Math.max(30, Math.min(56, (size.h - rulerTop - 150) / slots.length));

  return (
    <div
      ref={rootRef}
      className={`cd is-${mode}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endGesture(e)}
      onPointerCancel={(e) => endGesture(e, true)}
      onContextMenu={(e) => { if (!e.target.closest('input')) e.preventDefault(); }}
    >
      <canvas ref={canvasRef} className="cd-canvas" aria-hidden="true" />
      <div className="cd-vignette" aria-hidden="true" />

      <button type="button" className="cd-ui cd-brand" onClick={onExit} title="Back to the app (Esc)">
        <span aria-hidden="true">←</span> CASE FILE
      </button>
      <div className="cd-l cd-count" role="status">
        {model.forToday} FOR TODAY &nbsp;·&nbsp; {model.entries.length} OPEN
      </div>

      {/* The entry in front, said in words around its points. */}
      {focus && bbox ? (
        <>
          <h1 className="cd-sr">{focus.title}</h1>
          <div className={`cd-ui cd-readout${quiet ? ' is-quiet' : ''}`} style={{ top: bbox.y0 - 58 }}>
            <span className="cd-dot" style={{ background: focus.color }} />
            {focus.caseName.toUpperCase()}
            {focus.projectName !== focus.caseName ? <span className="cd-dim">&nbsp;/ {focus.projectName.toUpperCase()}</span> : null}
            &nbsp;·&nbsp;
            <span className={focus.dayDiff != null && focus.dayDiff < 0 ? 'cd-late' : undefined}>{dueText(focus, now)}</span>
            {focus.priority === 'high' ? <>&nbsp;·&nbsp;HIGH</> : null}
            {focus.steps ? <>&nbsp;·&nbsp;{focus.stepsDone}/{focus.steps} STEPS</> : null}
            &nbsp;·&nbsp;
            <button type="button" className="cd-link" onClick={() => onOpenCase?.(focus.projectId)}>OPEN ↗</button>
          </div>
          <div className={`cd-l cd-dim cd-index${quiet ? ' is-quiet' : ''}`} style={{ top: bbox.y1 + 30 }}>
            {i + 1} &nbsp;/&nbsp; {model.entries.length}
          </div>
          {showHints ? (
            <>
              <div className={`cd-l cd-dim cd-hint${quiet ? ' is-quiet' : ''}`} style={{ top: bbox.y0 - 116 }}>↑ &nbsp;FLICK UP · DONE</div>
              <div className={`cd-l cd-dim cd-hint${quiet ? ' is-quiet' : ''}`} style={{ top: bbox.y1 + 64 }}>↓ &nbsp;DRAG DOWN · LATER &nbsp;&nbsp;·&nbsp;&nbsp; HOLD THE CLOUD · LOOK</div>
            </>
          ) : null}
          <button type="button" className={`cd-ui cd-l cd-dim cd-side is-left${quiet ? ' is-quiet' : ''}`} style={{ top: (bbox.y0 + bbox.y1) / 2 - 7 }} onClick={() => step(-1)}>← &nbsp;BACK</button>
          <button type="button" className={`cd-ui cd-l cd-dim cd-side is-right${quiet ? ' is-quiet' : ''}`} style={{ top: (bbox.y0 + bbox.y1) / 2 - 7 }} onClick={() => step(1)}>NEXT &nbsp;→</button>
        </>
      ) : null}
      {!focus && bbox ? <div className="cd-l cd-dim cd-index" style={{ top: bbox.y1 + 30 }}>NOTHING OPEN · WRITE SOMETHING BELOW</div> : null}

      {mode === 'drag' && upReady ? <div className="cd-l cd-bright cd-hint" style={{ top: 120 }}>LET GO · DONE</div> : null}

      {/* The ruler of days, while dragging down. */}
      {mode === 'later' && focus ? (
        <div className="cd-ruler" style={{ left: rulerX, top: rulerTop }}>
          <div className="cd-l cd-was">WAS {dueText(focus, now).replace(/^DUE /, '')}</div>
          <div className="cd-ruler__line" style={{ height: rulerStep * (slots.length - 1) + 40 }} />
          {slots.map((s, k) => (
            <div key={s.label} className={`cd-l cd-slot${k === slot ? ' is-on' : ''}`} style={{ top: 20 + k * rulerStep }}>
              <span className="cd-slot__tick" />
              {s.label}
            </div>
          ))}
          <div className="cd-l cd-letgo" style={{ top: 20 + (slots.length - 1) * rulerStep + 40 }}>
            {slot >= 0 ? `LET GO · ${slots[slot].label}` : 'KEEP GOING DOWN'}
          </div>
        </div>
      ) : null}

      {/* The lens: names only for what is under the finger. */}
      {mode === 'look' ? (
        <>
          {lensItems.map((it) => (
            <div key={it.id} className="cd-tag" style={{ left: it.x + it.s / 2 + 10, top: it.top }}>
              <div className="cd-l cd-bright">{short(it.title.toUpperCase(), 36)}</div>
              <div className={`cd-l${it.late ? ' cd-late' : ''}`}>{it.due}</div>
            </div>
          ))}
          {rimLabels.map((c) => (
            <div key={c.id} className="cd-l cd-dim cd-rim" style={c.right ? { left: c.x + 6, top: c.y - 7 } : { right: size.w - c.x + 6, top: c.y - 7 }}>
              <span className="cd-dot" style={{ background: c.color }} />{c.name.toUpperCase()}
            </div>
          ))}
          {engine.current ? <div className="cd-l cd-bright cd-now" style={{ left: engine.current.cx - 40, top: engine.current.cy + 34 }}>NOW</div> : null}
          <div className="cd-l cd-dim cd-foot">CLOSER TO THE MIDDLE · SOONER &nbsp;&nbsp;·&nbsp;&nbsp; DIRECTION · CASE &nbsp;&nbsp;·&nbsp;&nbsp; LIFT ON ONE TO PICK IT</div>
        </>
      ) : null}

      {landed ? (
        <div className="cd-tag is-landed" style={{ left: landed.x + 28, top: landed.y - 40 }}>
          <div className="cd-l cd-bright">NEW</div>
          <div className="cd-l">{landed.text.toUpperCase()}</div>
        </div>
      ) : null}

      {/* The one line. */}
      <form className={`cd-ui cd-write${quiet ? ' is-quiet' : ''}`} onSubmit={submit}>
        <input
          ref={inputRef}
          className="cd-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="write something"
          aria-label="New entry"
          enterKeyHint="done"
          autoComplete="off"
          spellCheck="false"
        />
        <span ref={mirrorRef} className="cd-mirror" aria-hidden="true">{text}</span>
        {preview ? (
          <div className="cd-read">
            <span className="cd-l cd-dim">READ AS</span>
            <span className="cd-l cd-bright"><span className="cd-dot" style={{ background: preview.color }} />{preview.caseName.toUpperCase()}{preview.caseWhy ? <span className="cd-dim"> · FROM {preview.caseWhy.toUpperCase()}</span> : null}</span>
            <span className="cd-l cd-bright">{preview.due != null ? dueText({ due: preview.due, dayDiff: Math.round((startOfDay(preview.due) - startOfDay(now)) / DAY) }, now).replace(/^DUE /, '') : 'NO DATE'}{preview.dueWhy ? <span className="cd-dim"> · FROM {preview.dueWhy.toUpperCase()}</span> : null}</span>
            {preview.priority === 'high' ? <span className="cd-l cd-bright">HIGH</span> : null}
            <span className="cd-l cd-dim">RETURN TO KEEP</span>
          </div>
        ) : null}
      </form>

      {/* Today's record, and the undo line. */}
      <div className={`cd-ui cd-l cd-foot${toast ? ' cd-bright' : ''}${toast?.error ? ' cd-late' : ''}`} role="status" style={mode === 'look' ? { display: 'none' } : undefined}>
        {toast ? (
          <>
            {toast.text}
            {toast.undo ? <>&nbsp;&nbsp;·&nbsp;&nbsp;<button type="button" className="cd-link" onClick={() => { toast.undo(); setToast(null); }}>UNDO</button></> : null}
          </>
        ) : `${doneToday} DONE TODAY`}
      </div>
    </div>
  );
}
