/**
 * CaseFiles — the case screen, and the app's real CRUD surface.
 *
 * Full screen, as every screen of points is (ui/Field.jsx):
 *   - the frame draws the open case's structure in points: the case, its
 *     sub-cases, their entries and the entries' subtasks, left to right, each
 *     on a dotted rule with its name over it. Picking one in the frame picks
 *     it in the list.
 *   - the left column is the case's entries: log one, filter them, and pick
 *     one to close it, date it, set its priority, put it on today's to-do,
 *     give it subtasks, file it under another entry, or delete it.
 *   - the right column is every case, grouped by folder, with what can be done
 *     to the open one and how it stands.
 *
 * Writes go through src/lib/api.js and are followed by the parent's
 * `onMutate()` refetch. Row-level writes are optimistic, but the optimism is
 * always released — on success the overlay is dropped once the refetch has
 * landed, on failure it is dropped immediately and the error surfaces. A failed
 * write never leaves a lie on screen.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { caseColor, FOLDERS_CHANGED } from '../ui/nav.js'
import { buildGraph } from '../lib/graph.js'
import api from '../lib/api.js'
import { onRemoteChange } from '../lib/live.js'
import { toggleToday, useToday } from '../lib/today.js'
import { caseStats, dayDiff, globalStats, recommendations, statusTone, urgencyTone } from '../lib/metrics.js'
import { roundLayout, useField, useLattice } from '../ui/Field.jsx'
import { buzz } from '../ui/ScreenRuler.jsx'
import { PointDate, PointSelect, Reveal } from '../ui/Points.jsx'

// The key for "no folder": the unfiled cases, shown as a group of their own.
const LOOSE = '__unfiled'

const PRIORITIES = ['low', 'normal', 'high']
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 }
const FILTERS = [['all', 'ALL'], ['open', 'OPEN'], ['overdue', 'LATE'], ['done', 'CLOSED']]
const SORTS = [['due', 'BY DUE'], ['priority', 'BY PRIORITY'], ['newest', 'NEWEST']]
const WEEKDAY = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']

function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

function toMs(value) {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  if (Number.isFinite(n)) return n
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

const upper = (s) => String(s || '').toUpperCase()
const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

/* A date input's value, and back: local midnight, as the date picker gave. */
function isoOf(ms) {
  if (ms === null) return ''
  const d = new Date(ms)
  const two = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}
function fromIso(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || '')
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null
}

/* When, in a row's right-hand corner: "3D LATE", "TODAY", "FRI", "12 MAR". */
function whenOf(due, now, completed) {
  if (completed) return { text: 'CLOSED', tone: 'done' }
  if (due === null) return { text: '—', tone: 'none' }
  const d = dayDiff(due, now)
  if (!Number.isFinite(d)) return { text: '—', tone: 'none' }
  if (d < 0) return { text: `${-d}D LATE`, tone: 'late' }
  if (d === 0) return { text: 'TODAY', tone: 'soon' }
  if (d === 1) return { text: 'TOMORROW', tone: 'soon' }
  if (d < 7) return { text: WEEKDAY[new Date(due).getDay()], tone: 'near' }
  return { text: upper(shortDate(due)), tone: 'far' }
}

/**
 * Cases in tree order: roots by sortOrder, each followed by its children.
 * Cycles and orphans are tolerated — this data comes off the wire.
 */
function orderCases(projects) {
  const list = Array.isArray(projects) ? projects.filter(Boolean) : []
  const byParent = new Map()
  const ids = new Set()
  for (const p of list) ids.add(p.id)
  for (const p of list) {
    const key = p.parentId !== null && p.parentId !== undefined && ids.has(p.parentId) ? p.parentId : null
    if (!byParent.has(key)) byParent.set(key, [])
    byParent.get(key).push(p)
  }
  for (const arr of byParent.values()) {
    arr.sort((a, b) => {
      const sa = Number.isFinite(a.sortOrder) ? a.sortOrder : 0
      const sb = Number.isFinite(b.sortOrder) ? b.sortOrder : 0
      if (sa !== sb) return sa - sb
      return String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
    })
  }
  const seen = new Set()
  const out = []
  const walk = (key, depth) => {
    for (const p of byParent.get(key) || []) {
      if (seen.has(p.id)) continue
      seen.add(p.id)
      out.push({ project: p, depth })
      if (depth < 4) walk(p.id, depth + 1)
    }
  }
  walk(null, 0)
  for (const p of list) {
    if (seen.has(p.id)) continue
    seen.add(p.id)
    out.push({ project: p, depth: 0 })
  }
  return out
}

/** siblings of a case, in the order the server will move it through. */
function siblingIndex(ordered, id) {
  const self = ordered.find((o) => o.project.id === id)
  if (!self) return { index: -1, count: 0 }
  const parent = self.project.parentId ?? null
  const sibs = ordered.filter((o) => (o.project.parentId ?? null) === parent)
  return { index: sibs.findIndex((o) => o.project.id === id), count: sibs.length }
}

/* --------------------------------------------------------------------------
   the frame: the case's structure, in points
   -------------------------------------------------------------------------- */

const HEAD = 40
const CW = 236   // a column, in layout px: a node and the name beside it
const RH = 46    // a row
const KNOT = { case: 12, subcase: 9, entry: 6, subtask: 4 }
const TONE_A = { structure: 0.85, overdue: 0.95, urgent: 0.85, soon: 0.75, normal: 0.6, done: 0.2 }

/* A tidy tree, left to right: leaves take the next row, a parent sits level
   with the middle of its children, so no two lines ever cross. */
function flowGeo(F, graph) {
  const nodes = graph.nodes
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const kids = new Map()
  const parentOf = new Map()
  for (const l of graph.links) {
    if (l.tier === 'mesh' || !byId.has(l.source) || !byId.has(l.target) || parentOf.has(l.target)) continue
    if (!kids.has(l.source)) kids.set(l.source, [])
    kids.get(l.source).push(l.target)
    parentOf.set(l.target, l.source)
  }
  const pos = new Map()
  const seen = new Set()
  let row = 0
  let maxD = 0
  const place = (id, d) => {
    if (seen.has(id)) return null
    seen.add(id)
    maxD = Math.max(maxD, d)
    let a = Infinity
    let b = -Infinity
    for (const c of kids.get(id) || []) {
      const y = place(c, d + 1)
      if (y === null) continue
      a = Math.min(a, y)
      b = Math.max(b, y)
    }
    const r = Number.isFinite(a) ? (a + b) / 2 : row++
    pos.set(id, { d, r })
    return r
  }
  for (const n of nodes) if (!parentOf.has(n.id)) place(n.id, 0)
  for (const n of nodes) if (!pos.has(n.id)) pos.set(n.id, { d: 0, r: row++ })

  const rows = Math.max(1, row)
  const cols = maxD + 1
  const A = { x0: F.x0 + 30, x1: F.x1 - 24, y0: F.y0 + HEAD + 34, y1: F.y1 - 26 }
  const s = Math.min(1, (A.x1 - A.x0) / (cols * CW), (A.y1 - A.y0) / (rows * RH))
  const ox = A.x0 + ((A.x1 - A.x0) - cols * CW * s) / 2
  const oy = A.y0 + ((A.y1 - A.y0) - rows * RH * s) / 2
  const at = (id) => {
    const p = pos.get(id)
    return [ox + p.d * CW * s, oy + (p.r + 0.5) * RH * s]
  }
  const labelW = Math.max(40, CW * s - 30)

  const lines = []
  const patches = []
  const nodesOut = []
  const marks = nodes.map((n) => {
    const [x, y] = at(n.id)
    const k = Math.max(3, KNOT[n.kind] * Math.max(0.6, s))
    const a = TONE_A[n.tone] ?? 0.6
    patches.push({ x0: x - k / 2, y0: y - k / 2, x1: x + k / 2, y1: y + k / 2, a, per: n.tone === 'done' ? 3 : 1.4, cap: 200, key: `k${n.id}` })
    if (n.kind === 'case' || n.kind === 'subcase') nodesOut.push([x, y, `n${n.id}`])
    const ch = kids.get(n.id) || []
    if (ch.length) {
      const ys = ch.map((c) => at(c)[1])
      const cx0 = at(ch[0])[0]
      const xm = cx0 - Math.min(22, CW * s * 0.14)
      lines.push({ x0: x + k / 2 + 2, y0: y, x1: xm, y1: y, a: 0.42, gap: 2, key: `h${n.id}` })
      const lo = Math.min(y, ...ys)
      const hi = Math.max(y, ...ys)
      if (hi - lo > 1) lines.push({ x0: xm, y0: lo, x1: xm, y1: hi, a: 0.34, gap: 2.2, key: `v${n.id}` })
      for (const c of ch) {
        const [cx, cy] = at(c)
        const tier = byId.get(c).kind === 'subtask' ? 0.26 : 0.38
        lines.push({ x0: xm, y0: cy, x1: cx - KNOT[byId.get(c).kind] * Math.max(0.6, s) / 2 - 3, y1: cy, a: tier, gap: tier < 0.3 ? 2.8 : 2.2, key: `b${c}` })
      }
    } else {
      const len = Math.min(labelW, 7 * Math.min(32, n.label.length) + 8)
      lines.push({ x0: x + k / 2 + 3, y0: y, x1: x + k / 2 + 3 + len, y1: y, a: n.tone === 'done' ? 0.14 : 0.24, gap: 2.6, key: `u${n.id}` })
    }
    return { n, x, y, k }
  })
  return { marks, s, labelW, lines, nodes: nodesOut, patches }
}

/* --------------------------------------------------------------------------
   the screen
   -------------------------------------------------------------------------- */

export function CaseFiles({ projects, now, activeCaseId, onSelectCase, onMutate, onGo }) {
  const list = useMemo(() => (Array.isArray(projects) ? projects.filter(Boolean) : []), [projects])
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now()

  /* ---- folders ---- */
  const [folders, setFolders] = useState([])
  const loadFolders = useCallback(async () => {
    try {
      const got = await api.listCaseFolders()
      setFolders(got)
      // The sidebar groups its cases by these folders too: keep it in step.
      window.dispatchEvent(new CustomEvent(FOLDERS_CHANGED, { detail: got }))
    } catch {
      // A folder list that will not load must not take the screen with it.
      setFolders([])
    }
  }, [])
  useEffect(() => { loadFolders() }, [loadFolders])
  useEffect(() => onRemoteChange(loadFolders), [loadFolders])

  const ordered = useMemo(() => orderCases(list), [list])
  const roots = useMemo(() => ordered.filter(({ depth }) => depth === 0), [ordered])
  const activeId = useMemo(() => {
    if (roots.some(({ project }) => project.id === activeCaseId)) return activeCaseId
    const found = list.find((p) => p.id === activeCaseId)
    if (found?.parentId != null && roots.some(({ project }) => project.id === found.parentId)) return found.parentId
    return roots.length ? roots[0].project.id : null
  }, [list, roots, activeCaseId])
  const activeCase = useMemo(() => list.find((p) => p.id === activeId) || null, [list, activeId])

  /* ---- write plumbing ---- */
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(0)
  const [patches, setPatches] = useState({})
  const [removed, setRemoved] = useState([])
  const alive = useRef(true)
  const timers = useRef([])
  useEffect(() => () => {
    alive.current = false
    for (const id of timers.current) clearTimeout(id)
    timers.current = []
  }, [])
  const later = useCallback((fn) => {
    const id = setTimeout(() => {
      timers.current = timers.current.filter((t) => t !== id)
      if (alive.current) fn()
    }, 0)
    timers.current.push(id)
  }, [])

  const write = useCallback(async (fn) => {
    setError(null)
    setBusy((b) => b + 1)
    try {
      const result = await fn()
      if (onMutate) await onMutate()
      return { ok: true, result }
    } catch (err) {
      if (alive.current) setError(err && err.message ? err.message : 'the write failed.')
      return { ok: false, error: err }
    } finally {
      if (alive.current) setBusy((b) => b - 1)
    }
  }, [onMutate])

  const dropPatch = useCallback((taskId) => {
    setPatches((prev) => {
      const key = String(taskId)
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }, [])
  const patchTask = useCallback(async (taskId, patch) => {
    const key = String(taskId)
    setPatches((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), ...patch } }))
    const res = await write(() => api.updateTask(taskId, patch))
    if (res.ok) later(() => dropPatch(taskId))
    else dropPatch(taskId)
    return res.ok
  }, [write, later, dropPatch])
  const dropRemoved = useCallback((taskId) => {
    setRemoved((prev) => (prev.includes(taskId) ? prev.filter((id) => id !== taskId) : prev))
  }, [])
  const removeTask = useCallback(async (taskId) => {
    setRemoved((prev) => (prev.includes(taskId) ? prev : [...prev, taskId]))
    const res = await write(() => api.deleteTask(taskId))
    if (res.ok) later(() => dropRemoved(taskId))
    else dropRemoved(taskId)
    return res.ok
  }, [write, later, dropRemoved])

  /* ---- view state ---- */
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('due')
  const [subScope, setSubScope] = useState(null)
  const [sel, setSel] = useState(null)              // the picked entry's id
  const [hover, setHover] = useState(null)          // a node id in the frame
  const [refused, setRefused] = useState(null)      // an entry a middle click could not close
  const [subComposer, setSubComposer] = useState(null)
  const [caseForm, setCaseForm] = useState(null)    // { mode: 'new'|'sub'|'rename', id, value, folderId }
  const [caseConfirm, setCaseConfirm] = useState(null)
  const [folderForm, setFolderForm] = useState(null) // { mode: 'new'|'rename', id, value }
  const [folderConfirm, setFolderConfirm] = useState(null)
  const [folderSel, setFolderSel] = useState(null)
  const rowRefs = useRef(new Map())

  // A case swap must not carry another case's row state with it.
  useEffect(() => {
    setSubComposer(null)
    setCaseConfirm(null)
    setSubScope(null)
    setSel(null)
  }, [activeId])

  /* ---- what the list shows ---- */
  const subCases = useMemo(
    () => list.filter((p) => p && p.parentId === activeId).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [list, activeId],
  )
  const entryProject = useMemo(() => {
    if (subScope !== null && subScope !== activeId) {
      const found = list.find((p) => p && p.id === subScope)
      if (found) return found
    }
    return activeCase
  }, [list, subScope, activeId, activeCase])
  /* "All" is the case's entries plus every sub-case's, so nothing is hidden
     behind a sub-case you did not think to open. */
  const aggregating = subScope === null
  const entrySources = useMemo(
    () => (aggregating ? [activeCase, ...subCases].filter(Boolean) : [entryProject].filter(Boolean)),
    [aggregating, activeCase, subCases, entryProject],
  )
  const entryStats = useMemo(
    () => (aggregating ? globalStats(entrySources, now) : caseStats(entryProject, now)),
    [aggregating, entrySources, entryProject, now],
  )
  const scope = useMemo(() => (activeCase ? [activeCase] : []), [activeCase])
  const stats = useMemo(() => caseStats(activeCase, now), [activeCase, now])
  const tip = useMemo(() => {
    const tips = recommendations(scope, now)
    return tips.find((t) => t.meta === 'Analysis') || tips[0] || null
  }, [scope, now])

  const overlay = useCallback((task) => {
    const patch = patches[String(task.id)]
    return patch ? { ...task, ...patch } : task
  }, [patches])
  const matches = useCallback((entry, due) => {
    if (filter === 'all') return true
    if (filter === 'done') return !!entry.completed
    if (filter === 'open') return !entry.completed
    return !entry.completed && statusTone(due, now) === 'overdue'
  }, [filter, now])

  const rows = useMemo(() => {
    const built = []
    for (const project of entrySources) {
      const from = aggregating && project.id !== activeId ? project.name || 'Untitled' : null
      for (const raw of Array.isArray(project.tasks) ? project.tasks : []) {
        if (!raw || removed.includes(raw.id)) continue
        const task = overlay(raw)
        const taskDue = toMs(task.dueDate)
        const subs = (Array.isArray(raw.subtasks) ? raw.subtasks : [])
          .filter((s) => s && !removed.includes(s.id))
          .map(overlay)
          .map((s) => ({ sub: s, due: toMs(s.dueDate) === null ? taskDue : toMs(s.dueDate) }))
        const keptSubs = subs.filter(({ sub, due }) => matches(sub, due))
        if (!matches(task, taskDue) && keptSubs.length === 0) continue
        built.push({ task, due: taskDue, subs: filter === 'all' ? subs : keptSubs, from })
      }
    }
    const rank = (r) => PRIORITY_RANK[r.task.priority] ?? 1
    const made = (r) => toMs(r.task.createdAt) ?? 0
    built.sort((a, b) => {
      if (sort === 'newest') return made(b) - made(a)
      if (sort === 'priority') {
        const d = rank(a) - rank(b)
        if (d !== 0) return d
      }
      if (a.due === null && b.due === null) return made(a) - made(b)
      if (a.due === null) return 1
      if (b.due === null) return -1
      if (a.due !== b.due) return a.due - b.due
      return made(a) - made(b)
    })
    return built
  }, [entrySources, aggregating, activeId, removed, overlay, matches, filter, sort])

  /* Every row in the order shown, for ↑/↓. */
  const flatIds = useMemo(() => rows.flatMap(({ task, subs }) => [task.id, ...subs.map(({ sub }) => sub.id)]), [rows])

  /* ---- the points ---- */
  const field = useField({ screen: 'cases', onGo })
  const { F, L } = field
  const graph = useMemo(
    () => buildGraph(list, { rootId: activeId, now, focus: filter === 'open' }),
    [list, activeId, now, filter],
  )
  const geo = useMemo(() => (activeCase ? flowGeo(F, graph) : null), [F.x0, F.y0, F.x1, F.y1, graph, activeCase]) // eslint-disable-line react-hooks/exhaustive-deps
  const layout = useMemo(() => {
    const head = { x0: F.x0, y0: F.y0 + HEAD, x1: F.x1, y1: F.y0 + HEAD, a: 0.32, gap: 2.6, key: 'head' }
    return roundLayout({ frame: F, lines: [head, ...(geo?.lines || [])], nodes: geo?.nodes || [], patches: geo?.patches || [], glow: null })
  }, [geo, F.x0, F.y0, F.x1, F.y1]) // eslint-disable-line react-hooks/exhaustive-deps

  const litId = hover ?? (sel !== null ? `t:${sel}` : subScope !== null ? `p:${subScope}` : null)
  const lit = geo?.marks.find((m) => m.n.id === litId)
  /* The spotlight behind a hovered node: kept where it last was, so it fades out in place. */
  const spot = useRef(null)
  const hovered = hover !== null ? geo?.marks.find((m) => m.n.id === hover) : null
  if (hovered) spot.current = { x: hovered.x - F.x0 + geo.labelW / 3, y: hovered.y - F.y0 }
  const hi = lit ? roundLayout({ x0: lit.x - 12, y0: lit.y - 24, x1: lit.x + geo.labelW + 12, y1: lit.y + 22 }) : null
  useLattice(field, layout, hi)

  /* ---- picking ---- */
  const pick = useCallback((id) => {
    setSel((cur) => (cur === id ? null : id))
    setSubComposer(null)
  }, [])
  const pickNode = (m) => {
    buzz(4)
    if (m.n.kind === 'case') { setSubScope(null); setSel(null); return }
    if (m.n.kind === 'subcase') { setSubScope(Number(m.n.id.slice(2)) || m.n.id.slice(2)); setSel(null); return }
    const raw = m.n.id.slice(2)
    const id = flatIds.find((x) => String(x) === raw) ?? (Number(raw) || raw)
    if (!flatIds.some((x) => String(x) === raw)) setFilter('all')
    setSel(id)
    setSubComposer(null)
    requestAnimationFrame(() => rowRefs.current.get(String(id))?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
  }

  /* ↑/↓ walk the list, Escape lets go. */
  const keyRef = useRef(null)
  keyRef.current = { flatIds, sel }
  useEffect(() => {
    const onKey = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.target.closest?.('input, textarea, select, [contenteditable]')) return
      const { flatIds: ids, sel: cur } = keyRef.current
      if (e.key === 'Escape' && cur !== null) { setSel(null); return }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      if (!ids.length) return
      e.preventDefault()
      const at = ids.findIndex((x) => x === cur)
      const next = ids[at < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]
      setSel(next)
      requestAnimationFrame(() => rowRefs.current.get(String(next))?.scrollIntoView({ block: 'nearest' }))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* ---- folders and the case list ---- */
  const groups = useMemo(() => {
    const out = folders.map((f) => ({ key: f.id, folder: f, items: roots.filter(({ project }) => (project.folderId ?? null) === f.id) }))
    const loose = roots.filter(({ project }) => !project.folderId)
    if (loose.length || !folders.length) out.push({ key: LOOSE, folder: null, items: loose })
    return out
  }, [folders, roots])

  /* ---- case writes ---- */
  const submitCaseForm = async () => {
    if (!caseForm) return
    const name = caseForm.value.trim()
    if (!name) return
    if (caseForm.mode === 'rename') {
      const res = await write(() => api.renameProject(caseForm.id, name))
      if (res.ok) setCaseForm(null)
      return
    }
    const parentId = caseForm.mode === 'sub' ? caseForm.id : null
    const folderId = parentId === null ? caseForm.folderId || null : null
    const res = await write(async () => {
      const made = await api.createProject(name, parentId)
      if (folderId && made && made.id !== undefined) await api.fileProject(made.id, folderId)
      return made
    })
    if (res.ok) {
      setCaseForm(null)
      if (folderId) await loadFolders()
      const created = res.result
      if (created && created.id !== undefined) {
        if (parentId !== null) setSubScope(created.id)
        else if (onSelectCase) onSelectCase(created.id)
      }
    }
  }
  const deleteCase = async () => {
    const id = caseConfirm
    if (id === null || id === undefined) return
    const index = roots.findIndex((o) => o.project.id === id)
    const fallback = roots.filter((o) => o.project.id !== id)[Math.max(0, index - 1)]
    const res = await write(() => api.deleteProject(id))
    if (res.ok) {
      setCaseConfirm(null)
      if (id === subScope) setSubScope(null)
      if (id === activeId && onSelectCase) onSelectCase(fallback ? fallback.project.id : null)
    }
  }
  const submitFolderForm = async () => {
    if (!folderForm) return
    const value = folderForm.value.trim()
    if (!value) return
    const res = await write(() => (folderForm.mode === 'rename' ? api.renameCaseFolder(folderForm.id, value) : api.createCaseFolder(value)))
    if (res.ok) {
      setFolderForm(null)
      await loadFolders()
      if (folderForm.mode === 'new' && res.result && res.result.id) setFolderSel(res.result.id)
    }
  }
  const deleteFolder = async () => {
    const id = folderConfirm
    if (!id) return
    const res = await write(() => api.deleteCaseFolder(id))
    if (res.ok) {
      setFolderConfirm(null)
      setFolderSel(null)
      await loadFolders()
      if (onMutate) await onMutate()
    }
  }
  const fileCase = async (caseId, folderId) => {
    const res = await write(() => api.fileProject(caseId, folderId))
    if (res.ok) {
      await loadFolders()
      if (onMutate) await onMutate()
    }
  }

  /* ---- entry writes ---- */
  const createEntry = async ({ title, priority, dueDate }) => {
    if (!entryProject) return false
    const res = await write(() => api.createTask(entryProject.id, { title, priority, dueDate }))
    return res.ok
  }
  const createSub = async (parentId, title) => {
    const res = await write(() => api.createSubtask(parentId, title))
    if (res.ok) setSubComposer(null)
    return res.ok
  }
  const nestTask = async (childId, parentId) => {
    if (!childId || !parentId || childId === parentId) return
    await write(() => api.updateTask(childId, { parentTaskId: parentId }))
  }
  const liftTask = async (childId) => { await write(() => api.updateTask(childId, { parentTaskId: null })) }
  /* Where a row can be filed instead: under any other top-level entry in view.
     An entry holding subtasks cannot become one — that would be a third level. */
  const fileTargetsFor = (id, parentId = null) => rows
    .filter(({ task }) => task.id !== id && task.id !== parentId)
    .slice(0, 30)
    .map(({ task }) => ({ id: task.id, title: task.title || 'Untitled entry' }))

  const disabled = busy > 0
  const today = useToday()

  /* A middle click on an entry (its row, or its node in the frame) closes it,
     if it has no subtasks or they are all closed; a subtask closes the same
     way. Otherwise the entry shakes: something under it is still open. */
  const middle = (id) => {
    if (disabled) return
    let hit = null
    for (const p of list) for (const raw of p.tasks || []) {
      if (!raw || hit) continue
      if (String(raw.id) === String(id)) hit = { entry: overlay(raw), subs: (raw.subtasks || []).filter((s) => s && !removed.includes(s.id)).map(overlay) }
      else for (const s of raw.subtasks || []) if (s && String(s.id) === String(id)) hit = { entry: overlay(s), subs: [] }
    }
    if (!hit || hit.entry.completed || removed.includes(hit.entry.id)) return
    if (hit.subs.some((s) => !s.completed)) {
      buzz(4)
      // Off and on again, so a second click shakes it again.
      setRefused(null)
      setTimeout(() => setRefused(String(hit.entry.id)), 30)
      return
    }
    buzz(10)
    patchTask(hit.entry.id, { completed: true })
  }
  useEffect(() => {
    if (refused === null) return undefined
    const t = setTimeout(() => setRefused(null), 420)
    return () => clearTimeout(t)
  }, [refused])
  const onMiddle = (id) => ({
    // Without this the browser would start scrolling on a middle press.
    onMouseDown: (e) => { if (e.button === 1) e.preventDefault() },
    onAuxClick: (e) => { if (e.button === 1) { e.preventDefault(); middle(id) } },
  })
  /* How much is already due on each day, across every case: the date picker
     draws it under each day, so a date can be put where there is room. */
  const dueMarks = useMemo(() => {
    const m = new Map()
    for (const p of projects || []) for (const t of p.tasks || []) for (const e of [t, ...(t.subtasks || [])]) {
      const ms = e.completed ? null : toMs(e.dueDate)
      if (ms === null) continue
      const k = isoOf(ms)
      m.set(k, (m.get(k) || 0) + 1)
    }
    return m
  }, [projects])

  /* ------------------------------ the frame ------------------------------ */
  const FW = F.x1 - F.x0
  const showMeta = geo && geo.s * RH >= 34
  const showName = geo && geo.s * RH >= 16
  const frame = (
    <div className={cx('fs-frame cf-frame', hovered && 'is-hovering')} style={{ left: F.x0, top: F.y0, width: FW, height: F.y1 - F.y0 }} data-ground="">
      <div
        className={cx('cf-spot', hovered && 'is-on')}
        style={spot.current ? { background: `radial-gradient(circle at ${spot.current.x}px ${spot.current.y}px, rgba(5, 5, 6, 0) 0, rgba(5, 5, 6, 0) 90px, rgba(5, 5, 6, 0.3) 260px)` } : undefined}
        aria-hidden="true"
      />
      <div className="fs-frame__head">
        <span className="cd-l cd-bright st-head__t">{activeCase ? `${upper(activeCase.name || 'Untitled case')} · ${graph.nodes.length} ${graph.nodes.length === 1 ? 'STEP' : 'STEPS'}` : 'CASE FILES'}</span>
        {activeCase ? (
          <span className="cd-l cd-dim">
            {graph.counts.overdue ? <span className="cd-late">{graph.counts.overdue} LATE</span> : 'NOTHING LATE'}
            {filter === 'open' ? ' · OPEN ONLY' : ` · ${graph.counts.done} CLOSED`}
          </span>
        ) : null}
      </div>
      {!activeCase ? (
        <button type="button" className="cd-l cd-link st-start" onClick={() => setCaseForm({ mode: 'new', id: null, value: '', folderId: null })}>NEW CASE</button>
      ) : geo.marks.map((m, mi) => {
        const on = m.n.id === litId
        const name = on || showName
        const late = m.n.tone === 'overdue'
        const w = whenOf(m.n.dueDate ?? null, now, m.n.completed)
        const meta = m.n.kind === 'case' ? 'CASE' : m.n.kind === 'subcase' ? 'SUB-CASE' : w.text === '—' ? 'NO DATE' : w.text
        return (
          <button
            key={m.n.id}
            type="button"
            className={cx('cf-node', `is-${m.n.kind}`, `is-${m.n.tone}`, on && 'is-on', !name && 'is-quiet', refused === m.n.id.slice(2) && 'is-refused')}
            style={{ left: m.x - F.x0 - m.k / 2 - 4, top: m.y - F.y0 - 22, width: geo.labelW + m.k + 14, '--i': Math.min(mi, 24) }}
            onClick={() => pickNode(m)}
            {...(m.n.kind === 'entry' || m.n.kind === 'subtask' ? onMiddle(m.n.id.slice(2)) : null)}
            onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHover(m.n.id) }}
            onPointerLeave={() => setHover(null)}
            title={m.n.label}
            aria-label={`${m.n.label}: ${meta.toLowerCase()}`}
          >
            {name ? <span className="cf-node__t" style={{ paddingLeft: m.k + 8 }}>{m.n.label}</span> : null}
            {name && (showMeta || on) ? <span className={cx('cd-l cf-node__m', late && 'cd-late')} style={{ paddingLeft: m.k + 8 }}>{meta}</span> : null}
          </button>
        )
      })}
    </div>
  )

  /* ------------------------------ the left column ------------------------------ */
  const caseName = activeCase ? activeCase.name || 'Untitled case' : 'No case open'
  const left = (
    <>
      <div className="cd-k cd-keys__head">
        <span className="cd-l cd-bright">CASE FILES</span>
        <span className={cx('cd-l', disabled ? 'cd-dim' : 'cd-dim')} aria-live="polite">{disabled ? 'SAVING…' : activeCase ? `${entryStats.total} LOGGED` : ''}</span>
      </div>
      <h1 key={`h${activeId}`} className="cd-brief__hi st-title fs-swap">{caseName}</h1>
      <p className="cd-l fs-sub">
        {activeCase ? (
          <>
            <span className="cd-bright">{entryStats.open} OPEN</span>
            {' · '}
            <span className={entryStats.overdue ? 'cd-late' : undefined}>{entryStats.overdue} LATE</span>
            {entryProject && entryProject.id !== activeId ? ` · IN ${upper(entryProject.name || 'sub-case')}` : ''}
          </>
        ) : 'MAKE A CASE AND ITS ENTRIES, DATES AND SHAPE SHOW HERE.'}
      </p>

      <Reveal open={!!error}>
        {error ? (
          <div className="cd-k st-acts cf-error" role="alert">
            <span className="cd-l cd-late">{upper(error)}</span>
            <button type="button" className="cd-l st-quiet" onClick={() => setError(null)}>DISMISS</button>
          </div>
        ) : null}
      </Reveal>

      {activeCase ? (
        <>
          {subCases.length ? (
            <div className="cf-scope">
              {[{ id: null, name: 'All' }, ...subCases].map((p) => (
                <button key={p.id ?? 'all'} type="button" className={cx('cd-l cd-toggle', (subScope ?? null) === p.id && 'is-on')} aria-pressed={(subScope ?? null) === p.id} onClick={() => { setSubScope(p.id); setSel(null) }}>
                  {upper(p.name || 'Untitled')}
                </button>
              ))}
            </div>
          ) : null}
          <Composer key={`${activeId}-${entryProject?.id}`} disabled={disabled} onCreate={createEntry} marks={dueMarks} />
          <div className="cf-filters">
            <span className="cd-toggles">
              {FILTERS.map(([v, label]) => (
                <button key={v} type="button" className={cx('cd-l cd-toggle', filter === v && 'is-on')} aria-pressed={filter === v} onClick={() => setFilter(v)}>{label}</button>
              ))}
            </span>
            <button type="button" className="cd-l st-quiet" title="Change the order" onClick={() => setSort((s) => SORTS[(SORTS.findIndex(([v]) => v === s) + 1) % SORTS.length][0])}>
              {SORTS.find(([v]) => v === sort)[1]}
            </button>
          </div>
        </>
      ) : null}

      <div key={`l${activeId}-${subScope ?? ''}-${filter}-${sort}`} className="fs-scroll cf-list fs-swap">
        {activeCase && !rows.length ? (
          <p className="fs-none">{filter === 'all' ? 'No entries in this case yet. Log the first one above.' : 'Nothing matches this filter.'}</p>
        ) : null}
        {rows.map(({ task, due, subs, from }) => (
          <Fragment key={task.id}>
            <EntryRow
              entry={task}
              now={now}
              from={from}
              subCount={subs.length}
              sel={sel === task.id}
              onSel={() => pick(task.id)}
              mid={onMiddle(task.id)}
              refused={refused === String(task.id)}
              onToday={today.taskIds.includes(task.id)}
              disabled={disabled}
              rowRef={(el) => { if (el) rowRefs.current.set(String(task.id), el); else rowRefs.current.delete(String(task.id)) }}
              onPatch={(patch) => patchTask(task.id, patch)}
              onDelete={() => { setSel(null); removeTask(task.id) }}
              onAddSub={() => setSubComposer(task.id)}
              fileTargets={subs.length ? null : fileTargetsFor(task.id)}
              onFile={(to) => nestTask(task.id, to)}
              marks={dueMarks}
            />
            {subs.map(({ sub }) => (
              <EntryRow
                key={sub.id}
                entry={sub}
                now={now}
                isSub
                inheritedDue={due}
                sel={sel === sub.id}
                onSel={() => pick(sub.id)}
                mid={onMiddle(sub.id)}
                onToday={today.taskIds.includes(sub.id)}
                disabled={disabled}
                rowRef={(el) => { if (el) rowRefs.current.set(String(sub.id), el); else rowRefs.current.delete(String(sub.id)) }}
                onPatch={(patch) => patchTask(sub.id, patch)}
                onDelete={() => { setSel(null); removeTask(sub.id) }}
                fileTargets={fileTargetsFor(sub.id, task.id)}
                onFile={(to) => nestTask(sub.id, to)}
                onLift={() => liftTask(sub.id)}
                marks={dueMarks}
              />
            ))}
            <Reveal open={subComposer === task.id}>
              <SubComposer disabled={disabled} onCreate={(title) => createSub(task.id, title)} onCancel={() => setSubComposer(null)} />
            </Reveal>
          </Fragment>
        ))}
        {L.portrait && right(true)}
      </div>
    </>
  )

  /* ------------------------------ the right column ------------------------------ */
  function right(inline = false) {
    const pct = Math.round((stats.completion || 0) * 100)
    const { index, count } = activeCase ? siblingIndex(ordered, activeCase.id) : { index: -1, count: 0 }
    const confirmTarget = caseConfirm === null ? null : ordered.find((o) => o.project.id === caseConfirm) || null
    const scopeCase = subScope !== null ? subCases.find((p) => p.id === subScope) || null : null
    const selFolder = folders.find((f) => f.id === folderSel) || null
    const body = (
      <>
        {groups.map((g) => (
          <div key={g.key} className="cf-group">
            {g.folder || groups.length > 1 ? (
              <button type="button" className={cx('cd-k fs-subhead cf-folder', g.folder && folderSel === g.folder.id && 'is-on')} onClick={() => { if (g.folder) setFolderSel((f) => (f === g.folder.id ? null : g.folder.id)); setFolderForm(null); setFolderConfirm(null) }} disabled={!g.folder}>
                <span className="cd-l cd-bright">{upper(g.folder ? g.folder.name : 'Unfiled')}</span>
                <span className="cd-l cd-dim">{g.items.length}</span>
              </button>
            ) : null}
            <Reveal open={!!(selFolder && g.folder?.id === selFolder.id)}>
              {selFolder && g.folder?.id === selFolder.id ? (
                <div className="cd-k st-acts">
                  <button type="button" className="cd-l st-quiet" onClick={() => { setFolderConfirm(null); setFolderForm({ mode: 'rename', id: selFolder.id, value: selFolder.name }) }}>RENAME</button>
                  <button type="button" className="cd-l st-quiet st-danger" onClick={() => { setFolderForm(null); setFolderConfirm(selFolder.id) }}>DELETE FOLDER</button>
                </div>
              ) : null}
            </Reveal>
            <Reveal open={!!(folderConfirm && g.folder?.id === folderConfirm)}>
              {folderConfirm && g.folder?.id === folderConfirm ? (
                <div className="st-confirm" role="alert">
                  <p className="cd-brief__line">Delete the folder {g.folder.name}? Its {g.items.length} {g.items.length === 1 ? 'case stays' : 'cases stay'}, out of any folder.</p>
                  <div className="cd-k st-acts">
                    <button type="button" className="cd-l cd-late st-quiet" onClick={deleteFolder} disabled={disabled}>DELETE FOLDER</button>
                    <button type="button" className="cd-l cd-link" onClick={() => setFolderConfirm(null)}>KEEP</button>
                  </div>
                </div>
              ) : null}
            </Reveal>
            <div className="fs-list">
              {g.items.length ? g.items.map(({ project }) => {
                const on = project.id === activeId
                const open = caseStats(project, now).open
                return (
                  <button key={project.id} type="button" className={cx('cd-k fs-pick', on && 'is-on')} aria-pressed={on} onClick={() => { if (!on && onSelectCase) { onSelectCase(project.id); buzz(4) } }}>
                    <span className="cd-an__dot" style={{ background: caseColor(project.id) }} />
                    <span className="cd-l fs-pick__name">{upper(project.name || 'Untitled')}</span>
                    <span className="cd-l cd-an__n">{open}</span>
                  </button>
                )
              }) : <p className="fs-none">No cases here yet.</p>}
            </div>
          </div>
        ))}

        <div className="cd-k st-acts">
          <button type="button" className="cd-l cd-link" onClick={() => { setCaseConfirm(null); setCaseForm({ mode: 'new', id: null, value: '', folderId: folderSel || (activeCase?.folderId ?? null) }) }}>NEW CASE</button>
          <button type="button" className="cd-l st-quiet" onClick={() => { setFolderConfirm(null); setFolderForm({ mode: 'new', id: null, value: '' }) }}>NEW FOLDER</button>
        </div>
        <Reveal open={!!folderForm}>
          {folderForm ? (
            <NameForm
              tag={folderForm.mode === 'rename' ? 'RENAME' : 'FOLDER'}
              value={folderForm.value}
              placeholder={folderForm.mode === 'rename' ? 'folder name' : 'e.g. University'}
              yes={folderForm.mode === 'rename' ? 'SAVE' : 'CREATE'}
              disabled={disabled}
              onChange={(v) => setFolderForm((f) => (f ? { ...f, value: v } : f))}
              onSubmit={submitFolderForm}
              onCancel={() => setFolderForm(null)}
            />
          ) : null}
        </Reveal>
        <Reveal open={!!caseForm}>
          {caseForm ? (
            <NameForm
              tag={caseForm.mode === 'rename' ? 'RENAME' : caseForm.mode === 'sub' ? 'SUB-CASE' : 'CASE'}
              value={caseForm.value}
              placeholder="case name"
              yes={caseForm.mode === 'rename' ? 'SAVE' : 'CREATE'}
              disabled={disabled}
              onChange={(v) => setCaseForm((f) => (f ? { ...f, value: v } : f))}
              onSubmit={submitCaseForm}
              onCancel={() => setCaseForm(null)}
            />
          ) : null}
        </Reveal>

        {activeCase ? (
          <>
            <div className="cd-k fs-subhead">
              <span className="cd-l cd-bright">THIS CASE</span>
              <span className={cx('cd-l', stats.overdue ? 'cd-late' : 'cd-dim')}>{stats.overdue ? `${stats.overdue} LATE` : stats.open ? 'IN PROGRESS' : stats.total ? 'COMPLETE' : 'EMPTY'}</span>
            </div>
            <div className="cd-k st-acts">
              <button type="button" className="cd-l st-quiet" onClick={() => { setCaseConfirm(null); setCaseForm({ mode: 'rename', id: activeCase.id, value: activeCase.name || '' }) }}>RENAME</button>
              <button type="button" className="cd-l st-quiet" onClick={() => { setCaseConfirm(null); setCaseForm({ mode: 'sub', id: activeCase.id, value: '' }) }}>+ SUB-CASE</button>
              <button type="button" className="cd-l st-quiet" disabled={index <= 0} onClick={() => write(() => api.moveProject(activeCase.id, 'up'))} aria-label="Move case up">↑</button>
              <button type="button" className="cd-l st-quiet" disabled={index === -1 || index >= count - 1} onClick={() => write(() => api.moveProject(activeCase.id, 'down'))} aria-label="Move case down">↓</button>
              <button type="button" className="cd-l st-quiet st-danger" onClick={() => { setCaseForm(null); setCaseConfirm(activeCase.id) }}>DELETE</button>
            </div>
            {folders.length ? (
              <div className="cd-k st-acts">
                <PointSelect
                  menu
                  label="Move the case to a folder"
                  placeholder={activeCase.folderId ? `IN ${upper(folders.find((f) => f.id === activeCase.folderId)?.name)} · MOVE TO…` : 'MOVE TO A FOLDER…'}
                  options={[
                    ...folders.filter((f) => f.id !== (activeCase.folderId ?? null)).map((f) => ({ value: f.id, label: f.name })),
                    ...(activeCase.folderId ? [{ value: LOOSE, label: 'Out of its folder' }] : []),
                  ]}
                  onChange={(v) => fileCase(activeCase.id, v === LOOSE ? null : v)}
                />
              </div>
            ) : null}
            <Reveal open={!!scopeCase}>
              {scopeCase ? (
                <div className="cd-k st-acts">
                  <span className="cd-l cd-dim">{upper(scopeCase.name || 'sub-case')}</span>
                  <button type="button" className="cd-l st-quiet" onClick={() => { setCaseConfirm(null); setCaseForm({ mode: 'rename', id: scopeCase.id, value: scopeCase.name || '' }) }}>RENAME</button>
                  <button type="button" className="cd-l st-quiet st-danger" onClick={() => { setCaseForm(null); setCaseConfirm(scopeCase.id) }}>DELETE</button>
                </div>
              ) : null}
            </Reveal>
            <Reveal open={!!confirmTarget}>
            {confirmTarget ? (
              <div className="st-confirm" role="alert">
                <p className="cd-brief__line">
                  Delete {confirmTarget.depth > 0 ? 'the sub-case' : 'the case'} {confirmTarget.project.name || 'Untitled case'}
                  {(() => {
                    const subs = ordered.filter((o) => o.project.parentId === confirmTarget.project.id).length
                    const n = (confirmTarget.project.tasks || []).reduce((k, t) => k + 1 + (t.subtasks || []).length, 0)
                    return `${subs ? `, its ${subs} sub-case${subs === 1 ? '' : 's'}` : ''}${n ? ` and ${n} ${n === 1 ? 'entry' : 'entries'}` : ''}`
                  })()}? This cannot be undone.
                </p>
                <div className="cd-k st-acts">
                  <button type="button" className="cd-l cd-late st-quiet" onClick={deleteCase} disabled={disabled}>DELETE</button>
                  <button type="button" className="cd-l cd-link" onClick={() => setCaseConfirm(null)}>KEEP</button>
                </div>
              </div>
            ) : null}
            </Reveal>

            <div className="cd-an__meter fs-meter" role="img" aria-label={`${stats.done} of ${stats.total} closed`}><span style={{ width: `${pct}%` }} /></div>
            <div className="cd-k"><span className="cd-l cd-dim">CLOSED</span><span className="cd-l">{stats.done} / {stats.total} · {pct}%</span></div>
            <div className="cd-k"><span className="cd-l cd-dim">NEXT DUE</span><span className="cd-l">{stats.nextDue == null ? 'NONE' : upper(shortDate(stats.nextDue))}</span></div>
            <div className="cd-k"><span className="cd-l cd-dim">DUE SOON</span><span className={cx('cd-l', stats.dueSoon && 'cd-bright')}>{stats.dueSoon}</span></div>
            <div className="cd-k"><span className="cd-l cd-dim">SUBTASKS</span><span className="cd-l">{stats.subs}</span></div>
            {tip ? <p className="cd-brief__line cf-tip">{tip.body}</p> : null}
          </>
        ) : null}
      </>
    )
    if (inline) return <div className="fs-portrait-right">{body}</div>
    return (
      <>
        <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">CASES</span><span className="cd-l cd-dim">{roots.length}</span></div>
        <div className="fs-scroll">{body}</div>
      </>
    )
  }

  return (
    <div className={`cd cf ${field.cls}`} {...field.rootProps}>
      {field.chrome}
      {frame}
      <section className="cd-ui cd-side fs-col" style={L.left} aria-label={`Entries in ${caseName}`}>{left}</section>
      {L.right ? <section className="cd-ui cd-side fs-col" style={L.right} aria-label="Cases">{right()}</section> : null}
    </div>
  )
}

/* --------------------------------------------------------------------------
   the pieces
   -------------------------------------------------------------------------- */

/* Logs an entry. Local state, so typing does not re-render the list. The date
   and the priority show once there is something to give them to. */
function Composer({ disabled, onCreate, marks }) {
  const [title, setTitle] = useState('')
  const [priority, setPriority] = useState('normal')
  const [due, setDue] = useState(null)
  const submit = async () => {
    const text = title.trim()
    if (!text || disabled) return
    const ok = await onCreate({ title: text, priority, dueDate: due })
    if (ok) { setTitle(''); setDue(null); setPriority('normal') }
  }
  return (
    <form className="cd-write cf-write" onSubmit={(e) => { e.preventDefault(); submit() }}>
      <label className="cd-write__field is-small">
        <span className="cd-l cd-write__tag">LOG</span>
        <input
          className="cd-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="an entry"
          aria-label="New entry title"
          autoComplete="off"
          enterKeyHint="done"
        />
      </label>
      <Reveal open={!!title.trim()}>
        <div className="cf-opts">
          <span className="cf-opt">
            <span className="cd-l cd-dim">DUE</span>
            <PointDate value={isoOf(due)} onChange={(iso) => setDue(fromIso(iso))} label="Due date for the new entry" marks={marks} />
          </span>
          <span className="cd-toggles">
            {PRIORITIES.map((p) => (
              <button key={p} type="button" className={cx('cd-l cd-toggle', priority === p && 'is-on')} aria-pressed={priority === p} onClick={() => setPriority(p)}>{upper(p)}</button>
            ))}
          </span>
        </div>
      </Reveal>
    </form>
  )
}

function SubComposer({ disabled, onCreate, onCancel }) {
  const [title, setTitle] = useState('')
  const submit = async () => {
    const text = title.trim()
    if (!text || disabled) return
    if (await onCreate(text)) setTitle('')
  }
  return (
    <form className="cd-write cf-write is-sub" onSubmit={(e) => { e.preventDefault(); submit() }}>
      <label className="cd-write__field is-small">
        <span className="cd-l cd-write__tag">SUB</span>
        <input
          className="cd-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="a subtask"
          aria-label="New subtask title"
          autoFocus
          autoComplete="off"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel() } }}
        />
      </label>
    </form>
  )
}

function NameForm({ tag, value, placeholder, yes, disabled, onChange, onSubmit, onCancel }) {
  return (
    <form className="cd-write cf-write" onSubmit={(e) => { e.preventDefault(); onSubmit() }}>
      <label className="cd-write__field is-small">
        <span className="cd-l cd-write__tag">{tag}</span>
        <input
          className="cd-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoFocus
          autoComplete="off"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel() } }}
        />
      </label>
      <div className="cd-k st-acts">
        <button type="submit" className="cd-l cd-link" disabled={disabled || !value.trim()}>{yes}</button>
        <button type="button" className="cd-l st-quiet" onClick={onCancel}>CANCEL</button>
      </div>
    </form>
  )
}

/* One entry: a dot, its title, how it stands and when. Picked, it opens into
   everything that can be done to it. */
function EntryRow({ entry, now, isSub = false, inheritedDue = null, from = null, subCount = 0, sel, onSel, mid, refused = false, onToday, disabled, rowRef, onPatch, onDelete, onAddSub, fileTargets, onFile, onLift, marks }) {
  const [draft, setDraft] = useState(entry.title || '')
  const [arm, setArm] = useState(false)
  useEffect(() => { setDraft(entry.title || '') }, [entry.title, sel])
  useEffect(() => {
    if (!arm) return undefined
    const id = setTimeout(() => setArm(false), 5000)
    return () => clearTimeout(id)
  }, [arm])
  useEffect(() => { if (!sel) setArm(false) }, [sel])

  const ownDue = toMs(entry.dueDate)
  const due = ownDue === null ? toMs(inheritedDue) : ownDue
  const done = !!entry.completed
  const tone = done ? 'done' : urgencyTone(due, now)
  const w = whenOf(due, now, done)
  const meta = [
    isSub ? 'SUBTASK' : null,
    from ? upper(from) : null,
    !done && entry.priority === 'high' ? 'HIGH' : !done && entry.priority === 'low' ? 'LOW' : null,
    onToday ? 'TODAY' : null,
    ownDue === null && due !== null ? 'DATE FROM ITS ENTRY' : null,
    !isSub && subCount ? `${subCount} ${subCount === 1 ? 'SUBTASK' : 'SUBTASKS'}` : null,
  ].filter(Boolean).join(' · ')

  const commit = () => {
    const next = draft.trim()
    if (!next || next === entry.title) { setDraft(entry.title || ''); return }
    onPatch({ title: next })
  }

  return (
    <div className={cx('cf-row', isSub && 'is-sub', sel && 'is-on', done && 'is-done', refused && 'is-refused')} ref={rowRef}>
      <button type="button" className="cf-row__hit" onClick={onSel} aria-expanded={sel} {...mid}>
        <span className={cx('cf-dot', `is-${tone}`)} />
        <span className="fs-row__t">
          <span className="fs-row__title">{entry.title || 'Untitled entry'}</span>
          {meta ? <span className="cd-l fs-row__meta">{meta}</span> : null}
        </span>
        <span className={cx('cd-l cf-when', w.tone === 'late' && 'cd-late', w.tone === 'soon' && 'cd-bright')}>{w.text}</span>
      </button>
      <Reveal open={sel}>
        <div className="cf-acts">
          <input
            className="st-in"
            value={draft}
            aria-label="Entry title"
            autoComplete="off"
            spellCheck="false"
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(entry.title || ''); requestAnimationFrame(() => e.target.blur()) }
            }}
          />
          <div className="cf-acts__row">
            <button type="button" className="cd-l cd-link" disabled={disabled} onClick={() => onPatch({ completed: !done })}>{done ? 'REOPEN' : 'CLOSE'}</button>
            <button type="button" className={cx('cd-l st-quiet', onToday && 'is-lit')} aria-pressed={onToday} disabled={disabled} onClick={() => toggleToday(entry.id)}>{onToday ? 'ON TODAY' : 'TODAY'}</button>
            {!isSub ? <button type="button" className="cd-l st-quiet" disabled={disabled} onClick={onAddSub}>+ SUBTASK</button> : null}
            <button type="button" className={cx('cd-l st-quiet st-danger', arm && 'cd-late')} disabled={disabled} onClick={() => (arm ? onDelete() : setArm(true))}>{arm ? 'CONFIRM DELETE' : 'DELETE'}</button>
          </div>
          <div className="cf-acts__row">
            <span className="cf-opt">
              <span className="cd-l cd-dim">DUE</span>
              <PointDate value={isoOf(ownDue)} disabled={disabled} onChange={(iso) => onPatch({ dueDate: fromIso(iso) })} label="Due date" empty={due !== null ? 'FROM ITS ENTRY' : 'NO DATE'} marks={marks} />
            </span>
            {ownDue !== null ? <button type="button" className="cd-l st-quiet" disabled={disabled} onClick={() => onPatch({ dueDate: null })}>CLEAR</button> : null}
          </div>
          <div className="cf-acts__row">
            <span className="cd-toggles">
              {PRIORITIES.map((p) => (
                <button key={p} type="button" className={cx('cd-l cd-toggle', (entry.priority || 'normal') === p && 'is-on')} aria-pressed={(entry.priority || 'normal') === p} disabled={disabled} onClick={() => onPatch({ priority: p })}>{upper(p)}</button>
              ))}
            </span>
          </div>
          {isSub || fileTargets?.length ? (
            <div className="cf-acts__row">
              {isSub ? <button type="button" className="cd-l st-quiet" disabled={disabled} onClick={onLift}>MAKE IT AN ENTRY</button> : null}
              {fileTargets?.length ? (
                <PointSelect
                  menu
                  disabled={disabled}
                  label={isSub ? 'Move it under another entry' : 'File it under another entry'}
                  placeholder={isSub ? 'MOVE UNDER…' : 'FILE UNDER…'}
                  options={fileTargets.map((t) => ({ value: t.id, label: t.title }))}
                  onChange={(id) => onFile(id)}
                  width={260}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </Reveal>
    </div>
  )
}

export default CaseFiles
