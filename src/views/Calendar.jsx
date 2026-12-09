/**
 * Calendar.jsx — the days, in the cloud's language.
 *
 * Full screen, like the dashboard: the month (or the class week) in a ruled
 * frame in the middle, the chosen day on the left, the month's numbers on the
 * right. Nothing is a card. The lines of the grid are points, the same stuff
 * as the cloud (lib/condense/lattice.js): arriving from the dashboard, the
 * cloud's points spring into them; another month moves them to its lines.
 *
 *   tap a day          it opens on the left: what is due, the classes
 *   drag an entry      onto another day; it keeps its time, and can be undone
 *   swipe / scroll     the next or previous month (or week)
 *   pull down          on empty space: the other screens
 *   ← → T M W          month back and on, today, month, classes
 *
 * The class week is the registrar's .ics (uploaded in Settings, or the bundled
 * one), with a course's quizzes, exams and readings hung on its blocks.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import '@fontsource-variable/manrope';
import '../condense.css';
import '../calendar.css';
import { TIMETABLE_CHANGED, getTimetable, updateTask } from '../lib/api.js';
import { addDays, fmtTime, minutesOf, parseCalendar, sameDay, startOfDay, weekStartOf } from '../lib/ics.js';
import { caseColor } from '../ui/nav.js';
import { Lattice } from '../lib/condense/lattice.js';
import { give } from '../lib/condense/handoff.js';
import ScreenRuler, { Wordmark, buzz, menuRuler, screenAt, screenRuler, screensFor, useAltViews } from '../ui/ScreenRuler.jsx';
import sampleIcs from '../data/class-calendar.ics?raw';
import { usePresence } from '../ui/Points.jsx';

const MODE_KEY = 'casefile:calendar:mode';
const readStr = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const writeStr = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } };


/* The repo ships a fictional sample so a fresh clone builds and this screen has
   something to draw. A real schedule is personal — course names, buildings, room
   numbers — so it goes in `class-calendar.local.ics`, which is gitignored and
   wins whenever it is present. A glob rather than a plain import because the
   local file legitimately does not exist most of the time, and a static import
   of a missing file is a build error. */
const localIcs = import.meta.glob('../data/*.local.ics', {
  query: '?raw',
  import: 'default',
  eager: true,
})
const bundledIcs = Object.values(localIcs)[0] ?? sampleIcs

/* The timetable uploaded in Settings lives in the database, so the hosted app
   has it too, and it wins over anything bundled. Fetched once per session and
   kept here; Settings announces an upload with TIMETABLE_CHANGED.
   undefined = not asked yet, null = none stored, string = the stored .ics. */
let storedIcs

function useStoredTimetable() {
  const [ics, setIcs] = useState(storedIcs)
  useEffect(() => {
    let alive = true
    const load = () => getTimetable()
      .then((t) => { storedIcs = t && t.ics ? t.ics : null })
      .catch(() => { if (storedIcs === undefined) storedIcs = null })
      .finally(() => { if (alive) setIcs(storedIcs) })
    if (storedIcs === undefined) load()
    window.addEventListener(TIMETABLE_CHANGED, load)
    return () => { alive = false; window.removeEventListener(TIMETABLE_CHANGED, load) }
  }, [])
  return ics
}

const DAY_LABEL = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/* Monday first, and Sunday last rather than first — a class week reads Mon→Sun. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]

/* ---- course work, hung off the timetable ---------------------------------
   The entries on a case are a title and a date and nothing else, so which
   column of the course schedule an entry came from has to be read back off its
   title. A field would mean a migration for a distinction only this screen
   cares about, and the titles are the user's own words either way.

   Unrecognised falls through to 'due', which is the safe default: an entry
   nobody classified lands under the day header rather than vanishing. */
const KINDS = [
  /* Before the exam rule, and deliberately narrow: it wants "Midterm review"
     and "Final exam review", not a bare "Review" on some other course, which
     has no reason to be treated as sitting an exam. */
  [/\b(midterm|final)\b.*\breview\b|\breview\b.*\b(midterm|final)\b/i, 'review'],
  [/\b(exam|midterm|final)\b/i, 'exam'],
  [/^\s*quiz\b/i, 'quiz'],
  [/^\s*readings?\b|^\s*pre[-\s]?class\b/i, 'reading'],
  [/^\s*lab\b/i, 'lab'],
  [/^\s*(hw|homework)\b/i, 'hw'],
]

function kindOf(title) {
  for (const [re, kind] of KINDS) if (re.test(title)) return kind
  return 'due'
}

/* Exams, quizzes and the reading happen AT a class, so they ride its block.
   Labs and homework are 11:59 PM deadlines with no class attached, so they go
   under the day header where they read as "today, whenever". */
const ON_CLASS = new Set(['exam', 'review', 'quiz', 'reading'])

const KIND_LABEL = {
  exam: 'Exam',
  review: 'Review session',
  quiz: 'Quiz',
  reading: 'Reading, before class',
  lab: 'Lab',
  hw: 'Homework',
  due: 'Entry',
}

function norm(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/* Chips are narrow. The parenthetical is the first thing that can go — it is
   always the qualifier, never the name — and the full title stays in the
   tooltip and the aria-label. */
function chipLabel(title) {
  return String(title).replace(/\s*\([^)]*\)\s*$/, '').trim() || String(title)
}

function fmtDay(date) {
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

function blockLabel(meeting, series, nowTs) {
  const bits = [
    meeting.summary,
    meeting.start.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }),
    `${fmtTime(meeting.start)} to ${fmtTime(meeting.end)}`,
    fmtDuration(Math.round((meeting.end - meeting.start) / 60000)),
    meeting.location || 'no room listed',
    /* The chips on the block are decoration to a screen reader unless they are
       said here — this label is what actually reaches assistive tech. */
    ...(meeting.marks || []).map((k) => (k.done ? `${k.title} (done)` : k.title)),
    `session ${meeting.seriesIndex} of ${meeting.seriesCount}`,
    standing(meeting, nowTs).text.replace(' · ', ', '),
  ]
  if (series) bits.splice(5, 0, `meets ${series.days.map((d) => DAY_LABEL[d]).join(' and ')}`)
  return bits.join('. ')
}

/** `9:30am–10:45am`, the en dash tightened up so it fits a narrow block. */
function fmtRange(a, b) {
  return `${fmtTime(a)}–${fmtTime(b)}`
}

/**
 * `40 W 4th St (Tisch Hall) Room LC25` → `Tisch Hall · LC25`.
 *
 * The registrar leads with a postal address, which is the one part of that
 * string nobody standing on campus needs. In a column this narrow it pushed the
 * building and the room number — the only two things you actually walk toward —
 * out past the ellipsis. Falls back to the original whenever the shape does not
 * match, so an unfamiliar format loses nothing.
 */
function shortRoom(location) {
  if (!location) return ''
  const building = /\(([^)]+)\)/.exec(location)
  const room = /\broom\s+(\S+)/i.exec(location)
  if (!building && !room) return location
  return [building && building[1], room && room[1]].filter(Boolean).join(' · ')
}

/** The axis reads 9…12…8 to match the am/pm the blocks print, not 09…20. */
function hourLabel(min) {
  const h = Math.floor(min / 60) % 24
  return String(h % 12 === 0 ? 12 : h % 12)
}

/** `75` → `1h 15m`, `180` → `3h`, `45` → `45m`. */
function fmtDuration(min) {
  const h = Math.floor(min / 60)
  const m = min % 60
  if (!h) return `${m}m`
  return m ? `${h}h ${m}m` : `${h}h`
}

/**
 * Where this meeting sits relative to now, in words.
 *
 * Returned as a tone plus a phrase so the readout can colour the live case
 * without the caller re-deriving which case it is.
 */
function standing(meeting, nowTs) {
  const start = meeting.start.getTime()
  const end = meeting.end.getTime()
  if (nowTs >= end) return { tone: 'past', text: 'ended' }
  if (nowTs >= start) return { tone: 'live', text: `in progress · ${fmtDuration(Math.max(1, Math.round((end - nowTs) / 60000)))} left` }

  const mins = Math.round((start - nowTs) / 60000)
  if (mins < 60) return { tone: 'soon', text: `starts in ${mins}m` }
  if (mins < 24 * 60) return { tone: 'soon', text: `starts in ${fmtDuration(mins)}` }
  const days = Math.round(mins / (24 * 60))
  return { tone: 'later', text: `in ${days} ${days === 1 ? 'day' : 'days'}` }
}

/**
 * Lay overlapping meetings side by side.
 *
 * This schedule has no clashes, but a timetable that silently stacks two classes
 * on top of each other is worse than useless, so the grid is built to survive one
 * the day it appears. Meetings are grouped into clusters of mutual overlap and
 * each cluster is split into lanes; a lone meeting is a cluster of one and keeps
 * the full column width.
 */
function packDay(list) {
  const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end)
  const out = []
  let cluster = []
  let clusterEnd = -Infinity

  const flush = () => {
    if (!cluster.length) return
    const lanes = []
    for (const m of cluster) {
      let lane = lanes.findIndex((endsAt) => endsAt <= m.start)
      if (lane === -1) { lane = lanes.length; lanes.push(0) }
      lanes[lane] = m.end
      m.lane = lane
    }
    for (const m of cluster) m.lanes = lanes.length
    out.push(...cluster)
    cluster = []
    clusterEnd = -Infinity
  }

  for (const m of sorted) {
    if (m.start >= clusterEnd) flush()
    cluster.push({ ...m })
    clusterEnd = Math.max(clusterEnd, m.end)
  }
  flush()
  return out
}

/* --------------------------------- layout --------------------------------- */

const MOVE_PX = 10;
const SWIPE_PX = 60;
const MONTH_HEAD = 30;
const WEEK_HEAD = 46;
const WEEK_AXIS = 34;
const SCREENS = screensFor('calendar');

/* The frame sits where the cloud's does, with the same columns either side; a
   portrait screen puts the day under it. */
function layoutFor(w, h) {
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
    right: { right: 32, top: frame.y0, width: side, maxHeight: frame.y1 - frame.y0 - 60 },
  };
}

const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const DOW3 = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const DAY_LONG = (d) => d.toLocaleDateString(undefined, { weekday: 'long' });
const MONTH_UP = (d) => d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }).toUpperCase();
const SHORT = (d) => `${DOW3[d.getDay()]} ${d.getDate()}`;
const short = (s, n = 30) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const lateBy = (item, today) => Math.round((today - startOfDay(item.due)) / 86400000);

/* ---------------------------------- view ---------------------------------- */

export default function Calendar({ now, projects, onMutate, onGo, onOpenCase }) {
  const nowTs = Number.isFinite(now) ? now : Date.now();
  const today = startOfDay(nowTs);
  const rootRef = useRef(null);
  const canvasRef = useRef(null);
  const lat = useRef(null);
  const [arriving, setArriving] = useState(false);

  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useLayoutEffect(() => {
    const on = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  const L = layoutFor(size.w, size.h);
  const F = L.frame, FW = F.x1 - F.x0, FH = F.y1 - F.y0;

  /* ---- the timetable ---- */
  const stored = useStoredTimetable();
  const loadingTimetable = stored === undefined;
  const icsText = stored || (loadingTimetable ? '' : bundledIcs);
  const { series, meetings } = useMemo(() => parseCalendar(icsText), [icsText]);
  const seriesById = useMemo(() => new Map(series.map((x) => [x.id, x])), [series]);

  /* ---- the entries, with what this screen has changed laid over them ---- */
  const [overrides, setOverrides] = useState({});
  useEffect(() => {
    setOverrides((o) => {
      const ids = Object.keys(o);
      if (!ids.length) return o;
      const live = new Map();
      for (const p of projects || []) for (const t of p.tasks || []) { live.set(String(t.id), t); for (const s of t.subtasks || []) live.set(String(s.id), s); }
      let changed = false; const next = { ...o };
      for (const id of ids) {
        const t = live.get(id); const v = o[id];
        const agrees = !t || Object.entries(v).every(([k, val]) => (k === 'completed' ? !!t.completed === val : new Date(t[k] ?? 0).getTime() === new Date(val ?? 0).getTime()));
        if (agrees) { delete next[id]; changed = true; }
      }
      return changed ? next : o;
    });
  }, [projects]);

  const items = useMemo(() => {
    const list = projects || [];
    const byId = new Map(list.map((p) => [p.id, p]));
    const rootOf = (p) => { let at = p; for (let i = 0; i < 8 && at && at.parentId && byId.has(at.parentId); i += 1) at = byId.get(at.parentId); return at || p; };
    const out = [];
    const put = (task, project, parent) => {
      const o = overrides[String(task.id)] || {};
      const raw = o.dueDate !== undefined ? o.dueDate : task.dueDate;
      if (!raw) return;
      const due = new Date(raw);
      if (Number.isNaN(due.getTime())) return;
      const root = rootOf(project);
      out.push({
        id: task.id,
        title: String(task.title || '').trim() || 'Untitled',
        done: o.completed !== undefined ? o.completed : !!task.completed,
        priority: task.priority || 'normal',
        due,
        projectId: project.id,
        rootId: root.id,
        course: project.name,
        caseName: root.name,
        color: caseColor(root.id),
        kind: kindOf(task.title || ''),
        parent: parent ? parent.title : null,
      });
    };
    for (const p of list) for (const t of p.tasks || []) { put(t, p, null); for (const s of t.subtasks || []) put(s, p, t); }
    const rank = (x) => (x.done ? 2 : x.priority === 'high' ? 0 : 1);
    out.sort((a, b) => rank(a) - rank(b) || a.due - b.due || a.title.localeCompare(b.title));
    return out;
  }, [projects, overrides]);

  const byDay = useMemo(() => {
    const m = new Map();
    for (const it of items) { const k = dayKey(it.due); const l = m.get(k); if (l) l.push(it); else m.set(k, [it]); }
    return m;
  }, [items]);

  /* ---- saving ---- */
  const [toast, setToast] = useState(null);
  const [toastShown, toastLeaving] = usePresence(toast);
  const say = useCallback((t) => { setToast(t); clearTimeout(say.t); say.t = setTimeout(() => setToast(null), t.error ? 7000 : 6000); }, []);
  const failed = useCallback((err) => say({ text: `COULD NOT SAVE · ${String(err?.message || err).slice(0, 80)}`, error: true }), [say]);
  const saved = useCallback(() => onMutate?.({ quiet: true }), [onMutate]);
  const patch = useCallback((id, p) => setOverrides((o) => ({ ...o, [String(id)]: { ...o[String(id)], ...p } })), []);

  const moveTo = useCallback((it, day) => {
    const was = it.due.getTime();
    const next = startOfDay(day).getTime() + (was - startOfDay(was).getTime());
    if (next === was) return;
    const iso = new Date(next).toISOString();
    const back = new Date(was).toISOString();
    patch(it.id, { dueDate: iso });
    buzz(10);
    updateTask(it.id, { dueDate: iso }).then(saved).catch((err) => { patch(it.id, { dueDate: back }); failed(err); });
    say({ text: `${short(it.title, 28)} → ${SHORT(day)}`, undo: () => { patch(it.id, { dueDate: back }); updateTask(it.id, { dueDate: back }).then(saved).catch(failed); } });
  }, [failed, patch, saved, say]);

  const toggleDone = useCallback((it) => {
    const done = !it.done;
    patch(it.id, { completed: done });
    buzz(done ? 10 : 6);
    updateTask(it.id, { completed: done }).then(saved).catch((err) => { patch(it.id, { completed: !done }); failed(err); });
  }, [failed, patch, saved]);

  /* ---- what is showing ---- */
  const [mode, setMode] = useState(() => (readStr(MODE_KEY, 'month') === 'week' ? 'week' : 'month'));
  useEffect(() => { writeStr(MODE_KEY, mode); }, [mode]);
  const [monthTs, setMonthTs] = useState(() => new Date(new Date(nowTs).getFullYear(), new Date(nowTs).getMonth(), 1).getTime());
  const [weekTs, setWeekTs] = useState(() => weekStartOf(nowTs).getTime());
  const [sel, setSel] = useState(() => today.getTime());
  const [slide, setSlide] = useState({ dir: 0, n: 0 });
  const [hot, setHot] = useState(null);     // week: the class picked
  const [focusId, setFocusId] = useState(null);

  const shift = useCallback((n) => {
    buzz(6);
    lat.current?.kick(n);
    setSlide((s) => ({ dir: n, n: s.n + 1 }));
    setHot(null);
    if (mode === 'month') {
      setMonthTs((ts) => {
        const d = new Date(ts); const next = new Date(d.getFullYear(), d.getMonth() + n, 1);
        setSel(next.getFullYear() === today.getFullYear() && next.getMonth() === today.getMonth() ? today.getTime() : next.getTime());
        return next.getTime();
      });
    } else {
      setWeekTs((ts) => addDays(ts, n * 7).getTime());
      setSel((s) => addDays(s, n * 7).getTime());
    }
  }, [mode, today]);

  const toToday = useCallback(() => {
    setSlide((s) => ({ dir: 0, n: s.n + 1 }));
    setMonthTs(new Date(today.getFullYear(), today.getMonth(), 1).getTime());
    setWeekTs(weekStartOf(nowTs).getTime());
    setSel(today.getTime());
  }, [nowTs, today]);

  const pickMode = useCallback((m) => {
    setMode(m); setHot(null);
    const s = new Date(sel);
    if (m === 'week') setWeekTs(weekStartOf(s).getTime());
    else setMonthTs(new Date(s.getFullYear(), s.getMonth(), 1).getTime());
  }, [sel]);

  /* ---- the month ---- */
  const month = useMemo(() => {
    const first = new Date(monthTs);
    const y = first.getFullYear(), m = first.getMonth();
    const lead = (first.getDay() + 6) % 7;
    const start = addDays(first, -lead);
    const length = new Date(y, m + 1, 0).getDate();
    const weeks = Math.ceil((lead + length) / 7);
    const cells = [];
    for (let i = 0; i < weeks * 7; i += 1) {
      const date = addDays(start, i);
      cells.push({ date, i, out: date.getMonth() !== m, items: byDay.get(dayKey(date)) || [], today: sameDay(date, today) });
    }
    return { first, start, weeks, length, cells };
  }, [monthTs, byDay, today]);

  /* ---- the class week ---- */
  const term = useMemo(() => {
    if (!meetings.length) return null;
    let lo = Infinity, hi = -Infinity; const days = new Set();
    for (const m of meetings) { lo = Math.min(lo, minutesOf(m.start)); hi = Math.max(hi, minutesOf(m.end)); days.add(m.start.getDay()); }
    const fromMin = Math.floor(lo / 60) * 60, toMin = Math.ceil(hi / 60) * 60;
    const first = meetings[0].start, last = meetings[meetings.length - 1].end;
    return {
      first, last, fromMin, toMin, span: Math.max(60, toMin - fromMin),
      hours: Array.from({ length: Math.round((toMin - fromMin) / 60) + 1 }, (_, i) => fromMin + i * 60),
      cols: WEEK_ORDER.filter((d) => days.has(d)),
      weeks: Math.max(1, Math.round((weekStartOf(last) - weekStartOf(first)) / 604800000) + 1),
    };
  }, [meetings]);

  const courses = useMemo(() => new Set(series.map((x) => norm(x.summary))), [series]);

  const week = useMemo(() => {
    const start = startOfDay(weekTs);
    const end = addDays(start, 7);
    const inWeek = meetings.filter((m) => m.start >= start && m.start < end);
    const dows = term ? term.cols : WEEK_ORDER.slice(0, 5);
    const cols = dows.map((dow) => {
      const date = addDays(start, (dow + 6) % 7);
      const packed = packDay(inWeek.filter((m) => sameDay(m.start, date)));
      const due = byDay.get(dayKey(date)) || [];
      const claimed = new Set();
      for (const m of packed) {
        const c = norm(m.summary);
        if (claimed.has(c)) continue;
        const marks = due.filter((it) => ON_CLASS.has(it.kind) && norm(it.course) === c);
        if (marks.length) { m.marks = marks; claimed.add(c); }
      }
      return { dow, date, today: sameDay(date, today), meetings: packed, due };
    });
    return { start, end, cols, count: inWeek.length, minutes: inWeek.reduce((a, m) => a + (m.end - m.start) / 60000, 0) };
  }, [weekTs, meetings, term, byDay, today]);

  const live = useMemo(() => meetings.find((m) => m.start.getTime() <= nowTs && m.end.getTime() > nowTs) || null, [meetings, nowTs]);
  const next = useMemo(() => meetings.find((m) => m.start.getTime() > nowTs) || null, [meetings, nowTs]);
  const doneMeetings = useMemo(() => meetings.filter((m) => m.end.getTime() <= nowTs).length, [meetings, nowTs]);

  /* ---- geometry ---- */
  const cw = FW / 7;
  const rh = (FH - MONTH_HEAD) / month.weeks;
  const wcols = week.cols.length || 1;
  const wcw = (FW - WEEK_AXIS) / wcols;
  const laneH = FH - WEEK_HEAD - 10;
  const yOfMin = (min) => WEEK_HEAD + ((min - (term?.fromMin ?? 0)) / (term?.span || 60)) * laneH;

  /* The lines, in screen coordinates, for the points to settle on. */
  const latLayout = useMemo(() => {
    const X = (x) => F.x0 + x, Y = (y) => F.y0 + y;
    const lines = [], nodes = [], patches = [];
    let glow = null;
    if (mode === 'month') {
      const ys = [MONTH_HEAD, ...Array.from({ length: month.weeks - 1 }, (_, i) => MONTH_HEAD + (i + 1) * rh)];
      ys.forEach((y, j) => lines.push({ x0: F.x0, y0: Y(y), x1: F.x1, y1: Y(y), a: j === 0 ? 0.62 : 0.46 }));
      for (let i = 1; i < 7; i++) {
        const x = X(i * cw);
        lines.push({ x0: x, y0: Y(MONTH_HEAD), x1: x, y1: F.y1, a: 0.46 });
        for (const y of ys) nodes.push([x, Y(y)]);
      }
      const t = month.cells.find((c) => c.today);
      if (t) { const col = t.i % 7, row = Math.floor(t.i / 7); glow = { x0: X(col * cw), y0: Y(MONTH_HEAD + row * rh), x1: X((col + 1) * cw), y1: Y(MONTH_HEAD + (row + 1) * rh) }; }
    } else {
      lines.push({ x0: F.x0, y0: Y(WEEK_HEAD), x1: F.x1, y1: Y(WEEK_HEAD), a: 0.62 });
      for (let i = 0; i < wcols; i++) {
        const x = X(WEEK_AXIS + i * wcw);
        lines.push({ x0: x, y0: F.y0, x1: x, y1: F.y1, a: i === 0 ? 0.52 : 0.4 });
        nodes.push([x, Y(WEEK_HEAD)]);
      }
      if (term) {
        for (const h of term.hours) lines.push({ x0: X(WEEK_AXIS), y0: Y(yOfMin(h)), x1: F.x1, y1: Y(yOfMin(h)), a: 0.22, gap: 3.4 });
        week.cols.forEach((col, ci) => {
          for (const m of col.meetings) {
            const top = yOfMin(minutesOf(m.start)), bottom = yOfMin(minutesOf(m.end));
            const lw = (wcw - 12) / (m.lanes || 1), x0 = WEEK_AXIS + ci * wcw + 6 + (m.lane || 0) * lw;
            patches.push({ x0: X(x0), y0: Y(top + 2), x1: X(x0 + lw - 4), y1: Y(top + 2 + Math.max(20, bottom - top - 4)), a: m.end.getTime() <= nowTs ? 0.14 : 0.34 });
          }
        });
        const ci = week.cols.findIndex((c) => c.today);
        if (ci >= 0) glow = { x0: X(WEEK_AXIS + ci * wcw), y0: Y(WEEK_HEAD), x1: X(WEEK_AXIS + (ci + 1) * wcw), y1: F.y1 };
      }
    }
    const round = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));
    return round({ frame: { x0: F.x0, y0: F.y0, x1: F.x1, y1: F.y1 }, lines, nodes, patches, glow });
  }, [mode, F.x0, F.y0, F.x1, F.y1, month, week, term, cw, rh, wcols, wcw]); // eslint-disable-line react-hooks/exhaustive-deps
  const latSig = JSON.stringify(latLayout);

  /* The points: made once, sized with the window, moved to new lines when the
     grid changes. Leaving, they stay behind for the next screen. */
  useLayoutEffect(() => {
    const l = new Lattice(canvasRef.current);
    lat.current = l;
    l.resize(window.innerWidth, window.innerHeight);
    l.start();
    if (l.snap) { setArriving(true); setTimeout(() => setArriving(false), 1200); }
    return () => { give(l.snapshot()); l.stop(); };
  }, []);
  useLayoutEffect(() => { lat.current?.resize(size.w, size.h); }, [size.w, size.h]);
  useLayoutEffect(() => { lat.current?.setLayout(latLayout); }, [latSig]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Which day a point on the screen is over, in either mode. */
  const dayAt = useCallback((x, y) => {
    const fx = x - F.x0, fy = y - F.y0;
    if (fx < 0 || fx > FW || fy < 0 || fy > FH) return null;
    if (mode === 'month') {
      if (fy < MONTH_HEAD) return null;
      const c = Math.min(6, Math.floor(fx / cw)), r = Math.min(month.weeks - 1, Math.floor((fy - MONTH_HEAD) / rh));
      return month.cells[r * 7 + c]?.date ?? null;
    }
    if (fx < WEEK_AXIS) return null;
    return week.cols[Math.min(wcols - 1, Math.floor((fx - WEEK_AXIS) / wcw))]?.date ?? null;
  }, [F.x0, F.y0, FW, FH, mode, cw, rh, month, week, wcols, wcw]);

  /* ---- gestures ---- */
  const G = useRef(null);
  const S = useRef({});
  S.current = { dayAt, items, size, mode };
  const [drag, setDrag] = useState(null);   // { it, x, y, over }
  const [swipe, setSwipe] = useState(0);
  const [views, setViews] = useState(null);
  useAltViews({ views, setViews, list: SCREENS, onGo });
  const justDragged = useRef(0);

  const onPointerDown = (ev) => {
    if (views?.menu) { if (!ev.target.closest('.cd-views')) setViews(null); return; }
    if (G.current || ev.button > 0) return;
    if (ev.target.closest('input, textarea, a, .cd-ui')) return;
    const chip = ev.target.closest('[data-chip]');
    G.current = { id: ev.pointerId, x0: ev.clientX, y0: ev.clientY, x: ev.clientX, y: ev.clientY, chip: chip ? chip.dataset.chip : null, axis: null, el: ev.currentTarget };
  };
  const onPointerMove = (ev) => {
    const g = G.current;
    if (!g || g.id !== ev.pointerId) return;
    g.x = ev.clientX; g.y = ev.clientY;
    const dx = g.x - g.x0, dy = g.y - g.y0;
    if (!g.axis) {
      if (Math.hypot(dx, dy) < MOVE_PX) return;
      const inFrame = g.x0 > F.x0 && g.x0 < F.x1 && g.y0 > F.y0 && g.y0 < F.y1;
      if (g.chip) {
        const it = S.current.items.find((x) => String(x.id) === g.chip);
        if (!it) { g.axis = 'none'; return; }
        g.axis = 'drag'; g.it = it;
      } else if (dy > 0 && dy > Math.abs(dx) * 1.2) {
        g.axis = 'views';
        g.vr = screenRuler(g.x0, g.y0, size.w, size.h, SCREENS.length);
        setViews(g.vr);
        buzz(4);
      } else if (inFrame && Math.abs(dx) > Math.abs(dy)) {
        g.axis = 'swipe';
      } else { g.axis = 'none'; return; }
      try { g.el.setPointerCapture(ev.pointerId); } catch { /* gone */ }
    }
    if (g.axis === 'drag') {
      const over = S.current.dayAt(g.x, g.y);
      setDrag((d) => {
        if (d && d.over && over && sameDay(d.over, over)) return { ...d, x: g.x, y: g.y };
        if (over) buzz(3);
        return { it: g.it, x: g.x, y: g.y, over };
      });
    } else if (g.axis === 'views') {
      const pick = screenAt(g.vr, g.y, SCREENS.length);
      setViews((v) => { if (v && v.pick !== pick && pick >= 0) buzz(4); return v ? { ...v, pick } : v; });
    } else if (g.axis === 'swipe') {
      setSwipe(dx);
      if (lat.current) lat.current.shiftX = dx * 0.35;
    }
  };
  const endGesture = (ev, cancelled = false) => {
    const g = G.current;
    if (!g || g.id !== ev.pointerId) return;
    G.current = null;
    const dx = g.x - g.x0;
    if (g.axis === 'drag') {
      justDragged.current = Date.now();
      const over = cancelled ? null : S.current.dayAt(g.x, g.y);
      setDrag(null);
      if (over && !sameDay(over, g.it.due)) { moveTo(g.it, over); setSel(startOfDay(over).getTime()); }
      return;
    }
    if (g.axis === 'views') {
      const pick = cancelled ? -1 : screenAt(g.vr, g.y, SCREENS.length);
      setViews(null);
      if (pick >= 0) onGo?.(SCREENS[pick].id);
      return;
    }
    if (g.axis === 'swipe') {
      setSwipe(0);
      if (lat.current) lat.current.shiftX = 0;
      if (!cancelled && Math.abs(dx) > SWIPE_PX) shift(dx < 0 ? 1 : -1);
      return;
    }
    if (cancelled || g.axis || g.chip) return;
    // A tap on the grid: that day.
    if (ev.target.closest('[data-meeting]')) return;
    const day = S.current.dayAt(g.x, g.y);
    if (day) { setSel(startOfDay(day).getTime()); setFocusId(null); buzz(4); }
  };

  /* A wheel or a trackpad turns the page: one month (or week) per notch. */
  const wheel = useRef({ acc: 0, lock: 0 });
  const onWheel = (ev) => {
    if (views || drag) return;
    if (ev.target.closest('.cal-scroll')) return;
    const w = wheel.current, t = Date.now();
    if (t < w.lock) return;
    w.acc += Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
    if (Math.abs(w.acc) > 80) { shift(w.acc > 0 ? 1 : -1); w.acc = 0; w.lock = t + 420; }
  };

  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest?.('input, textarea')) return;
      if (e.key === 'Escape') { if (views) setViews(null); else setHot(null); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'ArrowLeft') shift(-1);
      else if (e.key === 'ArrowRight') shift(1);
      else if (e.key === 't' || e.key === 'T') toToday();
      else if (e.key === 'm' || e.key === 'M') pickMode('month');
      else if (e.key === 'w' || e.key === 'W') pickMode('week');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [views, shift, toToday, pickMode]);

  /* The lines around the day an entry is carried over light up. */
  const overKey = drag?.over ? dayKey(drag.over) : '';
  useEffect(() => {
    const l = lat.current;
    if (!l) return;
    if (!overKey || !drag?.over) { l.highlight(null); return; }
    if (mode === 'month') {
      const c = month.cells.find((x) => sameDay(x.date, drag.over));
      if (!c) { l.highlight(null); return; }
      const col = c.i % 7, row = Math.floor(c.i / 7);
      l.highlight({ x0: F.x0 + col * cw, y0: F.y0 + MONTH_HEAD + row * rh, x1: F.x0 + (col + 1) * cw, y1: F.y0 + MONTH_HEAD + (row + 1) * rh });
    } else {
      const ci = week.cols.findIndex((x) => sameDay(x.date, drag.over));
      if (ci < 0) { l.highlight(null); return; }
      l.highlight({ x0: F.x0 + WEEK_AXIS + ci * wcw, y0: F.y0, x1: F.x0 + WEEK_AXIS + (ci + 1) * wcw, y1: F.y1 });
    }
  }, [overKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---- the chosen day ---- */
  const selDate = new Date(sel);
  const selItems = byDay.get(dayKey(selDate)) || [];
  const selClasses = useMemo(() => meetings.filter((m) => sameDay(m.start, selDate)), [meetings, sel]); // eslint-disable-line react-hooks/exhaustive-deps
  const selOpen = selItems.filter((x) => !x.done).length;
  const selLate = selItems.filter((x) => !x.done && startOfDay(x.due) < today).length;
  const rel = Math.round((startOfDay(sel) - today) / 86400000);
  const relText = rel === 0 ? 'TODAY' : rel === 1 ? 'TOMORROW' : rel === -1 ? 'YESTERDAY' : rel > 0 ? `IN ${rel} DAYS` : `${-rel} DAYS AGO`;

  /* ---- the month in numbers ---- */
  const stats = useMemo(() => {
    const inMonth = month.cells.filter((c) => !c.out);
    let due = 0, late = 0, done = 0, clear = 0, peak = 0, peakDay = null;
    const perDay = inMonth.map((c) => {
      const open = c.items.filter((x) => !x.done).length;
      due += open; done += c.items.length - open;
      late += c.items.filter((x) => !x.done && startOfDay(x.due) < today).length;
      if (!c.items.length && c.date >= today) clear += 1;
      if (open > peak) { peak = open; peakDay = c.date; }
      return { date: c.date, open, done: c.items.length - open };
    });
    const wk0 = today, wk1 = addDays(today, 7);
    const week7 = items.filter((x) => !x.done && x.due >= wk0 && x.due < wk1).length;
    const cases = new Map();
    for (const c of inMonth) for (const x of c.items) {
      if (x.done) continue;
      const e = cases.get(x.rootId) || { id: x.rootId, name: x.caseName, color: x.color, n: 0 };
      e.n += 1; cases.set(x.rootId, e);
    }
    return { due, late, done, clear, peak, peakDay, perDay, week7, cases: [...cases.values()].sort((a, b) => b.n - a.n) };
  }, [month, items, today]);

  /* ---- render ---- */
  const slideClass = slide.dir > 0 ? ' is-from-right' : slide.dir < 0 ? ' is-from-left' : ' is-fade';
  const gridStyle = swipe ? { transform: `translateX(${swipe * 0.35}px)`, opacity: Math.max(0.3, 1 - Math.abs(swipe) / 500), transition: 'none' } : undefined;
  const nowWeekNo = term ? Math.round((weekStartOf(nowTs) - weekStartOf(term.first)) / 604800000) + 1 : 0;
  const weekNo = term ? Math.round((week.start - weekStartOf(term.first)) / 604800000) + 1 : 0;
  const head = mode === 'month'
    ? MONTH_UP(month.first)
    : `${term && weekNo >= 1 && weekNo <= term.weeks ? `WEEK ${weekNo} · ` : ''}${fmtDay(week.start).toUpperCase()} – ${fmtDay(addDays(week.start, 6)).toUpperCase()}`;
  const isNow = mode === 'month' ? sameDay(startOfMonthD(nowTs), month.first) : sameDay(weekStartOf(nowTs), week.start);

  const nav = (
    <span className="cal-nav">
      <button type="button" className="cd-l cal-arrow" onClick={() => shift(-1)} aria-label={mode === 'month' ? 'Previous month' : 'Previous week'}>‹</button>
      <button type="button" className={`cd-l cd-toggle${isNow ? ' is-on' : ''}`} onClick={toToday}>TODAY</button>
      <button type="button" className="cd-l cal-arrow" onClick={() => shift(1)} aria-label={mode === 'month' ? 'Next month' : 'Next week'}>›</button>
    </span>
  );
  const modes = (
    <span className="cd-toggles">
      <button type="button" className={`cd-l cd-toggle${mode === 'month' ? ' is-on' : ''}`} onClick={() => pickMode('month')}>MONTH</button>
      <button type="button" className={`cd-l cd-toggle${mode === 'week' ? ' is-on' : ''}`} onClick={() => pickMode('week')}>CLASSES</button>
    </span>
  );

  return (
    <div
      ref={rootRef}
      className={`cd cal is-${mode}${L.portrait ? ' is-portrait' : ''}${views ? ' is-views' : ''}${drag ? ' is-carrying' : ''}${arriving ? ' is-arriving' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endGesture(e)}
      onPointerCancel={(e) => endGesture(e, true)}
      onWheel={onWheel}
    >
      <canvas ref={canvasRef} className="cd-canvas" aria-hidden="true" />
      <Wordmark open={!!views?.menu} onToggle={() => setViews((v) => (v ? null : menuRuler()))} />
      <ScreenRuler ruler={views} list={SCREENS} onGo={(id) => { setViews(null); onGo?.(id); }} onHover={(k) => setViews((cur) => (cur ? { ...cur, pick: k } : cur))} />

      {L.portrait ? (
        <div className="cd-ui cal-top">
          <span className="cd-l cd-bright">{head}</span>{nav}{modes}
        </div>
      ) : null}

      {/* ---------------------------- the frame ---------------------------- */}
      <div className="cal-frame" style={{ left: F.x0, top: F.y0, width: FW, height: FH }}>
        <div key={`${mode}-${slide.n}`} className={`cal-grid${slideClass}`} style={gridStyle}>
          {mode === 'month' ? (
            <>
              {['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'].map((d, i) => (
                <span key={d} className="cd-l cal-dow" style={{ left: i * cw, width: cw, top: 0, height: MONTH_HEAD }}>{d}</span>
              ))}
              {month.cells.map((c) => {
                const col = c.i % 7, row = Math.floor(c.i / 7);
                const room = Math.max(0, Math.floor((rh - 30) / 17));
                const fits = cw >= 66;
                const show = fits ? c.items.slice(0, c.items.length > room ? Math.max(0, room - 1) : room) : [];
                const more = c.items.length - show.length;
                const isSel = sameDay(c.date, selDate);
                const isOver = drag?.over && sameDay(drag.over, c.date);
                return (
                  <div
                    key={c.i}
                    className={`cal-cell${c.out ? ' is-out' : ''}${c.today ? ' is-today' : ''}${isSel ? ' is-sel' : ''}${isOver ? ' is-over' : ''}`}
                    style={{ left: col * cw, top: MONTH_HEAD + row * rh, width: cw, height: rh }}
                  >
                    <span className="cal-num">{c.date.getDate() === 1 ? `${c.date.toLocaleDateString(undefined, { month: 'short' }).toUpperCase()} 1` : c.date.getDate()}</span>
                    {c.today ? <span className="cd-l cal-todaymark">TODAY</span> : null}
                    <div className="cal-chips">
                      {show.map((it) => (
                        <button
                          key={it.id}
                          type="button"
                          data-chip={it.id}
                          className={`cal-chip${it.done ? ' is-done' : ''}${focusId === it.id ? ' is-focus' : ''}${drag?.it.id === it.id ? ' is-lifted' : ''}`}
                          onClick={() => { if (Date.now() - justDragged.current < 300) return; setSel(startOfDay(it.due).getTime()); setFocusId(it.id); }}
                          title={`${it.title} — ${it.caseName}`}
                        >
                          <span className="cal-dot" style={{ background: !it.done && startOfDay(it.due) < today ? 'var(--late)' : it.color }} />
                          <span className="cal-chip__t">{chipLabel(it.title)}</span>
                        </button>
                      ))}
                      {!fits && c.items.length ? (
                        <span className="cal-dots">
                          {c.items.slice(0, 6).map((it) => (
                            <span key={it.id} data-chip={it.id} className={`cal-dot is-big${it.done ? ' is-done' : ''}`} style={{ background: !it.done && startOfDay(it.due) < today ? 'var(--late)' : it.color }} />
                          ))}
                        </span>
                      ) : null}
                      {fits && more > 0 ? <span className="cd-l cal-more">+{more} MORE</span> : null}
                    </div>
                  </div>
                );
              })}
            </>
          ) : term ? (
            <>
              {term.hours.map((h) => (
                <span key={h} className="cd-l cal-hour" style={{ top: yOfMin(h) }}>{hourLabel(h)}</span>
              ))}
              {week.cols.map((col, ci) => {
                const x = WEEK_AXIS + ci * wcw;
                const isSel = sameDay(col.date, selDate);
                const isOver = drag?.over && sameDay(drag.over, col.date);
                const loose = col.due.filter((it) => !ON_CLASS.has(it.kind) || !col.meetings.some((m) => (m.marks || []).includes(it)));
                return (
                  <div key={col.dow} className={`cal-wcol${col.today ? ' is-today' : ''}${isSel ? ' is-sel' : ''}${isOver ? ' is-over' : ''}`} style={{ left: x, width: wcw, top: 0, height: FH }}>
                    <span className="cd-l cal-wdow">{DOW3[col.dow]} <span className="cal-wdate">{col.date.getDate()}</span></span>
                    <span className="cal-wdue">
                      {loose.slice(0, 8).map((it) => (
                        <span key={it.id} data-chip={it.id} className={`cal-dot is-big${it.done ? ' is-done' : ''}`} title={it.title} style={{ background: !it.done && startOfDay(it.due) < today ? 'var(--late)' : it.color }} />
                      ))}
                    </span>
                    {col.meetings.map((m) => {
                      const top = yOfMin(minutesOf(m.start)), bottom = yOfMin(minutesOf(m.end));
                      const isLive = live && m.seriesId === live.seriesId && m.start.getTime() === live.start.getTime();
                      const isHot = hot && hot.seriesId === m.seriesId && hot.start.getTime() === m.start.getTime();
                      const lw = (wcw - 12) / (m.lanes || 1);
                      return (
                        <button
                          key={`${m.seriesId}-${m.start.getTime()}`}
                          type="button"
                          data-meeting="1"
                          className={`cal-block${m.end.getTime() <= nowTs ? ' is-past' : ''}${isLive ? ' is-live' : ''}${isHot ? ' is-hot' : ''}`}
                          style={{ top: top + 2, height: Math.max(20, bottom - top - 4), left: 6 + (m.lane || 0) * lw, width: lw - 4 }}
                          onClick={() => { setHot(isHot ? null : m); setSel(startOfDay(m.start).getTime()); }}
                          aria-label={blockLabel(m, seriesById.get(m.seriesId), nowTs)}
                        >
                          <span className="cd-l cal-block__t">{m.summary}</span>
                          <span className="cal-block__w">{fmtRange(m.start, m.end)}</span>
                          {m.marks ? <span className="cal-block__marks">{m.marks.map((k) => <span key={k.id} className={`cd-l cal-mark${k.done ? ' is-done' : ''}`}>{KIND_LABEL[k.kind]?.split(',')[0].toUpperCase() || 'DUE'}</span>)}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
              {(() => {
                const ci = week.cols.findIndex((c) => c.today);
                const min = minutesOf(new Date(nowTs));
                if (ci < 0 || min < term.fromMin || min > term.toMin) return null;
                const y = yOfMin(min);
                return (
                  <>
                    <span className="cal-now is-faint" style={{ left: WEEK_AXIS, width: FW - WEEK_AXIS, top: y }} />
                    <span className="cal-now" style={{ left: WEEK_AXIS + ci * wcw, width: wcw, top: y }} />
                    <span className="cd-l cal-nowmark" style={{ top: y }}>NOW</span>
                  </>
                );
              })()}
            </>
          ) : (
            <p className="cd-l cd-dim cal-empty">{loadingTimetable ? 'READING THE TIMETABLE…' : 'NO TIMETABLE · UPLOAD YOUR .ICS IN SETTINGS'}</p>
          )}
        </div>
      </div>

      {/* --------------------------- the chosen day -------------------------- */}
      <section className="cd-ui cd-side cal-day" style={L.left} aria-label="The chosen day">
        {!L.portrait ? <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">CALENDAR</span>{modes}</div> : null}
        <h1 key={`h${selDate.getTime()}`} className="cd-brief__hi fs-swap">{DAY_LONG(selDate)} {selDate.getDate()}</h1>
        <p className="cd-l cal-day__sub">
          <span className={rel === 0 ? 'cd-bright' : undefined}>{relText}</span> · {selDate.toLocaleDateString(undefined, { month: 'long' }).toUpperCase()}
          {selItems.length ? <> · {selOpen} DUE{selLate ? <> · <span className="cd-late">{selLate} LATE</span></> : null}</> : null}
        </p>

        <div key={`d${selDate.getTime()}`} className="cal-scroll fs-swap">
          <div className="cd-k cal-day__head"><span className="cd-l cd-dim">DUE</span><span className="cd-l cd-dim">{selItems.length || ''}</span></div>
          {selItems.length ? selItems.map((it) => {
            const late = !it.done && startOfDay(it.due) < today;
            return (
              <div key={it.id} className={`cal-row${it.done ? ' is-done' : ''}${focusId === it.id ? ' is-focus' : ''}`}>
                <button type="button" className="cal-box" onClick={() => toggleDone(it)} aria-label={it.done ? `Reopen ${it.title}` : `Mark ${it.title} done`} aria-pressed={it.done} />
                <button type="button" className="cal-row__t" onClick={() => onOpenCase?.(it.rootId)} title={`Open ${it.caseName}`}>
                  <span className="cal-row__title">{it.title}</span>
                  <span className="cd-l cal-row__meta">
                    <span className="cal-dot" style={{ background: it.color }} />{it.caseName.toUpperCase()}
                    {it.parent ? <> · {short(it.parent, 18).toUpperCase()}</> : null}
                    {late ? <> · <span className="cd-late">{lateBy(it, today)}D LATE</span></> : null}
                    {it.priority === 'high' && !it.done ? <> · HIGH</> : null}
                  </span>
                </button>
              </div>
            );
          }) : <p className="cal-none">Nothing due. Drag an entry onto this day to give it the date.</p>}

          {selClasses.length ? (
            <>
              <div className="cd-k cal-day__head"><span className="cd-l cd-dim">CLASSES</span><span className="cd-l cd-dim">{selClasses.length}</span></div>
              {selClasses.map((m) => {
                const isLive = live && m.seriesId === live.seriesId && m.start.getTime() === live.start.getTime();
                return (
                  <div key={`${m.seriesId}-${m.start.getTime()}`} className={`cal-class${m.end.getTime() <= nowTs ? ' is-past' : ''}${isLive ? ' is-live' : ''}`}>
                    <span className="cd-l cal-class__time">{fmtTime(m.start)}</span>
                    <span className="cal-class__t">{m.summary}</span>
                    <span className="cd-l cd-dim cal-class__where">{shortRoom(m.location)}</span>
                  </div>
                );
              })}
            </>
          ) : null}
        </div>
      </section>

      {/* ------------------------------ numbers ------------------------------ */}
      {L.right ? (
        <section className="cd-ui cd-side cal-side" style={L.right} aria-label={mode === 'month' ? 'The month' : 'The week'}>
          <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">{head}</span>{nav}</div>
          <div key={mode === 'month' ? 'month' : hot ? `hot${hot.seriesId}-${hot.start.getTime()}` : 'week'} className="cal-side__body fs-swap">
          {mode === 'month' ? (
            <>
              <div className="cd-an__grid">
                <Stat label="DUE" value={stats.due} />
                <Stat label="LATE" value={stats.late} late={stats.late > 0} />
                <Stat label="DONE" value={stats.done} />
                <Stat label="NEXT 7 DAYS" value={stats.week7} />
                <Stat label="CLEAR DAYS" value={stats.clear} />
                <Stat label={stats.peakDay ? `PEAK · ${SHORT(stats.peakDay)}` : 'PEAK'} value={stats.peak} />
              </div>
              <Load perDay={stats.perDay} today={today} sel={selDate} onPick={(d) => { setSel(d.getTime()); setFocusId(null); }} />
              {stats.cases.length ? (
                <div className="cd-an__cases">
                  <div className="cd-k"><span className="cd-l cd-dim">OPEN BY CASE</span><span className="cd-l cd-dim">THIS MONTH</span></div>
                  {stats.cases.slice(0, 5).map((c) => (
                    <div key={c.id} className="cd-an__case cal-case">
                      <span className="cd-an__dot" style={{ background: c.color }} />
                      <span className="cd-l cd-an__name">{c.name.toUpperCase()}</span>
                      <span className="cd-an__track"><span style={{ width: `${(c.n / stats.cases[0].n) * 100}%` }} /></span>
                      <span className="cd-l cd-an__n">{c.n}</span>
                    </div>
                  ))}
                </div>
              ) : null}
              <NextClass live={live} next={next} nowTs={nowTs} term={term} doneMeetings={doneMeetings} total={meetings.length} nowWeekNo={nowWeekNo} />
            </>
          ) : hot ? (
            <ClassCard m={hot} series={seriesById.get(hot.seriesId)} nowTs={nowTs} onClose={() => setHot(null)} />
          ) : (
            <>
              <div className="cd-an__grid">
                <Stat label="CLASSES" value={week.count} />
                <Stat label="HOURS" value={Math.round(week.minutes / 6) / 10} />
                <Stat label="DUE" value={week.cols.reduce((a, c) => a + c.due.filter((x) => !x.done).length, 0)} />
              </div>
              <NextClass live={live} next={next} nowTs={nowTs} term={term} doneMeetings={doneMeetings} total={meetings.length} nowWeekNo={nowWeekNo} />
              {series.length ? (
                <div className="cd-an__cases">
                  <div className="cd-k"><span className="cd-l cd-dim">COURSES</span><span className="cd-l cd-dim">{series.length}</span></div>
                  {series.map((s) => (
                    <div key={s.id} className="cal-course">
                      <span className="cd-l cd-an__name">{s.summary.toUpperCase()}</span>
                      <span className="cd-l cd-dim">{s.days.map((d) => DOW3[d].slice(0, 2)).join(' ')} · {fmtTime(s.first)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          )}
          </div>
        </section>
      ) : null}

      {/* What is being carried, under the finger. */}
      {drag ? (
        <div className="cal-ghost" style={{ left: drag.x, top: drag.y }} aria-hidden="true">
          <span className="cal-ghost__t">{short(drag.it.title, 34)}</span>
          <span className="cd-l">{drag.over ? `→ ${SHORT(drag.over)}${sameDay(drag.over, drag.it.due) ? ' · NO CHANGE' : ''}` : 'OFF THE CALENDAR'}</span>
        </div>
      ) : null}

      {toastShown ? (
        <div className={`cd-ui cd-toast cal-toast${toastShown.error ? ' is-error' : ''}${toastLeaving ? ' is-leaving' : ''}`} role="status" style={L.portrait ? undefined : { right: 32, bottom: 60 - 4, width: L.right.width }}>
          <span className="cd-l">{toastShown.text}</span>
          {toastShown.undo && !toastLeaving ? <button type="button" className="cd-l cd-link" onClick={() => { toastShown.undo(); setToast(null); }}>UNDO</button> : null}
        </div>
      ) : null}
    </div>
  );
}

const startOfMonthD = (ts) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), 1); };

function Stat({ label, value, late }) {
  return (
    <div className="cd-an__stat">
      <span className={`cd-an__num${late ? ' cd-late' : ''}`}>{value}</span>
      <span className="cd-l cd-dim">{label}</span>
    </div>
  );
}

/* Entries still open on each day of the month, one bar a day. */
function Load({ perDay, today, sel, onPick }) {
  const [hover, setHover] = useState(-1);
  const n = perDay.length;
  const W = 200, H = 48, bw = W / n;
  const max = Math.max(1, ...perDay.map((d) => d.open + d.done));
  const h = hover >= 0 ? perDay[hover] : null;
  return (
    <div className="cd-an__chart">
      <div className="cd-k cd-an__charthead">
        <span className="cd-l cd-dim">{h ? SHORT(h.date) : 'LOAD · DUE A DAY'}</span>
        <span className="cd-l">{h ? `${h.open} OPEN · ${h.done} DONE` : ''}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="cd-an__bars cal-load" onPointerLeave={() => setHover(-1)} role="img" aria-label="Entries due on each day of the month">
        {perDay.map((d, i) => {
          const ho = (d.open / max) * (H - 6), hd = (d.done / max) * (H - 6);
          const isToday = sameDay(d.date, today), isSel = sameDay(d.date, sel);
          return (
            <g key={i} onPointerEnter={() => setHover(i)} onClick={() => onPick(d.date)} style={{ cursor: 'pointer' }}>
              <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
              {hd ? <rect className="is-closed" x={i * bw + 1} y={H - 2 - ho - hd} width={bw - 2} height={hd} rx="1" /> : null}
              {ho ? <rect className={`is-open${hover === i || isSel ? ' is-on' : ''}`} x={i * bw + 1} y={H - 2 - ho} width={bw - 2} height={ho} rx="1" /> : null}
              {isToday ? <rect x={i * bw + bw / 2 - 0.5} y={H - 1} width="1" height="3" className="cal-load__today" /> : null}
              {isSel ? <rect x={i * bw + 1} y={H + 3} width={bw - 2} height="1" className="cal-load__sel" /> : null}
            </g>
          );
        })}
        <line x1="0" x2={W} y1={H - 1.5} y2={H - 1.5} className="cd-an__base" />
      </svg>
    </div>
  );
}

function NextClass({ live, next, nowTs, term, doneMeetings, total, nowWeekNo }) {
  if (!term) return null;
  const m = live || next;
  const inTerm = nowWeekNo >= 1 && nowWeekNo <= term.weeks;
  return (
    <div className="cal-next">
      <div className="cd-k"><span className="cd-l cd-dim">{live ? 'IN CLASS NOW' : 'NEXT CLASS'}</span><span className="cd-l cd-dim">{m ? (live ? `UNTIL ${fmtTime(live.end).toUpperCase()}` : sameDay(m.start, new Date(nowTs)) ? 'TODAY' : SHORT(m.start)) : ''}</span></div>
      {m ? (
        <div className="cal-next__body">
          <span className="cd-an__num">{fmtTime(m.start)}</span>
          <span className="cal-next__t">{m.summary}</span>
          <span className="cd-l cd-dim">{shortRoom(m.location).toUpperCase()}</span>
        </div>
      ) : <p className="cal-none">No classes left this term.</p>}
      <div className="cd-an__meter"><span style={{ width: `${total ? (doneMeetings / total) * 100 : 0}%` }} /></div>
      <div className="cd-k"><span className="cd-l cd-dim">TERM</span><span className="cd-l">{inTerm ? `WEEK ${nowWeekNo} OF ${term.weeks}` : `${term.weeks} WEEKS · NOT IN SESSION`}</span></div>
    </div>
  );
}

function ClassCard({ m, series, nowTs, onClose }) {
  const st = standing(m, nowTs);
  return (
    <div className="cal-classcard">
      <h2 className="cd-title cal-classcard__t">{m.summary}</h2>
      <div className="cd-k"><span className="cd-l cd-dim">WHEN</span><span className="cd-l">{SHORT(m.start)} · {fmtRange(m.start, m.end).toUpperCase()}</span></div>
      <div className="cd-k"><span className="cd-l cd-dim">LENGTH</span><span className="cd-l">{fmtDuration(Math.round((m.end - m.start) / 60000)).toUpperCase()}</span></div>
      <div className="cd-k"><span className="cd-l cd-dim">ROOM</span><span className="cd-l">{(shortRoom(m.location) || '—').toUpperCase()}</span></div>
      {series ? <div className="cd-k"><span className="cd-l cd-dim">MEETS</span><span className="cd-l">{series.days.map((d) => DOW3[d]).join(' · ')}</span></div> : null}
      <div className="cd-k"><span className="cd-l cd-dim">SESSION</span><span className="cd-l">{m.seriesIndex} OF {m.seriesCount}</span></div>
      <div className="cd-k"><span className="cd-l cd-dim">STATUS</span><span className={`cd-l${st.tone === 'live' ? ' cd-bright' : ''}`}>{st.text.toUpperCase()}</span></div>
      {m.marks ? m.marks.map((k) => (
        <div key={k.id} className="cd-k"><span className="cd-l cd-dim">{(KIND_LABEL[k.kind] || 'Entry').split(',')[0].toUpperCase()}</span><span className={`cd-l${k.done ? ' cd-dim' : ''}`}>{short(k.title, 26).toUpperCase()}</span></div>
      )) : null}
      <button type="button" className="cd-l cd-link cal-classcard__x" onClick={onClose}>← THE WEEK</button>
    </div>
  );
}
