import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import './styles.css';
import './motion.css';
import './mobile.css';
/* The Linear design, last so it wins: tokens, the sidebar shell, and every
   component in Linear's language. Take this one line out and the app is in
   its earlier design again (git tag pre-linear-redesign has all of it). */
import './linear.css';
/* The notes pad and the to-do, drawn in points like every screen. */
import './windows.css';
import { Menu, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { KEY_RAIL, useSetting, writeSetting } from './lib/settings.js';
import { listProjects } from './lib/api';
import { onRemoteChange, startLive, typingSomewhere } from './lib/live.js';
/* The dashboard is the cloud: full screen, in place of the shell. */
import Condense from './views/Condense';
/* The dividers on every screen of points, drawn as points (once). */
import './lib/condense/grain.js';
import NotesDrawer, { OPEN_NOTES } from './ui/NotesDrawer.jsx';
import Streak from './ui/Streak.jsx';
import TodayWindow from './ui/TodayWindow.jsx';
import InkLayer from './ui/Ink.jsx';
import CornerWheel from './ui/CornerWheel.jsx';
import Sidebar from './ui/Sidebar.jsx';
import { ICONS, NAV } from './ui/nav.js';

/* The dashboard is in the first bundle; the other five screens are chunks of
   their own, fetched in the background as soon as the first screen is up (see
   the preload in App), so the first paint parses one screen rather than six
   and a later visit still finds its code already here. */
/* A screen whose code is already here is drawn at once. React.lazy alone
   suspends on its first render even then, and React holds a fallback up for
   ~300ms: a black gap where the points should be morphing from the screen
   before (their snapshot also goes stale). Which of the two a mount uses is
   fixed for that mount, so a load finishing under it never remounts it. */
function chunk(load) {
  let mod = null;
  const get = () => load().then((m) => { mod = m; return m; });
  const Lazy = lazy(get);
  function Screen(props) {
    const [Now] = useState(() => (mod ? mod.default : null));
    return Now ? <Now {...props} /> : <Lazy {...props} />;
  }
  Screen.preload = get;
  return Screen;
}
const CaseFiles = chunk(() => import('./views/CaseFiles'));
const Reporting = chunk(() => import('./views/Reporting'));
const Calendar = chunk(() => import('./views/Calendar'));
const Settings = chunk(() => import('./views/Settings'));
const Plan = chunk(() => import('./views/Plan'));
const StudyPlan = chunk(() => import('./views/StudyPlan'));
const PRELOAD = [CaseFiles, Reporting, Calendar, StudyPlan, Plan, Settings].map((s) => s.preload);

const CLOCK_MS = 30000;         // drives overdue arithmetic only; nothing renders seconds

const DAY_MS = 86400000;

const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };

/**
 * The one line in the top bar: what, if anything, is on fire.
 *
 * Reads what the app has already loaded — no request of its own — and reports
 * the worst thing it finds, because a summary that says both "2 overdue" and
 * "3 due today" is not a summary. Subtasks are entries too; a nested one that
 * is late is just as late.
 */
function standingOf(projects, now) {
  let overdue = 0;
  let today = 0;
  const day = startOfDay(now);
  for (const project of projects || []) {
    for (const task of project.tasks || []) {
      for (const entry of [task, ...(task.subtasks || [])]) {
        if (entry.completed || !entry.dueDate) continue;
        const due = startOfDay(new Date(entry.dueDate).getTime());
        if (!Number.isFinite(due)) continue;
        const days = Math.round((due - day) / DAY_MS);
        if (days < 0) overdue += 1;
        else if (days === 0) today += 1;
      }
    }
  }
  if (overdue) return { tone: 'overdue', text: `${overdue} overdue` };
  if (today) return { tone: 'soon', text: `${today} due today` };
  return { tone: 'ok', text: 'all clear' };
}

/* The phone's corner wheel, out of the held to-do button: every screen, and
   the notes pad (the to-do is the button itself). Reversed: Notes out to the
   left, Dashboard at the top. */
const OPEN_NOTES_ITEM = { id: 'notes', label: 'Notes', run: () => window.dispatchEvent(new Event(OPEN_NOTES)) };
const CORNER = [...NAV, OPEN_NOTES_ITEM].reverse();

// How long the longest card in a screen takes to finish assembling. The tail is
// the case render's pin sequence, which finishes at ~1920ms; this keeps headroom
// so the last pin is never cut off mid-pop.
const BUILD_MS = 2300;

/**
 * Wraps a screen and drives its assembly sequence.
 *
 * `is-building` is what gates every hidden-start animation in motion.css. It is
 * added on mount and removed once the sequence is over, which matters for more
 * than tidiness: those animations use `fill-mode: both`, so if they were left
 * permanently armed and anything prevented them from running — an unsupported
 * engine, a suppressed animation timeline — the content would be stranded at
 * opacity 0 forever. Gating on a class that gets removed means the failure mode
 * is a screen that appears instantly, never a blank one.
 */
/* The screens with a details rail down their left side (ui/Rail.jsx). */
const RAIL_VIEWS = new Set(['dashboard']);

function BuildStage({ stamp, children }) {
  const [building, setBuilding] = useState(true);

  useEffect(() => {
    setBuilding(true);
    const id = setTimeout(() => setBuilding(false), BUILD_MS);
    return () => clearTimeout(id);
  }, [stamp]);

  return <div className={`view${building ? ' is-building' : ''}`}>{children}</div>;
}

function readHash() {
  const raw = (typeof window === 'undefined' ? '' : window.location.hash || '').replace(/^#\/?/, '');
  return NAV.some(n => n.id === raw) ? raw : 'dashboard';
}

export default function App() {
  const [projects, setProjects] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);
  /* The sidebar as a drawer, on a phone. */
  const [drawerOpen, setDrawerOpen] = useState(false);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  /* The details rail, on the screens that have one. */
  const railOn = useSetting(KEY_RAIL, true);
  // The view lives in the hash so sections are linkable and the browser's back
  // button works. Anything unrecognised falls back to the dashboard.
  const [view, setView] = useState(() => readHash());
  const [activeCaseId, setActiveCaseId] = useState(null);

  useEffect(() => {
    const onHash = () => setView(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const go = useCallback(next => {
    setView(next);
    if (readHash() !== next) window.location.hash = next;
  }, []);

  /* Every screen opens at its top. The window is the page's scroller and
     nothing reset it, so coming to the dashboard from a long screen kept the
     old offset, and the shorter page opened at its bottom; the browser's own
     restoring of a position on reload did the same to the first screen. */
  useLayoutEffect(() => {
    if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
  }, []);
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [view]);

  // One live clock for the whole app. Never a module-scope Date.now() — every
  // overdue decision on every screen reads this, so a frozen clock would make
  // the entire dashboard quietly wrong after midnight.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(id);
  }, []);

  /* Loads can overlap now (a change from another device lands while this one
     is saving), so each is numbered and an older answer never replaces a
     newer one. An answer identical to what is shown is not set at all, so a
     reload that finds nothing new re-renders nothing. */
  const loadSeq = useRef({ asked: 0, shown: 0, text: '' });
  const refresh = useCallback(async ({ quiet = false } = {}) => {
    const seq = ++loadSeq.current.asked;
    try {
      const data = await listProjects();
      if (seq < loadSeq.current.shown) return;
      loadSeq.current.shown = seq;
      const list = Array.isArray(data) ? data : [];
      const text = JSON.stringify(list);
      if (text !== loadSeq.current.text) {
        loadSeq.current.text = text;
        setProjects(list);
      }
      setLoadError(null);
    } catch (err) {
      console.error('Failed to load case files', err);
      if (!quiet) setLoadError(err.message || 'could not reach the archive');
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  /* Changes made on another device: reload the cases, though not under a
     field being typed in (a rename half-done), which waits for it. */
  useEffect(() => {
    startLive();
    return onRemoteChange(() => refresh({ quiet: true }), typingSomewhere);
  }, [refresh]);

  // Once the browser is idle after the first screen, fetch the rest.
  useEffect(() => {
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
    // With a timeout: the cloud draws every frame, and idle may be slow to come.
    idle(() => { for (const load of PRELOAD) load().catch(() => {}); }, { timeout: 2500 });
  }, []);

  // Keep a valid selection without fighting the user: only auto-pick when the
  // current one has gone away (deleted) or nothing is chosen yet.
  const roots = useMemo(
    () => projects.filter(p => !p.parentId).sort((a, b) => a.sortOrder - b.sortOrder),
    [projects],
  );
  useEffect(() => {
    if (!roots.length) { if (activeCaseId !== null) setActiveCaseId(null); return; }
    if (!roots.some(p => p.id === activeCaseId)) setActiveCaseId(roots[0].id);
  }, [roots, activeCaseId]);

  const openCase = useCallback(id => { setActiveCaseId(id); go('cases'); }, [go]);

  /* There used to be a pointer field here: --px and --py written onto the root
     element on every pointer frame. Nothing read them any more, and a custom
     property changed on the root restyles every element in the document, so
     each mouse move cost a full-page style recalc (20-30ms a frame, measured).
     The streak behind the app and the case flow both track the pointer
     themselves, scoped to what they move. */

  const standing = useMemo(() => standingOf(projects, now), [projects, now]);
  const CurrentIcon = ICONS[view];
  const currentLabel = NAV.find((n) => n.id === view)?.label || '';

  let body = null;
  if (!loaded) {
    body = <div className="empty empty--center"><div className="empty__lead">reading the archive…</div></div>;
  } else if (loadError && projects.length === 0) {
    body = (
      <div className="empty empty--center">
        <div className="empty__lead">the archive is unreachable.</div>
        <div className="empty__hint">{loadError}</div>
      </div>
    );
  } else if (view === 'cases' || view === 'calendar') {
    // Full screen once the cases are in (below); nothing in the shell before.
    body = null;
  } else if (view === 'plan' || view === 'studyplan') {
    // Full screen (below): they have their own data, so they need no cases first.
    body = null;
  } else {
    // Reports and Settings: full screen once the cases are in (below).
    body = null;
  }

  /* The notes pad (Shift+N) and today's to-do (Shift+T) belong to the app,
     not to a screen: every screen of points carries them, in the same place
     in the tree, so moving between screens does not remount them and lose
     what is being typed. Drawn in points too (windows.css). */
  const windows = (
    <>
      <NotesDrawer projects={projects} now={now} onFiled={refresh} />
      <TodayWindow projects={projects} now={now} onChanged={refresh} />
    </>
  );

  /* The dashboard is the cloud and takes the whole window: no sidebar, no
     streak, no glass behind it to re-blur every frame while its points move.
     The other screens are reached from it by pulling down on empty space. */
  const ok = loaded && !(loadError && projects.length === 0);
  let full = null;
  if (view === 'dashboard' && ok) {
    full = <Condense projects={projects} now={now} onMutate={refresh} onGo={go} onOpenCase={openCase} />;
  }
  /* The other screens of points are drawn the same way: full screen, a ruled
     frame in the middle, and the points morph from one to the next. */
  else if (view === 'plan' || view === 'studyplan') {
    full = (
      <Suspense fallback={<div className="cd" />}>
        {view === 'plan' ? <Plan onGo={go} /> : <StudyPlan now={now} onGo={go} />}
      </Suspense>
    );
  } else if (view === 'cases' && ok) {
    full = (
      <Suspense fallback={<div className="cd" />}>
        <CaseFiles projects={projects} now={now} activeCaseId={activeCaseId} onSelectCase={setActiveCaseId} onMutate={refresh} onGo={go} />
      </Suspense>
    );
  } else if (loaded && (view === 'calendar' || view === 'reporting')) {
    full = (
      <Suspense fallback={<div className="cd" />}>
        {view === 'calendar'
          ? <Calendar projects={projects} now={now} onMutate={refresh} onGo={go} onOpenCase={openCase} />
          : <Reporting projects={projects} now={now} onRefresh={refresh} onGo={go} onOpenCase={openCase} />}
      </Suspense>
    );
  } else if (view === 'settings' && ok) {
    full = (
      <Suspense fallback={<div className="cd" />}>
        <Settings projects={projects} now={now} onGo={go} onOpenCase={openCase} />
      </Suspense>
    );
  }
  /* The words, drawn in points, on every screen of points. It stays in the
     same place in the tree from screen to screen, so it is not remounted and
     one screen's words re-form into the next one's. */
  if (full) return <>{full}{windows}<InkLayer on /><InkLayer on roots=".notes, .card.todo" flag="inkWin" className="ink-layer ink-layer--win" give={false} /></>;

  return (
    <>
      {/* Outside .app on purpose. The background layers stack by z-index in
          one context — grid 0, streak 1, vignette 2, app 3 — and nesting the
          canvas inside the app would put it above the vignette that is there
          to keep text legible over it. */}
      <Streak view={view} />

      <div className="app">
      {/* Linear's shell: the sidebar down the left, and the page beside it on
          a panel of its own. On a phone the sidebar is a drawer instead, and
          the tab bar along the bottom (with the to-do button seated in it)
          takes its place. Loaded means loaded — before that the standing
          would report "all clear" about an empty list. */}
      <Sidebar
        current={view}
        onGo={go}
        onOpenCase={openCase}
        activeCaseId={activeCaseId}
        projects={projects}
        standing={loaded ? standing : null}
        open={drawerOpen}
        onClose={closeDrawer}
      />

      <div className="page">
        <header className="pagebar">
          <button type="button" className="pagebar__menu" onClick={() => setDrawerOpen(true)} aria-label="Open menu">
            <Menu size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>
          {CurrentIcon ? <CurrentIcon className="pagebar__icon" aria-hidden="true" /> : null}
          <h1 className="pagebar__title">{currentLabel}</h1>
          {loaded ? (
            <span className={`pagebar__standing is-${standing.tone}`} role="status">
              <span className="pagebar__dot" aria-hidden="true" />
              {standing.text}
            </span>
          ) : null}
          {RAIL_VIEWS.has(view) ? (
            <button
              type="button"
              className="pagebar__rail"
              aria-pressed={railOn}
              onClick={() => writeSetting(KEY_RAIL, railOn ? false : null)}
              title={railOn ? 'Hide details' : 'Show details'}
              aria-label={railOn ? 'Hide details' : 'Show details'}
            >
              {railOn ? <PanelRightClose aria-hidden="true" /> : <PanelRightOpen aria-hidden="true" />}
            </button>
          ) : null}
        </header>

        <main className="shell" id="main">
          {/* The key is the whole trick: navigating remounts this subtree, which
              restarts every CSS animation inside it, so each screen assembles
              itself on arrival instead of cutting in. */}
          <BuildStage key={view} stamp={view}>
            <Suspense fallback={null}>{body}</Suspense>
          </BuildStage>
        </main>
      </div>


      {/* Outside <main> and outside the keyed BuildStage: the pad belongs to the
          app rather than to whichever screen is showing, so navigating must not
          remount it and throw away what is being typed.

          It takes the cases so filing can offer them by name, and `refresh` so
          that what the clerk writes is on screen before the drawer has closed. */}
      {windows}

      {/* A phone: the screens and the notes pad, fanned out of the held to-do button. */}
      <CornerWheel items={CORNER} current={view} onPick={(item) => (item.run ? item.run() : go(item.id))} />

      </div>

    </>
  );
}
