/**
 * model.js — what the Now screen shows, worked out from the cases.
 *
 * The cloud is a map with three rules: the left edge is now, the distance to
 * the right is how long until an entry is due, and the lane is its case. The queue is
 * the order entries come forward in: late first, then by when they are due,
 * then the undated ones. Nothing here draws; views/Condense.jsx and engine.js
 * read what it returns.
 */

import { caseColor } from '../../ui/nav.js';

export const DAY = 86400000;
export const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
/* A due date set from here sits at noon, clear of the midnight edges that
   time zones and daylight saving move around. */
export const noonOf = (ts) => startOfDay(ts) + DAY / 2;

export function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(n)) return n;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export function hash(s) {
  let h = 2166136261;
  const str = String(s);
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export const hash01 = (s) => hash(s) / 4294967296;

const DOW = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
export const dayLabel = (ts) => { const d = new Date(ts); return `${DOW[d.getDay()]} ${d.getDate()}`; };

/** How an entry's date reads in a line of small capitals. */
export function dueText(entry, now) {
  if (entry.due == null) return 'NO DATE';
  const dd = entry.dayDiff;
  if (dd < -1) return `${-dd} DAYS LATE`;
  if (dd === -1) return '1 DAY LATE';
  if (dd === 0) return 'DUE TODAY';
  if (dd === 1) return 'DUE TOMORROW';
  if (dd < 7) return `DUE ${dayLabel(entry.due)}`;
  const d = new Date(entry.due);
  return `DUE ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }).toUpperCase()}`;
}

/**
 * How far out from now an entry sits, 0 the left edge (now) and 1 the right.
 * Late entries crowd up against now; the rest spread by the square root of
 * the time left, so this week has room and next month still fits.
 */
export function rnFor(due, now, dayDiff) {
  const dd = dayDiff ?? Math.round((startOfDay(due) - startOfDay(now)) / DAY);
  if (dd < 0) return 0.05 + Math.min(0.06, -dd * 0.012);
  return Math.min(0.92, 0.17 + 0.165 * Math.sqrt(Math.max(0, (due - now) / DAY) + 0.15));
}
/** The days, from now, that the frame's edge stands for. */
export const EDGE_DAYS = Math.round(((0.92 - 0.17) / 0.165) ** 2 - 0.15);

/**
 * → { cases: [{ id, name, color, angle, lane }], entries: [...queue order], forToday }
 * `overrides` is what this screen has changed and the server has not yet
 * sent back: { [taskId]: { completed?, dueDate? } }.
 */
export function buildModel(projects, now, overrides = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const byId = new Map(list.map((p) => [p.id, p]));
  const rootOf = (p) => { let cur = p; const seen = new Set(); while (cur && cur.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.parentId); } return cur; };
  const roots = list.filter((p) => !p.parentId).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  const n = Math.max(1, roots.length);
  const cases = roots.map((p, i) => ({ id: p.id, name: p.name, color: caseColor(p.id), angle: 205 + (i * 360) / n, lane: i }));
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const sector = 360 / n;
  const today = startOfDay(now);

  const entries = [];
  for (const p of list) {
    const root = rootOf(p);
    const kase = root && caseById.get(root.id);
    if (!kase) continue;
    for (const t of p.tasks || []) {
      const o = overrides[t.id] || {};
      const completed = o.completed !== undefined ? o.completed : !!t.completed;
      if (completed) continue;
      const due = toMs(o.dueDate !== undefined ? o.dueDate : t.dueDate);
      const dayDiff = due == null ? null : Math.round((startOfDay(due) - today) / DAY);
      const subs = (t.subtasks || []).map((s) => {
        const so = overrides[s.id] || {};
        return { id: s.id, title: String(so.title ?? s.title ?? '').trim() || 'Untitled', completed: so.completed !== undefined ? so.completed : !!s.completed };
      });
      const title = String(o.title ?? t.title ?? '').trim() || 'Untitled';
      const steps = subs.length;
      const stepsDone = subs.filter((s) => s.completed).length;
      // Distance out: late entries sit up against now, the rest by time left.
      const rn = due == null ? 0.94 + hash01(`${t.id}r`) * 0.04 : rnFor(due, now, dayDiff);
      const jitter = (hash01(t.id) - 0.5) * Math.min(sector * 0.55, 50);
      entries.push({
        id: t.id,
        title,
        priority: o.priority ?? t.priority ?? 'normal',
        createdAt: toMs(t.createdAt) ?? 0,
        due,
        dayDiff,
        caseId: kase.id,
        caseName: kase.name,
        color: kase.color,
        projectId: p.id,
        projectName: p.name,
        steps,
        stepsDone,
        subs,
        angle: kase.angle + jitter,
        lane: kase.lane,
        drift: hash01(t.id) - 0.5,          // where in its lane, top to bottom
        rn,
        size: Math.min(220, 36 + Math.min(title.length, 80) * 1.1 + steps * 22),
      });
    }
  }

  const pri = (e) => (e.priority === 'high' ? 0 : e.priority === 'low' ? 2 : 1);
  entries.sort((a, b) => {
    const ga = a.due == null ? 2 : a.dayDiff < 0 ? 0 : 1;
    const gb = b.due == null ? 2 : b.dayDiff < 0 ? 0 : 1;
    if (ga !== gb) return ga - gb;
    if (ga === 2) return pri(a) - pri(b) || a.createdAt - b.createdAt;
    if (ga === 1 && a.dayDiff !== b.dayDiff) return a.dayDiff - b.dayDiff;
    return pri(a) - pri(b) || a.due - b.due;
  });

  const forToday = entries.filter((e) => e.dayDiff != null && e.dayDiff <= 0).length;
  const late = entries.filter((e) => e.dayDiff != null && e.dayDiff < 0).length;
  const high = entries.filter((e) => e.priority === 'high').length;
  return { cases, entries, forToday, late, high };
}

/* ----------------------------- the later ruler ---------------------------- */

/** The days an entry can be dragged onto, nearest first. */
export function laterSlots(now) {
  const t = startOfDay(now);
  const slots = [
    { label: 'TODAY', due: noonOf(t) },
    { label: 'TOMORROW', due: noonOf(t + DAY) },
  ];
  for (let i = 2; i <= 5; i++) slots.push({ label: dayLabel(t + i * DAY + DAY / 2), due: noonOf(t + i * DAY + DAY / 2) });
  const d = new Date(t);
  const toMonday = ((8 - d.getDay()) % 7) || 7;
  const monday = t + (toMonday <= 5 ? toMonday + 7 : toMonday) * DAY;
  slots.push({ label: 'NEXT WEEK', due: noonOf(monday + DAY / 2) });
  slots.push({ label: 'IN 2 WEEKS', due: noonOf(t + 14 * DAY + DAY / 2) });
  slots.push({ label: 'NO DATE', due: null });
  return slots;
}

/* ------------------------------ the one line ------------------------------ */

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const STOP = new Set(('a an and the to for of on in at by with from into onto about up out off over this that these those it its is be am are was were do did done get got make made new my your our their his her me we you they them i some any all just then than so but or not no yes call email send review check fix add update finish start write read talk meet meeting next week day days today tomorrow tonight').split(' '));

function findDate(text, now) {
  const t = startOfDay(now);
  const lower = text.toLowerCase();
  const tries = [
    [/\b(today|tonight)\b/, () => t, 'today'],
    [/\b(tomorrow|tmrw|tmr)\b/, () => t + DAY, 'tomorrow'],
    [/\bnext week\b/, () => { const d = new Date(t).getDay(); const k = ((8 - d) % 7) || 7; return t + k * DAY; }, 'next week'],
    [/\bin (\d{1,2}) (day|days|week|weeks)\b/, (m) => t + Number(m[1]) * (m[2].startsWith('week') ? 7 : 1) * DAY, null],
    [/\b(?:on |by |this |next )?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?\b/, (m) => {
      const want = DAYS.findIndex((d) => d.startsWith(m[1].slice(0, 3)));
      const cur = new Date(t).getDay();
      let k = (want - cur + 7) % 7; if (k === 0) k = 7;
      if (/^next /.test(m[0]) && k < 7) k += 7;
      return t + k * DAY;
    }, null],
    [/\b(\d{1,2})(?:st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/, (m) => monthDay(Number(m[1]), m[2], now), null],
    [/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:st|nd|rd|th)?\b/, (m) => monthDay(Number(m[2]), m[1], now), null],
  ];
  for (const [re, fn] of tries) {
    const m = lower.match(re);
    if (m) {
      const day = fn(m);
      if (day == null || !Number.isFinite(day)) continue;
      return { due: noonOf(day), phrase: m[0], index: m.index };
    }
  }
  return null;
}
function monthDay(day, mon, now) {
  const mi = MONTHS.indexOf(mon.slice(0, 3));
  if (mi < 0 || day < 1 || day > 31) return null;
  const y = new Date(now).getFullYear();
  let d = new Date(y, mi, day).getTime();
  if (d < startOfDay(now) - DAY) d = new Date(y + 1, mi, day).getTime();
  return d;
}

/**
 * Reads a sentence typed on the one line into an entry.
 * → { title, caseId, caseName, color, caseWhy, due, dueWhy, priority }
 * The case is the one whose name, or whose entries, share the most words with
 * the sentence; "#name" picks one outright. With nothing to go on it is the
 * case of whatever is in front of you.
 */
export function readLine(text, model, now, fallbackCaseId) {
  let rest = String(text || '').trim();
  let priority = 'normal';
  if (/(^|\s)(!|urgent|asap)(\s|$)/i.test(rest)) { priority = 'high'; rest = rest.replace(/(^|\s)(!|urgent|asap)(?=\s|$)/gi, ' ').trim(); }

  const date = findDate(rest, now);
  let title = rest;
  if (date) title = (rest.slice(0, date.index) + rest.slice(date.index + date.phrase.length)).replace(/\s{2,}/g, ' ').replace(/\s+(on|by|due)$/i, '').trim();

  const cases = model.cases;
  let pick = null; let why = '';
  const tag = title.match(/(^|\s)#([\w-]+)/);
  if (tag) {
    const want = tag[2].toLowerCase();
    pick = cases.find((c) => c.name.toLowerCase().replace(/\s+/g, '').startsWith(want)) || null;
    if (pick) { why = `#${tag[2]}`; title = title.replace(tag[0], ' ').replace(/\s{2,}/g, ' ').trim(); }
  }
  if (!pick) {
    const words = (s) => (s.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !STOP.has(w));
    const mine = new Set(words(title));
    let best = 0;
    for (const c of cases) {
      let score = 0; let hit = '';
      for (const w of words(c.name)) if (mine.has(w)) { score += 3; hit = hit || w; }
      for (const e of model.entries) {
        if (e.caseId !== c.id) continue;
        for (const w of words(e.title)) if (mine.has(w)) { score += 1; hit = hit || w; }
      }
      if (score > best) { best = score; pick = c; why = hit; }
    }
  }
  if (!pick) pick = cases.find((c) => c.id === fallbackCaseId) || cases[0] || null;
  const capital = title ? title[0].toUpperCase() + title.slice(1) : '';
  return {
    title: capital,
    caseId: pick?.id ?? null,
    caseName: pick?.name ?? '',
    color: pick?.color ?? '#ECECE8',
    caseWhy: why,
    due: date ? date.due : null,
    dueWhy: date ? date.phrase.replace(/^(on|by|this) /, '') : '',
    priority,
  };
}
