/**
 * Condense.jsx — the cloud, which is the dashboard.
 *
 * The archive as a board of pins in a square frame, tipped back and turning
 * slowly (lib/condense/engine.js): the middle is now, distance out is time until
 * due, direction is the case, and every entry raises a hill. High-priority
 * entries carry trackers joined by lines; their names ride along as it turns.
 *
 *   mouse on it      the board lies flat at once, seen from above (2D), and
 *                    holds still, so how far each entry is from now reads true;
 *                    NOW and the rings' names show only then
 *   tap a cloud      zoom into it: its own cloud, its steps as smaller clouds
 *                    around it, and its details on the side
 *   drag a cloud     a ruler of days; let go on one to move it there
 *   hold still       a lens; only what is under it is named; lift on one to open it
 *   type             one line; the case and the day are read from the words,
 *                    and a ghost tracker shows where it will land
 *   pull down        on empty space: a ruler of the other screens; let go on
 *                    one to go there (the wordmark opens the same list)
 *
 * Either side of the frame: the clerk's brief on the left, analytics on the right.
 *
 * Every change can be undone from the status line for a few seconds.
 * Keys: Esc backs out, Ctrl+Z undoes, typing goes to the line.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import '@fontsource-variable/manrope';
import '../condense.css';
import { createSubtask, createTask, deleteTask, updateTask } from '../lib/api.js';
import { Cloud, FLAT_MS } from '../lib/condense/engine.js';
import { give } from '../lib/condense/handoff.js';
import { buildModel, dayLabel, dueText, laterSlots, noonOf, readLine, rnFor, startOfDay, DAY } from '../lib/condense/model.js';
import * as clerk from '../lib/clerk.js';
import { dailySeries, dayDiff, flattenEntries, globalStats } from '../lib/metrics.js';
import useTypewriter from '../ui/useTypewriter.js';
import { usingMouse } from '../lib/pointer.js';
import { usePresence } from '../ui/Points.jsx';
import ScreenRuler, { Wordmark, menuRuler, screensFor, useMenuKeys } from '../ui/ScreenRuler.jsx';

/** How wide one letter of a tracker name runs at most (8px type, 2.2px tracking: 5.7-6.8 measured). */
const TAG_CH = 7.4;
const TRACK_KEY = 'casefile:cloud:track';
/* What the cloud brackets and names: [value, label, what it means], in two
   rows of one choice: by priority, or by when it is due. */
const TRACKS = [
  ['high', 'HIGH', 'High priority'],
  ['all', 'ALL', 'Every open entry (the first 16)'],
  ['off', 'OFF', 'Nothing tracked'],
];
const TRACKS_DUE = [
  ['today', 'TODAY', 'Due today, and anything late'],
  ['tomorrow', '2 DAYS', 'Due today or tomorrow, and anything late'],
];
const RINGS_KEY = 'casefile:cloud:rings';
const VIEW_KEY = 'casefile:cloud:view';   // flat | layers
const HOLD_MS = 220;
const MOVE_PX = 10;
const RINGS = [{ days: 1, label: 'TOMORROW' }, { days: 7, label: '1 WEEK' }, { days: 14, label: '2 WEEKS' }];
/* The other screens, for the pull-down ruler (ui/ScreenRuler.jsx). */
const VIEWS = screensFor('dashboard');

const readStr = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const writeStr = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } };
const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* no vibration */ } };
/**
 * The words in a field, as points: the text drawn again, off screen, in the
 * field's own font and place, and one point taken from every inked pixel.
 * What the eye sees in the field is what turns to points.
 */
function inkPoints(el, max = 2200) {
  const box = el.getBoundingClientRect(), cs = getComputedStyle(el);
  const w = Math.ceil(box.width), h = Math.ceil(box.height);
  if (!w || !h || !el.value) return [];
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  if ('letterSpacing' in x) x.letterSpacing = cs.letterSpacing === 'normal' ? '0px' : cs.letterSpacing;
  x.textBaseline = 'middle'; x.fillStyle = '#fff';
  const pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0;
  x.fillText(el.value, pl - el.scrollLeft, h / 2 + 0.5);
  const d = x.getImageData(0, 0, w, h).data, out = [];
  for (let py = 0; py < h; py++) for (let px = Math.floor(pl); px < w - pr; px++) if (d[(py * w + px) * 4 + 3] > 90) out.push([box.left + px + Math.random() * 0.6, box.top + py + Math.random() * 0.6]);
  // Too many for the budget: an even sample.
  for (let i = out.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [out[i], out[j]] = [out[j], out[i]]; }
  return out.slice(0, max);
}

const short = (s, n = 30) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const pad2 = (n) => String(n).padStart(2, '0');
const dd = (due, now) => (due == null ? null : Math.round((startOfDay(due) - startOfDay(now)) / DAY));

/** "+13H", "+2D", "−1D · LATE", "NO DATE": how a tracker says when. */
function offsetText(e, now) {
  if (e.due == null) return 'NO DATE';
  if (e.dayDiff < 0) return `−${-e.dayDiff}D · LATE`;
  const hours = (e.due - now) / 3600000;
  if (hours < 24) return `+${Math.max(1, Math.round(hours))}H`;
  return `+${e.dayDiff}D`;
}
/* A tracker's name tries a few places (either side, nudged up or down) and takes
   the one that covers no name already placed, no other bracket and stays on the
   screen. Where the screen is too narrow for the whole name (a phone), the name
   is cut to the room there is rather than run off the edge.
   Sets it.right, ax, ax0, top, x0, x1, chars (how many letters of the name). */
const TAG_FIT = 7.9;   // px a letter of a tracker's name takes, letter-spacing and all
function placeTag(it, placed, boxes, w) {
  const need = Math.min(30, it.e.title.length + 4);
  let best = null;
  for (const right of [it.right, !it.right]) {
    for (const dy of [0, 28, -28, 56, -56, 84]) {
      const top = it.top0 + dy;
      const base = right ? it.x + it.s / 2 + 34 : it.x - it.s / 2 - 34;
      let ax = base;
      const room = Math.floor(((right ? w - 12 - base : base - 12)) / TAG_FIT);
      const chars = Math.min(need, room);
      const tw = TAG_CH * chars;
      for (const b of boxes) {
        if (b.id === it.e.id || b.y1 < top || b.y0 > top + 23) continue;
        const x0 = right ? ax : ax - tw, x1 = right ? ax + tw : ax;
        if (x0 < b.x1 && x1 > b.x0) ax = right ? b.x1 + 4 : b.x0 - 4;
      }
      const x0 = right ? ax : ax - tw, x1 = right ? ax + tw : ax;
      let cost = Math.abs(dy) * 0.6 + Math.abs(ax - base) * 0.3 + (right === it.right ? 0 : 30) + (need - chars) * 6;
      if (chars < 12 || x0 < 12 - TAG_CH * 2 || x1 > w - 12 + TAG_CH * 2) cost += 1000;
      if (top < 70) cost += 1000;
      for (const p of placed) if (x0 < p.x1 && x1 > p.x0 && top < p.top + 27 && top + 27 > p.top) cost += 500;
      if (!best || cost < best.cost) best = { cost, right, ax, base, top, x0, x1, chars: Math.max(12, Math.min(chars, Math.floor((right ? w - 12 - ax : ax - 12) / TAG_FIT))) };
    }
  }
  it.right = best.right; it.ax = best.ax; it.ax0 = best.base; it.top = best.top; it.x0 = best.x0; it.x1 = best.x1; it.chars = best.chars;
}

function agoText(ms, now) {
  if (!ms) return '';
  const days = Math.floor((now - ms) / DAY);
  return days <= 0 ? 'OPENED TODAY' : days === 1 ? 'OPENED YESTERDAY' : `OPENED ${days}D AGO`;
}

export default function Condense({ projects, now, onMutate, onGo, onOpenCase }) {
  const rootRef = useRef(null);
  const canvasRef = useRef(null);
  const writeRef = useRef(null);
  const inputRef = useRef(null);
  const engine = useRef(null);

  const [size, setSize] = useState({ w: 0, h: 0 });
  const [overrides, setOverrides] = useState({});
  const model = useMemo(() => buildModel(projects, now, overrides), [projects, now, overrides]);
  const [plotted, setPlotted] = useState(0);        // bumps once the engine has the model

  const [arriving, setArriving] = useState(false);
  const [mode, setMode] = useState('field');        // field | look | drag | views | detail
  const [openId, setOpenId] = useState(null);
  const open = model.entries.find((e) => e.id === openId) || null;
  const [layout, setLayout] = useState(null);       // the opened entry's steps, placed
  const [slot, setSlot] = useState(-1);
  const [views, setViews] = useState(null);         // the menu of screens, opened from the wordmark: { x, top, y0, pick, menu }
  useMenuKeys({ views, setViews, list: VIEWS, onGo });
  const [lensItems, setLensItems] = useState([]);
  const [hotId, setHotId] = useState(null);         // the knot under the mouse
  const [text, setText] = useState('');
  const [toast, setToast] = useState(null);
  const [toastShown, toastLeaving] = usePresence(toast);
  const [landed, setLanded] = useState(null);
  const [track, setTrack] = useState(() => readStr(TRACK_KEY, 'high'));
  const [rings, setRings] = useState(() => readStr(RINGS_KEY, 'on') === 'on');
  const [layers, setLayers] = useState(() => readStr(VIEW_KEY, 'flat') === 'layers');
  const [pane, setPane] = useState(-1);             // the case (its index) whose pane is under the mouse
  const [turn, setTurn] = useState(0);              // bumps every few seconds while the board turns: names placed afresh
  const flatOn = useRef(false);                     // the board lies flat (2D) while the mouse is on the field
  const [flatView, setFlatView] = useState(false);  // the same, for what is drawn: NOW and the rings' names show only then
  const flatTimer = useRef(0);

  const slots = useMemo(() => laterSlots(now), [now]);
  const preview = useMemo(() => (text.trim() ? readLine(text, model, now, open?.caseId) : null), [text, model, now, open?.caseId]);
  const tracked = useMemo(() => {
    const due = (e, upTo) => e.dayDiff != null && e.dayDiff <= upTo;   // late ones are still due
    const keep = { off: () => false, all: () => true, high: (e) => e.priority === 'high', today: (e) => due(e, 0), tomorrow: (e) => due(e, 1) }[track] || ((e) => e.priority === 'high');
    return model.entries.filter(keep).slice(0, 16);
  }, [model, track]);

  const S = useRef({});
  S.current = { model, mode, slot, slots, open, size, text, views, layers };

  /* ------------------------------ the engine ------------------------------ */

  useLayoutEffect(() => {
    const cloud = new Cloud(canvasRef.current);
    engine.current = cloud;
    // Arriving from another screen of points: the words wait for them to land.
    if (cloud.snap) { setArriving(true); setTimeout(() => setArriving(false), 1300); }
    const fit = () => { const w = window.innerWidth, h = window.innerHeight; cloud.resize(w, h); setSize({ w, h }); setPlotted((n) => n + 1); };
    fit();
    cloud.start();
    window.addEventListener('resize', fit);
    // Leaving: the points stay behind for the next screen to start from.
    return () => { window.removeEventListener('resize', fit); give(cloud.snapshot()); cloud.stop(); };
  }, []);

  useEffect(() => {
    const cloud = engine.current;
    cloud.ringRn = RINGS.map((r) => rnFor(Date.now() + r.days * DAY, Date.now(), r.days));
    cloud.setModel(model);
    setPlotted((n) => n + 1);
  }, [model]);
  useEffect(() => { engine.current.tracked = tracked.map((e) => e.id); }, [tracked]);
  useEffect(() => { engine.current.rings = rings; }, [rings]);
  useEffect(() => {
    engine.current.setLayers(layers);
    if (!layers) setPane(-1);
    else { flatOn.current = false; setFlatView(false); engine.current.setFlat(false); }
  }, [layers]);

  /* The opened entry keeps up with its data: a step added or ticked, or gone. */
  const openSig = open ? `${open.id}|${open.title}|${open.subs.map((s) => `${s.id}:${s.title}:${s.completed ? 1 : 0}`).join(',')}` : '';
  useEffect(() => {
    if (mode !== 'detail') return;
    if (!open) { engine.current.close(); setMode('field'); setOpenId(null); return; }
    setLayout(engine.current.open(open, { refresh: true }));
  }, [openSig, size.w, size.h]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Overrides are dropped once the server's copy agrees with them. */
  useEffect(() => {
    setOverrides((o) => {
      const ids = Object.keys(o);
      if (!ids.length) return o;
      const live = new Map();
      for (const p of projects || []) for (const t of p.tasks || []) { live.set(String(t.id), t); for (const s of t.subtasks || []) live.set(String(s.id), s); }
      let changed = false; const next = { ...o };
      for (const id of ids) {
        const t = live.get(id); const v = o[id];
        const agrees = !t ? v.completed === true : Object.entries(v).every(([k, val]) => (k === 'completed' ? !!t.completed === val : (t[k] ?? null) === val));
        if (agrees) { delete next[id]; changed = true; }
      }
      return changed ? next : o;
    });
  }, [projects]);

  const say = useCallback((t) => { setToast(t); clearTimeout(say.t); say.t = setTimeout(() => setToast(null), t.error ? 7000 : 6000); }, []);
  const failed = useCallback((err) => say({ text: `COULD NOT SAVE · ${String(err?.message || err).slice(0, 80)}`, error: true }), [say]);
  const saved = useCallback(() => onMutate?.({ quiet: true }), [onMutate]);
  const patch = useCallback((id, p) => setOverrides((o) => ({ ...o, [String(id)]: { ...o[String(id)], ...p } })), []);

  /* --------------------------------- doing -------------------------------- */

  const openEntry = useCallback((entry) => {
    if (!entry) return;
    setOpenId(entry.id);
    setLayout(engine.current.open(entry));
    setMode('detail');
    buzz(6);
  }, []);
  const closeEntry = useCallback(() => { engine.current.close(); setMode('field'); setOpenId(null); setLayout(null); }, []);

  // Closed from the field (a middle click), nothing is open to burst: its
  // points go to join the rest of the cloud as the model drops it.
  const complete = useCallback((e, { inField = false } = {}) => {
    patch(e.id, { completed: true });
    if (!inField) { engine.current.burst(); engine.current.close(); }
    setMode('field'); setOpenId(null); setLayout(null);
    buzz(14);
    updateTask(e.id, { completed: true }).then(saved).catch((err) => { patch(e.id, { completed: false }); failed(err); });
    say({ text: `DONE · ${short(e.title, 40)}`, undo: () => { patch(e.id, { completed: false }); updateTask(e.id, { completed: false }).then(saved).catch(failed); } });
  }, [failed, patch, saved, say]);

  const redate = useCallback((e, due, label) => {
    const was = e.due ?? null;
    if ((due ?? null) === was) return;
    patch(e.id, { dueDate: due });
    buzz(10);
    updateTask(e.id, { dueDate: due }).then(saved).catch((err) => { patch(e.id, { dueDate: was }); failed(err); });
    say({ text: `${short(e.title, 30)} · ${label}`, undo: () => { patch(e.id, { dueDate: was }); updateTask(e.id, { dueDate: was }).then(saved).catch(failed); } });
  }, [failed, patch, saved, say]);

  const setPriority = useCallback((e, priority) => {
    if (e.priority === priority) return;
    const was = e.priority;
    patch(e.id, { priority });
    updateTask(e.id, { priority }).then(saved).catch((err) => { patch(e.id, { priority: was }); failed(err); });
  }, [failed, patch, saved]);

  const rename = useCallback((e, title) => {
    const t = title.replace(/\s+/g, ' ').trim();
    if (!t || t === e.title) return;
    patch(e.id, { title: t });
    updateTask(e.id, { title: t }).then(saved).catch((err) => { patch(e.id, { title: e.title }); failed(err); });
  }, [failed, patch, saved]);

  const toggleStep = useCallback((sub) => {
    const done = !sub.completed;
    patch(sub.id, { completed: done });
    engine.current.setSatDone(sub.id, done);
    buzz(done ? 10 : 6);
    updateTask(sub.id, { completed: done }).then(saved).catch((err) => { patch(sub.id, { completed: !done }); engine.current.setSatDone(sub.id, !done); failed(err); });
  }, [failed, patch, saved]);

  const addStep = useCallback(async (e, title) => {
    const t = title.trim();
    if (!t) return false;
    try { await createSubtask(e.id, t); saved(); return true; } catch (err) { failed(err); return false; }
  }, [failed, saved]);

  /* ------------------------------- writing -------------------------------- */

  // Where a sentence will land: its direction and distance from now, and where that is on the screen now (the board turns).
  const landingAt = useCallback((read) => {
    const kase = S.current.model.cases.find((c) => c.id === read.caseId);
    return [kase ? kase.angle : 0, read.due == null ? 0.97 : rnFor(read.due, Date.now())];
  }, []);
  const landingOf = useCallback((read) => engine.current.polar(...landingAt(read)), [landingAt]);

  // The ghost tracker: where the sentence will land, while it is being typed.
  useEffect(() => {
    const cloud = engine.current;
    if (!preview || !preview.caseId || mode !== 'field') { cloud.ghost = null; return; }
    const [deg, rn] = landingAt(preview), [x, y] = landingOf(preview);
    const box = writeRef.current?.querySelector('.cd-write__field')?.getBoundingClientRect();
    cloud.ghost = { deg, rn, from: box ? [box.right - 6, box.top] : [x, y + 120] };
  }, [preview, mode, landingAt, landingOf, plotted]);

  const submit = useCallback(async (ev) => {
    ev?.preventDefault();
    const read = preview;
    if (!read || !read.title || !read.caseId) return;
    const cloud = engine.current;
    const to = landingOf(read);
    const box = inputRef.current.getBoundingClientRect();
    cloud.gather(inkPoints(inputRef.current), to);
    cloud.ghost = null;
    const keep = text;
    setText('');
    setLanded({ x: to[0], y: to[1], text: `${read.caseName}${read.due != null ? ` · ${dayLabel(read.due)}` : ''}` });
    clearTimeout(submit.t); submit.t = setTimeout(() => setLanded(null), 3400);
    buzz(10);
    try {
      const made = await createTask(read.caseId, { title: read.title, priority: read.priority, dueDate: read.due });
      saved();
      say({ text: `ADDED · ${short(read.title, 36)}`, undo: () => { if (made?.id != null) deleteTask(made.id).then(saved).catch(failed); } });
    } catch (err) {
      setText(keep);
      cloud.ungather({ x0: box.left + 10, x1: box.right - 20, y0: box.top + 6, y1: box.bottom - 6 });
      say({ text: `COULD NOT ADD · ${String(err.message || err).slice(0, 80)}`, error: true });
    }
  }, [preview, landingOf, text, saved, say, failed]);

  /* ------------------------------- gestures ------------------------------- */

  const G = useRef(null);
  const fieldFrame = () => { const f = engine.current.field; return { x0: f.cx - f.side / 2, x1: f.cx + f.side / 2, y0: f.cy - f.side / 2, y1: f.cy + f.side / 2 }; };
  const ruler = () => {
    const f = fieldFrame(); const w = S.current.size.w; const n = S.current.slots.length;
    const x = w - f.x1 > 220 ? f.x1 + 46 : f.x1 - 170;
    const top = f.y0 + 16, gap = (f.y1 - f.y0 - 32) / Math.max(1, n - 1);
    return { x, top, gap, rows: S.current.slots.map((s, k) => top + k * gap) };
  };


  const lensUpdate = (x, y) => {
    const cloud = engine.current;
    cloud.moveLens(x, y);
    const found = cloud.near(x, y, cloud.lens.r).slice(0, 6);
    cloud.lensTrack = found.map((f) => ({ x: f.x, y: f.y, s: cloud.trackSize(f.e.id) }));
    const key = found.map((f) => f.e.id).join(',');
    if (key === G.current?.lensKey) return;
    if (G.current) G.current.lensKey = key;
    let floor = -Infinity;
    setLensItems(found.slice().sort((a, b) => a.y - b.y).map((f) => {
      const s = cloud.trackSize(f.e.id);
      const top = Math.max(f.y - s / 2 - 4, floor + 34); floor = top;
      return { id: f.e.id, title: f.e.title, when: offsetText(f.e, Date.now()), late: f.e.dayDiff != null && f.e.dayDiff < 0, x: f.x, s, top };
    }));
  };

  const onPointerDown = (ev) => {
    if (ev.button > 0 || G.current) return;
    if (S.current.views?.menu) { if (!ev.target.closest('.cd-views, .cd-brand')) setViews(null); return; }
    if (ev.target.closest('input, textarea, button, a, .cd-ui')) return;
    if (S.current.layers) return;   // the panes are only looked at
    const x = ev.clientX, y = ev.clientY;
    try { rootRef.current.setPointerCapture(ev.pointerId); } catch { /* already gone */ }
    const st = S.current;
    const knot = st.mode === 'field' ? engine.current.knotAt(x, y) : null;
    const g = { id: ev.pointerId, x0: x, y0: y, x, y, knot, axis: null, lensKey: '' };
    unhover();
    G.current = g;
    if (st.mode === 'field') {
      g.hold = setTimeout(() => {
        if (G.current !== g || g.axis) return;
        g.axis = 'look';
        engine.current.setLook(true, g.x, g.y);
        setMode('look');
        lensUpdate(g.x, g.y);
        buzz(6);
      }, knot ? HOLD_MS + 200 : HOLD_MS);
    }
  };

  /* A middle click on an entry in the field (its node, or its tracker's name)
     closes it, if it has no subtasks or they are all closed; otherwise it
     says how many are still open. */
  const middleOn = (ev) => {
    const st = S.current;
    if (st.mode !== 'field' || st.views || G.current || !engine.current || st.layers) return null;
    const tag = ev.target.closest('.cd-tag.is-track');
    if (tag) return model.entries.find((e) => String(e.id) === tag.dataset.id) || null;
    if (ev.target.closest('input, textarea, button, a, .cd-ui')) return null;
    return engine.current.knotAt(ev.clientX, ev.clientY);
  };
  // Without this the browser would start scrolling on a middle press.
  const onMouseDown = (ev) => { if (ev.button === 1 && middleOn(ev)) ev.preventDefault(); };
  const onAuxClick = (ev) => {
    if (ev.button !== 1) return;
    const e = middleOn(ev);
    if (!e) return;
    ev.preventDefault();
    const open = e.subs.filter((s) => !s.completed).length;
    if (open) { buzz(4); say({ text: `${open} ${open === 1 ? 'SUBTASK' : 'SUBTASKS'} STILL OPEN · ${short(e.title, 30)}` }); return; }
    unhover();
    complete(e, { inField: true });
  };

  // With a mouse, the knot under it lifts and brightens.
  const hoverAt = (x, y) => {
    const cloud = engine.current;
    const k = S.current.mode === 'field' && usingMouse() ? cloud.knotAt(x, y) : null;
    const id = k ? k.id : null;
    if (id === cloud.hoverId) return;
    cloud.hoverId = id;
    setHotId(id);
  };
  /* With the mouse on the field the board lies flat, seen from above, so how
     far each entry is from now reads true; off the field it tips back. Its
     names are placed afresh once it has settled. */
  const flatten = (on) => {
    if (flatOn.current === on || !engine.current) return;
    flatOn.current = on;
    setFlatView(on);
    engine.current.setFlat(on);
    clearTimeout(flatTimer.current);
    flatTimer.current = setTimeout(() => setTurn((n) => n + 1), FLAT_MS + 60);
  };
  const unhover = () => { if (engine.current) { engine.current.hoverId = null; engine.current.paneHover = -1; } setHotId(null); setPane(-1); };
  const paneOn = (k) => { if (engine.current) engine.current.paneHover = k; setPane(k); };

  const onPointerMove = (ev) => {
    const g = G.current;
    if (!g) {
      // On the panes, the mouse picks a pane.
      if (S.current.layers) { if (!ev.target.closest('.cd-flag') && lay) paneOn(ev.pointerType === 'mouse' ? engine.current.paneAt(ev.clientX, ev.clientY, lay) : -1); return; }
      if (S.current.mode === 'field' && engine.current?.field) {
        const f = fieldFrame();
        flatten(ev.pointerType === 'mouse' && ev.clientX >= f.x0 && ev.clientX <= f.x1 && ev.clientY >= f.y0 && ev.clientY <= f.y1);
      }
      if (ev.target.closest('.cd-tag')) return;
      if (ev.pointerType === 'mouse' && !ev.target.closest('input, textarea, button, a, .cd-ui')) hoverAt(ev.clientX, ev.clientY);
      else unhover();
      return;
    }
    if (ev.pointerId !== g.id) return;
    g.x = ev.clientX; g.y = ev.clientY;
    const dx = g.x - g.x0, dy = g.y - g.y0;
    if (g.axis === 'look') { lensUpdate(g.x, g.y); return; }
    if (!g.axis) {
      if (Math.hypot(dx, dy) < MOVE_PX) return;
      clearTimeout(g.hold);
      if (!g.knot || S.current.mode !== 'field') { g.axis = 'none'; return; }
      else { g.axis = 'drag'; setMode('drag'); }
    }
    if (g.axis !== 'drag') return;
    const cloud = engine.current;
    const R = ruler();
    let s = -1;
    if (Math.hypot(dx, dy) > 36) { let best = Infinity; R.rows.forEach((ry, k) => { const d = Math.abs(ry - g.y); if (d < best) { best = d; s = k; } }); }
    cloud.drag = { id: g.knot.id, dx, dy, to: s >= 0 ? [R.x - 8, R.rows[s]] : null };
    if (s !== S.current.slot) { setSlot(s); if (s >= 0) buzz(4); }
  };

  const endGesture = (ev, cancelled = false) => {
    const g = G.current;
    if (!g || (ev && ev.pointerId !== g.id)) return;
    clearTimeout(g.hold);
    G.current = null;
    const cloud = engine.current;
    const st = S.current;
    if (g.axis === 'look') {
      cloud.setLook(false);
      setLensItems([]);
      setMode('field');
      const pick = cancelled ? null : cloud.near(g.x, g.y, 64)[0];
      if (pick) openEntry(pick.e);
      return;
    }
    if (g.axis === 'drag') {
      const chosen = st.slot;
      cloud.drag = null;
      setSlot(-1); setMode('field');
      if (!cancelled && chosen >= 0) { const sl = st.slots[chosen]; redate(g.knot, sl.due, sl.label); }
      return;
    }
    if (cancelled || g.axis) return;
    // A tap.
    if (st.mode === 'field' && g.knot) { openEntry(g.knot); return; }
    if (st.mode === 'detail') {
      const sat = cloud.satAt(g.x, g.y);
      if (sat) { const sub = st.open?.subs.find((s) => s.id === sat.id); if (sub) toggleStep(sub); return; }
      const d = cloud.dframe;
      if (Math.abs(g.x - d.cx) > d.side / 2 || Math.abs(g.y - d.cy) > d.side / 2) closeEntry();
    }
  };

  /* --------------------------------- keys --------------------------------- */

  const toastRef = useRef(null);
  toastRef.current = toast;

  useEffect(() => {
    const onKey = (e) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      const st = S.current;
      if (e.key === 'Escape') {
        if (typing) { if (e.target === inputRef.current && st.text) setText(''); else e.target.blur(); return; }
        if (st.views) { setViews(null); return; }
        if (st.mode === 'detail') { closeEntry(); return; }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); toastRef.current?.undo?.(); setToast(null); return; }
      if (typing || st.mode !== 'field') return;
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) inputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeEntry]);

  /* -------------------------------- layout -------------------------------- */

  const cloud = engine.current;
  const ready = !!cloud && size.w > 0 && plotted > 0;
  const field = ready ? fieldFrame() : null;
  // The columns either side keep the room the frame would have had; the frame sits a little inside it.
  const edge = ready ? (size.w - (engine.current.room ?? field.side)) / 2 : 0;
  const colW = Math.min(280, edge - 72);

  // Layers: the panes once they are out, and, on the pane under the mouse
  // only, a flag over each node, kept from landing on one another (nearest
  // the eye first, each lifted on a longer stem until it is clear).
  const lay = useMemo(() => (ready && layers ? cloud.layerInfo() : null), [ready, layers, plotted, model, size]); // eslint-disable-line react-hooks/exhaustive-deps
  const flags = useMemo(() => {
    if (!lay || pane < 0) return [];
    const placed = [], out = [];
    const items = model.entries.map((e, ei) => ({ e, k: cloud.entCase[ei] ?? 0, at: lay.spots.get(e.id), late: e.dayDiff != null && e.dayDiff < 0 }))
      .filter((f) => f.at && f.k === pane).sort((a, b) => b.at[1] - a.at[1]);
    for (const f of items) {
      const w = 7 * (Math.min(18, f.e.title.length) + (f.late ? 6 : 0)) + 14;
      const right = f.at[0] + w < size.w - 12;
      const x0 = right ? f.at[0] : f.at[0] - w;
      let top = f.at[1] - 36;
      for (const h of [24, 38, 52, 66, 80, 94, 108]) {
        const t = f.at[1] - h - 12;
        if (!placed.some((q) => x0 < q.x1 && x0 + w > q.x0 && t < q.y1 && t + 14 > q.y0)) { top = t; break; }
      }
      placed.push({ x0, x1: x0 + w, y0: top, y1: top + 14 });
      out.push({ ...f, top, right });
    }
    return out;
  }, [lay, model, size.w, pane]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (engine.current) engine.current.flagTop = new Map(flags.map((f) => [f.e.id, f.top + 12])); }, [flags]);
  const inField = mode === 'field' || mode === 'look' || mode === 'drag';
  const nowMs = Date.now();
  const dateText = new Date(now).toLocaleDateString(undefined, { weekday: 'short', day: '2-digit', month: 'short' }).toUpperCase();

  // Tracker names, kept from landing on top of one another.
  const tagItem = (e) => {
    const [x, y] = cloud.knotOf(e.id);
    const s = cloud.trackSize(e.id);
    // Names lean away from the middle, unless that runs them off the screen.
    const tw = TAG_CH * Math.min(30, e.title.length + 4);
    let right = x >= cloud.cx - 4;
    if (right && x + s / 2 + 34 + tw > size.w - 12) right = false;
    else if (!right && x - s / 2 - 34 - tw < 12) right = true;
    return { e, x, y, s, right, ax: right ? x + s / 2 + 34 : x - s / 2 - 34, top: y - s / 2 - 23, top0: y - s / 2 - 23, num: model.entries.indexOf(e) + 1 };
  };
  const tagBox = (e) => { const [x, y] = cloud.knotOf(e.id); const s = cloud.trackSize(e.id); return { id: e.id, x0: x - s / 2 - 8, x1: x + s / 2 + 8, y0: y - s / 2, y1: y + s / 2 }; };
  const trackLabels = useMemo(() => {
    if (!ready) return [];
    const placed = [];
    const items = tracked.map(tagItem).sort((a, b) => a.top - b.top);
    const boxes = tracked.map(tagBox);
    for (const it of items) { placeTag(it, placed, boxes, size.w); placed.push(it); }
    return items;
  }, [ready, tracked, plotted, model, turn]); // eslint-disable-line react-hooks/exhaustive-deps

  // A hovered entry that is not tracked shows its tracker while the mouse is on it.
  const hoverLabel = useMemo(() => {
    if (!ready || hotId == null || mode !== 'field' || tracked.some((e) => e.id === hotId)) return null;
    const e = model.entries.find((x) => x.id === hotId);
    if (!e) return null;
    const it = tagItem(e);
    placeTag(it, trackLabels, [...tracked, e].map(tagBox), size.w);
    return it;
  }, [ready, hotId, mode, tracked, trackLabels, model]); // eslint-disable-line react-hooks/exhaustive-deps
  // Kept after the mouse leaves, so the bracket's leader holds still while it fades.
  const lastHoverTag = useRef(null);
  if (hoverLabel) lastHoverTag.current = hoverLabel;
  useEffect(() => {
    if (!cloud) return;
    const all = lastHoverTag.current && !trackLabels.some((t) => t.e.id === lastHoverTag.current.e.id) ? [...trackLabels, lastHoverTag.current] : trackLabels;
    cloud.labelDy = new Map(all.map((t) => [t.e.id, t.top - t.top0]));
    cloud.labelSide = new Map(all.map((t) => [t.e.id, t.right]));
    cloud.labelDx = new Map(all.map((t) => [t.e.id, Math.abs(t.ax - t.ax0)]));
  }, [trackLabels, hoverLabel, cloud]);

  /* The board turns. Every few seconds the names are placed afresh (not while
     a hand is on the field); in between, each rides along with its node. */
  useEffect(() => {
    const t = setInterval(() => {
      const cloud = engine.current, st = S.current;
      if (cloud && !cloud.calm && st.mode === 'field' && !st.layers && !G.current && cloud.hoverId == null) setTurn((n) => n + 1);
    }, 3000);
    return () => clearInterval(t);
  }, []);
  /* Anything placed on the board (data-ride: a tracker's name, a ring's name,
     NOW, where a sentence will land) moves with it between placings: by how
     far its anchor (data-x, data-y when it was placed) has moved since. */
  const riders = useRef([]);
  useLayoutEffect(() => {
    const root = rootRef.current, cloud = engine.current;
    if (!root || !cloud) return;
    const ids = new Map(model.entries.map((e) => [String(e.id), e.id]));
    riders.current = [...root.querySelectorAll('[data-ride]')].map((el) => {
      const d = el.dataset, id = ids.get(d.id), rn = +d.rn, a = +d.a, deg = +d.deg;
      const at = { knot: () => cloud.knotOf(id), ring: () => cloud.ringPoint(rn, a), land: () => cloud.polar(deg, rn) }[d.ride] || (() => [cloud.cx, cloud.by]);
      return { el, at, x: +d.x, y: +d.y, was: '' };
    });
    const ride = () => {
      for (const r of riders.current) {
        const [x, y] = r.at();
        const t = `${(x - r.x).toFixed(1)}px ${(y - r.y).toFixed(1)}px`;
        if (t !== r.was) { r.el.style.translate = t; r.was = t; }
      }
    };
    cloud.onFrame = ride;
    ride();
  });

  // Ring names step aside for trackers' names.
  const clearOfTracks = (x, y, w) => !trackLabels.some((t) => {
    const tw = TAG_CH * Math.min(t.chars ?? 99, Math.max(t.e.title.length + 4, 22));
    const x0 = t.right ? t.ax : t.ax - tw, x1 = t.right ? t.ax + tw : t.ax;
    return x < x1 && x + w > x0 && y < t.top + 28 && y + 16 > t.top;
  });

  const R = ready ? ruler() : null;
  const dragEntry = mode === 'drag' && G.current?.knot ? G.current.knot : null;

  return (
    <div
      ref={rootRef}
      className={`cd is-${mode}${layers ? ' is-layers' : ''}${cloud?.portrait ? ' is-portrait' : ''}${arriving ? ' is-arriving' : ''}${hotId != null && mode === 'field' ? ' is-hovering' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endGesture(e)}
      onPointerCancel={(e) => endGesture(e, true)}
      onPointerLeave={() => { unhover(); flatten(false); }}
      onMouseDown={onMouseDown}
      onAuxClick={onAuxClick}
      onContextMenu={(e) => { if (!e.target.closest('input, textarea')) e.preventDefault(); }}
    >
      <canvas ref={canvasRef} className="cd-canvas" aria-hidden="true" />

      <Wordmark open={!!views?.menu} onToggle={() => setViews((v) => (v ? null : menuRuler()))} />

      {/* The ruler of screens: pulled down from empty space, or opened from the wordmark. */}
      <ScreenRuler
        ruler={views}
        list={VIEWS}
        onGo={(id) => { setViews(null); onGo?.(id); }}
        onHover={(k) => setViews((cur) => (cur ? { ...cur, pick: k } : cur))}
      />

      {/* Either side of the frame: what the field means, and what is in it. */}
      {ready && inField && !cloud.portrait ? (
        <>
          <Brief projects={projects} now={now} model={model} onPick={openEntry} style={{ left: 32, top: field.y0, width: Math.min(280, edge - 72), maxHeight: field.y1 - field.y0 - 150 }} />
          <Analytics projects={projects} now={now} model={model} style={{ right: 32, top: field.y0, width: Math.min(240, edge - 72), maxHeight: field.y1 - field.y0 - 120 }} />
        </>
      ) : null}
      {ready && cloud.portrait && inField ? (
        <div className="cd-l cd-count" role="status">
          <span className="cd-bright">{model.entries.length}</span> OPEN · <span className={model.late ? 'cd-late' : undefined}>{model.late} LATE</span> · {model.high} HIGH · {model.forToday} TODAY
        </div>
      ) : null}

      {/* The field's readouts. */}
      {ready && inField && !layers ? (
        <div className={`cd-fieldmarks${flatView ? '' : ' is-tipped'}`} aria-hidden="true">
                                        <div className="cd-l cd-bright cd-center" data-ride="now" data-x={cloud.cx} data-y={cloud.by} style={{ left: cloud.cx - 50, top: cloud.by + 9 }}>NOW</div>
          {rings ? RINGS.map((r, k) => {
            // On the ring as it lies on the board: the first of a few angles where the name does not sit on a tracker's.
            const rn = cloud.ringRn[k] || 0, at = (t) => { const [x, y] = cloud.ringPoint(rn, t); return [x + 6, y - 16]; };
            const a = [-0.98, -2.16, 0.98, 2.16].find((t) => clearOfTracks(...at(t), r.label.length * 10)) ?? -0.98;
            const [x, y] = at(a);
            return <div key={r.label} className="cd-l cd-dim cd-ring" data-ride="ring" data-rn={rn} data-a={a} data-x={x - 6} data-y={y + 16} style={{ left: x, top: y }}>{r.label}</div>;
          }) : null}
        </div>
      ) : null}

      {/* Layers: the pane under the mouse flags its nodes. */}
      {ready && inField && lay ? (
        <>
          {flags.map((f) => (
            <button
              type="button"
              key={f.e.id}
              className={`cd-ui cd-flag${f.right ? '' : ' is-left'}`}
              style={{ ...(f.right ? { left: f.at[0] } : { right: size.w - f.at[0] }), top: f.top }}
              onClick={() => openEntry(f.e)}
              onPointerEnter={(ev) => { if (ev.pointerType === 'mouse') paneOn(f.k); }}
            >
              <span className="cd-l">{short(f.e.title.toUpperCase(), 18)}</span>
              {f.late ? <span className="cd-l cd-late">LATE</span> : null}
            </button>
          ))}
        </>
      ) : null}

      {/* Trackers' names. */}
      {ready && !layers && (mode === 'field' || mode === 'look') ? (hoverLabel ? [...trackLabels, hoverLabel] : trackLabels).map((t) => (
        <button
          type="button"
          key={t.e.id}
          data-id={t.e.id}
          data-ride="knot"
          data-x={t.x}
          data-y={t.y}
          className={`cd-ui cd-tag is-track${t.right ? '' : ' is-left'}${mode === 'look' ? ' is-faded' : ''}${t.e.id === hotId ? ' is-hot' : ''}`}
          style={t.right ? { left: t.ax, top: t.top } : { right: size.w - t.ax, top: t.top }}
          onClick={() => openEntry(t.e)}
          onPointerEnter={(ev) => { if (ev.pointerType === 'mouse' && engine.current && mode === 'field') { engine.current.hoverId = t.e.id; setHotId(t.e.id); } }}
          onPointerLeave={unhover}
        >
          <div className="cd-l cd-bright">{pad2(t.num)} &nbsp;{short(t.e.title.toUpperCase(), Math.min(26, (t.chars || 30) - 4))}</div>
          <div className={`cd-l${t.e.dayDiff != null && t.e.dayDiff < 0 ? ' cd-late' : ''}`}>{offsetText(t.e, nowMs)} &nbsp;·&nbsp; {short(t.e.caseName.toUpperCase(), Math.max(4, (t.chars || 40) - offsetText(t.e, nowMs).length - 5))}</div>
        </button>
      )) : null}

      {/* The lens. */}
      {mode === 'look' ? lensItems.map((it) => (
        <div key={it.id} className="cd-tag" style={{ left: it.x + it.s / 2 + 10, top: it.top }}>
          <div className="cd-l cd-bright">{short(it.title.toUpperCase(), 34)}</div>
          <div className={`cd-l${it.late ? ' cd-late' : ''}`}>{it.when}</div>
        </div>
      )) : null}

      {/* The ruler of days, while a cloud is dragged. */}
      {mode === 'drag' && R && dragEntry ? (
        <div className="cd-ruler" style={{ left: R.x, top: 0 }}>
          <div className="cd-l cd-was" style={{ top: R.top - 40 }}>{short(dragEntry.title.toUpperCase(), 22)} · WAS {dragEntry.due == null ? 'NO DATE' : dayLabel(dragEntry.due)}</div>
          <div className="cd-ruler__line" style={{ top: R.top - 8, height: R.gap * (slots.length - 1) + 16 }} />
          {slots.map((s, k) => (
            <div key={s.label} className={`cd-l cd-slot${k === slot ? ' is-on' : ''}`} style={{ top: R.rows[k] }}>
              <span className="cd-slot__tick" />{s.label}
            </div>
          ))}
        </div>
      ) : null}

      {landed ? (
        <div className="cd-tag is-landed" style={{ left: landed.x + 28, top: landed.y - 40 }}>
          <div className="cd-l cd-bright">NEW</div>
          <div className="cd-l">{landed.text.toUpperCase()}</div>
        </div>
      ) : null}
      {preview && preview.caseId && mode === 'field' && ready ? (() => {
        const [x, y] = landingOf(preview), [deg, rn] = landingAt(preview);
        return (
          <div className="cd-tag is-ghost" data-ride="land" data-deg={deg} data-rn={rn} data-x={x} data-y={y} style={{ left: x + 28, top: y - 44 }}>
            <div className="cd-l cd-bright">WILL LAND HERE</div>
            <div className="cd-l">{preview.caseName.toUpperCase()} · {preview.due != null ? dayLabel(preview.due) : 'NO DATE'}</div>
          </div>
        );
      })() : null}

      {/* The line at the foot of the left column. */}
      {inField && ready ? (
        <form ref={writeRef} className="cd-ui cd-write" onSubmit={submit} style={cloud.portrait ? undefined : { left: 32, bottom: size.h - field.y1, width: Math.min(280, edge - 72) }}>
          <div className={`cd-write__read${preview ? ' is-on' : ''}`} aria-live="polite">
            {preview ? (
              <>
                <div className="cd-k"><span className="cd-l cd-dim">CASE</span><span className="cd-l cd-bright" title={preview.caseWhy ? `from “${preview.caseWhy}”` : 'type #name to choose'}><span className="cd-dot" style={{ background: preview.color }} />{preview.caseName.toUpperCase()}</span></div>
                <div className="cd-k"><span className="cd-l cd-dim">DUE</span><span className="cd-l cd-bright" title={preview.dueWhy ? `from “${preview.dueWhy}”` : ''}>{preview.due != null ? dueText({ due: preview.due, dayDiff: dd(preview.due, now) }, now).replace(/^DUE /, '') : 'NO DATE'}</span></div>
                <div className="cd-k"><span className="cd-l cd-dim">PRIORITY</span><span className="cd-l cd-bright">{preview.priority === 'high' ? 'HIGH' : 'NORMAL'}</span></div>
              </>
            ) : null}
          </div>
          <label className="cd-write__field">
            <span className="cd-l cd-write__tag">NEW</span>
            <input
              ref={inputRef}
              className="cd-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="write an entry"
              aria-label="New entry"
              enterKeyHint="done"
              autoComplete="off"
              spellCheck="false"
            />
            <span className={`cd-l cd-write__key${preview ? ' is-on' : ''}`} aria-hidden="true">↵</span>
          </label>
          <div className="cd-l cd-dim cd-write__hint">#CASE · A DAY · ! FOR HIGH</div>
        </form>
      ) : null}

      {inField && ready ? (
        <div className="cd-ui cd-side cd-controls" style={cloud.portrait ? undefined : { right: 32, bottom: size.h - field.y1, width: Math.min(240, edge - 72) }}>
          {toastShown && mode !== 'detail' ? (
            <div className={`cd-toast${toastShown.error ? ' is-error' : ''}${toastLeaving ? ' is-leaving' : ''}`} role="status">
              <span className="cd-l">{toastShown.text}</span>
              {toastShown.undo && !toastLeaving ? <button type="button" className="cd-l cd-link" onClick={() => { toastShown.undo(); setToast(null); }}>UNDO</button> : null}
            </div>
          ) : null}
          <div className="cd-k">
            <span className="cd-l cd-dim">VIEW</span>
            <span className="cd-toggles">
              {[[false, 'FLAT'], [true, 'LAYERS']].map(([v, label]) => (
                <button key={label} type="button" className={`cd-l cd-toggle${layers === v ? ' is-on' : ''}`} onClick={() => { setLayers(v); writeStr(VIEW_KEY, v ? 'layers' : 'flat'); }}>{label}</button>
              ))}
            </span>
          </div>
          {[['TRACK', TRACKS], ['DUE', TRACKS_DUE]].map(([name, list]) => (
            <div className="cd-k" key={name}>
              <span className="cd-l cd-dim">{name}</span>
              <span className="cd-toggles">
                {list.map(([v, label, title]) => (
                  <button key={v} type="button" title={title} className={`cd-l cd-toggle${track === v ? ' is-on' : ''}`} onClick={() => { setTrack(v); writeStr(TRACK_KEY, v); }}>{label}</button>
                ))}
              </span>
            </div>
          ))}
          <div className="cd-k">
            <span className="cd-l cd-dim">RINGS</span>
            <span className="cd-toggles">
              {[true, false].map((v) => (
                <button key={String(v)} type="button" className={`cd-l cd-toggle${rings === v ? ' is-on' : ''}`} onClick={() => { setRings(v); writeStr(RINGS_KEY, v ? 'on' : 'off'); }}>{v ? 'ON' : 'OFF'}</button>
              ))}
            </span>
          </div>
        </div>
      ) : null}

      {/* An entry, opened. */}
      {mode === 'detail' && open && layout ? (
        <>
          {layout.sats.map((s, k) => {
            const sub = open.subs.find((x) => x.id === s.id);
            if (!sub) return null;
            const right = s.right;
            return (
              <button
                type="button"
                key={s.id}
                className={`cd-ui cd-tag is-step${right ? '' : ' is-left'}`}
                style={{ ...(right ? { left: s.x + s.s / 2 + 32, top: s.y - s.s / 2 - 23 } : { right: size.w - (s.x - s.s / 2 - 32), top: s.y - s.s / 2 - 23 }), '--i': k }}
                onClick={() => toggleStep(sub)}
                aria-pressed={sub.completed}
              >
                <div className={`cd-l ${sub.completed ? 'cd-dim' : 'cd-bright'}`}>{pad2(k + 1)} &nbsp;{sub.completed ? '✓ ' : ''}{short(sub.title.toUpperCase(), 26)}</div>
                <div className="cd-l cd-dim">{sub.completed ? 'DONE · TAP TO UNDO' : 'TAP TO TICK'}</div>
              </button>
            );
          })}
          {!layout.sats.length ? <div className="cd-l cd-dim cd-nosteps" style={{ left: layout.cx - 160, top: layout.cy + layout.rd * 1.4 }}>NO STEPS YET · ADD ONE {cloud?.portrait ? 'BELOW' : 'ON THE RIGHT'}</div> : null}
          <Panel
            key={open.id}
            entry={open}
            now={now}
            index={model.entries.indexOf(open) + 1}
            total={model.entries.length}
            split={!cloud.portrait}
            leftStyle={cloud.portrait ? { left: 32, right: 32, top: field.y1 + 24, bottom: 24 } : { left: 32, width: colW, top: field.y0, height: field.side }}
            rightStyle={cloud.portrait ? undefined : { right: 32, width: colW, top: field.y0, height: field.side }}
            onToggleStep={toggleStep}
            onClose={closeEntry}
            onDone={() => complete(open)}
            onRedate={(due, label) => redate(open, due, label)}
            onPriority={(p) => setPriority(open, p)}
            onRename={(t) => rename(open, t)}
            onAddStep={(t) => addStep(open, t)}
            onOpenCase={() => onOpenCase?.(open.projectId)}
          />
        </>
      ) : null}

      {mode === 'detail' && toastShown ? (
        <div className={`cd-ui cd-toast is-detail${toastShown.error ? ' is-error' : ''}${toastLeaving ? ' is-leaving' : ''}`} role="status" style={cloud.portrait ? undefined : { right: 32, top: 24, width: Math.min(280, edge - 72) }}>
          <span className="cd-l">{toastShown.text}</span>
          {toastShown.undo && !toastLeaving ? <button type="button" className="cd-l cd-link" onClick={() => { toastShown.undo(); setToast(null); }}>UNDO</button> : null}
        </div>
      ) : null}
    </div>
  );
}

/* --------------------------------- the brief -------------------------------- */

/* The clerk's read of the archive, typed out once, under a greeting and the one
   line that is true before anything else (the worst thing first). */
function Brief({ projects, now, model, onPick, style }) {
  const [onDuty, setOnDuty] = useState(null);
  const [read, setRead] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    clerk.status().then((st) => { if (alive) setOnDuty(!!st.ready); }).catch(() => { if (alive) setOnDuty(false); });
    return () => { alive = false; };
  }, []);
  const fetchBrief = useCallback(async (force = false) => {
    setBusy(true);
    try { setRead(await clerk.brief({ force })); } catch { setRead(null); } finally { setBusy(false); }
  }, []);
  useEffect(() => { if (onDuty) fetchBrief(false); }, [onDuty, fetchBrief]);

  const stats = useMemo(() => globalStats(projects, now), [projects, now]);
  const hour = new Date(now).getHours();
  const part = hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : hour < 22 ? 'evening' : 'night';
  const n = projects.length;
  const across = `across ${n} ${n === 1 ? 'case' : 'cases'}`;
  const headline = stats.overdue
    ? `${stats.overdue} past due. ${stats.open} open ${across}.`
    : stats.open ? `Nothing is late. ${stats.open} open ${across}.` : 'Nothing open. The archive is clear.';
  const date = new Date(now).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }).toUpperCase();

  return (
    <section className="cd-ui cd-side cd-brief" style={style} aria-label="Brief">
      <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">BRIEF</span><span className="cd-l cd-dim">{date}</span></div>
      <h1 className="cd-brief__hi">Good {part}.</h1>
      <p className={`cd-brief__line${stats.overdue ? ' is-late' : ''}`}>{headline}</p>
      {onDuty && (read || busy) ? (
        <div className="cd-brief__read">
          {read ? (
            <>
              <TypedBrief work={read.work ?? read.body ?? ''} news={read.news} />
              <button type="button" className="cd-l cd-link cd-brief__again" onClick={() => fetchBrief(true)} disabled={busy}>
                {busy ? 'READING…' : 'READ AGAIN'}
              </button>
            </>
          ) : <p className="cd-brief__text is-wait">Reading the archive…</p>}
        </div>
      ) : null}
      {model.entries.length ? (
        <div className="cd-brief__next">
          <div className="cd-k"><span className="cd-l cd-dim">UP NEXT</span><span className="cd-l cd-dim">DUE</span></div>
          {model.entries.slice(0, 4).map((e) => (
            <button key={e.id} type="button" className="cd-k cd-brief__row" onClick={() => onPick?.(e)} title={`${e.title} — ${e.caseName}`}>
              <span className="cd-an__dot" style={{ background: e.due != null && e.dayDiff < 0 ? 'var(--late)' : e.color }} />
              <span className="cd-brief__what">{e.title}</span>
              <span className={`cd-l${e.due != null && e.dayDiff < 0 ? ' cd-late' : ''}`}>{e.due == null ? '—' : dueText(e, now).replace(/^DUE /, '')}</span>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function TypedBrief({ work, news }) {
  const full = news ? `${work}\n${news}` : work;
  const { n, done } = useTypewriter(full);
  const inNews = n > work.length;
  const typed = (text, count, caret) => (
    <span aria-hidden="true">
      {text.slice(0, count)}
      {caret ? <span className={`typed__caret${done ? ' is-done' : ''}`}>{'\u2060'}</span> : null}
      <span className="typed__rest">{text.slice(count)}</span>
    </span>
  );
  return (
    <>
      <p className="cd-brief__text"><span className="sr-only">{work}</span>{typed(work, Math.min(n, work.length), !inNews)}</p>
      {news ? (
        <p className="cd-brief__text">
          <span className={`cd-l cd-dim cd-brief__kicker${inNews ? '' : ' is-waiting'}`}>ON THE WIRE</span>
          <span className="sr-only">{news}</span>
          {typed(news, Math.max(0, n - work.length - 1), inNews)}
        </p>
      ) : null}
    </>
  );
}

/* ------------------------------- the analytics ------------------------------ */

const SPAN = 30;

/* The numbers, a meter, the last month as opened-over / closed-under bars, and
   what is open in each case. */
function Analytics({ projects, now, model, style }) {
  const stats = useMemo(() => globalStats(projects, now), [projects, now]);
  const series = useMemo(() => dailySeries(projects, now, SPAN), [projects, now]);
  const week = useMemo(() => {
    let k = 0;
    for (const e of flattenEntries(projects)) {
      if (!e || e.completed || e.dueDate == null) continue;
      const d = dayDiff(e.dueDate, now);
      if (d >= 0 && d <= 6) k += 1;
    }
    return k;
  }, [projects, now]);
  const byCase = useMemo(() => {
    const m = new Map(model.cases.map((c) => [c.id, { ...c, open: 0, late: 0 }]));
    for (const e of model.entries) { const c = m.get(e.caseId); if (c) { c.open += 1; if (e.due != null && e.dayDiff < 0) c.late += 1; } }
    return [...m.values()].filter((c) => c.open > 0).sort((a, b) => b.open - a.open);
  }, [model]);
  const [hover, setHover] = useState(-1);

  const pct = Math.round(stats.completion * 100);
  const max = Math.max(1, ...series.opened, ...series.closed);
  const W = 200, H = 64, mid = H / 2, bw = W / SPAN;
  const top = Math.max(1, ...byCase.map((c) => c.open));
  const dayOf = (i) => {
    const d = new Date(startOfDay(now) - (SPAN - 1 - i) * DAY);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }).toUpperCase();
  };
  const sumO = series.opened.reduce((a, b) => a + b, 0), sumC = series.closed.reduce((a, b) => a + b, 0);

  return (
    <section className="cd-ui cd-side cd-an" style={style} aria-label="Analytics">
      <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">LEDGER</span><span className="cd-l cd-dim">ALL CASES</span></div>
      <div className="cd-an__grid">
        <Stat label="OPEN" value={stats.open} />
        <Stat label="LATE" value={stats.overdue} late={stats.overdue > 0} />
        <Stat label="HIGH" value={stats.high} />
        <Stat label="TODAY" value={model.forToday} />
        <Stat label="7 DAYS" value={week} />
        <Stat label="DONE" value={`${pct}%`} />
      </div>

      <div className="cd-an__meter" role="img" aria-label={`${stats.done} of ${stats.total} done`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="cd-k"><span className="cd-l cd-dim">COMPLETE</span><span className="cd-l">{stats.done} / {stats.total}</span></div>

      <div className="cd-an__chart">
        <div className="cd-k cd-an__charthead">
          <span className="cd-l cd-dim">{hover >= 0 ? dayOf(hover) : 'LAST 30 DAYS'}</span>
          <span className="cd-l">
            <span className="cd-an__key is-open" />{hover >= 0 ? series.opened[hover] : sumO} IN
            <span className="cd-an__key is-closed" />{hover >= 0 ? series.closed[hover] : sumC} OUT
          </span>
        </div>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="cd-an__bars" onPointerLeave={() => setHover(-1)} aria-label="Entries opened (above the line) and closed (below) per day, last 30 days" role="img">
          {series.opened.map((v, i) => {
            const ho = (v / max) * (mid - 3), hc = (series.closed[i] / max) * (mid - 3);
            const on = hover === i;
            return (
              <g key={i} onPointerEnter={() => setHover(i)}>
                <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
                {v ? <rect className={`is-open${on ? ' is-on' : ''}`} x={i * bw + 1} y={mid - 1 - ho} width={bw - 2} height={ho} rx="1" /> : null}
                {series.closed[i] ? <rect className={`is-closed${on ? ' is-on' : ''}`} x={i * bw + 1} y={mid + 1} width={bw - 2} height={hc} rx="1" /> : null}
              </g>
            );
          })}
          <line x1="0" x2={W} y1={mid} y2={mid} className="cd-an__base" />
        </svg>
      </div>

      {byCase.length ? (
        <div className="cd-an__cases">
          <div className="cd-k"><span className="cd-l cd-dim">OPEN BY CASE</span><span className="cd-l cd-dim">LATE</span></div>
          {byCase.slice(0, 6).map((c) => (
            <div key={c.id} className="cd-an__case">
              <span className="cd-an__dot" style={{ background: c.color }} />
              <span className="cd-l cd-an__name">{c.name.toUpperCase()}</span>
              <span className="cd-an__track"><span style={{ width: `${(c.open / top) * 100}%` }} /></span>
              <span className="cd-l cd-an__n">{c.open}</span>
              <span className={`cd-l cd-an__n${c.late ? ' cd-late' : ' cd-dim'}`}>{c.late || '–'}</span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function Stat({ label, value, late }) {
  return (
    <div className="cd-an__stat">
      <span className={`cd-an__num${late ? ' cd-late' : ''}`}>{value}</span>
      <span className="cd-l cd-dim">{label}</span>
    </div>
  );
}

/* --------------------------------- the panel -------------------------------- */

const SLIDER_DAYS = 21;

function Panel({ entry, now, index, total, split, leftStyle, rightStyle, onToggleStep, onClose, onDone, onRedate, onPriority, onRename, onAddStep, onOpenCase }) {
  const [title, setTitle] = useState(entry.title);
  useEffect(() => setTitle(entry.title), [entry.title]);
  const [step, setStep] = useState('');
  const [drag, setDrag] = useState(null);          // day offset (0..SLIDER_DAYS) or 'none' while dragging
  const trackRef = useRef(null);
  const today = startOfDay(now);
  const cur = entry.due == null ? 'none' : Math.max(0, Math.min(SLIDER_DAYS, Math.round((startOfDay(entry.due) - today) / DAY)));
  const shown = drag ?? cur;
  const late = entry.dayDiff != null && entry.dayDiff < 0;

  const dayAt = (clientX) => {
    const r = trackRef.current.getBoundingClientRect();
    const t = (clientX - r.left) / r.width;
    if (t > 1.04) return 'none';
    return Math.max(0, Math.min(SLIDER_DAYS, Math.round(t * SLIDER_DAYS)));
  };
  const labelFor = (v) => (v === 'none' ? 'NO DATE' : v === 0 ? 'TODAY' : v === 1 ? 'TOMORROW' : dayLabel(today + v * DAY + DAY / 2));
  const commit = (v) => onRedate(v === 'none' ? null : noonOf(today + v * DAY + DAY / 2), labelFor(v));

  const info = (
    <>
      <div className="cd-panel__top">
        <button type="button" className="cd-l cd-bright cd-link" onClick={onClose}>← CLOUD</button>
        <span className="cd-l cd-dim">{pad2(index)} / {pad2(total)}</span>
      </div>
      <div className="cd-l"><span className="cd-dot" style={{ background: entry.color }} />{entry.caseName.toUpperCase()}{entry.projectName !== entry.caseName ? <span className="cd-dim"> / {entry.projectName.toUpperCase()}</span> : null}</div>
      <textarea
        className="cd-title"
        value={title}
        rows={2}
        onChange={(e) => setTitle(e.target.value.replace(/\n/g, ' '))}
        onBlur={() => onRename(title)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
        aria-label="Title"
        spellCheck="false"
      />
      <div className="cd-l cd-dim">{agoText(entry.createdAt, now)}{entry.steps ? ` · ${entry.stepsDone} / ${entry.steps} STEPS` : ''}</div>

      <div className="cd-panel__block">
        <div className="cd-l cd-dim">DUE</div>
        <div className="cd-due">
          <span className="cd-due__big">{shown === 'none' ? 'No date' : new Date(today + shown * DAY + DAY / 2).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}</span>
          <span className={`cd-l${late && drag == null ? ' cd-late' : ''}`}>{drag != null ? labelFor(drag) : offsetText(entry, Date.now())}</span>
        </div>
        <div
          ref={trackRef}
          className="cd-slider"
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); setDrag(dayAt(e.clientX)); }}
          onPointerMove={(e) => { if (drag != null) { const v = dayAt(e.clientX); if (v !== drag) { setDrag(v); buzz(3); } } }}
          onPointerUp={() => { if (drag != null) { const v = drag; setDrag(null); if (v !== cur) commit(v); } }}
          onPointerCancel={() => setDrag(null)}
          role="slider"
          aria-label="Due date"
          aria-valuemin={0}
          aria-valuemax={SLIDER_DAYS}
          aria-valuenow={shown === 'none' ? SLIDER_DAYS : shown}
          aria-valuetext={labelFor(shown)}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const base = cur === 'none' ? SLIDER_DAYS : cur;
            commit(Math.max(0, Math.min(SLIDER_DAYS, base + (e.key === 'ArrowRight' ? 1 : -1))));
          }}
        >
          <div className="cd-slider__line" />
          {Array.from({ length: SLIDER_DAYS + 1 }, (_, k) => <span key={k} className={`cd-slider__tick${k % 7 === 0 ? ' is-major' : ''}`} style={{ left: `${(k / SLIDER_DAYS) * 100}%` }} />)}
          <span className="cd-slider__none" />
          <span className="cd-slider__dot" style={{ left: shown === 'none' ? 'calc(100% + 18px)' : `${(shown / SLIDER_DAYS) * 100}%` }} />
        </div>
        <div className="cd-slider__ends"><span className="cd-l cd-dim">TODAY</span><span className="cd-l cd-dim">+3 WEEKS</span><span className="cd-l cd-dim">NONE</span></div>
      </div>

      <div className="cd-panel__block">
        <div className="cd-l cd-dim">PRIORITY</div>
        <div className="cd-toggles">
          {['low', 'normal', 'high'].map((p) => (
            <button key={p} type="button" className={`cd-l cd-toggle${entry.priority === p ? ' is-on' : ''}`} onClick={() => onPriority(p)}>{p.toUpperCase()}</button>
          ))}
        </div>
      </div>

    </>
  );
  const work = (
    <>
      <div className={split ? 'cd-panel__top' : 'cd-panel__block'}>
        <span className={`cd-l ${split ? 'cd-bright' : 'cd-dim'}`}>STEPS</span>
        <span className="cd-l cd-dim">{entry.steps ? `${entry.stepsDone} / ${entry.steps} DONE` : 'NONE YET'}</span>
      </div>
      <div className="cd-steps">
        {entry.subs.map((sub, k) => (
          <button key={sub.id} type="button" className={`cd-k cd-step${sub.completed ? ' is-done' : ''}`} onClick={() => onToggleStep(sub)} aria-pressed={sub.completed}>
            <span className="cd-l cd-dim">{pad2(k + 1)}</span>
            <span className="cd-step__title">{sub.title}</span>
            <span className="cd-step__box" aria-hidden="true" />
          </button>
        ))}
        <form
          className="cd-write__field is-small"
          onSubmit={async (e) => { e.preventDefault(); const t = step; if (!t.trim()) return; setStep(''); if (!(await onAddStep(t))) setStep((cur) => cur || t); }}
        >
          <span className="cd-l cd-write__tag">+</span>
          <input className="cd-input" value={step} onChange={(e) => setStep(e.target.value)} placeholder="add a step" aria-label="Add a step" enterKeyHint="done" autoComplete="off" />
        </form>
      </div>

      <div className="cd-panel__actions">
        <button type="button" className="cd-l cd-bright cd-link" onClick={onDone}>MARK DONE</button>
        <button type="button" className="cd-l cd-link" onClick={onOpenCase}>OPEN CASE ↗</button>
      </div>
    </>
  );
  if (split) {
    return (
      <>
        <aside className="cd-ui cd-panel is-left" style={leftStyle} aria-label="Entry">{info}</aside>
        <aside className="cd-ui cd-panel is-right" style={rightStyle} aria-label="Steps">{work}</aside>
      </>
    );
  }
  return <aside className="cd-ui cd-panel" style={leftStyle} aria-label="Entry">{info}{work}</aside>;
}
