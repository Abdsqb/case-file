/**
 * Reporting.jsx — the open work, by when it is due, and the wire.
 *
 * In the frame, standing on a baseline of points: a column of grain for each
 * bucket (late, this week, the five weeks after, later, no date), as tall as
 * the work in it. Tap a column and its entries are listed on the left; tap one
 * to open its case. On the right: the scope (every case, or one), how much of
 * it is done, and the wire (GET /api/headlines), which is often down: that is
 * a normal state here, and the last good copy stays on screen.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '@fontsource-variable/manrope'
import '../condense.css'
import '../calendar.css'
import '../field.css'
import { listHeadlines, listProjects } from '../lib/api.js'
import { dayDiff, flattenEntries, startOfDay, statusTone } from '../lib/metrics.js'
import { useSetting } from '../lib/settings.js'
import { caseColor } from '../ui/nav.js'
import { buzz } from '../ui/ScreenRuler.jsx'
import { roundLayout, useField, useLattice } from '../ui/Field.jsx'


/** the wire is polled no more often than this. */
const POLL_MS = 300000

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  const n = Number(value)
  if (Number.isFinite(n) && String(value).trim() !== '') return n
  return Date.parse(value)
}

function addDays(ts, n) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + n)
  return d.getTime()
}

function fmtDate(ts) {
  const t = toMs(ts)
  if (!Number.isFinite(t)) return '—'
  try {
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  } catch {
    return '—'
  }
}

function fmtWeekday(ts) {
  const t = toMs(ts)
  if (!Number.isFinite(t)) return '—'
  try {
    return new Date(t).toLocaleDateString(undefined, { weekday: 'short' })
  } catch {
    return '—'
  }
}

/** '2m ago' … '3d ago', then a plain date. */
function relTime(value, now) {
  const t = toMs(value)
  if (!Number.isFinite(t)) return ''
  const diff = now - t
  if (diff < 60000) return 'just now'
  const mins = Math.floor(diff / 60000)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  return fmtDate(t)
}

/** Feed URLs come from outside the app — only ever follow http(s). */
function safeUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : null
}

/** An ApiError, said out loud in the app's voice. */
function describeError(err) {
  if (!err) return 'the feed did not answer.'
  if (err.status === 0) return 'the feed is unreachable — the server did not answer.'
  if (err.status === 404) return 'the feed endpoint is missing on this server.'
  if (err.status >= 500) return 'the feed is erroring upstream — try again shortly.'
  if (err.status) return `the feed returned ${err.status}.`
  return 'the feed did not answer.'
}

/* ------------------------------------------------------------------ *
 * data
 * ------------------------------------------------------------------ */

/** One clock: the app's if it passed one, ours otherwise. */
function useClock(external, interval = 30000) {
  const fixed =
    external instanceof Date
      ? external.getTime()
      : Number.isFinite(external)
        ? external
        : null
  const [tick, setTick] = useState(() => Date.now())

  useEffect(() => {
    if (fixed !== null) return undefined
    const id = setInterval(() => setTick(Date.now()), interval)
    return () => clearInterval(id)
  }, [fixed, interval])

  return fixed === null ? tick : fixed
}

/**
 * Cases from the prop when the app supplies them, from the API when it does
 * not — so this view is correct however it is mounted.
 */
function useProjects(external, onRefresh) {
  const provided = Array.isArray(external)
  const [state, setState] = useState({ data: [], status: provided ? 'ready' : 'loading', error: null })
  const gen = useRef(0)

  const load = useCallback(() => {
    const id = gen.current + 1
    gen.current = id
    setState((prev) => ({ ...prev, status: prev.data.length ? 'ready' : 'loading' }))
    listProjects()
      .then((rows) => {
        if (gen.current !== id) return
        setState({ data: Array.isArray(rows) ? rows.filter(Boolean) : [], status: 'ready', error: null })
      })
      .catch((err) => {
        if (gen.current !== id) return
        setState((prev) => ({ data: prev.data, status: 'error', error: err }))
      })
  }, [])

  useEffect(() => {
    if (provided) return undefined
    load()
    return () => {
      gen.current += 1
    }
  }, [provided, load])

  if (provided) {
    return {
      data: external,
      status: 'ready',
      error: null,
      reload: onRefresh || (() => {}),
    }
  }
  return { ...state, reload: load }
}

/** The wire. Polls every five minutes, keeps the last good copy on failure. */
function useHeadlines() {
  const [state, setState] = useState({
    items: [],
    status: 'loading',
    error: null,
    fetchedAt: 0,
  })
  const gen = useRef(0)
  const lastRun = useRef(0)

  const load = useCallback(() => {
    const id = gen.current + 1
    gen.current = id
    lastRun.current = Date.now()
    setState((prev) => ({ ...prev, status: prev.items.length ? 'refreshing' : 'loading' }))
    listHeadlines()
      .then((rows) => {
        if (gen.current !== id) return
        const items = (Array.isArray(rows) ? rows : []).filter(
          (row) => row && typeof row === 'object'
        )
        setState({ items, status: 'ready', error: null, fetchedAt: Date.now() })
      })
      .catch((err) => {
        if (gen.current !== id) return
        setState((prev) => ({
          items: prev.items,
          status: 'error',
          error: err,
          fetchedAt: prev.fetchedAt,
        }))
      })
  }, [])

  useEffect(() => {
    load()
    const id = setInterval(load, POLL_MS)
    // returning to the tab refetches only if a poll interval has already gone by
    const onFocus = () => {
      if (Date.now() - lastRun.current >= POLL_MS) load()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      gen.current += 1
      clearInterval(id)
      window.removeEventListener('focus', onFocus)
    }
  }, [load])

  return { ...state, reload: load }
}

/* ------------------------------------------------------------------ *
 * the view
 * ------------------------------------------------------------------ */

const TOP = 58;      // above the bars: the frame's own label
const FOOT = 70;     // under the baseline: each column's name
const SHORT = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }).toUpperCase();
const short = (s, n = 34) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function Reporting({ projects, now, onRefresh, onGo, onOpenCase }) {
  const clock = useClock(now)
  const weekStart = useSetting('weekStart', 1)
  const cases = useProjects(projects, onRefresh)
  const wire = useHeadlines()
  const [scope, setScope] = useState('all')
  const list = Array.isArray(cases.data) ? cases.data : []

  /* Cases at the top of their chain, which is what the scope lists and what a
     row opens. */
  const roots = useMemo(() => list.filter((p) => !p.parentId).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)), [list])
  const rootOf = useMemo(() => {
    const byId = new Map(list.map((p) => [p.id, p]))
    const m = new Map()
    for (const p of list) { let at = p; for (let i = 0; i < 8 && at && at.parentId && byId.has(at.parentId); i += 1) at = byId.get(at.parentId); m.set(p.id, at ? at.id : p.id) }
    return m
  }, [list])

  useEffect(() => {
    if (scope !== 'all' && !roots.some((p) => String(p.id) === scope)) setScope('all')
  }, [roots, scope])

  const weekEnd = useMemo(() => {
    const today = startOfDay(clock)
    const start = weekStart === 0 ? 0 : 1
    const offset = (new Date(today).getDay() - start + 7) % 7
    return addDays(today, 6 - offset)
  }, [clock, weekStart])

  const scoped = useMemo(
    () => flattenEntries(list).filter((e) => scope === 'all' || String(rootOf.get(e.projectId)) === scope),
    [list, scope, rootOf]
  )

  /* The columns: late, this week, the five weeks after, later, no date. */
  const WEEKS = 6
  const cols = useMemo(() => {
    const first = addDays(weekEnd, -6)
    const make = (key, label, title, sub) => ({ key, label, title, sub, rows: [] })
    const out = [
      make('late', 'LATE', 'Overdue', 'PAST THEIR DAY'),
      ...Array.from({ length: WEEKS }, (_, i) => {
        const s = addDays(first, i * 7), e = addDays(s, 6)
        return i === 0
          ? make('w0', 'NOW', 'This week', `THROUGH ${fmtWeekday(weekEnd).toUpperCase()} ${SHORT(weekEnd)}`)
          : make(`w${i}`, SHORT(s), `Week of ${fmtDate(s)}`, `${SHORT(s)} – ${SHORT(e)}`)
      }),
      make('later', 'LATER', 'Later', `AFTER ${SHORT(addDays(first, WEEKS * 7 - 1))}`),
      make('none', 'NO DATE', 'No date', 'OPEN, WITH NO DAY SET'),
    ]
    for (const e of scoped) {
      if (e.completed) continue
      const tone = statusTone(e.dueDate, clock)
      let k
      if (tone === 'overdue') k = 0
      else if (tone === 'none') k = WEEKS + 2
      else {
        const i = Math.floor(dayDiff(startOfDay(e.dueDate), first) / 7)
        k = i >= 0 && i < WEEKS ? 1 + i : WEEKS + 1
      }
      out[k].rows.push(e)
    }
    const byDue = (a, b) => toMs(a.dueDate) - toMs(b.dueDate)
    for (const c of out.slice(0, -1)) c.rows.sort(byDue)
    out[out.length - 1].rows.sort((a, b) => (toMs(b.createdAt) || 0) - (toMs(a.createdAt) || 0))
    return out
  }, [scoped, clock, weekEnd])

  const open = cols.reduce((a, c) => a + c.rows.length, 0)
  const total = scoped.length
  const done = total - open
  const [pick, setPick] = useState(null)
  const [hover, setHover] = useState(-1)
  const sel = pick ?? (cols[0].rows.length ? 0 : 1)
  const col = cols[sel]

  /* ---- the points: a column of grain per bucket, standing on a baseline ---- */
  const field = useField({ screen: 'reporting', onGo })
  const { F, L } = field
  const FW = F.x1 - F.x0
  const cw = FW / cols.length
  const base = F.y1 - FOOT
  const room = base - (F.y0 + TOP) - 30
  const max = Math.max(4, ...cols.map((c) => c.rows.length))
  const barH = (n) => (n ? Math.max(6, (n / max) * room) : 3)
  const bw = Math.min(46, cw * 0.46)

  const layout = useMemo(() => {
    const lines = [{ x0: F.x0, y0: base, x1: F.x1, y1: base, a: 0.62 }]
    for (const q of [0.25, 0.5, 0.75, 1]) { const y = base - q * room; lines.push({ x0: F.x0 + 14, y0: y, x1: F.x1 - 14, y1: y, a: 0.13, gap: 4.2 }) }
    lines.push({ x0: F.x0, y0: F.y0 + TOP - 18, x1: F.x1, y1: F.y0 + TOP - 18, a: 0.32, gap: 2.6 })
    for (const x of [F.x0 + cw, F.x0 + cw * (WEEKS + 1)]) lines.push({ x0: x, y0: F.y0 + TOP - 18, x1: x, y1: F.y1, a: 0.26, gap: 2.8 })
    const nodes = cols.map((_, i) => [F.x0 + (i + 0.5) * cw, base])
    const patches = cols.map((c, i) => {
      const cx = F.x0 + (i + 0.5) * cw, h = barH(c.rows.length)
      return { x0: cx - bw / 2, y0: base - 3 - h, x1: cx + bw / 2, y1: base - 3, a: c.key === 'late' ? 0.72 : c.key === 'none' ? 0.32 : 0.55, per: 8, cap: 2600 }
    })
    return roundLayout({ frame: F, lines, nodes, patches, glow: null })
  }, [F.x0, F.y0, F.x1, F.y1, cols, base, room, cw, bw, max]) // eslint-disable-line react-hooks/exhaustive-deps

  const lit = hover >= 0 ? hover : sel
  const hiRect = { x0: F.x0 + lit * cw + 4, y0: F.y0 + TOP, x1: F.x0 + (lit + 1) * cw - 4, y1: base + 6 }
  useLattice(field, layout, roundLayout(hiRect))

  /* ---- words ---- */
  const loading = cases.status === 'loading'
  const rowOf = (e) => {
    const tone = statusTone(e.dueDate, clock)
    const d = Number.isFinite(toMs(e.dueDate)) ? dayDiff(e.dueDate, clock) : null
    const when = tone === 'none' ? 'NO DATE'
      : tone === 'overdue' ? `${Math.max(1, -d)}D LATE`
        : d === 0 ? 'TODAY' : d === 1 ? 'TOMORROW' : d < 7 ? `${fmtWeekday(e.dueDate).toUpperCase()} · ${d}D` : `${SHORT(toMs(e.dueDate))} · ${d}D`
    return { when, late: tone === 'overdue', soon: d === 0 }
  }
  const scopeName = scope === 'all' ? 'ALL CASES' : (roots.find((p) => String(p.id) === scope)?.name || '').toUpperCase()

  const wireState = wire.status === 'loading' ? 'READING…'
    : wire.status === 'error' ? (wire.items.length ? 'OFFLINE · LAST COPY' : 'OFFLINE')
      : wire.status === 'refreshing' ? 'REFRESHING…'
        : wire.fetchedAt ? `LIVE · ${relTime(wire.fetchedAt, clock).toUpperCase()}` : ''

  const right = (
    <>
      <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">SCOPE</span><span className="cd-l cd-dim">{open} OPEN</span></div>
      <div className="fs-list">
        {[{ id: 'all', name: 'All cases', n: flattenEntries(list).filter((e) => !e.completed).length }, ...roots.map((p) => ({ id: String(p.id), name: p.name || 'Untitled case', color: caseColor(p.id), n: flattenEntries(list).filter((e) => !e.completed && rootOf.get(e.projectId) === p.id).length }))].map((c) => (
          <button key={c.id} type="button" className={`cd-k fs-pick${scope === c.id ? ' is-on' : ''}`} onClick={() => { setScope(c.id); setPick(null) }}>
            <span className="cd-an__dot" style={{ background: c.color || 'transparent', boxShadow: c.color ? 'none' : 'inset 0 0 0 1px var(--ink-3)' }} />
            <span className="cd-l fs-pick__name">{c.name.toUpperCase()}</span>
            <span className="cd-l cd-an__n">{c.n}</span>
          </button>
        ))}
      </div>
      <div className="cd-an__meter fs-meter" role="img" aria-label={`${done} of ${total} done`}><span style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div>
      <div className="cd-k"><span className="cd-l cd-dim">DONE</span><span className="cd-l">{done} / {total}{total ? ` · ${Math.round((done / total) * 100)}%` : ''}</span></div>

      <div className="cd-k fs-subhead">
        <span className="cd-l cd-dim">SIGNALS · {wireState}</span>
        <button type="button" className="cd-l cd-link" onClick={wire.reload} disabled={wire.status === 'loading' || wire.status === 'refreshing'}>REFRESH</button>
      </div>
      <div className="fs-scroll fs-wire">
        {wire.items.length ? wire.items.slice(0, 24).map((item, k) => {
          const url = safeUrl(item.url)
          const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Untitled dispatch'
          const source = typeof item.source === 'string' && item.source.trim() ? item.source.trim() : 'Wire'
          const when = relTime(item.publishedAt, clock)
          const body = (
            <>
              <span className="fs-wire__t">{title}</span>
              <span className="cd-l cd-dim">{source.toUpperCase()}{when ? ` · ${when.toUpperCase()}` : ''}{url ? ' ↗' : ''}</span>
            </>
          )
          return url
            ? <a key={item.id ?? k} className="fs-wire__row" href={url} target="_blank" rel="noopener noreferrer">{body}</a>
            : <div key={item.id ?? k} className="fs-wire__row">{body}</div>
        }) : <p className="fs-none">{wire.status === 'error' ? `Nothing on the wire: ${describeError(wire.error)}` : wire.status === 'loading' ? 'Reading the wire…' : 'The wire is quiet.'}</p>}
      </div>
    </>
  )

  return (
    <div className={`cd rep ${field.cls}`} {...field.rootProps}>
      {field.chrome}

      {/* ------------------------------ the frame ------------------------------ */}
      <div className="fs-frame" style={{ left: F.x0, top: F.y0, width: FW, height: F.y1 - F.y0 }} data-ground="">
        <div className="fs-frame__head">
          <span className="cd-l cd-bright">OPEN WORK, BY WHEN IT IS DUE</span>
          <span className="cd-l cd-dim">{scopeName} · {open} OPEN</span>
        </div>
        {cols.map((c, i) => {
          const h = barH(c.rows.length)
          return (
            <button
              key={c.key}
              type="button"
              className={`rep-col${i === sel ? ' is-on' : ''}${c.key === 'late' && c.rows.length ? ' is-late' : ''}`}
              style={{ left: i * cw, width: cw, top: TOP - 18, bottom: 0 }}
              onClick={() => { setPick(i); buzz(4) }}
              onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHover(i) }}
              onPointerLeave={() => setHover(-1)}
              aria-pressed={i === sel}
              aria-label={`${c.title}: ${c.rows.length} open`}
            >
              <span className="rep-col__n" style={{ bottom: FOOT + h + 12 }}>{c.rows.length}</span>
              <span className="cd-l rep-col__label" style={{ top: base - F.y0 - (TOP - 18) + 16 }}>{c.label}</span>
            </button>
          )
        })}
      </div>

      {/* ------------------------------ the column ------------------------------ */}
      <section className="cd-ui cd-side fs-col" style={L.left} aria-label={col.title}>
        {!L.portrait ? <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">REPORTS</span><span className="cd-l cd-dim">{scopeName}</span></div> : null}
        <h1 key={`h${col.key}`} className="cd-brief__hi fs-swap">{col.title}</h1>
        <p className="cd-l fs-sub"><span className={col.key === 'late' && col.rows.length ? 'cd-late' : 'cd-bright'}>{col.rows.length} OPEN</span> · {col.sub}</p>
        <div key={`l${col.key}-${scopeName}`} className="fs-scroll fs-swap">
          {col.rows.length ? col.rows.map((e) => {
            const r = rowOf(e)
            const root = rootOf.get(e.projectId) ?? e.projectId
            return (
              <button key={`${e.isSub ? 's' : 'e'}${e.id}`} type="button" className="fs-row" onClick={() => onOpenCase?.(root)} title={`Open ${e.projectName}`}>
                <span className="cal-dot" style={{ background: r.late ? 'var(--late)' : caseColor(root) }} />
                <span className="fs-row__t">
                  <span className="fs-row__title">{e.title || 'Untitled entry'}</span>
                  <span className="cd-l fs-row__meta">{short(e.projectName || '—', 26).toUpperCase()}{e.isSub ? ' · STEP' : ''}{e.priority === 'high' ? ' · HIGH' : ''}</span>
                </span>
                <span className={`cd-l fs-row__when${r.late ? ' cd-late' : r.soon ? ' cd-bright' : ''}`}>{r.when}</span>
              </button>
            )
          }) : <p className="fs-none">{loading ? 'Reading the file…' : col.key === 'late' ? 'Nothing is late.' : 'Nothing falls here.'}</p>}
          {L.portrait ? <div className="fs-portrait-right">{right}</div> : null}
        </div>
      </section>

      {L.right ? <section className="cd-ui cd-side fs-col" style={L.right} aria-label="Scope and signals">{right}</section> : null}
    </div>
  )
}

export default Reporting
