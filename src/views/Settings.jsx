/**
 * Settings.jsx — what can be set, and how this install stands.
 *
 * Full screen, as every screen of points is (ui/Field.jsx):
 *   - the frame is the archive in points: a row for each case and a small
 *     patch for each entry in it, open ones bright, closed ones faint, late
 *     ones brightest. Tap a row to open the case.
 *   - the left column is what can be set: motion, the calendar (the week's
 *     first day, the class timetable) and the maintenance of this browser.
 *   - the right column is how the install stands: its version and counts,
 *     the memory it is using, and the clerk: which providers it can reach and
 *     what it sends them.
 *
 * Every control writes through lib/settings.js, which owns the storage, the
 * `casefile:settings` event and the stamps on <html>; this file is only the
 * view. Its old exports are re-exported, so `from '../views/Settings.jsx'`
 * still works, but anything outside this view should import the store from
 * lib/settings.js so it does not drag the view into the first bundle.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '@fontsource-variable/manrope'
import '../condense.css'
import '../field.css'
import {
  TIMETABLE_CHANGED,
  clearTimetable,
  getMemory,
  getSession,
  getTimetable,
  listProjects,
  logout,
  saveTimetable,
} from '../lib/api.js'
import * as clerk from '../lib/clerk.js'
import { flattenEntries, globalStats, statusTone } from '../lib/metrics.js'
import { KEY_REDUCED_MOTION, KEY_WEEK_START, applyPreferences, clearSettings, useSetting, writeSetting } from '../lib/settings.js'
import { caseColor } from '../ui/nav.js'
import { roundLayout, useField, useLattice } from '../ui/Field.jsx'
import { buzz } from '../ui/ScreenRuler.jsx'
import { Reveal } from '../ui/Points.jsx'

export * from '../lib/settings.js'

const APP_VERSION = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_APP_VERSION) || '0.2.0'
const BUILD_MODE = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.MODE) || 'development'

const HEAD = 40            // the frame's own line
const MEMORY_POLL_MS = 5000

const cx = (...p) => p.filter(Boolean).join(' ')
const upper = (s) => String(s || '').toUpperCase()

/* ------------------------------------------------------------------ *
 * readings
 * ------------------------------------------------------------------ */

/** One clock for the view: the app's if it passed one, ours otherwise. */
function useClock(external, interval = 30000) {
  const fixed = external instanceof Date ? external.getTime() : Number.isFinite(external) ? external : null
  const [tick, setTick] = useState(() => Date.now())
  useEffect(() => {
    if (fixed !== null) return undefined
    const id = setInterval(() => setTick(Date.now()), interval)
    return () => clearInterval(id)
  }, [fixed, interval])
  return fixed === null ? tick : fixed
}

/** Cases, from the prop when the app supplies them and from the API when it does not. */
function useProjects(external) {
  const provided = Array.isArray(external)
  const [state, setState] = useState({ data: [], status: provided ? 'ready' : 'loading' })
  useEffect(() => {
    if (provided) return undefined
    let alive = true
    listProjects()
      .then((rows) => { if (alive) setState({ data: Array.isArray(rows) ? rows.filter(Boolean) : [], status: 'ready' }) })
      .catch(() => { if (alive) setState({ data: [], status: 'error' }) })
    return () => { alive = false }
  }, [provided])
  return provided ? { data: external, status: 'ready' } : state
}

/** True when this browser has anything to clear. */
function cacheSupported() {
  if (typeof window === 'undefined') return false
  return (typeof navigator !== 'undefined' && !!navigator.serviceWorker) || typeof window.caches !== 'undefined'
}

async function purgeAppCache() {
  const jobs = []
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    jobs.push(Promise.resolve()
      .then(() => (navigator.serviceWorker.getRegistrations ? navigator.serviceWorker.getRegistrations() : []))
      .then((regs) => Promise.all((regs || []).map((r) => r.unregister()))))
  }
  if (typeof window !== 'undefined' && typeof window.caches !== 'undefined') {
    jobs.push(Promise.resolve()
      .then(() => window.caches.keys())
      .then((keys) => Promise.all((keys || []).map((k) => window.caches.delete(k)))))
  }
  await Promise.all(jobs)
}

/** Bytes, as '12 MB': KB under a megabyte, GB over a gigabyte. */
function sizeText(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const KB = 1024, MB = KB * 1024, GB = MB * 1024
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`
  return `${Math.max(1, Math.round(bytes / KB))} KB`
}

function uptimeText(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0))
  if (s < 60) return `${s}S`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}M`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}H ${String(m % 60).padStart(2, '0')}M`
  return `${Math.floor(h / 24)}D ${h % 24}H`
}

/**
 * The tab's JavaScript heap, where the browser will say. Chromium only:
 * `performance.memory` is non-standard, and the standard replacement needs a
 * cross-origin-isolated page, which this one is not.
 */
function readTabHeap() {
  try {
    const m = typeof performance !== 'undefined' ? performance.memory : null
    return m && Number.isFinite(m.usedJSHeapSize) ? m.usedJSHeapSize : null
  } catch {
    return null
  }
}

/**
 * The server's reading and the tab's, refreshed every few seconds while this
 * screen is open and the tab is in front. One chain of polls, ever: coming
 * back to the tab mid-request must not start a second one beside it.
 */
function useMemoryReading() {
  const [reading, setReading] = useState({ server: null, tab: readTabHeap(), status: 'loading' })
  useEffect(() => {
    let alive = true
    let timer = null
    let inFlight = false
    const tick = () => {
      if (timer) clearTimeout(timer)
      timer = null
      if (inFlight || document.hidden) return
      inFlight = true
      getMemory()
        .then((server) => { if (alive) setReading({ server, tab: readTabHeap(), status: 'ready' }) })
        .catch(() => { if (alive) setReading((r) => ({ ...r, tab: readTabHeap(), status: 'error' })) })
        .finally(() => {
          inFlight = false
          if (alive) timer = setTimeout(tick, MEMORY_POLL_MS)
        })
    }
    const onVisible = () => { if (!document.hidden) tick() }
    tick()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])
  return reading
}

/* ------------------------------------------------------------------ *
 * pieces
 * ------------------------------------------------------------------ */

/** A setting picked from a row of toggles. */
function Choice({ value, options, onChange, label }) {
  return (
    <span className="cd-toggles" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={String(v)} type="button" className={cx('cd-l cd-toggle', value === v && 'is-on')} aria-pressed={value === v} onClick={() => { if (value !== v) { onChange(v); buzz(4) } }}>
          {text}
        </button>
      ))}
    </span>
  )
}

/**
 * Something that cannot be taken back, behind one deliberate confirm. The
 * confirm unfolds under it, and folds away again after ten seconds of
 * hesitation; whatever the action throws is said, not swallowed.
 */
function Confirm({ name, act, confirmText, busyText, hint, disabled, why, onRun }) {
  const [arm, setArm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => {
    if (!arm) return undefined
    const t = setTimeout(() => setArm(false), 10000)
    return () => clearTimeout(t)
  }, [arm])
  const run = async () => {
    setBusy(true)
    setErr('')
    try {
      await onRun()
      setArm(false)
    } catch (e) {
      setErr(e && e.message ? e.message : 'That did not work.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="se-item">
      <div className="cd-k se-set">
        <span className="cd-l">{name}</span>
        <button type="button" className={cx('cd-l st-quiet', !arm && 'st-danger')} disabled={disabled || busy} title={disabled ? why : undefined} aria-expanded={arm} onClick={() => { setErr(''); setArm((a) => !a) }}>
          {arm ? 'CANCEL' : act}
        </button>
      </div>
      <p className="se-hint">{disabled ? why : hint}</p>
      <Reveal open={arm}>
        <div className="cd-k st-acts se-confirm" role="alert">
          <button type="button" className="cd-l cd-late st-quiet" onClick={run} disabled={busy}>{busy ? busyText : confirmText}</button>
          <button type="button" className="cd-l cd-link" onClick={() => setArm(false)}>KEEP</button>
        </div>
      </Reveal>
      <Reveal open={!!err}><p className="fs-none cd-late">{err}</p></Reveal>
    </div>
  )
}

/**
 * The class timetable: the registrar's .ics, uploaded once and kept in the
 * database, so the Calendar and the clerk read the same classes on every
 * device. Refused by the server if the file holds no classes.
 */
function Timetable() {
  const [info, setInfo] = useState(undefined)   // undefined: reading; null: none stored
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)

  const load = useCallback(() => {
    getTimetable()
      .then((t) => setInfo(t && t.ics ? { name: t.name, updatedAt: t.updatedAt } : null))
      .catch(() => setInfo(null))
  }, [])
  useEffect(() => { load() }, [load])

  const changed = () => {
    load()
    window.dispatchEvent(new Event(TIMETABLE_CHANGED))
  }
  const upload = async (file) => {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      await saveTimetable(await file.text(), file.name)
      changed()
    } catch (err) {
      setError(err && err.body && err.body.error ? err.body.error : 'That file could not be read.')
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }
  const remove = async () => {
    setBusy(true)
    try { await clearTimetable(); changed() } finally { setBusy(false) }
  }

  const when = info?.updatedAt ? new Date(info.updatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : ''
  return (
    <div className="se-item">
      <div className="cd-k se-set">
        <span className="cd-l">TIMETABLE</span>
        <span className="se-acts">
          {info ? <button type="button" className="cd-l st-quiet st-danger" disabled={busy} onClick={remove}>REMOVE</button> : null}
          <button type="button" className="cd-l cd-link" disabled={busy} onClick={() => fileRef.current?.click()}>
            {busy ? 'SAVING…' : info ? 'REPLACE .ICS' : 'UPLOAD .ICS'}
          </button>
        </span>
      </div>
      <p className="se-hint">
        {info === undefined
          ? 'Reading…'
          : info
            ? <><span className="se-hint__hi">{info.name || 'Your timetable'}</span>, updated {when}. The calendar and the clerk read it.</>
            : 'Your registrar’s calendar export (.ics). Until one is uploaded, the timetable bundled with the app is used.'}
      </p>
      <Reveal open={!!error}><p className="fs-none cd-late">{error}</p></Reveal>
      <input ref={fileRef} type="file" accept=".ics,text/calendar" hidden onChange={(e) => upload(e.target.files && e.target.files[0])} />
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * the screen
 * ------------------------------------------------------------------ */

export function Settings({ projects, now, onGo, onOpenCase }) {
  const clock = useClock(now)
  const { data: cases, status } = useProjects(projects)
  const unknown = status === 'error'

  const reducedMotion = useSetting(KEY_REDUCED_MOTION, false)
  const weekStart = useSetting(KEY_WEEK_START, 1)

  const [signInRequired, setSignInRequired] = useState(false)
  useEffect(() => {
    let alive = true
    getSession().then((s) => { if (alive) setSignInRequired(!!(s && s.required)) }).catch(() => {})
    return () => { alive = false }
  }, [])

  /* Asked once. The answer is a function of .env, which cannot change without
     a server restart, so there is nothing to poll for. */
  const [clerkState, setClerkState] = useState(null)
  useEffect(() => {
    let alive = true
    clerk.status().then((st) => { if (alive) setClerkState(st) })
    return () => { alive = false }
  }, [])

  const memory = useMemoryReading()
  const stats = useMemo(() => globalStats(cases, clock), [cases, clock])
  const supported = useMemo(() => cacheSupported(), [])

  /* ---- the archive: a row a case, its sub-cases' entries folded into it ---- */
  const rows = useMemo(() => {
    const list = Array.isArray(cases) ? cases : []
    const byId = new Map(list.map((p) => [p.id, p]))
    const rootOf = (p) => { let r = p; const seen = new Set(); while (r && r.parentId != null && byId.has(r.parentId) && !seen.has(r.id)) { seen.add(r.id); r = byId.get(r.parentId) } return r }
    const out = new Map()
    for (const p of list) if (p.parentId == null || !byId.has(p.parentId)) out.set(p.id, { p, entries: [] })
    for (const e of flattenEntries(list)) {
      const root = rootOf(byId.get(e.projectId))
      const row = root && out.get(root.id)
      if (!row) continue
      const tone = e.completed ? 'done' : statusTone(e.dueDate, clock)
      row.entries.push({ id: `${e.isSub ? 's' : 'e'}${e.id}`, tone })
    }
    /* Within a row: late first, then the rest of the open, then what is closed. */
    const rank = { overdue: 0, soon: 1, later: 2, none: 3, done: 9 }
    for (const r of out.values()) r.entries.sort((a, b) => (rank[a.tone] ?? 3) - (rank[b.tone] ?? 3))
    return [...out.values()]
  }, [cases, clock])

  const field = useField({ screen: 'settings', onGo })
  const { F, L } = field
  const FW = F.x1 - F.x0

  const geo = useMemo(() => {
    const top = F.y0 + HEAD + 14
    const bottom = F.y1 - 18
    const fit = Math.max(1, Math.floor((bottom - top) / 34))
    const shown = rows.slice(0, fit)
    const n = Math.max(1, shown.length)
    const RH = Math.min(72, (bottom - top) / n)
    const x0 = F.x0 + 18
    const x1 = F.x1 - 18
    const NAME = 20
    const most = Math.max(1, ...shown.map((r) => r.entries.length))
    let s = 10
    let step = 15
    let cols = 1
    for (; s >= 3; s -= 1) {
      step = s + 5
      cols = Math.max(1, Math.floor((x1 - x0 + 4) / step))
      if (Math.ceil(most / cols) * step <= RH - NAME - 8) break
    }
    s = Math.max(3, s)
    const out = shown.map((r, i) => {
      const y = top + i * RH
      const room = Math.max(1, Math.floor((RH - NAME - 8) / step)) * cols
      const cells = r.entries.slice(0, room).map((e, k) => ({ ...e, x: x0 + (k % cols) * step, y: y + NAME + Math.floor(k / cols) * step }))
      return { ...r, y, cells }
    })
    return { rows: out, RH, x0, x1, s, more: rows.length - shown.length }
  }, [rows, F.x0, F.y0, F.x1, F.y1]) // eslint-disable-line react-hooks/exhaustive-deps

  const layout = useMemo(() => {
    const lines = [{ x0: F.x0, y0: F.y0 + HEAD, x1: F.x1, y1: F.y0 + HEAD, a: 0.32, gap: 2.6 }]
    const patches = []
    for (const r of geo.rows) {
      lines.push({ x0: geo.x0, y0: r.y + geo.RH - 5, x1: geo.x1, y1: r.y + geo.RH - 5, a: 0.12, gap: 4.2, key: `r${r.p.id}` })
      for (const c of r.cells) {
        const a = c.tone === 'done' ? 0.2 : c.tone === 'overdue' ? 1 : c.tone === 'soon' ? 0.85 : 0.66
        patches.push({ x0: c.x, y0: c.y, x1: c.x + geo.s, y1: c.y + geo.s, a, per: Math.max(2.5, (geo.s * geo.s) / 14), cap: 18, key: c.id })
      }
    }
    return roundLayout({ frame: F, lines, nodes: [], patches, glow: null })
  }, [geo, F.x0, F.y0, F.x1, F.y1]) // eslint-disable-line react-hooks/exhaustive-deps

  const [hover, setHover] = useState(null)
  const lit = geo.rows.find((r) => r.p.id === hover)
  useLattice(field, layout, lit ? roundLayout({ x0: geo.x0 - 8, y0: lit.y - 4, x1: geo.x1 + 8, y1: lit.y + geo.RH - 8 }) : null)

  /* ------------------------------ the frame ------------------------------ */
  const frame = (
    <div className={cx('fs-frame se-frame', hover != null && 'is-hovering')} style={{ left: F.x0, top: F.y0, width: FW, height: F.y1 - F.y0 }} data-ground="">
      <div className="fs-frame__head">
        <span className="cd-l cd-bright">THE ARCHIVE · {rows.length} {rows.length === 1 ? 'CASE' : 'CASES'}</span>
        <span className="cd-l cd-dim">{unknown ? 'UNREADABLE' : `${stats.total} ${stats.total === 1 ? 'ENTRY' : 'ENTRIES'} · ${stats.open} OPEN`}</span>
      </div>
      {!rows.length ? <p className="cd-l cd-dim se-empty">{unknown ? 'THE SERVER DID NOT ANSWER' : 'NO CASES YET'}</p> : null}
      {geo.rows.map((r, i) => {
        const open = r.entries.filter((e) => e.tone !== 'done').length
        const late = r.entries.filter((e) => e.tone === 'overdue').length
        return (
          <button
            key={r.p.id}
            type="button"
            className={cx('se-row', hover === r.p.id && 'is-on')}
            style={{ left: geo.x0 - F.x0 - 8, top: r.y - F.y0 - 6, width: geo.x1 - geo.x0 + 16, height: geo.RH - 4, '--i': i }}
            onClick={() => { if (onOpenCase) { buzz(4); onOpenCase(r.p.id) } }}
            onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHover(r.p.id) }}
            onPointerLeave={() => setHover(null)}
            aria-label={`${r.p.name || 'Untitled case'}: ${open} open of ${r.entries.length}. Open the case.`}
          >
            <span className="cd-l se-row__name"><span className="cd-an__dot" style={{ background: caseColor(r.p.id) }} />{upper(r.p.name || 'Untitled')}</span>
            <span className="cd-l se-row__n">{late ? <span className="cd-late">{late} LATE · </span> : null}{open} / {r.entries.length}</span>
          </button>
        )
      })}
      {geo.more > 0 ? <span className="cd-l cd-dim se-more">+{geo.more} MORE {geo.more === 1 ? 'CASE' : 'CASES'}</span> : null}
    </div>
  )

  /* ------------------------------ the left column ------------------------------ */
  const left = (
    <>
      <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">SETTINGS</span><span className="cd-l cd-dim">THIS BROWSER</span></div>
      <h1 className="cd-brief__hi st-title">Settings</h1>
      <p className="cd-l fs-sub">KEPT IN THIS BROWSER. NOTHING HERE TOUCHES THE ARCHIVE.</p>
      <div className="fs-scroll se-scroll">
        <div className="cd-k fs-subhead"><span className="cd-l cd-bright">MOTION</span></div>
        <div className="se-item">
          <div className="cd-k se-set">
            <span className="cd-l">REDUCE MOTION</span>
            <Choice label="Reduce motion" value={!!reducedMotion} options={[[false, 'OFF'], [true, 'ON']]} onChange={(v) => writeSetting(KEY_REDUCED_MOTION, v ? true : null)} />
          </div>
          <p className="se-hint">On, the points hold still between screens and everything opens at once. Off follows the system&rsquo;s setting.</p>
        </div>

        <div className="cd-k fs-subhead"><span className="cd-l cd-bright">CALENDAR</span></div>
        <div className="se-item">
          <div className="cd-k se-set">
            <span className="cd-l">WEEK STARTS</span>
            <Choice label="Week starts on" value={Number(weekStart) === 0 ? 0 : 1} options={[[1, 'MON'], [0, 'SUN']]} onChange={(v) => writeSetting(KEY_WEEK_START, v === 1 ? null : v)} />
          </div>
          <p className="se-hint">The first column of every month, and of the date picker.</p>
        </div>
        <Timetable />

        <div className="cd-k fs-subhead"><span className="cd-l cd-bright">MAINTENANCE</span><span className="cd-l cd-dim">THIS BROWSER ONLY</span></div>
        <Confirm
          name="CACHED APP"
          act="CLEAR"
          confirmText="CLEAR AND RELOAD"
          busyText="CLEARING…"
          hint="Unregisters the service worker, empties its caches and reloads. For when a build looks stale."
          disabled={!supported}
          why="This browser has no service worker or cache to clear."
          onRun={async () => { await purgeAppCache(); window.location.reload() }}
        />
        <Confirm
          name="PREFERENCES"
          act="RESET"
          confirmText="RESET EVERY SETTING"
          busyText="RESETTING…"
          hint="Forgets every setting here: motion follows the system again, and the week starts on Monday."
          onRun={async () => { clearSettings(); applyPreferences() }}
        />
        {signInRequired ? (
          <Confirm
            name="THIS BROWSER"
            act="SIGN OUT"
            confirmText="SIGN OUT"
            busyText="SIGNING OUT…"
            hint="Your archive stays as it is. Signing in again brings it back."
            onRun={async () => { await logout(); window.location.reload() }}
          />
        ) : null}
        {L.portrait ? <div className="fs-portrait-right">{right(true)}</div> : null}
      </div>
    </>
  )

  /* ------------------------------ the right column ------------------------------ */
  function right(inline = false) {
    const { server, tab } = memory
    const down = memory.status === 'error' && !server
    const rss = server?.server?.rss
    /* Hosted, the server is a cloud function on someone else's machine: its
       RAM is not this computer's, so the share of it is left out. */
    const hosted = !!server?.hosted
    const total = hosted ? null : server?.machine?.total
    const together = Number.isFinite(rss) ? rss + (Number.isFinite(tab) ? tab : 0) : null
    const share = together !== null && total > 0 ? together / total : null
    const pct = stats.total ? Math.round((stats.done / stats.total) * 100) : 0
    const providers = clerkState?.providers || []

    const body = (
      <>
        {inline ? <div className="cd-k fs-subhead"><span className="cd-l cd-bright">THIS INSTALL</span><span className="cd-l cd-dim">V{APP_VERSION}</span></div> : null}
        <div className="cd-k"><span className="cd-l cd-dim">BUILD</span><span className="cd-l">{upper(BUILD_MODE)}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">CASES</span><span className="cd-l">{unknown ? '—' : rows.length}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">ENTRIES</span><span className="cd-l">{unknown ? '—' : `${stats.total}${stats.subs ? ` · ${stats.subs} SUB` : ''}`}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">OPEN</span><span className="cd-l">{unknown ? '—' : stats.open}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">LATE</span><span className={cx('cd-l', stats.overdue && 'cd-late')}>{unknown ? '—' : stats.overdue}</span></div>
        <div className="cd-an__meter fs-meter" role="img" aria-label={`${stats.done} of ${stats.total} closed`}><span style={{ width: `${pct}%` }} /></div>
        <div className="cd-k"><span className="cd-l cd-dim">CLOSED</span><span className="cd-l">{stats.done} / {stats.total} · {pct}%</span></div>

        <div className="cd-k fs-subhead">
          <span className="cd-l cd-bright">MEMORY</span>
          <span className={cx('cd-l', down ? 'cd-late' : 'cd-dim')}>{memory.status === 'loading' ? 'MEASURING…' : down ? 'NO ANSWER' : `LIVE · EVERY ${MEMORY_POLL_MS / 1000}S`}</span>
        </div>
        <div className="cd-k"><span className="cd-l cd-dim">SERVER</span><span className="cd-l">{sizeText(rss)}{server ? <span className="cd-dim"> · UP {uptimeText(server.server.uptime)}</span> : null}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">THIS TAB</span><span className="cd-l">{Number.isFinite(tab) ? sizeText(tab) : 'NOT REPORTED'}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">TOGETHER</span><span className="cd-l">{sizeText(together)}{share !== null ? <span className="cd-dim"> · {share < 0.001 ? '<0.1' : (share * 100).toFixed(1)}% OF RAM</span> : null}</span></div>
        <div className="cd-k"><span className="cd-l cd-dim">DATABASE</span><span className="cd-l">{sizeText(server?.database?.bytes)}<span className="cd-dim">{hosted ? ' · IN THE CLOUD' : ' · ON DISK'}</span></span></div>
        {share !== null ? <div className="cd-an__meter fs-meter" role="img" aria-label={`${(share * 100).toFixed(1)}% of this computer's memory`}><span style={{ width: `${Math.max(0.5, share * 100)}%` }} /></div> : null}
        <p className="se-hint se-hint--after">
          {hosted
            ? 'Hosted: the server runs in the cloud, so only its own process is measured.'
            : 'The server figure is everything its process holds; the tab figure is the page’s own JavaScript, not the browser’s share of drawing it.'}
        </p>

        <div className="cd-k fs-subhead">
          <span className="cd-l cd-bright">THE CLERK</span>
          <span className={cx('cd-l', clerkState?.ready ? 'cd-bright' : 'cd-dim')}>{clerkState === null ? 'CHECKING…' : clerkState.ready ? 'ON DUTY' : 'OFF'}</span>
        </div>
        {providers.map((pr) => (
          <div key={pr.id} className="cd-k" title={pr.env}>
            <span className="cd-l"><span className="cd-an__dot" style={{ background: pr.configured ? 'var(--ink)' : 'transparent', boxShadow: pr.configured ? 'none' : 'inset 0 0 0 1px var(--ink-3)' }} />{upper(pr.label)}</span>
            <span className={cx('cd-l', pr.configured ? 'cd-bright' : 'cd-dim')}>{pr.configured ? 'KEY SET' : 'NO KEY'}</span>
          </div>
        ))}
        {clerkState?.ready ? (
          <>
            <div className="cd-k"><span className="cd-l cd-dim">FILING</span><span className="cd-l" title={clerkState.routing?.deep?.model}>{clerkState.routing?.deep ? upper(`${clerkState.routing.deep.label} · ${clerkState.routing.deep.model}`) : '—'}</span></div>
            <div className="cd-k"><span className="cd-l cd-dim">BRIEF, CHAT</span><span className="cd-l" title={clerkState.routing?.fast?.model}>{clerkState.routing?.fast ? upper(`${clerkState.routing.fast.label} · ${clerkState.routing.fast.model}`) : '—'}</span></div>
          </>
        ) : clerkState ? (
          <p className="se-hint se-hint--after">Add GEMINI_API_KEY or GROQ_API_KEY to .env and restart the server. Both have a free tier.</p>
        ) : null}
        <p className="se-hint se-hint--after">
          The clerk is the one thing that sends anything anywhere. When you ask it something or file the pad, that text goes to the provider above with your case names, their entries and your timetable. Nothing is sent at any other time. Keys stay on the server.
        </p>
      </>
    )
    if (inline) return body
    return (
      <>
        <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">THIS INSTALL</span><span className="cd-l cd-dim">V{APP_VERSION}</span></div>
        <div className="fs-scroll se-scroll">{body}</div>
      </>
    )
  }

  return (
    <div className={`cd se ${field.cls}`} {...field.rootProps}>
      {field.chrome}
      {frame}
      <section className="cd-ui cd-side fs-col" style={L.left} aria-label="Settings">{left}</section>
      {L.right ? <section className="cd-ui cd-side fs-col" style={L.right} aria-label="This install">{right()}</section> : null}
    </div>
  )
}

export default Settings
