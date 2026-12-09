/**
 * StudyPlan — the Study plan screen: the degree, term by term, in points.
 *
 * The plan is one JSON document kept in the database (it holds grades, and
 * the bundle is public). It is typed in here: Edit turns the left column into
 * forms, each change is saved a moment after the last keystroke, and every
 * total is worked out from the courses rather than typed — credits, the GPA,
 * and which requirements are met.
 *
 * Full screen, as every screen of points is (ui/Field.jsx). The frame shows
 * one of three things, picked in its head:
 *   TERMS         — a column of points a term, each standing where the last
 *                   one left off, so the tops climb toward the credits the
 *                   degree needs (the dashed line)
 *   REQUIREMENTS  — each group as a row of tiles, one a course it takes:
 *                   dense when met, thinner under way, faint when planned
 *   NEXT TERM     — the week as planned, when the next term has meeting times
 * The left column reads out what is picked (a term's courses, a group's
 * requirements, registering and the backups); the right one holds the degree,
 * its credits, the GPA and what is still to confirm.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { clearStudyPlan, getStudyPlan, saveStudyPlan } from '../lib/api.js'
import { onRemoteChange } from '../lib/live.js'
import { roundLayout, useField, useLattice } from '../ui/Field.jsx'
import { buzz } from '../ui/ScreenRuler.jsx'
import { PointSelect, Reveal } from '../ui/Points.jsx'

function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

const uid = () => Math.random().toString(36).slice(2, 9)

const DAY_MS = 86400000
const SAVE_AFTER_MS = 600
const WEEK = [
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
]

/* NYU's scale. P, W and I carry no grade points. */
const POINTS = { A: 4, 'A-': 3.667, 'B+': 3.333, B: 3, 'B-': 2.667, 'C+': 2.333, C: 2, 'C-': 1.667, 'D+': 1.333, D: 1, F: 0 }
const GRADE_OPTIONS = [{ value: 'none', label: '—' }, ...['A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D+', 'D', 'F', 'P', 'W', 'I'].map((g) => ({ value: g, label: g }))]
/* The grade picker shows what each grade is worth. */
const GRADE_WORD = { none: 'NO GRADE', P: 'PASS', W: 'WITHDREW', I: 'INCOMPLETE' }
const GRADE_HINTED = GRADE_OPTIONS.map((o) => ({ ...o, hint: o.value in POINTS ? POINTS[o.value].toFixed(2) : GRADE_WORD[o.value] }))
const EARNS_NOTHING = new Set(['F', 'W', 'I'])
const STATUS_OPTIONS = [
  { value: 'done', label: 'Done' },
  { value: 'current', label: 'Now' },
  { value: 'planned', label: 'Planned' },
]
const PHASE = { done: 'done', current: 'now', planned: 'planned' }
const phaseOf = (t) => PHASE[t.status] || 'planned'

/* A grade's colour: the As lit, the Cs warm, the Ds and Fs hot. */
const gradeBand = (g) => (/^A/.test(g) ? 'is-a' : /^C/.test(g) ? 'is-c' : /^[DF]/.test(g) ? 'is-d' : null)

/* Credits a course earns: a withdrawal, a fail or an incomplete earns none. */
const creditOf = (c) => (c.noCredit || EARNS_NOTHING.has(c.grade) ? 0 : Number(c.cr) || 0)
const requiredOf = (plan) => Number(plan.credits?.required) || 128
const toNum = (v) => (v === '' ? '' : Math.max(0, Number(v) || 0))

/* --------------------------------------------------------------------------
   the plan as data
   -------------------------------------------------------------------------- */

function blankPlan() {
  return {
    version: 2,
    student: { program: '', home: '', minor: '', graduation: '', standing: '' },
    credits: { required: 128 },
    requirements: [
      { id: uid(), group: 'Core', items: [] },
      { id: uid(), group: 'Major', items: [] },
      { id: uid(), group: 'Minor', items: [] },
      { id: uid(), group: 'General electives', credits: '', items: [] },
    ],
    terms: [],
  }
}

/* Every term, course, group and requirement gets an id, and every course a
   list of what it counts toward, so the editor can address them. */
function normalize(plan) {
  return {
    ...plan,
    student: { ...(plan.student || {}) },
    credits: { required: 128, ...(plan.credits || {}) },
    requirements: (plan.requirements || []).map((g) => ({
      ...g,
      id: g.id || uid(),
      group: g.group ?? '',
      items: (g.items || []).map((it) => ({ ...it, id: it.id || uid(), name: it.name ?? '' })),
    })),
    terms: (plan.terms || []).map((t) => ({
      ...t,
      id: t.id || uid(),
      label: t.label ?? '',
      campus: t.campus ?? '',
      status: t.status || 'planned',
      courses: (t.courses || []).map((c) => ({ ...c, id: c.id || uid(), reqs: Array.isArray(c.reqs) ? c.reqs : [] })),
    })),
  }
}

/* Drop links to requirements that no longer exist. */
function unlink(plan, ids) {
  for (const t of plan.terms) for (const c of t.courses) c.reqs = c.reqs.filter((id) => !ids.has(id))
}

/* "Fall 2026" → "Spring 2027" → "Fall 2027". */
function nextLabel(prev, nowTs) {
  const m = /^(fall|spring|summer)\s+(\d{4})$/i.exec((prev || '').trim())
  if (!m) {
    const d = new Date(nowTs)
    return d.getMonth() >= 6 ? `Fall ${d.getFullYear()}` : `Spring ${d.getFullYear()}`
  }
  const y = Number(m[2])
  return m[1].toLowerCase() === 'fall' ? `Spring ${y + 1}` : `Fall ${y}`
}

/* Everything that is counted rather than typed. */
function tallyOf(plan) {
  const credits = { done: 0, now: 0, planned: 0 }
  let points = 0
  let graded = 0
  const slots = new Map()
  const groupOf = new Map()
  for (const g of plan.requirements) {
    groupOf.set(g.id, g.id)
    for (const it of g.items) groupOf.set(it.id, g.id)
  }
  const groupCr = new Map()
  const termCr = new Map()

  for (const t of plan.terms) {
    const ph = phaseOf(t)
    let sum = 0
    for (const c of t.courses) {
      const cr = creditOf(c)
      sum += cr
      credits[ph] += cr
      if (ph === 'done' && !c.noCredit && c.grade in POINTS) {
        points += POINTS[c.grade] * (Number(c.cr) || 0)
        graded += Number(c.cr) || 0
      }
      if (!cr) continue
      const groups = new Set()
      for (const id of c.reqs || []) {
        if (!groupOf.has(id)) continue
        let s = slots.get(id)
        if (!s) slots.set(id, (s = { done: 0, now: 0, planned: 0, courses: [] }))
        s[ph] += 1
        s.courses.push({ c, t, ph })
        groups.add(groupOf.get(id))
      }
      for (const gid of groups) {
        const g = groupCr.get(gid) || { done: 0, now: 0, planned: 0 }
        g[ph] += cr
        groupCr.set(gid, g)
      }
    }
    termCr.set(t.id, sum)
  }

  const items = new Map()
  const groups = new Map()
  let met = 0
  let all = 0
  for (const g of plan.requirements) {
    let gMet = 0
    for (const it of g.items) {
      const st = itemState(it, slots.get(it.id))
      items.set(it.id, st)
      if (st.status === 'done') gMet += 1
    }
    const cr = groupCr.get(g.id) || { done: 0, now: 0, planned: 0 }
    const target = Number(g.credits) || 0
    let crStatus = null
    if (target) {
      crStatus = cr.done >= target ? 'done' : cr.done + cr.now >= target ? 'progress'
        : cr.done + cr.now + cr.planned >= target ? 'planned' : 'todo'
      all += 1
      if (crStatus === 'done') met += 1
    }
    groups.set(g.id, { met: gMet, all: g.items.length, cr, target, crStatus })
    met += gMet
    all += g.items.length
  }

  return {
    credits,
    total: credits.done + credits.now + credits.planned,
    gpa: graded ? points / graded : null,
    graded,
    items,
    groups,
    met,
    all,
    termCr,
  }
}

function itemState(it, s) {
  const need = Math.max(1, Math.round(Number(it.need)) || 1)
  const d = s?.done || 0
  const n = s?.now || 0
  const p = s?.planned || 0
  let status = 'todo'
  if (it.met || d >= need) status = 'done'
  else if (d + n >= need) status = 'progress'
  else if (d + n + p >= need) status = 'planned'
  return { status, need, have: it.met ? need : Math.min(need, d + n + p), courses: s?.courses || [] }
}

/* "CSCI-SHU 210 · CSCI-UA 202 now · CSCI-SHU 420 Fall 2027" */
function byText(courses) {
  return courses
    .map(({ c, t, ph }) => {
      const name = c.code || c.title || 'a course'
      if (ph === 'done') return name
      if (ph === 'now') return `${name} now`
      return `${name} ${t.label}`.trim()
    })
    .join(' · ')
}

const STATUS_LABEL = { done: 'done', progress: 'in progress', planned: 'planned', todo: 'not planned' }


const minutes = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number)
  return h * 60 + (m || 0)
}

function clock(min) {
  const h = Math.floor(min / 60)
  const m = min % 60
  const h12 = ((h + 11) % 12) + 1
  return m ? `${h12}:${String(m).padStart(2, '0')}` : `${h12}`
}

/* "today", "tomorrow", "in 6 days", "nov 23" — relative while it is close. */
function whenOf(iso, nowTs) {
  if (!iso) return { text: 'appt', tone: 'idle' }
  const [y, mo, d] = iso.split('-').map(Number)
  const at = new Date(y, mo - 1, d).getTime()
  const today = new Date(nowTs)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const days = Math.round((at - start) / DAY_MS)
  const label = new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toLowerCase()
  if (days < 0) return { text: label, sub: 'open now', tone: 'ok' }
  if (days === 0) return { text: 'today', sub: label, tone: 'ok' }
  if (days === 1) return { text: 'tomorrow', sub: label, tone: 'soon' }
  if (days <= 7) return { text: `in ${days} days`, sub: label, tone: 'soon' }
  return { text: label, tone: 'idle' }
}

/* A term's GPA, from its graded courses. */
function termGpa(t) {
  let pts = 0
  let graded = 0
  for (const c of t.courses) {
    if (c.noCredit || !(c.grade in POINTS)) continue
    pts += POINTS[c.grade] * (Number(c.cr) || 0)
    graded += Number(c.cr) || 0
  }
  return t.status === 'done' && graded ? pts / graded : null
}

/* Each finished term's GPA, and the running GPA after it. */
function gpaSeries(plan) {
  const out = []
  let pts = 0
  let cr = 0
  for (const t of plan.terms) {
    if (t.status !== 'done') continue
    let tp = 0
    let tc = 0
    for (const c of t.courses) {
      if (c.noCredit || !(c.grade in POINTS)) continue
      tp += POINTS[c.grade] * (Number(c.cr) || 0)
      tc += Number(c.cr) || 0
    }
    if (!tc) continue
    pts += tp
    cr += tc
    out.push({ id: t.id, label: t.label, short: shortTerm(t.label), term: tp / tc, cum: pts / cr, cr: tc })
  }
  return out
}

/* "Fall 2024" → "fa 24" */
function shortTerm(label) {
  const m = /^(\w{2})\w*\s+\d{2}(\d{2})$/.exec(label || '')
  return m ? `${m[1].toLowerCase()} ${m[2]}` : label
}

/* A requirement as blocks, one per course it takes, filled in order: met,
   under way, planned, then still open. A credit target is blocks of four. */
function unitsOf(g, gs, tally) {
  const units = []
  if (!g.items.length) {
    const n = Math.max(1, Math.round(gs.target / 4))
    const d = Math.round(gs.cr.done / 4)
    const w = Math.round(gs.cr.now / 4)
    const p = Math.round(gs.cr.planned / 4)
    for (let i = 0; i < n; i++) {
      const status = i < d ? 'done' : i < d + w ? 'progress' : i < d + w + p ? 'planned' : 'todo'
      units.push({ key: i, status, tip: `${i * 4 + 1}–${i * 4 + 4} cr · ${STATUS_LABEL[status]}` })
    }
    return units
  }
  for (const it of g.items) {
    const st = tally.items.get(it.id)
    const phases = it.met ? Array(st.need).fill('done') : st.courses.map((c) => (c.ph === 'now' ? 'progress' : c.ph))
    const order = { done: 0, progress: 1, planned: 2 }
    phases.sort((a, b) => order[a] - order[b])
    for (let k = 0; k < st.need; k++) {
      const status = phases[k] || 'todo'
      const course = it.met ? null : st.courses.find((c) => (c.ph === 'now' ? 'progress' : c.ph) === status)
      units.push({
        key: `${it.id}-${k}`,
        status,
        tip: `${it.name || 'untitled'}${st.need > 1 ? ` (${k + 1} of ${st.need})` : ''} · ${STATUS_LABEL[status]}${course ? ` · ${course.c.code || course.c.title}` : ''}`,
      })
    }
  }
  return units
}

/* Each requirement's short name; one that two groups share (Statistics, for
   the major and the minor) carries its group to tell them apart. */
function reqNames(plan) {
  const seen = new Map()
  for (const g of plan.requirements) for (const it of g.items) {
    const k = (it.name || '').trim().toLowerCase()
    seen.set(k, (seen.get(k) || 0) + 1)
  }
  const names = new Map()
  for (const g of plan.requirements) {
    names.set(g.id, g.group || 'untitled')
    for (const it of g.items) {
      const name = it.name || 'untitled'
      const shared = seen.get((it.name || '').trim().toLowerCase()) > 1
      names.set(it.id, shared && g.group ? `${g.group} · ${name}` : name)
    }
  }
  return names
}

/* --------------------------------------------------------------------------
   the frame, in points
   -------------------------------------------------------------------------- */

/* Height of the frame's head; the rule under it is points too. */
const HEAD = 40
const PH_WORD = { done: 'DONE', now: 'NOW', planned: 'PLANNED' }

/* A term's name at the foot of its column: "FA 24", or "F24" when narrow. */
function footOf(label, narrow) {
  const m = /^(\w)(\w)\w*\s+\d{2}(\d{2})$/.exec((label || '').trim())
  if (!m) return (label || '—').toUpperCase().slice(0, narrow ? 4 : 8)
  return (narrow ? `${m[1]}${m[3]}` : `${m[1]}${m[2]} ${m[3]}`).toUpperCase()
}

/* The terms: a column a term, standing on where the degree was before it, so
   its top is where the degree is after it. The dashed line is what it needs. */
function termGeo(F, terms, tally, required) {
  const short = F.y1 - F.y0 < 440
  const P = { x0: F.x0 + 62, x1: F.x1 - 26, y0: F.y0 + HEAD + (short ? 46 : 72), y1: F.y1 - (short ? 60 : 76) }
  let run = 0
  const rows = terms.map((t) => {
    const cr = tally.termCr.get(t.id) || 0
    const r = { t, cr, from: run, to: run + cr, ph: phaseOf(t), gpa: termGpa(t) }
    run += cr
    return r
  })
  const top = Math.max(required, run, 1)
  const Y = (c) => P.y1 - (c / top) * (P.y1 - P.y0)
  const cw = (P.x1 - P.x0) / Math.max(1, rows.length)
  const pad = Math.min(16, cw * 0.18)
  const cols = rows.map((r, i) => ({
    ...r,
    c0: P.x0 + i * cw, c1: P.x0 + (i + 1) * cw,
    x0: P.x0 + i * cw + pad, x1: P.x0 + (i + 1) * cw - pad,
    yTop: Y(r.to), yBot: Y(r.from),
  }))
  const step = top > 160 ? 40 : 32
  const ticks = []
  for (let c = step; c < top; c += step) if (Math.abs(c - required) > step * 0.4) ticks.push(c)

  const lines = [{ x0: F.x0 + 14, y0: P.y1, x1: F.x1 - 14, y1: P.y1, a: 0.62, key: 'base' }]
  for (const c of ticks) lines.push({ x0: P.x0, y0: Y(c), x1: P.x1, y1: Y(c), a: 0.12, gap: 4.2, key: `g${c}` })
  lines.push({ x0: P.x0 - 10, y0: Y(required), x1: P.x1, y1: Y(required), a: 0.5, gap: 2.8, key: 'req' })
  const nodes = []
  const patches = []
  const A = { done: 0.62, now: 0.56, planned: 0.3 }
  const PER = { done: 6, now: 8, planned: 12 }
  cols.forEach((c, i) => {
    if (c.yBot - c.yTop >= 1) patches.push({ x0: c.x0, y0: c.yTop, x1: c.x1, y1: c.yBot, a: A[c.ph], per: PER[c.ph], cap: 1100, key: `b${c.t.id}` })
    if (P.y1 - c.yBot > 3) patches.push({ x0: c.x0, y0: c.yBot, x1: c.x1, y1: P.y1 - 2, a: 0.07, per: 40, cap: 420, key: `u${c.t.id}` })
    lines.push({ x0: c.x0, y0: c.yTop, x1: c.x1, y1: c.yTop, a: c.ph === 'planned' ? 0.5 : 0.85, key: `t${c.t.id}` })
    const nx = cols[i + 1]
    if (nx) lines.push({ x0: c.x1, y0: c.yTop, x1: nx.x0, y1: c.yTop, a: 0.3, gap: 3, key: `s${c.t.id}` })
    nodes.push([c.x1, c.yTop, `n${c.t.id}`])
  })
  return { kind: 'terms', P, cols, ticks, Y, cw, lines, nodes, patches }
}

/* The requirements: a band a group, a tile a course it takes. The tiles are
   as big as fits every group in the frame. */
const TILE = {
  done: { a: 0.72, per: 3.2 },
  progress: { a: 0.5, per: 5 },
  planned: { a: 0.32, per: 7 },
  todo: { a: 0.15, per: 12 },
}
function reqGeo(F, groups, tally) {
  const P = { x0: F.x0 + 28, x1: F.x1 - 28, y0: F.y0 + HEAD + 22, y1: F.y1 - 24 }
  const W = P.x1 - P.x0
  const sets = groups.map((g) => {
    const gs = tally.groups.get(g.id)
    return { g, gs, units: unitsOf(g, gs, tally) }
  })
  const LABEL = 34
  const AFTER = 22
  const fit = (T) => {
    const gap = Math.max(3, Math.round(T * 0.24))
    const per = Math.max(1, Math.floor((W + gap) / (T + gap)))
    const h = sets.reduce((s, x) => s + LABEL + Math.max(1, Math.ceil(x.units.length / per)) * (T + gap) + AFTER, 0)
    return { gap, per, h }
  }
  let T = 46
  while (T > 8 && fit(T).h > P.y1 - P.y0) T -= 2
  const { gap, per } = fit(T)

  let y = P.y0
  const lines = []
  const patches = []
  const bands = sets.map((x) => {
    const rowsN = Math.max(1, Math.ceil(x.units.length / per))
    const b = { ...x, y0: y, ty: y + LABEL, y1: y + LABEL + rowsN * (T + gap) - gap, tiles: [] }
    lines.push({ x0: P.x0, y0: y + LABEL - 10, x1: P.x1, y1: y + LABEL - 10, a: 0.22, gap: 3, key: `gl${x.g.id}` })
    x.units.forEach((u, k) => {
      const tx = P.x0 + (k % per) * (T + gap)
      const ty = b.ty + Math.floor(k / per) * (T + gap)
      const s = TILE[u.status] || TILE.todo
      b.tiles.push({ ...u, x0: tx, y0: ty })
      patches.push({ x0: tx, y0: ty, x1: tx + T, y1: ty + T, a: s.a, per: s.per, cap: 400, key: `q${u.key}` })
    })
    y = b.y1 + AFTER
    return b
  })
  return { kind: 'reqs', P, T, bands, lines, nodes: [], patches }
}

/* The next term's week: a column a weekday, a block a meeting. */
function weekGeo(F, term) {
  const P = { x0: F.x0 + 58, x1: F.x1 - 22, y0: F.y0 + HEAD + 48, y1: F.y1 - 26 }
  const meets = []
  const loose = []
  for (const c of term.courses) {
    if (!c.meets?.length) { if (!c.tbd && c.time) loose.push(c); continue }
    for (const m of c.meets) {
      const d = WEEK.findIndex((w) => w.day === m.day)
      if (d >= 0) meets.push({ c, d, a: minutes(m.start), b: minutes(m.end) })
    }
  }
  const from = Math.floor(Math.min(...meets.map((x) => x.a)) / 60) * 60
  const to = Math.max(from + 60, Math.ceil(Math.max(...meets.map((x) => x.b)) / 60) * 60)
  const Y = (m) => P.y0 + ((m - from) / (to - from)) * (P.y1 - P.y0)
  const dw = (P.x1 - P.x0) / WEEK.length
  const hours = []
  for (let h = from; h <= to; h += 60) hours.push(h)

  const lines = hours.map((h) => ({ x0: P.x0, y0: Y(h), x1: P.x1, y1: Y(h), a: h === from || h === to ? 0.3 : 0.12, gap: 4.2, key: `h${h}` }))
  for (let d = 0; d <= WEEK.length; d++) lines.push({ x0: P.x0 + d * dw, y0: P.y0 - 30, x1: P.x0 + d * dw, y1: P.y1, a: 0.2, gap: 3, key: `d${d}` })
  const patches = []
  const blocks = meets.map((x) => {
    const online = x.c.mode === 'online'
    const k = `${x.c.id}${x.d}${x.a}`
    const blk = { ...x, online, x0: P.x0 + x.d * dw + 5, x1: P.x0 + (x.d + 1) * dw - 5, y0: Y(x.a) + 1, y1: Y(x.b) - 1, key: k }
    patches.push({ x0: blk.x0, y0: blk.y0, x1: blk.x1, y1: blk.y1, a: online ? 0.16 : 0.32, per: online ? 12 : 7, cap: 1000, key: `k${k}` })
    lines.push({ x0: blk.x0, y0: blk.y0, x1: blk.x0, y1: blk.y1, a: online ? 0.45 : 0.85, gap: online ? 3.2 : 1.6, key: `e${k}` })
    return blk
  })
  return { kind: 'week', P, Y, dw, hours, blocks, loose, lines, nodes: [], patches }
}

/* --------------------------------------------------------------------------
   the screen
   -------------------------------------------------------------------------- */

const MODE_KEY = 'casefile.studyTab'
const readMode = () => {
  try { return window.localStorage.getItem(MODE_KEY) || 'terms' } catch { return 'terms' }
}

/* The last plan seen, so coming back draws it at once and the points morph
   straight into it instead of into an empty frame first. */
let lastPlan

const upper = (s) => String(s || '').toUpperCase()

export default function StudyPlan({ now, onGo }) {
  const nowTs = now instanceof Date ? now.getTime() : Number(now) || Date.now()

  /* undefined while loading, null when there is none yet. */
  const [plan, setPlan] = useState(() => lastPlan)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState('saved')
  const [error, setError] = useState(null)
  const [mode, setMode] = useState(readMode)
  const [termId, setTermId] = useState(null)
  const [groupId, setGroupId] = useState(null)
  const [hover, setHover] = useState(null)
  const [confirming, setConfirming] = useState(null)
  const [fresh, setFresh] = useState(null)

  const planRef = useRef(plan)
  const timer = useRef(null)
  const editingRef = useRef(editing)
  editingRef.current = editing
  const savingRef = useRef(saving)
  savingRef.current = saving
  useEffect(() => { lastPlan = plan }, [plan])

  useEffect(() => {
    let live = true
    getStudyPlan()
      .then((r) => {
        if (!live) return
        const p = r?.plan ? normalize(r.plan) : null
        if (JSON.stringify(p) === JSON.stringify(planRef.current)) return
        planRef.current = p
        setPlan(p)
      })
      .catch(() => { if (live && planRef.current === undefined) setPlan(null) })
    /* Changed on another device: shown here too, unless this one is being
       edited or has a save still to land, which always wins. */
    const quiet = () => editingRef.current || timer.current || savingRef.current !== 'saved'
    const off = onRemoteChange(
      () => getStudyPlan()
        .then((r) => {
          if (!live || quiet()) return
          const p = r?.plan ? normalize(r.plan) : null
          if (JSON.stringify(p) === JSON.stringify(planRef.current)) return
          planRef.current = p
          setPlan(p)
        })
        .catch(() => { /* the next change will try again */ }),
      quiet,
    )
    return () => { live = false; off() }
  }, [])

  /* Saved a moment after the last change, and at once on the way out. */
  const flush = useCallback(async () => {
    clearTimeout(timer.current)
    timer.current = null
    const p = planRef.current
    if (!p) return
    try {
      await saveStudyPlan(p)
      if (planRef.current === p) { setSaving('saved'); setError(null) }
    } catch (err) {
      setSaving('error')
      setError(err?.message || 'The plan could not be saved.')
    }
  }, [])

  useEffect(() => () => { if (timer.current) flush() }, [flush])

  useEffect(() => {
    const warn = (e) => { if (timer.current) { flush(); e.preventDefault() } }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [flush])

  /* Every change goes through here: a copy, changed, shown, saved behind. */
  const edit = useCallback((fn) => {
    if (!planRef.current) return
    const next = structuredClone(planRef.current)
    fn(next)
    planRef.current = next
    setPlan(next)
    setSaving('saving')
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, SAVE_AFTER_MS)
  }, [flush])

  const start = useCallback(async () => {
    const p = blankPlan()
    planRef.current = p
    setPlan(p)
    setEditing(true)
    setSaving('saving')
    await flush()
  }, [flush])

  const finish = useCallback(() => {
    setEditing(false)
    setConfirming(null)
    if (timer.current) flush()
  }, [flush])

  const download = useCallback(() => {
    if (!planRef.current) return
    const blob = new Blob([JSON.stringify(planRef.current, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'study-plan.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }, [])

  const remove = useCallback(async () => {
    clearTimeout(timer.current)
    timer.current = null
    try {
      await clearStudyPlan()
    } catch (err) {
      setError(err?.message || 'The plan could not be deleted.')
      return
    }
    planRef.current = null
    setPlan(null)
    setEditing(false)
    setConfirming(null)
  }, [])

  const toggleItem = useCallback((id) => {
    edit((p) => {
      const it = (p.openItems || []).find((x) => x.id === id)
      if (it) it.done = !it.done
    })
  }, [edit])

  const tally = useMemo(() => (plan ? tallyOf(plan) : null), [plan])
  const field = useField({ screen: 'studyplan', onGo })
  const { F, L } = field

  /* ---- what is picked ---- */
  const required = plan ? requiredOf(plan) : 128
  const terms = plan?.terms || []
  const current = terms.find((t) => t.status === 'current')
  const nextTerm = terms.find((t) => t.status === 'planned')
  const selTerm = terms.find((t) => t.id === termId) || current || [...terms].reverse().find((t) => t.status === 'done') || terms[0] || null
  const groups = plan ? plan.requirements.filter((g) => editing || g.items.length || Number(g.credits)) : []
  const selGroup = groups.find((g) => g.id === groupId) || groups[0] || null
  const hasWeek = !!nextTerm?.courses.some((c) => c.meets?.some((m) => WEEK.some((w) => w.day === m.day)))
  const hasNext = hasWeek || !!plan?.registration?.items?.length || !!plan?.backups?.length
  const modes = [['terms', 'TERMS'], ['reqs', 'REQUIREMENTS'], ...(hasNext ? [['next', 'NEXT TERM']] : [])]
  const cur = modes.some(([m]) => m === mode) ? mode : 'terms'
  const pickMode = (m) => {
    setMode(m)
    setHover(null)
    setConfirming(null)
    try { window.localStorage.setItem(MODE_KEY, m) } catch { /* the mode is a nicety */ }
    buzz(4)
  }

  /* ---- the points ---- */
  const frameKind = !plan ? null : cur === 'reqs' ? 'reqs' : cur === 'next' && hasWeek ? 'week' : 'terms'
  const geo = useMemo(() => {
    if (frameKind === 'reqs') return reqGeo(F, groups, tally)
    if (frameKind === 'week') return weekGeo(F, nextTerm)
    if (frameKind === 'terms') return termGeo(F, terms, tally, required)
    return null
  }, [F.x0, F.y0, F.x1, F.y1, frameKind, plan, tally, editing]) // eslint-disable-line react-hooks/exhaustive-deps

  const layout = useMemo(() => {
    const head = { x0: F.x0, y0: F.y0 + HEAD, x1: F.x1, y1: F.y0 + HEAD, a: 0.32, gap: 2.6, key: 'head' }
    return roundLayout({ frame: F, lines: [head, ...(geo?.lines || [])], nodes: geo?.nodes || [], patches: geo?.patches || [], glow: null })
  }, [geo, F.x0, F.y0, F.x1, F.y1]) // eslint-disable-line react-hooks/exhaustive-deps

  const litTerm = hover ?? (cur === 'next' ? nextTerm?.id : selTerm?.id)
  const litGroup = hover ?? selGroup?.id
  let hi = null
  if (geo?.kind === 'terms') {
    const c = geo.cols.find((x) => x.t.id === litTerm)
    if (c) hi = { x0: c.c0 + 2, y0: geo.P.y0 - 44, x1: c.c1 - 2, y1: geo.P.y1 + 8 }
  } else if (geo?.kind === 'reqs') {
    const b = geo.bands.find((x) => x.g.id === litGroup)
    if (b) hi = { x0: geo.P.x0 - 8, y0: b.y0 - 6, x1: geo.P.x1 + 8, y1: b.y1 + 6 }
  }
  useLattice(field, layout, hi && roundLayout(hi))

  /* ←/→ step through the terms, ↑/↓ through the groups. */
  const keyRef = useRef(null)
  keyRef.current = { cur, editing, terms, groups, selTerm, selGroup }
  useEffect(() => {
    const onKey = (e) => {
      const k = keyRef.current
      if (e.altKey || e.ctrlKey || e.metaKey || e.target.closest?.('input, textarea, select, [contenteditable]')) return
      const step = (list, at, d) => list[Math.max(0, Math.min(list.length - 1, list.indexOf(at) + d))]
      if (k.cur === 'terms' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && k.selTerm) {
        e.preventDefault()
        setTermId(step(k.terms, k.selTerm, e.key === 'ArrowLeft' ? -1 : 1).id)
      } else if (k.cur === 'reqs' && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && k.selGroup) {
        e.preventDefault()
        setGroupId(step(k.groups, k.selGroup, e.key === 'ArrowUp' ? -1 : 1).id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const hoverOn = (id) => (e) => { if (e.pointerType === 'mouse') setHover(id) }
  const hoverOff = () => setHover(null)
  const savedText = saving === 'saving' ? 'SAVING…' : saving === 'error' ? 'NOT SAVED' : 'SAVED'

  /* ---- adding ---- */
  const addTerm = () => {
    const last = terms[terms.length - 1]
    const id = uid()
    edit((p) => { p.terms.push({ id, label: nextLabel(last?.label, nowTs), campus: last?.campus || '', status: 'planned', courses: [] }) })
    setTermId(id)
    setFresh(id)
    if (cur !== 'terms') pickMode('terms')
  }
  const addGroup = () => {
    const id = uid()
    edit((p) => { p.requirements.push({ id, group: '', items: [] }) })
    setGroupId(id)
    setFresh(id)
  }

  /* ------------------------------ the frame ------------------------------ */
  const FW = F.x1 - F.x0
  const narrow = geo?.kind === 'terms' && geo.cw < 58
  const frameTitle = !plan ? 'STUDY PLAN'
    : geo?.kind === 'reqs' ? `${tally.met} OF ${tally.all} REQUIREMENTS MET`
      : geo?.kind === 'week' ? `${upper(nextTerm.label)} · THE WEEK`
        : `${tally.total} OF ${required} CREDITS, TERM BY TERM`

  let frameBody = null
  if (plan === undefined) {
    frameBody = null
  } else if (!plan) {
    frameBody = <button type="button" className="cd-l cd-link st-start" onClick={start}>START A PLAN</button>
  } else if (geo.kind === 'terms') {
    frameBody = (
      <>
        {geo.ticks.map((c) => <span key={c} className="cd-l st-axis" style={{ top: geo.Y(c) - F.y0 - 7, left: 14 }}>{c}</span>)}
        <span className="cd-l st-axis is-req" style={{ top: geo.Y(required) - F.y0 - 7, left: 14 }}>{required}</span>
        <span className="cd-l cd-dim st-axis" style={{ top: geo.Y(required) - F.y0 - 24, left: 14 }}>TO GRADUATE</span>
        {!terms.length ? <span className="cd-l cd-dim st-axis" style={{ top: geo.P.y1 - F.y0 - 40, left: 62 }}>NO TERMS YET{editing ? '' : ' · EDIT TO ADD ONE'}</span> : null}
        {geo.cols.map((c) => {
          const on = c.t.id === (cur === 'next' ? nextTerm?.id : selTerm?.id)
          const top = HEAD + 20
          return (
            <button
              key={c.t.id}
              type="button"
              className={cx('st-col', `is-${c.ph}`, on && 'is-on')}
              style={{ left: c.c0 - F.x0, width: c.c1 - c.c0, top, bottom: 0 }}
              onClick={() => { setTermId(c.t.id); if (cur !== 'terms') pickMode('terms'); else buzz(4) }}
              onPointerEnter={hoverOn(c.t.id)}
              onPointerLeave={hoverOff}
              aria-pressed={on}
              aria-label={`${c.t.label || 'Untitled term'}: ${c.cr} credits, ${c.to} of ${required} after it`}
            >
              <span className="st-col__n" style={{ top: c.yTop - F.y0 - top - 26 }}>{c.cr}</span>
              <span className="cd-l st-col__label" style={{ top: geo.P.y1 - F.y0 - top + 14 }}>{footOf(c.t.label, narrow)}</span>
              <span className="cd-l st-col__sub" style={{ top: geo.P.y1 - F.y0 - top + 40 }}>
                {c.ph === 'now' ? 'NOW' : c.gpa != null ? c.gpa.toFixed(2) : narrow ? '' : '·'}
              </span>
            </button>
          )
        })}
      </>
    )
  } else if (geo.kind === 'reqs') {
    frameBody = geo.bands.map((b) => {
      const on = b.g.id === selGroup?.id
      const byCredits = !b.g.items.length
      const count = byCredits ? `${b.gs.cr.done + b.gs.cr.now} / ${b.gs.target || 0} CR` : `${b.gs.met} / ${b.gs.all}`
      const left = geo.P.x0 - 8
      const top = b.y0 - 6
      return (
        <button
          key={b.g.id}
          type="button"
          className={cx('st-band', on && 'is-on')}
          style={{ left: left - F.x0, top: top - F.y0, width: geo.P.x1 - geo.P.x0 + 16, height: b.y1 - b.y0 + 12 }}
          onClick={() => { setGroupId(b.g.id); buzz(4) }}
          onPointerEnter={hoverOn(b.g.id)}
          onPointerLeave={hoverOff}
          aria-pressed={on}
          aria-label={`${b.g.group || 'Untitled'}: ${count}`}
        >
          <span className="st-band__head">
            <span className="cd-l st-band__name">{upper(b.g.group || 'Untitled')}</span>
            <span className="cd-l cd-dim">{count}</span>
          </span>
          {b.tiles.map((u) => (
            <span key={u.key} className="st-tile" title={u.tip} style={{ left: u.x0 - left, top: u.y0 - top, width: geo.T, height: geo.T }} />
          ))}
        </button>
      )
    })
  } else {
    frameBody = (
      <>
        {WEEK.map((d, i) => (
          <span key={d.day} className="cd-l st-day" style={{ left: geo.P.x0 - F.x0 + i * geo.dw, width: geo.dw, top: geo.P.y0 - F.y0 - 24 }}>{upper(d.label)}</span>
        ))}
        {geo.hours.map((h) => <span key={h} className="cd-l st-axis" style={{ top: geo.Y(h) - F.y0 - 7, left: 14 }}>{clock(h)}</span>)}
        {geo.blocks.map((x) => (
          <div
            key={x.key}
            className={cx('st-blk', x.online && 'is-online')}
            style={{ left: x.x0 - F.x0 + 4, top: x.y0 - F.y0, width: x.x1 - x.x0 - 4, height: x.y1 - x.y0 }}
            title={`${x.c.title} · ${x.c.time || `${clock(x.a)}–${clock(x.b)}`}${x.c.mode ? ` · ${x.c.mode}` : ''}`}
          >
            <span className="st-blk__t">{x.c.title || x.c.code}</span>
            {x.y1 - x.y0 > 40 ? <span className="cd-l st-blk__time">{clock(x.a)}–{clock(x.b)}</span> : null}
          </div>
        ))}
      </>
    )
  }

  /* ------------------------------ the left column ------------------------------ */
  const names = useMemo(() => (plan ? reqNames(plan) : new Map()), [plan])
  const options = useMemo(() => {
    const out = []
    for (const g of plan?.requirements || []) {
      out.push({ id: g.id, label: g.group || 'untitled group', group: true })
      for (const it of g.items) out.push({ id: it.id, label: `${g.group ? `${g.group} · ` : ''}${it.name || 'untitled'}` })
    }
    return out
  }, [plan])

  const confirmRow = (key, text, yes, onYes) => (
    <Reveal open={confirming === key}>
      <div className="st-confirm" role="alert">
        <p className="cd-brief__line">{text}</p>
        <div className="cd-k st-acts">
          <button type="button" className="cd-l cd-late st-quiet" onClick={onYes}>{yes}</button>
          <button type="button" className="cd-l cd-link" onClick={() => setConfirming(null)}>KEEP</button>
        </div>
      </div>
    </Reveal>
  )

  let leftTitle = 'Study plan'
  let leftSub = 'READING…'
  let leftBody = null

  if (plan === null) {
    leftTitle = 'No study plan yet'
    leftSub = 'TYPE IN YOUR TERMS, COURSES AND REQUIREMENTS. CREDITS, GPA AND WHAT IS MET ADD THEMSELVES UP.'
    leftBody = <div className="cd-k st-acts"><button type="button" className="cd-l cd-link" onClick={start}>START A PLAN</button></div>
  } else if (plan && cur === 'terms') {
    if (!selTerm) {
      leftTitle = 'No terms yet'
      leftSub = 'ADD EACH SEMESTER AND THE COURSES IN IT.'
      leftBody = editing ? <div className="cd-k st-acts"><button type="button" className="cd-l cd-link" onClick={addTerm}>+ {upper(nextLabel(null, nowTs))}</button></div> : null
    } else {
      const t = selTerm
      const ph = phaseOf(t)
      const row = geo?.kind === 'terms' ? geo.cols.find((c) => c.t.id === t.id) : null
      const gpa = termGpa(t)
      leftTitle = t.label || 'Untitled term'
      leftSub = (
        <>
          <span className="cd-bright">{PH_WORD[ph]}</span>
          {` · ${row?.cr ?? 0} CR${gpa != null ? ` · GPA ${gpa.toFixed(2)}` : ''} · ${row?.to ?? 0}/${required} AFTER${t.campus ? ` · ${upper(t.campus)}` : ''}`}
        </>
      )
      leftBody = editing ? (
        <TermEditor
          key={t.id}
          t={t}
          terms={terms}
          names={names}
          options={options}
          edit={edit}
          fresh={fresh}
          setFresh={setFresh}
          onAddTerm={addTerm}
          nextName={nextLabel(terms[terms.length - 1]?.label, nowTs)}
          onRemove={() => setConfirming(`t:${t.id}`)}
          confirm={confirmRow(
            `t:${t.id}`,
            `Remove ${t.label || 'this term'}${t.courses.length ? ` and its ${t.courses.length} course${t.courses.length === 1 ? '' : 's'}` : ''}?`,
            'REMOVE TERM',
            () => { edit((p) => { p.terms = p.terms.filter((x) => x.id !== t.id) }); setConfirming(null); setTermId(null) },
          )}
        />
      ) : (
        <>
          {t.courses.length ? t.courses.map((c) => {
            const counts = c.reqs.map((id) => names.get(id)).filter(Boolean)
            const tags = counts.length ? counts : c.counts ? [c.counts] : []
            const meta = [c.code, `${c.cr} CR`, ...tags.slice(0, 2)].filter(Boolean).map(upper).join(' · ') + (tags.length > 2 ? ` +${tags.length - 2}` : '')
            return (
              <div key={c.id} className={cx('fs-row st-row', !creditOf(c) && 'is-void')} title={tags.length ? `Counts toward ${tags.join(', ')}` : undefined}>
                <span className={cx('st-dot', `is-${ph}`)} />
                <span className="fs-row__t">
                  <span className="fs-row__title">{c.title || c.code || 'Untitled course'}</span>
                  <span className="cd-l fs-row__meta">{meta}</span>
                </span>
                <span className={cx('cd-l fs-row__when st-grade', gradeBand(c.grade))}>{c.grade || (c.tbd ? 'TBD' : '—')}</span>
              </div>
            )
          }) : <p className="fs-none">No courses in this term yet.</p>}
        </>
      )
    }
  } else if (plan && cur === 'reqs') {
    if (!selGroup) {
      leftTitle = 'No requirements yet'
      leftSub = 'ADD YOUR CORE, MAJOR AND MINOR, THEN MARK WHICH COURSES COUNT TOWARD EACH.'
      leftBody = <div className="cd-k st-acts"><button type="button" className="cd-l cd-link" onClick={() => { if (!editing) setEditing(true); addGroup() }}>+ GROUP</button></div>
    } else {
      const g = selGroup
      const gs = tally.groups.get(g.id)
      const byCredits = !g.items.length
      leftTitle = g.group || 'Untitled group'
      leftSub = (
        <>
          <span className="cd-bright">{byCredits ? `${gs.cr.done + gs.cr.now} OF ${gs.target || 0} CR` : `${gs.met} OF ${gs.all} MET`}</span>
          {gs.target && !byCredits ? ` · ${gs.cr.done + gs.cr.now} OF ${gs.target} CR` : ''}
        </>
      )
      leftBody = editing ? (
        <GroupEditor
          key={g.id}
          g={g}
          tally={tally}
          edit={edit}
          fresh={fresh}
          setFresh={setFresh}
          onAddGroup={addGroup}
          onRemove={() => (g.items.length ? setConfirming(`g:${g.id}`) : edit((p) => { p.requirements = p.requirements.filter((x) => x.id !== g.id); unlink(p, new Set([g.id])) }))}
          confirm={confirmRow(
            `g:${g.id}`,
            `Remove ${g.group || 'this group'} and its ${g.items.length} requirement${g.items.length === 1 ? '' : 's'}?`,
            'REMOVE GROUP',
            () => {
              const ids = new Set([g.id, ...g.items.map((i) => i.id)])
              edit((p) => { p.requirements = p.requirements.filter((x) => x.id !== g.id); unlink(p, ids) })
              setConfirming(null)
              setGroupId(null)
            },
          )}
        />
      ) : (
        <>
          {g.items.map((it) => {
            const st = tally.items.get(it.id)
            const by = [byText(st.courses), it.met && !st.courses.length && !it.note ? 'met another way' : '', it.note].filter(Boolean).join(' — ')
            return (
              <div key={it.id} className="fs-row st-row" title={STATUS_LABEL[st.status]}>
                <span className={cx('st-dot', `is-${st.status}`)} />
                <span className="fs-row__t">
                  <span className="fs-row__title">{it.name || 'untitled'}</span>
                  <span className="cd-l fs-row__meta">{upper(by || STATUS_LABEL[st.status])}</span>
                </span>
                <span className={cx('cd-l fs-row__when', st.status === 'done' && 'cd-bright')}>{st.need > 1 ? `${st.have}/${st.need}` : st.status === 'done' ? 'MET' : ''}</span>
              </div>
            )
          })}
          {byCredits ? <p className="fs-none">{gs.cr.done} done · {gs.cr.now} this term · {gs.cr.planned} planned</p> : null}
        </>
      )
    }
  } else if (plan && cur === 'next') {
    const reg = plan.registration
    const backups = plan.backups || []
    leftTitle = nextTerm?.label || reg?.term || 'Next term'
    leftSub = [reg?.items?.length ? `${reg.items.length} TO REGISTER` : null, nextTerm?.campus ? upper(nextTerm.campus) : null, backups.length ? `${backups.length} WITH BACKUPS` : null].filter(Boolean).join(' · ') || 'AS PLANNED'
    leftBody = (
      <>
        {reg?.items?.length ? reg.items.map((it) => {
          const w = whenOf(it.date, nowTs)
          return (
            <div key={it.code} className="fs-row st-row">
              <span className={cx('st-dot', w.tone === 'ok' ? 'is-done' : w.tone === 'soon' ? 'is-now' : 'is-planned')} />
              <span className="fs-row__t">
                <span className="fs-row__title">{it.title}</span>
                <span className="cd-l fs-row__meta">{[it.code, it.when, it.note, it.odds ? `${it.odds} odds` : null].filter(Boolean).map(upper).join(' · ')}</span>
              </span>
              <span className={cx('cd-l fs-row__when', w.tone !== 'idle' && 'cd-bright')}>{upper(w.text)}</span>
            </div>
          )
        }) : null}
        {reg?.warning ? <p className="fs-none cd-late">{reg.warning}</p> : null}
        {backups.map((b) => (
          <div key={b.for}>
            <div className="cd-k fs-subhead"><span className="cd-l cd-bright">IF {upper(b.for)} FILLS</span><span className="cd-l cd-dim">{upper(b.slot)}</span></div>
            {b.options.map((o) => (
              <div key={o.code} className="fs-row st-row">
                <span className={cx('st-dot', /best/i.test(o.note) ? 'is-done' : 'is-planned')} />
                <span className="fs-row__t">
                  <span className="fs-row__title">{o.title}</span>
                  <span className="cd-l fs-row__meta">{[o.time, o.code, o.classNo ? `#${o.classNo}` : null].filter(Boolean).map(upper).join(' · ')}</span>
                  {o.note ? <span className="st-note">{o.note}</span> : null}
                </span>
                <span />
              </div>
            ))}
          </div>
        ))}
        {geo?.kind === 'week' && geo.loose.length ? (
          <>
            <div className="cd-k fs-subhead"><span className="cd-l cd-bright">ALSO</span><span className="cd-l cd-dim">NO SET MEETINGS</span></div>
            {geo.loose.map((c) => (
              <div key={c.id} className="fs-row st-row">
                <span className="st-dot is-planned" />
                <span className="fs-row__t"><span className="fs-row__title">{c.title}</span><span className="cd-l fs-row__meta">{upper(c.time)}</span></span>
                <span />
              </div>
            ))}
          </>
        ) : null}
      </>
    )
  }

  /* ------------------------------ the right column ------------------------------ */
  let right = null
  if (plan) {
    const s = plan.student || {}
    const { credits } = tally
    const secured = credits.done + credits.now
    const spare = tally.total - required
    const pct = (v) => `${Math.max(0, Math.min(100, (v / Math.max(required, tally.total, 1)) * 100))}%`
    const series = gpaSeries(plan)
    const last = series[series.length - 1]
    const prev = series[series.length - 2]
    const items = plan.openItems || []
    const openLeft = items.filter((it) => !it.done).length
    const rules = plan.rules || []
    right = (
      <>
        <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">DEGREE</span><span className="cd-l cd-dim">{upper(s.standing)}</span></div>
        <div className="fs-scroll st-right">
          {editing ? <DegreeForm plan={plan} edit={edit} /> : [['PROGRAM', s.program], ['SCHOOL', s.home], ['MINOR', s.minor], ['GRADUATING', s.graduation]].filter(([, v]) => v).map(([k, v]) => (
            <div key={k} className="cd-k st-kv"><span className="cd-l cd-dim">{k}</span><span className="st-kv__v" title={v}>{v}</span></div>
          ))}

          <div className="cd-k fs-subhead"><span className="cd-l cd-bright">CREDITS</span><span className="cd-l">{secured} / {required}</span></div>
          <div className="st-meter" role="img" aria-label={`${secured} of ${required} credits: ${credits.done} earned, ${credits.now} this term, ${credits.planned} planned`}>
            <i className="is-done" style={{ width: pct(credits.done) }} />
            <i className="is-now" style={{ width: pct(credits.now) }} />
            <i className="is-planned" style={{ width: pct(credits.planned) }} />
          </div>
          <div className="cd-k"><span className="cd-l cd-dim">EARNED</span><span className="cd-l">{credits.done}</span></div>
          <div className="cd-k"><span className="cd-l cd-dim">THIS TERM</span><span className="cd-l">{credits.now}</span></div>
          <div className="cd-k"><span className="cd-l cd-dim">PLANNED</span><span className="cd-l">{credits.planned}</span></div>
          <div className="cd-k"><span className="cd-l cd-dim">{spare >= 0 ? 'TO SPARE' : 'SHORT'}</span><span className={cx('cd-l', spare < 0 && 'cd-late')}>{Math.abs(spare)}</span></div>

          <div className="cd-k fs-subhead">
            <span className="cd-l cd-bright">GPA</span>
            <span className="cd-l">
              {last ? last.cum.toFixed(3) : '—'}
              {last && prev ? <span className="cd-dim"> {last.cum >= prev.cum ? '▲' : '▼'} {Math.abs(last.cum - prev.cum).toFixed(3)}</span> : null}
            </span>
          </div>
          {series.length ? series.map((p) => (
            <button key={p.id} type="button" className={cx('cd-k st-gpa', cur === 'terms' && selTerm?.id === p.id && 'is-on')} onClick={() => { setTermId(p.id); if (cur !== 'terms') pickMode('terms') }}>
              <span className="cd-l st-gpa__t">{upper(p.label)}</span>
              <span className="cd-l">{p.term.toFixed(2)}<span className="cd-dim"> · {p.cum.toFixed(2)}</span></span>
            </button>
          )) : <p className="fs-none">Nothing graded yet. Mark a term done and give its courses grades.</p>}

          {items.length ? (
            <>
              <div className="cd-k fs-subhead"><span className="cd-l cd-bright">TO CONFIRM</span><span className="cd-l cd-dim">{openLeft ? `${openLeft} OPEN` : 'ALL CONFIRMED'}</span></div>
              {items.map((it) => (
                <button key={it.id} type="button" className={cx('st-check', it.done && 'is-done')} role="checkbox" aria-checked={!!it.done} onClick={() => toggleItem(it.id)}>
                  <span className="st-check__box" aria-hidden="true" />
                  <span className="st-check__t">{it.text}</span>
                </button>
              ))}
            </>
          ) : null}
          {rules.length ? <Rules rules={rules} /> : null}

          <div className="cd-k st-acts">
            <button type="button" className="cd-l st-quiet" onClick={download}>DOWNLOAD</button>
            <button type="button" className="cd-l st-quiet st-danger" onClick={() => setConfirming('plan')}>DELETE PLAN</button>
          </div>
          {confirmRow('plan', 'Delete the whole study plan — every term, course and requirement? This cannot be undone.', 'DELETE PLAN', remove)}
        </div>
      </>
    )
  }

  return (
    <div className={`cd st ${field.cls}`} {...field.rootProps}>
      {field.chrome}

      <div className="fs-frame" style={{ left: F.x0, top: F.y0, width: FW, height: F.y1 - F.y0 }} data-ground="">
        <div className="fs-frame__head">
          <span className="cd-l cd-bright st-head__t">{frameTitle}</span>
          {plan ? (
            <span className="cd-toggles">
              {modes.map(([m, label]) => (
                <button key={m} type="button" className={cx('cd-l cd-toggle', cur === m && 'is-on')} aria-pressed={cur === m} onClick={() => pickMode(m)}>{label}</button>
              ))}
            </span>
          ) : null}
        </div>
        {frameBody}
      </div>

      <section className="cd-ui cd-side fs-col" style={L.left} aria-label="Study plan">
        <div className="cd-k cd-keys__head">
          <span className="cd-l cd-bright">STUDY PLAN</span>
          {plan ? (
            <span className="st-headacts">
              {editing ? <span className={cx('cd-l', saving === 'error' ? 'cd-late' : 'cd-dim')} aria-live="polite">{savedText}</span> : null}
              <button type="button" className="cd-l cd-link" onClick={editing ? finish : () => setEditing(true)}>{editing ? 'DONE' : 'EDIT'}</button>
            </span>
          ) : null}
        </div>
        <h1 key={`h${cur}-${selTerm?.id ?? ''}-${selGroup?.id ?? ''}`} className="cd-brief__hi st-title fs-swap">{leftTitle}</h1>
        <p className="cd-l fs-sub">{leftSub}</p>
        <div key={`b${cur}-${selTerm?.id ?? ''}-${selGroup?.id ?? ''}-${editing ? 'e' : ''}`} className="fs-scroll fs-swap">
          {leftBody}
          <Reveal open={!!error}><p className="fs-none cd-late">{error}</p></Reveal>
          {L.portrait && right ? <div className="fs-portrait-right">{right}</div> : null}
        </div>
      </section>

      {L.right && right ? <section className="cd-ui cd-side fs-col" style={L.right} aria-label="The degree">{right}</section> : null}
    </div>
  )
}

/* The planning rules, folded under what is to confirm. */
function Rules({ rules }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="cd-k st-acts">
        <button type="button" className="cd-l st-quiet" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {rules.length} PLANNING {rules.length === 1 ? 'RULE' : 'RULES'} {open ? '−' : '+'}
        </button>
      </div>
      <Reveal open={open}><ul className="st-rules">{rules.map((r) => <li key={r}>{r}</li>)}</ul></Reveal>
    </>
  )
}

/* --------------------------------------------------------------------------
   the editor: one form at a time, in the left column
   -------------------------------------------------------------------------- */

function DegreeForm({ plan, edit }) {
  const s = plan.student
  const set = (k) => (e) => {
    const v = e.target.value
    edit((p) => { p.student[k] = v })
  }
  return (
    <div className="st-form">
      <label className="st-f"><span className="cd-l cd-dim">PROGRAM</span><input className="st-in" value={s.program ?? ''} onChange={set('program')} placeholder="Computer Science, BS" /></label>
      <label className="st-f"><span className="cd-l cd-dim">SCHOOL</span><input className="st-in" value={s.home ?? ''} onChange={set('home')} placeholder="NYU Shanghai" /></label>
      <label className="st-f"><span className="cd-l cd-dim">MINOR</span><input className="st-in" value={s.minor ?? ''} onChange={set('minor')} placeholder="Business" /></label>
      <label className="st-f"><span className="cd-l cd-dim">GRADUATING</span><input className="st-in" value={s.graduation ?? ''} onChange={set('graduation')} placeholder="Spring 2028" /></label>
      <label className="st-f"><span className="cd-l cd-dim">STANDING</span><input className="st-in" value={s.standing ?? ''} onChange={set('standing')} placeholder="Junior" /></label>
      <label className="st-f">
        <span className="cd-l cd-dim">CREDITS TO GRADUATE</span>
        <input
          className="st-in"
          type="number"
          min="0"
          inputMode="numeric"
          value={plan.credits.required ?? ''}
          onChange={(e) => { const v = toNum(e.target.value); edit((p) => { p.credits.required = v }) }}
        />
      </label>
    </div>
  )
}

function TermEditor({ t, names, options, edit, fresh, setFresh, onAddTerm, nextName, onRemove, confirm }) {
  const find = (p) => p.terms.find((x) => x.id === t.id)
  const findCourse = (p, id) => find(p).courses.find((x) => x.id === id)
  const setTerm = (k) => (e) => {
    const v = e.target.value
    edit((p) => { find(p)[k] = v })
  }
  const addCourse = () => {
    const id = uid()
    edit((p) => { find(p).courses.push({ id, code: '', title: '', cr: 4, grade: '', reqs: [] }) })
    setFresh(id)
  }

  return (
    <>
      <div className="st-form">
        <label className="st-f"><span className="cd-l cd-dim">TERM</span><input className="st-in st-in--big" value={t.label} placeholder="Fall 2026" autoFocus={fresh === t.id} onChange={setTerm('label')} /></label>
        <label className="st-f"><span className="cd-l cd-dim">CAMPUS</span><input className="st-in" value={t.campus} placeholder="Campus" onChange={setTerm('campus')} /></label>
        <div className="st-f st-f--row">
          <span className="cd-l cd-dim">STATUS</span>
          <span className="cd-toggles">
            {STATUS_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={cx('cd-l cd-toggle', t.status === o.value && 'is-on')}
                aria-pressed={t.status === o.value}
                onClick={() => edit((p) => {
                  /* Only one term can be the current one. */
                  if (o.value === 'current') for (const x of p.terms) if (x.status === 'current') x.status = 'done'
                  find(p).status = o.value
                })}
              >
                {upper(o.label)}
              </button>
            ))}
          </span>
        </div>
      </div>

      {t.courses.map((c) => (
        <div key={c.id} className={cx('st-ed', !creditOf(c) && 'is-void')}>
          <div className="st-ed__row">
            <input
              className="st-in st-in--code"
              value={c.code ?? ''}
              placeholder="CODE"
              aria-label="Course code"
              autoFocus={fresh === c.id}
              onChange={(e) => { const v = e.target.value; edit((p) => { findCourse(p, c.id).code = v }) }}
            />
            <input
              className="st-in st-in--num"
              type="number"
              min="0"
              inputMode="numeric"
              value={c.cr ?? ''}
              aria-label="Credits"
              onChange={(e) => { const v = toNum(e.target.value); edit((p) => { findCourse(p, c.id).cr = v }) }}
            />
            <span className="cd-l cd-dim st-unit">CR</span>
            <PointSelect
              className="st-grade-pick"
              value={c.grade || 'none'}
              label="Grade"
              options={GRADE_HINTED}
              width={150}
              align="end"
              onChange={(v) => {
                edit((p) => {
                  const x = findCourse(p, c.id)
                  x.grade = v === 'none' ? '' : v
                  if (x.noCredit && v !== 'W') delete x.noCredit
                })
              }}
            />
            <button
              type="button"
              className="st-x"
              aria-label={`Remove ${c.code || c.title || 'course'}`}
              onClick={() => edit((p) => { find(p).courses = find(p).courses.filter((x) => x.id !== c.id) })}
            >
              ×
            </button>
          </div>
          <input
            className="st-in"
            value={c.title ?? ''}
            placeholder="Course title"
            aria-label="Course title"
            onChange={(e) => { const v = e.target.value; edit((p) => { findCourse(p, c.id).title = v }) }}
            onKeyDown={(e) => { if (e.key === 'Enter') addCourse() }}
          />
          <div className="st-chips">
            {c.reqs.filter((id) => names.has(id)).map((id) => (
              <button
                key={id}
                type="button"
                className="cd-l st-chip"
                title="Stop counting it toward this"
                onClick={() => edit((p) => { const x = findCourse(p, c.id); x.reqs = x.reqs.filter((r) => r !== id) })}
              >
                {upper(names.get(id))} ×
              </button>
            ))}
            {options.length ? (
              <PointSelect
                menu
                multi
                label="Counts toward"
                placeholder={c.reqs.length ? '+' : '+ COUNTS TOWARD'}
                width={280}
                options={options.map((o) => ({ value: o.id, label: o.label, group: o.group, hint: o.group ? 'AS A WHOLE' : null, on: c.reqs.includes(o.id) }))}
                onChange={(id) => edit((p) => {
                  const x = findCourse(p, c.id)
                  x.reqs = x.reqs.includes(id) ? x.reqs.filter((r) => r !== id) : [...x.reqs, id]
                })}
              />
            ) : <span className="cd-l cd-dim">NO REQUIREMENTS YET</span>}
          </div>
        </div>
      ))}

      <div className="cd-k st-acts">
        <button type="button" className="cd-l cd-link" onClick={addCourse}>+ COURSE</button>
        <button type="button" className="cd-l st-quiet" onClick={onAddTerm}>+ {upper(nextName)}</button>
        <button type="button" className="cd-l st-quiet st-danger" onClick={onRemove}>REMOVE TERM</button>
      </div>
      {confirm}
    </>
  )
}

function GroupEditor({ g, tally, edit, fresh, setFresh, onAddGroup, onRemove, confirm }) {
  const find = (p) => p.requirements.find((x) => x.id === g.id)
  const findItem = (p, id) => find(p).items.find((x) => x.id === id)
  const addItem = () => {
    const id = uid()
    edit((p) => { find(p).items.push({ id, name: '' }) })
    setFresh(id)
  }
  const removeItem = (id) => edit((p) => {
    find(p).items = find(p).items.filter((x) => x.id !== id)
    unlink(p, new Set([id]))
  })

  return (
    <>
      <div className="st-form">
        <label className="st-f"><span className="cd-l cd-dim">GROUP</span><input className="st-in st-in--big" value={g.group} placeholder="e.g. Major" autoFocus={fresh === g.id} onChange={(e) => { const v = e.target.value; edit((p) => { find(p).group = v }) }} /></label>
        <label className="st-f" title="Credits this group needs, if it is counted in credits (e.g. 32 for electives)">
          <span className="cd-l cd-dim">CREDITS NEEDED · IF COUNTED IN CREDITS</span>
          <input className="st-in" type="number" min="0" inputMode="numeric" value={g.credits ?? ''} placeholder="—" onChange={(e) => { const v = toNum(e.target.value); edit((p) => { find(p).credits = v }) }} />
        </label>
      </div>

      {g.items.map((it) => {
        const st = tally.items.get(it.id)
        const by = byText(st.courses)
        return (
          <div key={it.id} className="st-ed">
            <div className="st-ed__row">
              <span className={cx('st-dot', `is-${st.status}`)} />
              <input
                className="st-in"
                value={it.name}
                placeholder="e.g. Data Structures"
                aria-label="Requirement"
                autoFocus={fresh === it.id}
                onChange={(e) => { const v = e.target.value; edit((p) => { findItem(p, it.id).name = v }) }}
                onKeyDown={(e) => { if (e.key === 'Enter') addItem() }}
              />
              <span className="cd-l cd-dim st-unit">×</span>
              <input
                className="st-in st-in--num"
                type="number"
                min="1"
                inputMode="numeric"
                value={it.need ?? 1}
                aria-label="Courses it takes"
                title="How many courses it takes"
                onChange={(e) => { const v = toNum(e.target.value); edit((p) => { findItem(p, it.id).need = v }) }}
              />
              <button
                type="button"
                className={cx('cd-l st-met', it.met && 'is-on')}
                aria-pressed={!!it.met}
                title="Met another way — placement, transfer credit, a waiver"
                onClick={() => edit((p) => { const x = findItem(p, it.id); x.met = !x.met })}
              >
                MET
              </button>
              <button type="button" className="st-x" aria-label={`Remove ${it.name || 'requirement'}`} onClick={() => removeItem(it.id)}>×</button>
            </div>
            <span className="st-ed__by">
              {by || (it.met ? 'met another way' : 'no course counts toward it yet')}
              {st.need > 1 ? ` · ${st.have}/${st.need}` : ''}
            </span>
          </div>
        )
      })}

      <div className="cd-k st-acts">
        <button type="button" className="cd-l cd-link" onClick={addItem}>+ REQUIREMENT</button>
        <button type="button" className="cd-l st-quiet" onClick={onAddGroup}>+ GROUP</button>
        <button type="button" className="cd-l st-quiet st-danger" onClick={onRemove}>REMOVE GROUP</button>
      </div>
      {confirm}
    </>
  )
}
