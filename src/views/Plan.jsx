/**
 * Plan — boards of steps, laid out top to bottom, drawn in points.
 *
 * Each board is a set of chains. The first is the main line, running down;
 * every other chain hangs off a card (its `from`) to that card's left or
 * right (its `side`, right when unset) and runs down from there, so a step
 * can fork either way. Cards snap into place — there is nothing to drag or
 * line up — and the arrows are drawn from where the cards land.
 *
 *   data = { chains: [{ id, from: cardId | null, side?: 'left' | 'right',
 *                       cards: [{ id, title, body }] }] }
 *
 * A card is one box of plain text that grows as it is written in. Older cards
 * may still carry a `body`: it is shown in the same box under the title, and
 * folded into the title the first time that card is edited.
 *
 * The screen stands on the same points as the others (ui/Field.jsx): in the
 * frame, the board, where the arrows, the corners of every card and a fine
 * dust are points on the board's own plane (lib/condense/lattice.js `view`),
 * so they pan and zoom with it; the words are text over them. Every line is
 * keyed to its card, so a card that grows as it is written in moves only its
 * own corners and the arrows after it. On the left, the boards; on the right,
 * the outline of this one and the zoom. The canvas pans (drag the background,
 * or scroll) and zooms (pinch, or Ctrl + scroll); where you left it is
 * remembered per board. Boards are saved whole, a moment after the last change.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import '@fontsource-variable/manrope'
import '../condense.css'
import '../field.css'
import { createBoard, deleteBoard, getBoards, orderBoards, saveBoard } from '../lib/api.js'
import { onRemoteChange, typingSomewhere } from '../lib/live.js'
import { roundLayout, useField, useLattice } from '../ui/Field.jsx'
import { buzz } from '../ui/ScreenRuler.jsx'
import { Reveal } from '../ui/Points.jsx'

function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

const uid = () => Math.random().toString(36).slice(2, 9)
const blankCard = () => ({ id: uid(), title: '', body: '' })

const CARD_W = 240
const GAP_X = 84
const GAP_Y = 56
const ANCHOR = 22          // px down a card where arrows meet it: its first line
const SAVE_AFTER_MS = 600
const MIN_K = 0.3
const MAX_K = 2
const PAD = 40
const HEAD = 44            // the frame's own line, over the board

const ACTIVE_KEY = 'casefile.planBoard'
const viewKey = (id) => `casefile.planView.${id}`
const readStore = (k) => { try { return localStorage.getItem(k) } catch { return null } }
const writeStore = (k, v) => { try { localStorage.setItem(k, v) } catch { /* private window */ } }

const clampK = (k) => Math.min(MAX_K, Math.max(MIN_K, k))
const two = (n) => String(n).padStart(2, '0')
const firstLine = (c) => (c.title || '').split('\n')[0].trim() || (c.body || '').split('\n')[0].trim()
const ease = (t) => 1 - Math.pow(1 - t, 3)

/* --------------------------------------------------------------------------
   where every card lands
   -------------------------------------------------------------------------- */

/* Columns and rows: the main line down column 0 from row 0; a branch starts
   in the column beside the card it hangs from (left or right), level with it
   if that column has room for all of it (and its "+" slot) there, or on the
   first row below that does. Parents are placed before branches; columns to
   the left of the main line are shifted back to start at 0 at the end. */
function layoutOf(chains) {
  const cardAt = new Map()
  for (const ch of chains) for (const c of ch.cards) cardAt.set(c.id, ch)
  const pos = new Map()
  const slots = new Map()
  const cells = new Map()
  const free = (col, a, b) => {
    const s = cells.get(col)
    if (!s) return true
    for (let r = a; r <= b; r++) if (s.has(r)) return false
    return true
  }
  const take = (col, a, b) => {
    if (!cells.has(col)) cells.set(col, new Set())
    for (let r = a; r <= b; r++) cells.get(col).add(r)
  }

  let pending = [...chains]
  for (let guard = 0; pending.length && guard < 500; guard++) {
    const next = []
    for (const ch of pending) {
      let col = 0
      let minRow = 0
      if (ch.from && cardAt.has(ch.from)) {
        const p = pos.get(ch.from)
        if (!p) { next.push(ch); continue }
        col = p.col + (ch.side === 'left' ? -1 : 1)
        minRow = p.row
      }
      const len = ch.cards.length                 // the row after the last card is the "+" slot
      let r = minRow
      while (!free(col, r, r + len)) r++
      take(col, r, r + len)
      ch.cards.forEach((c, i) => pos.set(c.id, { col, row: r + i }))
      slots.set(ch.id, { col, row: r + len })
    }
    if (next.length === pending.length) break   // a cycle in damaged data: leave the rest out
    pending = next
  }
  let min = 0
  for (const p of [...pos.values(), ...slots.values()]) min = Math.min(min, p.col)
  if (min < 0) for (const p of [...pos.values(), ...slots.values()]) p.col -= min
  let cols = 1
  let nrows = 1
  for (const p of [...pos.values(), ...slots.values()]) {
    cols = Math.max(cols, p.col + 1)
    nrows = Math.max(nrows, p.row + 1)
  }
  return { pos, slots, cols, rows: nrows }
}

/* --------------------------------------------------------------------------
   changes to a board's data — each takes a copy and changes it in place
   -------------------------------------------------------------------------- */

function findCard(data, id) {
  for (const ch of data.chains) {
    const i = ch.cards.findIndex((c) => c.id === id)
    if (i >= 0) return { ch, i }
  }
  return null
}

/* Removing a card: anything branching off it moves to the card before it
   (or the one its chain hangs from, or the one after); with nowhere to go,
   those branches go too. A branch left empty is dropped. */
function removeCard(data, id) {
  const at = findCard(data, id)
  if (!at) return
  const { ch, i } = at
  const heir = ch.cards[i - 1]?.id || ch.from || ch.cards[i + 1]?.id || null
  ch.cards.splice(i, 1)
  const orphans = data.chains.filter((x) => x.from === id)
  for (const o of orphans) o.from = heir
  if (!heir) dropChains(data, orphans.map((o) => o.id))
  if (!ch.cards.length && ch !== data.chains[0]) {
    const subs = data.chains.filter((x) => x.from && !findCard(data, x.from))
    dropChains(data, [ch.id, ...subs.map((s) => s.id)])
  }
}

function dropChains(data, ids) {
  const gone = new Set(ids)
  let grew = true
  while (grew) {
    grew = false
    for (const ch of data.chains) {
      if (gone.has(ch.id)) continue
      const parent = ch.from && data.chains.find((x) => x.cards.some((c) => c.id === ch.from))
      if (parent && gone.has(parent.id)) { gone.add(ch.id); grew = true }
    }
  }
  data.chains = data.chains.filter((ch, i) => i === 0 || !gone.has(ch.id))
}

/* --------------------------------------------------------------------------
   the screen
   -------------------------------------------------------------------------- */

export default function Plan({ onGo }) {
  /* undefined while loading. */
  const [boards, setBoards] = useState(undefined)
  const [activeId, setActiveId] = useState(() => Number(readStore(ACTIVE_KEY)) || null)
  const [error, setError] = useState(null)
  const [saving, setSaving] = useState('saved')

  const boardsRef = useRef(boards)
  boardsRef.current = boards
  const timers = useRef(new Map())

  const savingRef = useRef(saving)
  savingRef.current = saving

  useEffect(() => {
    let live = true
    getBoards()
      .then((list) => { if (live) setBoards(Array.isArray(list) ? list : []) })
      .catch((err) => { if (live) { setBoards([]); setError(err?.message || 'The boards could not be loaded.') } })
    /* A board changed on another device. Loaded again only when everything
       here is saved and nothing is being typed: an edit in hand, or one that
       failed to save, is never written over. */
    const off = onRemoteChange(
      () => getBoards()
        .then((list) => {
          if (!live || !Array.isArray(list) || timers.current.size || savingRef.current !== 'saved') return
          if (JSON.stringify(list) !== JSON.stringify(boardsRef.current)) setBoards(list)
        })
        .catch(() => { /* the next change will try again */ }),
      () => timers.current.size > 0 || savingRef.current !== 'saved' || typingSomewhere(),
    )
    return () => { live = false; off() }
  }, [])

  const active = boards?.find((b) => b.id === activeId) || boards?.[0] || null
  useEffect(() => { if (active) writeStore(ACTIVE_KEY, String(active.id)) }, [active])

  const flush = useCallback(async (id) => {
    clearTimeout(timers.current.get(id))
    timers.current.delete(id)
    const b = boardsRef.current?.find((x) => x.id === id)
    if (!b) return
    try {
      await saveBoard(id, { data: b.data })
      if (!timers.current.size) setSaving('saved')
      setError(null)
    } catch (err) {
      setSaving('error')
      setError(err?.message || 'The board could not be saved.')
    }
  }, [])

  /* Every pending save goes out when the screen does. */
  useEffect(() => () => { for (const id of [...timers.current.keys()]) flush(id) }, [flush])
  useEffect(() => {
    const out = (e) => { if (timers.current.size) { for (const id of [...timers.current.keys()]) flush(id); e.preventDefault() } }
    window.addEventListener('beforeunload', out)
    return () => window.removeEventListener('beforeunload', out)
  }, [flush])

  /* A change to a board's cards: a copy, changed, shown, saved behind. */
  const edit = useCallback((id, fn) => {
    const list = boardsRef.current
    const b = list?.find((x) => x.id === id)
    if (!b) return
    const data = structuredClone(b.data)
    if (!Array.isArray(data.chains)) data.chains = []
    fn(data)
    const next = list.map((x) => (x.id === id ? { ...x, data } : x))
    boardsRef.current = next
    setBoards(next)
    setSaving('saving')
    clearTimeout(timers.current.get(id))
    timers.current.set(id, setTimeout(() => flush(id), SAVE_AFTER_MS))
  }, [flush])

  /* Naming a board — a new one or this one — happens in a field in the left
     column; deleting one asks there too. */
  const [form, setForm] = useState(null)        // { mode: 'new' | 'rename', value }
  const [confirming, setConfirming] = useState(false)

  const startNew = () => { setConfirming(false); setForm({ mode: 'new', value: '' }) }
  const startRename = () => {
    if (!active) return
    setConfirming(false)
    setForm({ mode: 'rename', value: active.name })
  }

  const submitForm = useCallback(async () => {
    if (!form) return
    const name = form.value.trim()
    if (!name) return
    setForm(null)
    if (form.mode === 'rename') {
      if (!active || name === active.name) return
      setBoards((list) => list.map((x) => (x.id === active.id ? { ...x, name } : x)))
      try { await saveBoard(active.id, { name }) } catch (err) { setError(err?.message || 'The name could not be saved.') }
      return
    }
    try {
      const b = await createBoard(name, { chains: [{ id: uid(), from: null, cards: [blankCard()] }] })
      setBoards((list) => [...(list || []), b])
      setActiveId(b.id)
    } catch (err) {
      setError(err?.message || 'The board could not be made.')
    }
  }, [form, active])

  const remove = useCallback(async () => {
    if (!active) return
    setConfirming(false)
    clearTimeout(timers.current.get(active.id))
    timers.current.delete(active.id)
    try {
      await deleteBoard(active.id)
      setBoards((list) => list.filter((x) => x.id !== active.id))
      setActiveId(null)
    } catch (err) {
      setError(err?.message || 'The board could not be deleted.')
    }
  }, [active])

  const reorder = useCallback((id, to) => {
    const list = [...(boardsRef.current || [])]
    const from = list.findIndex((x) => x.id === id)
    if (from < 0 || to < 0 || to >= list.length) return
    const [b] = list.splice(from, 1)
    list.splice(to, 0, b)
    setBoards(list)
    orderBoards(list.map((x) => x.id)).catch((err) => setError(err?.message || 'The order could not be saved.'))
  }, [])

  const pickBoard = (id) => {
    if (active && timers.current.has(active.id)) flush(active.id)
    setActiveId(id)
    setForm(null)
    setConfirming(false)
    buzz(4)
  }

  /* ---- the ground ---- */
  const field = useField({ screen: 'plan', onGo })
  const { F, L } = field
  /* With no board: one faint line where the main line will run. */
  const cxF = (F.x0 + F.x1) / 2
  const emptyLayout = boards !== undefined && !active
    ? roundLayout({
      frame: F,
      lines: [{ x0: cxF, y0: F.y0 + 120, x1: cxF, y1: F.y1 - 90, a: 0.2, gap: 5 }],
      nodes: [[cxF, F.y0 + 120]],
    })
    : null
  useLattice(field, emptyLayout)

  /* The right column's contents come from the board (it knows the view). */
  const [rightEl, setRightEl] = useState(null)

  const cardCount = (b) => (b ? b.data.chains.reduce((k, ch) => k + ch.cards.length, 0) : 0)
  const n = cardCount(active)
  const savedText = saving === 'saving' ? 'SAVING…' : saving === 'error' ? 'NOT SAVED' : 'SAVED'

  const formField = form ? (
    <form className="cd-write pl-form" onSubmit={(e) => { e.preventDefault(); submitForm() }}>
      <label className="cd-write__field is-small">
        <span className="cd-l cd-write__tag">{form.mode === 'rename' ? 'RENAME' : 'NEW'}</span>
        <input
          className="cd-input"
          value={form.value}
          onChange={(e) => setForm((f) => (f ? { ...f, value: e.target.value } : f))}
          placeholder="board name"
          aria-label={form.mode === 'rename' ? 'Rename board' : 'New board'}
          autoFocus
          autoComplete="off"
          enterKeyHint="done"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setForm(null) } }}
        />
      </label>
      <div className="cd-k">
        <button type="submit" className="cd-l cd-link" disabled={!form.value.trim()}>{form.mode === 'rename' ? 'SAVE' : 'CREATE'}</button>
        <button type="button" className="cd-l cd-dim pl-quiet" onClick={() => setForm(null)}>CANCEL</button>
      </div>
    </form>
  ) : null

  const left = (
    <>
      {!L.portrait ? <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">PLAN</span><span className="cd-l cd-dim">{boards ? `${boards.length} ${boards.length === 1 ? 'BOARD' : 'BOARDS'}` : ''}</span></div> : null}
      <h1 key={`h${active?.id ?? ''}`} className="cd-brief__hi pl-title fs-swap">{active ? active.name : boards === undefined ? 'Plan' : 'No boards yet'}</h1>
      <p className="cd-l fs-sub">
        {active
          ? <><span className="cd-bright">{n} {n === 1 ? 'STEP' : 'STEPS'}</span> · <span className={saving === 'error' ? 'cd-late' : undefined} aria-live="polite">{savedText}</span></>
          : boards === undefined ? 'READING…' : 'A BOARD IS A LINE OF STEPS, TOP TO BOTTOM, THAT CAN BRANCH LEFT OR RIGHT.'}
      </p>

      <Reveal open={!!(confirming && active)}>
        {active ? (
          <div className="pl-confirm" role="alert">
            <p className="cd-brief__line">Delete {active.name} and its {n} {n === 1 ? 'step' : 'steps'}? This cannot be undone.</p>
            <div className="cd-k">
              <button type="button" className="cd-l cd-late pl-quiet" onClick={remove}>DELETE BOARD</button>
              <button type="button" className="cd-l cd-link" onClick={() => setConfirming(false)}>KEEP</button>
            </div>
          </div>
        ) : null}
      </Reveal>
      <Reveal open={!!form && !(confirming && active)}>{formField}</Reveal>

      <div className="fs-scroll">
        <div className="fs-list">
          {(boards || []).map((b, i) => {
            const on = active?.id === b.id
            return (
              <div key={b.id} className={cx('pl-board', on && 'is-on')}>
                <button type="button" className={cx('cd-k fs-pick', on && 'is-on')} onClick={() => pickBoard(b.id)} aria-pressed={on}>
                  <span className="cd-an__dot" style={{ background: on ? 'var(--ink)' : 'transparent', boxShadow: on ? 'none' : 'inset 0 0 0 1px var(--ink-3)' }} />
                  <span className="cd-l fs-pick__name">{(b.name || 'Untitled').toUpperCase()}</span>
                  <span className="cd-l cd-an__n">{cardCount(b)}</span>
                </button>
                {on && boards.length > 1 ? (
                  <span className="pl-board__move fs-fadein">
                    <button type="button" className="cd-l pl-quiet" disabled={i === 0} onClick={() => reorder(b.id, i - 1)} aria-label="Move board up">↑</button>
                    <button type="button" className="cd-l pl-quiet" disabled={i === boards.length - 1} onClick={() => reorder(b.id, i + 1)} aria-label="Move board down">↓</button>
                  </span>
                ) : null}
              </div>
            )
          })}
        </div>
        <div className="cd-k pl-actions">
          <button type="button" className="cd-l cd-link" onClick={startNew}>NEW BOARD</button>
          {active ? <button type="button" className="cd-l pl-quiet" onClick={startRename}>RENAME</button> : null}
          {active ? <button type="button" className="cd-l pl-quiet pl-danger" onClick={() => { setForm(null); setConfirming(true) }}>DELETE</button> : null}
        </div>
        <Reveal open={!!error}><p className="fs-none cd-late">{error}</p></Reveal>
        {L.portrait ? <div className="fs-portrait-right" ref={setRightEl} /> : null}
      </div>
    </>
  )

  return (
    <div className={`cd pl ${field.cls}`} {...field.rootProps}>
      {field.chrome}

      {active ? (
        <Board key={active.id} board={active} edit={edit} field={field} rightEl={rightEl} savedText={savedText} />
      ) : boards !== undefined ? (
        <div className="fs-frame pl-empty" style={{ left: F.x0, top: F.y0, width: F.x1 - F.x0, height: F.y1 - F.y0 }} data-ground="">
          <div className="fs-frame__head"><span className="cd-l cd-bright">PLAN</span><span className="cd-l cd-dim">NO BOARDS</span></div>
          {!form ? <button type="button" className="cd-l cd-link pl-empty__go" style={{ top: 120 - 40 }} onClick={startNew}>START A BOARD</button> : null}
        </div>
      ) : null}

      <section className="cd-ui cd-side fs-col" style={L.left} aria-label="Boards">{left}</section>
      {L.right ? <section className="cd-ui cd-side fs-col" style={L.right} aria-label="Outline" ref={setRightEl} /> : null}
    </div>
  )
}

/* --------------------------------------------------------------------------
   one board: the canvas, its cards and their arrows
   -------------------------------------------------------------------------- */

function Board({ board, edit, field, rightEl, savedText }) {
  const chains = board.data.chains || []
  const layout = useMemo(() => layoutOf(chains), [chains])
  const change = useCallback((fn) => edit(board.id, fn), [edit, board.id])
  const { F } = field
  const FW = F.x1 - F.x0
  const FH = F.y1 - F.y0
  const FRef = useRef(F)
  FRef.current = F

  /* Which card was just made, and which is picked (its words open, its
     actions shown, its corners lit). */
  const [fresh, setFresh] = useState(null)
  const [sel, setSel] = useState(null)

  /* ---- the view: pan and zoom ---------------------------------------- */
  const [view, setView] = useState(() => {
    try {
      const v = JSON.parse(readStore(viewKey(board.id)) || 'null')
      if (v && [v.x, v.y, v.k].every(Number.isFinite)) return { x: v.x, y: v.y, k: clampK(v.k) }
    } catch { /* fall through */ }
    return { x: PAD, y: HEAD + PAD, k: 1 }
  })
  useEffect(() => {
    const t = setTimeout(() => writeStore(viewKey(board.id), JSON.stringify(view)), 300)
    return () => clearTimeout(t)
  }, [view, board.id])

  const portRef = useRef(null)
  const gridRef = useRef(null)
  const stageRef = useRef(null)

  /* Moving the view never re-renders the board: the live view lives in a
     ref, and each frame writes it onto the stage's transform and the points'
     view (the lattice draws the board's points through it). A moment after
     it stops, the view is committed to state once. */
  const viewRef = useRef(view)
  const paintRaf = useRef(0)
  const settleT = useRef(0)
  const latView = () => {
    const { x, y, k } = viewRef.current
    return { x: FRef.current.x0 + x, y: FRef.current.y0 + y, k }
  }
  const paint = useCallback(() => {
    paintRaf.current = 0
    const { x, y, k } = viewRef.current
    if (stageRef.current) stageRef.current.style.transform = `translate(${x}px, ${y}px) scale(${k})`
    const l = field.lat.current
    if (l && l.view) l.view = latView()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const moveTo = useCallback((next) => {
    viewRef.current = typeof next === 'function' ? next(viewRef.current) : next
    if (!paintRaf.current) paintRaf.current = requestAnimationFrame(paint)
    portRef.current?.classList.add('is-moving')
    clearTimeout(settleT.current)
    settleT.current = setTimeout(() => {
      portRef.current?.classList.remove('is-moving')
      setView(viewRef.current)
    }, 160)
  }, [paint])
  useLayoutEffect(paint, [paint, F.x0, F.y0])
  useEffect(() => () => { cancelAnimationFrame(paintRaf.current); clearTimeout(settleT.current) }, [])

  /* A glide: the view eases to another over a moment (fit, zoom, the outline). */
  const glideRaf = useRef(0)
  const glideTo = useCallback((to) => {
    cancelAnimationFrame(glideRaf.current)
    const from = viewRef.current
    const t0 = performance.now()
    const step = (now) => {
      const t = ease(Math.min(1, (now - t0) / 420))
      moveTo({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, k: from.k + (to.k - from.k) * t })
      if (t < 1) glideRaf.current = requestAnimationFrame(step)
    }
    glideRaf.current = requestAnimationFrame(step)
  }, [moveTo])
  useEffect(() => () => cancelAnimationFrame(glideRaf.current), [])

  const zoomAround = (k, px, py, v = viewRef.current) => {
    const nk = clampK(k)
    return { k: nk, x: px - (px - v.x) * (nk / v.k), y: py - (py - v.y) * (nk / v.k) }
  }
  const zoomBy = (f) => glideTo(zoomAround(viewRef.current.k * f, FW / 2, FH / 2))

  const fit = useCallback(() => {
    const grid = gridRef.current
    if (!grid) return
    const gw = grid.offsetWidth
    const gh = grid.offsetHeight
    const k = clampK(Math.min(1, (FW - PAD * 2) / gw, (FH - HEAD - PAD * 2) / gh))
    glideTo({ k, x: Math.max(PAD, (FW - gw * k) / 2), y: HEAD + Math.max(PAD, (FH - HEAD - gh * k) / 2) })
  }, [glideTo, FW, FH])

  /* Scroll pans; Ctrl or ⌘ with it (a trackpad pinch arrives that way) zooms
     at the pointer. Not passive, so the page itself does not scroll. */
  useEffect(() => {
    const port = portRef.current
    if (!port) return undefined
    const onWheel = (e) => {
      e.preventDefault()
      cancelAnimationFrame(glideRaf.current)
      const r = port.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) moveTo(zoomAround(viewRef.current.k * Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top))
      else moveTo((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }))
    }
    port.addEventListener('wheel', onWheel, { passive: false })
    return () => port.removeEventListener('wheel', onWheel)
  }, [moveTo]) // eslint-disable-line react-hooks/exhaustive-deps

  /* Dragging the background pans; two fingers pinch. A card, a button or a
     field keeps its own pointer — except under a finger: a board of cards is
     mostly card, so there a card is a pan once the finger travels, and a tap
     (the caret, the keyboard) if it lifts where it landed. The card being
     written keeps its finger, and buttons keep theirs everywhere. A tap on
     the background puts the picked card down. */
  const pointers = useRef(new Map())
  const gesture = useRef(null)
  const tapText = useRef(null)
  const onClick = () => {
    const text = tapText.current
    tapText.current = null
    if (!text) return
    text.focus()
    text.setSelectionRange(text.value.length, text.value.length)
  }
  const startPan = () => {
    document.getSelection()?.removeAllRanges()
    if (portRef.current.contains(document.activeElement)) document.activeElement.blur()
    portRef.current.classList.add('is-panning')
  }
  const onPointerDown = (e) => {
    tapText.current = null
    cancelAnimationFrame(glideRaf.current)
    const onCard = e.target.closest('.pl-card, .pl-add, .pl-insert, button, textarea')
    const finger = e.pointerType !== 'mouse'
    if (onCard && (!finger || e.target === document.activeElement || e.target.closest('button, input, a'))) return
    if (!onCard) {
      /* A drag on the background is a pan, never a text selection. */
      e.preventDefault()
      portRef.current.setPointerCapture(e.pointerId)
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const pts = [...pointers.current.values()]
    const v = viewRef.current
    if (pts.length === 1) gesture.current = { kind: 'tap', card: !!onCard, x0: e.clientX, y0: e.clientY, v, on: e.target }
    else if (pts.length === 2) {
      startPan()
      const r = portRef.current.getBoundingClientRect()
      const [a, b] = pts
      gesture.current = {
        kind: 'pinch',
        d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        mx: (a.x + b.x) / 2 - r.left,
        my: (a.y + b.y) / 2 - r.top,
        v,
      }
    }
  }
  const onPointerMove = (e) => {
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const g = gesture.current
    if (!g) return
    if (g.kind === 'tap') {
      /* Still a tap until it travels. */
      if (Math.hypot(e.clientX - g.x0, e.clientY - g.y0) < 8) return
      g.kind = 'pan'
      startPan()
    }
    if (g.kind === 'pan') {
      moveTo({ ...g.v, x: g.v.x + e.clientX - g.x0, y: g.v.y + e.clientY - g.y0 })
    } else {
      const [a, b] = [...pointers.current.values()]
      moveTo(zoomAround(g.v.k * (Math.hypot(a.x - b.x, a.y - b.y) / g.d0), g.mx, g.my, g.v))
    }
  }
  const onPointerUp = (e) => {
    const g = gesture.current
    if (g?.kind === 'tap' && e.type === 'pointerup') {
      /* A tap on a card, around its words rather than on them, opens the
         words, caret at the end — on the click that follows, not now. */
      if (g.card && g.on.tagName !== 'TEXTAREA') tapText.current = g.on.closest('.pl-card')?.querySelector('textarea') || null
      if (!g.card) setSel(null)
    }
    pointers.current.delete(e.pointerId)
    const pts = [...pointers.current.values()]
    gesture.current = pts.length === 1 ? { kind: 'pan', x0: pts[0].x, y0: pts[0].y, v: viewRef.current } : null
    if (!pts.length) portRef.current?.classList.remove('is-panning')
  }

  /* ---- where the cards landed, for the arrows ------------------------- */
  const [boxes, setBoxes] = useState(() => new Map())
  const measure = useCallback(() => {
    const grid = gridRef.current
    if (!grid) return
    const next = new Map()
    for (const el of grid.querySelectorAll('[data-at]')) {
      next.set(el.dataset.at, { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight })
    }
    next.set('#grid', { x: 0, y: 0, w: grid.offsetWidth, h: grid.offsetHeight })
    setBoxes((prev) => {
      if (prev.size === next.size && [...next].every(([k, b]) => {
        const p = prev.get(k)
        return p && p.x === b.x && p.y === b.y && p.w === b.w && p.h === b.h
      })) return prev
      return next
    })
  }, [])
  useLayoutEffect(measure)

  /* A card just made, if it landed outside the view, is glided into it. */
  useEffect(() => {
    const b = fresh && boxes.get(fresh)
    if (!b) return
    const { x, y, k } = viewRef.current
    const left = x + b.x * k
    const top = y + b.y * k
    const right = left + b.w * k
    const bottom = top + b.h * k
    let dx = 0
    let dy = 0
    if (right > FW - PAD) dx = FW - PAD - right
    if (left + dx < PAD) dx = PAD - left
    if (bottom > FH - PAD) dy = FH - PAD - bottom
    if (top + dy < HEAD + PAD / 2) dy = HEAD + PAD / 2 - top
    if (dx || dy) glideTo({ k, x: x + dx, y: y + dy })
  }, [fresh, boxes, glideTo, FW, FH])
  /* A card grows as it is written in; the arrows follow. */
  useEffect(() => {
    const grid = gridRef.current
    if (!grid) return undefined
    const ro = new ResizeObserver(() => measure())
    ro.observe(grid)
    for (const el of grid.querySelectorAll('[data-at]')) ro.observe(el)
    return () => ro.disconnect()
  }, [measure, layout])

  /* ---- the actions ----------------------------------------------------- */
  const made = (card) => { setFresh(card.id); setSel(card.id); buzz(6) }
  const insertAt = (chainId, index) => {
    const card = blankCard()
    change((d) => {
      const ch = d.chains.find((x) => x.id === chainId)
      if (ch) ch.cards.splice(index, 0, card)
    })
    made(card)
  }
  const startMain = () => {
    const card = blankCard()
    change((d) => {
      if (!d.chains.length) d.chains.push({ id: uid(), from: null, cards: [] })
      d.chains[0].cards.push(card)
    })
    made(card)
  }
  const branch = (cardId, side = 'right') => {
    const card = blankCard()
    change((d) => { d.chains.push({ id: uid(), from: cardId, side, cards: [card] }) })
    made(card)
  }
  const move = (cardId, dir) => change((d) => {
    const at = findCard(d, cardId)
    if (!at) return
    const j = at.i + dir
    if (j < 0 || j >= at.ch.cards.length) return
    const [c] = at.ch.cards.splice(at.i, 1)
    at.ch.cards.splice(j, 0, c)
  })
  /* A card with nothing written in it goes at once; one with words asks
     first, on the card itself. */
  const [doomed, setDoomed] = useState(null)
  const remove = (card) => {
    const hasWords = card.title.trim() || card.body.trim()
    if (hasWords && doomed !== card.id) { setDoomed(card.id); return }
    setDoomed(null)
    setSel(null)
    change((d) => removeCard(d, card.id))
  }
  /* The card's one box: everything typed is its title, and an old body,
     shown in the box under it, becomes part of it here. */
  const setText = (cardId, value) => change((d) => {
    const at = findCard(d, cardId)
    if (!at) return
    at.ch.cards[at.i].title = value
    at.ch.cards[at.i].body = ''
  })

  /* ---- the arrows ------------------------------------------------------ */
  const links = []
  const inserts = []
  const anchorOf = (b) => b.y + Math.min(ANCHOR, b.h / 2)
  for (const ch of chains) {
    const seq = [...ch.cards.map((c) => c.id), `+${ch.id}`]
    /* A branch: out of the side of the card it hangs from, along its first
       line; straight across when the branch sits level with it, otherwise
       down the gap between the columns and in at the branch's first line. */
    if (ch.from) {
      const p = boxes.get(ch.from)
      const q = boxes.get(seq[0])
      if (p && q) {
        const left = q.x < p.x
        const sx = left ? -1 : 1
        const x0 = left ? p.x : p.x + p.w
        const x1 = left ? q.x + q.w + 6 : q.x - 6
        const y0 = anchorOf(p)
        const y1 = anchorOf(q)
        const mx = x0 + (sx * GAP_X) / 2
        links.push({
          key: `${ch.id}-from`,
          pts: Math.abs(y1 - y0) < 1 ? [[x0 + sx * 6, y0], [x1, y0]] : [[x0 + sx * 6, y0], [mx, y0], [mx, y1], [x1, y1]],
          faint: !ch.cards.length,
          fork: [x0, y0],
        })
      }
    }
    /* Down the chain: from the foot of one card to the head of the next. */
    for (let i = 0; i < seq.length - 1; i++) {
      const a = boxes.get(seq[i])
      const b = boxes.get(seq[i + 1])
      if (!a || !b) continue
      const toSlot = i === seq.length - 2
      const x = a.x + a.w / 2
      links.push({ key: `${seq[i]}>${seq[i + 1]}`, pts: [[x, a.y + a.h + 6], [x, b.y - 6]], faint: toSlot })
      if (!toSlot) inserts.push({ key: `${ch.id}:${i + 1}`, chainId: ch.id, index: i + 1, x, y: (a.y + a.h + b.y) / 2 })
    }
  }

  /* ---- the points ------------------------------------------------------ */
  const branchOf = useMemo(() => {
    const m = new Map()
    chains.forEach((ch, i) => ch.cards.forEach((c) => m.set(c.id, i > 0)))
    return m
  }, [chains])
  const latLayout = useMemo(() => {
    if (!boxes.size) return null
    const lines = []
    const nodes = []
    const patches = []
    /* A card's four corners, each two short runs of points. */
    const corners = (key, b, a, arm = 12) => {
      const m = Math.min(arm, b.w / 3, b.h / 3)
      const X0 = b.x, Y0 = b.y, X1 = b.x + b.w, Y1 = b.y + b.h
      const g = 1.6
      lines.push(
        { key: `${key}:1`, x0: X0, y0: Y0, x1: X0 + m, y1: Y0, a, gap: g },
        { key: `${key}:2`, x0: X0, y0: Y0, x1: X0, y1: Y0 + m, a, gap: g },
        { key: `${key}:3`, x0: X1, y0: Y0, x1: X1 - m, y1: Y0, a, gap: g },
        { key: `${key}:4`, x0: X1, y0: Y0, x1: X1, y1: Y0 + m, a, gap: g },
        { key: `${key}:5`, x0: X0, y0: Y1, x1: X0 + m, y1: Y1, a, gap: g },
        { key: `${key}:6`, x0: X0, y0: Y1, x1: X0, y1: Y1 - m, a, gap: g },
        { key: `${key}:7`, x0: X1, y0: Y1, x1: X1 - m, y1: Y1, a, gap: g },
        { key: `${key}:8`, x0: X1, y0: Y1, x1: X1, y1: Y1 - m, a, gap: g },
      )
    }
    for (const [id, b] of boxes) {
      if (id === '#grid') continue
      if (id.startsWith('+')) corners(id, b, 0.22, 7)
      else {
        corners(id, b, branchOf.get(id) ? 0.62 : 0.85)
        /* Its pane: a faint fill of points under the words, a little
           brighter when it is the one picked. */
        patches.push({ key: `${id}:f`, x0: b.x + 3, y0: b.y + 3, x1: b.x + b.w - 3, y1: b.y + b.h - 3, a: id === sel ? 0.3 : 0.2, per: 18, cap: 1800 })
      }
    }
    /* The arrows: a run of points per leg, and a head at the end. */
    for (const l of links) {
      const a = l.faint ? 0.32 : 0.72
      for (let i = 0; i < l.pts.length - 1; i++) {
        const [x0, y0] = l.pts[i]
        const [x1, y1] = l.pts[i + 1]
        lines.push({ key: `${l.key}:${i}`, x0, y0, x1, y1, a, gap: l.faint ? 3.6 : 1.8 })
      }
      if (!l.faint) {
        const [px, py] = l.pts[l.pts.length - 2]
        const [tx, ty] = l.pts[l.pts.length - 1]
        const d = Math.hypot(tx - px, ty - py) || 1
        const ux = (tx - px) / d, uy = (ty - py) / d
        lines.push(
          { key: `${l.key}:h1`, x0: tx - ux * 6 - uy * 4, y0: ty - uy * 6 + ux * 4, x1: tx, y1: ty, a: 0.7, gap: 1.4 },
          { key: `${l.key}:h2`, x0: tx - ux * 6 + uy * 4, y0: ty - uy * 6 - ux * 4, x1: tx, y1: ty, a: 0.7, gap: 1.4 },
        )
      }
      if (l.fork) nodes.push([l.fork[0], l.fork[1], `${l.key}:fork`])
    }
    const g = boxes.get('#grid')
    return roundLayout({ frame: F, lines, nodes, patches, dust: { x0: g.x - 640, y0: g.y - 640, x1: g.x + g.w + 640, y1: g.y + g.h + 640 } })
  }, [boxes, branchOf, sel, F.x0, F.y0, F.x1, F.y1]) // eslint-disable-line react-hooks/exhaustive-deps

  const sig = latLayout ? JSON.stringify(latLayout) : ''
  useLayoutEffect(() => {
    const l = field.lat.current
    if (!l || !latLayout) return
    l.view = latView()
    l.setLayout(latLayout)
  }, [sig]) // eslint-disable-line react-hooks/exhaustive-deps
  /* Leaving the board (another one, or none): its points stay where they are on the screen. */
  useLayoutEffect(() => () => field.lat.current?.dropView(), []) // eslint-disable-line react-hooks/exhaustive-deps
  /* The picked card's corners are lit. */
  const selBox = sel && boxes.get(sel)
  const hiSig = selBox ? `${selBox.x},${selBox.y},${selBox.w},${selBox.h}` : ''
  useEffect(() => {
    field.lat.current?.highlight(selBox ? { x0: selBox.x - 3, y0: selBox.y - 3, x1: selBox.x + selBox.w + 3, y1: selBox.y + selBox.h + 3 } : null)
  }, [hiSig]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => field.lat.current?.highlight(null), []) // eslint-disable-line react-hooks/exhaustive-deps

  const numberOf = useMemo(() => {
    const m = new Map()
    chains[0]?.cards.forEach((c, i) => m.set(c.id, two(i + 1)))
    return m
  }, [chains])

  /* ---- the outline (right column) ------------------------------------ */
  const glideToCard = (id) => {
    const b = boxes.get(id)
    if (!b) return
    const k = Math.max(viewRef.current.k, 0.8)
    glideTo({ k, x: FW / 2 - (b.x + b.w / 2) * k, y: HEAD + (FH - HEAD) * 0.3 - b.y * k })
    setSel(id)
    buzz(4)
  }
  const outline = []
  const walk = (ch, depth) => {
    ch.cards.forEach((c, i) => {
      outline.push({ id: c.id, depth, n: depth === 0 ? two(i + 1) : ch.side === 'left' ? '↲' : '↳', text: firstLine(c) })
      for (const sub of chains.filter((x) => x.from === c.id)) walk(sub, depth + 1)
    })
  }
  if (chains[0]) walk(chains[0], 0)
  const right = (
    <>
      <div className="cd-k cd-keys__head"><span className="cd-l cd-bright">OUTLINE</span><span className="cd-l cd-dim">{outline.length} {outline.length === 1 ? 'STEP' : 'STEPS'}</span></div>
      <div className="fs-scroll pl-outline">
        {outline.length ? outline.map((o) => (
          <button key={o.id} type="button" className={cx('pl-out', sel === o.id && 'is-on')} style={{ paddingLeft: o.depth * 14 }} onClick={() => glideToCard(o.id)}>
            <span className="cd-l pl-out__n">{o.n}</span>
            <span className={cx('pl-out__t', !o.text && 'is-blank')}>{o.text || 'Empty step'}</span>
          </button>
        )) : <p className="fs-none">No steps yet.</p>}
      </div>
      <div className="cd-k fs-subhead"><span className="cd-l cd-dim">VIEW</span><span className="cd-l">{Math.round(view.k * 100)}%</span></div>
      <div className="pl-zoom" role="group" aria-label="Zoom">
        <button type="button" className="cd-l" onClick={() => zoomBy(1 / 1.25)} aria-label="Zoom out">−</button>
        <button type="button" className="cd-l" onClick={() => glideTo(zoomAround(1, FW / 2, FH / 2))} title="Back to 100%">100%</button>
        <button type="button" className="cd-l" onClick={() => zoomBy(1.25)} aria-label="Zoom in">+</button>
        <button type="button" className="cd-l" onClick={fit}>FIT</button>
      </div>
      <p className="cd-l cd-dim pl-hint">DRAG TO MOVE · PINCH OR CTRL + SCROLL TO ZOOM</p>
    </>
  )

  return (
    <>
      <div
        ref={portRef}
        className="fs-frame pl-port"
        style={{ left: F.x0, top: F.y0, width: FW, height: FH }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={onClick}
      >
        <div ref={stageRef} className="pl-stage">
          <div
            ref={gridRef}
            className="pl-grid"
            style={{
              gridTemplateColumns: `repeat(${layout.cols}, ${CARD_W}px)`,
              gridTemplateRows: `repeat(${layout.rows}, auto)`,
              columnGap: GAP_X,
              rowGap: GAP_Y,
            }}
          >
            {chains.map((ch, chIndex) => ch.cards.map((c, i) => {
              const p = layout.pos.get(c.id)
              if (!p) return null
              return (
                <PlanCard
                  key={c.id}
                  card={c}
                  place={p}
                  number={numberOf.get(c.id)}
                  branchCard={chIndex > 0}
                  side={ch.side === 'left' ? 'left' : 'right'}
                  first={i === 0}
                  last={i === ch.cards.length - 1}
                  fresh={fresh === c.id}
                  on={sel === c.id}
                  onPick={() => setSel(c.id)}
                  onText={(v) => setText(c.id, v)}
                  onAddAfter={() => insertAt(ch.id, i + 1)}
                  onBranch={(side) => branch(c.id, side)}
                  onMove={(dir) => move(c.id, dir)}
                  onDelete={() => remove(c)}
                  confirming={doomed === c.id}
                  onKeep={() => setDoomed(null)}
                />
              )
            }))}

            {chains.map((ch, chIndex) => {
              const s = layout.slots.get(ch.id)
              if (!s) return null
              const empty = !ch.cards.length
              return (
                <button
                  key={`+${ch.id}`}
                  type="button"
                  data-at={`+${ch.id}`}
                  className={cx('cd-l pl-add', empty && 'is-empty')}
                  style={{ gridColumn: s.col + 1, gridRow: s.row + 1 }}
                  onClick={() => (chIndex === 0 && empty ? startMain() : insertAt(ch.id, ch.cards.length))}
                >
                  {empty && chIndex === 0 ? '+ FIRST STEP' : '+ STEP'}
                </button>
              )
            })}

            {!chains.length ? (
              <button type="button" data-at="+start" className="cd-l pl-add is-empty" style={{ gridColumn: 1, gridRow: 1 }} onClick={startMain}>
                + FIRST STEP
              </button>
            ) : null}

            {inserts.map((s) => (
              <button
                key={s.key}
                type="button"
                className="pl-insert"
                style={{ left: s.x, top: s.y }}
                aria-label="Insert a step here"
                title="Insert a step here"
                onClick={() => insertAt(s.chainId, s.index)}
              >
                +
              </button>
            ))}
          </div>
        </div>
        <div className="fs-frame__head pl-head">
          <span className="cd-l cd-bright">{(board.name || 'Untitled').toUpperCase()}</span>
          <span className="cd-l cd-dim">{savedText}</span>
        </div>
      </div>
      {rightEl ? createPortal(right, rightEl) : null}
    </>
  )
}

/* --------------------------------------------------------------------------
   a card
   -------------------------------------------------------------------------- */

function PlanCard({
  card, place, number, branchCard, side, first, last, fresh, on, onPick,
  onText, onAddAfter, onBranch, onMove, onDelete,
  confirming, onKeep,
}) {
  /* A new card takes the cursor without the browser scrolling the canvas to
     it: Board glides the view there instead. */
  const textRef = useRef(null)
  useEffect(() => {
    if (fresh) textRef.current?.focus({ preventScroll: true })
  }, [fresh])

  const text = card.body?.trim() ? `${card.title}\n${card.body}` : card.title
  /* As tall as its words: a box that grows, never one that scrolls. */
  useLayoutEffect(() => {
    const el = textRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${el.scrollHeight}px`
  }, [text])

  return (
    <article
      data-at={card.id}
      className={cx('pl-card', branchCard && 'is-branch', on && 'is-on')}
      style={{ gridColumn: place.col + 1, gridRow: place.row + 1 }}
      onFocus={onPick}
    >
      <span className={cx('cd-l pl-card__n', !number && 'cd-dim')} aria-hidden={number ? undefined : true}>
        {number ? `STEP ${number}` : side === 'left' ? '↲ BRANCH' : '↳ BRANCH'}
      </span>
      <textarea
        className="pl-card__text"
        value={text}
        rows={1}
        placeholder="Write the step"
        aria-label="Step"
        ref={textRef}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.currentTarget.blur() } }}
      />
      <Reveal open={!!(confirming || on)}>
      {confirming ? (
        <div key="confirm" className="pl-card__acts fs-swap" role="alert">
          <span className="cd-l cd-late">DELETE STEP?</span>
          <button type="button" className="cd-l cd-late" onClick={onDelete}>DELETE</button>
          <button type="button" className="cd-l cd-bright" onClick={onKeep}>KEEP</button>
        </div>
      ) : (
        <div key="acts" className="pl-card__acts">
          <span className="pl-card__row">
            <button type="button" className="cd-l" onClick={onAddAfter}>+ BELOW</button>
            <button type="button" className="cd-l" onClick={() => onBranch('left')} aria-label="Branch to the left">← BRANCH</button>
            <button type="button" className="cd-l" onClick={() => onBranch('right')} aria-label="Branch to the right">BRANCH →</button>
          </span>
          <span className="pl-card__row">
            <span className="cd-l cd-dim">MOVE</span>
            <button type="button" className="cd-l" disabled={first} onClick={() => onMove(-1)} aria-label="Move up">↑</button>
            <button type="button" className="cd-l" disabled={last} onClick={() => onMove(1)} aria-label="Move down">↓</button>
            <span className="pl-card__gap" />
            <button type="button" className="cd-l pl-danger" onClick={onDelete}>DELETE</button>
          </span>
        </div>
      )}
      </Reveal>
    </article>
  )
}
