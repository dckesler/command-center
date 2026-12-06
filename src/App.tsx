import { useKeyboard, useTerminalDimensions } from "@opentui/react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Cloud } from "./components/Cloud.tsx"
import { CloudPrompt } from "./components/CloudPrompt.tsx"
import { Grok } from "./components/Grok.tsx"
import { Tickets } from "./components/Tickets.tsx"
import { Chat, type ChatHandle } from "./components/Chat.tsx"
import { CentralFeed } from "./components/CentralFeed.tsx"
import { Dashboard } from "./components/Dashboard.tsx"
import { Reviews } from "./components/Reviews.tsx"
import { DetailPanel } from "./components/DetailPanel.tsx"
import { EpicDetail } from "./components/EpicDetail.tsx"
import { Epics } from "./components/Epics.tsx"
import { Projects } from "./components/Projects.tsx"
import { ProjectDetail, type EpicSummary } from "./components/ProjectDetail.tsx"
import { ProjectInterview, type ProjectAnswers } from "./components/ProjectInterview.tsx"
import { MkpanesPrompt } from "./components/MkpanesPrompt.tsx"
import { Modal, type ModalState } from "./components/Modal.tsx"
import { QaTicketPrompt } from "./components/QaTicketPrompt.tsx"
import { Todos, type TodoInputMode } from "./components/Todos.tsx"
import {
  addTodo,
  addTodoNote,
  editTodo,
  fmtNote,
  FOCUS_MAX,
  loadTodos,
  removeTodo,
  setFocus,
  sortTodos,
  toggleTodo,
  type Todo,
} from "./data/todos.ts"
import {
  agentBusy,
  markRead,
  newConversation,
  sendUser,
  setAppChangedHandler,
  updateSnapshot,
} from "./agents/hub.ts"
import { getStore, subscribeAgents } from "./agents/stores.ts"
import { decideApproval, listApprovals, onApprovalsChange, type PendingApproval } from "./agents/approvals.ts"
import { Email } from "./components/Email.tsx"
import { Calendar } from "./components/Calendar.tsx"
import { getInbox, type EmailMessage } from "./data/outlook.ts"
import { getTodayEvents, type CalendarEvent } from "./data/calendar.ts"
import {
  ingestCalendar,
  ingestTodos,
  ingestCloud,
  ingestEmails,
  ingestGrok,
  ingestMail,
  ingestProjects,
  ingestRows,
  ingestTickets,
  startEventWatchers,
} from "./agents/events.ts"
import {
  createProject,
  isProjectFinished,
  listProjects,
  listProjectTasks,
  projectNeeds,
  readProjectReportEntries,
  setProjectEpic,
  setProjectPlanState,
  type Project,
  type ProjectReport,
  type ProjectTask,
} from "./data/projects.ts"
import {
  cancelCloudRun,
  followUpCloudAgent,
  listCloudAgents,
  startCloudAgent,
  type CloudAgent,
} from "./data/cloud.ts"
import { collect } from "./data/collect.ts"
import { closeGrokRun, listGrokBots, listGrokRuns, pullGrokReports, startGrokRun, type GrokBot, type GrokRun } from "./data/grok.ts"
import { run } from "./data/exec.ts"
import { approveMr, findOpenMrForTicket, getMrByIid, getMrExtras, gitlabUsername, parseMrRef, remoteProjectPath } from "./data/gitlab.ts"
import {
  applyTransition,
  getAssignedTickets,
  getEpicChildren,
  getEpics,
  getTicketsByKeys,
  getTransitions,
  prepTicket,
} from "./data/jira.ts"
import { parseRepoMap } from "./data/repos.ts"
import {
  createTicketPrompt,
  ensureHubs,
  flagTmux,
  hubSession,
  jumpToWindow,
  launchWork,
  windowForDir,
  openFinalizeEpic,
  openProjectWindow,
  runMkpanes,
  targetSession,
} from "./data/tmux.ts"
import { deleteBranch, depsReviewIid, removeWorktree } from "./data/worktrees.ts"
import { planWrapUp, runCleanup, runWrapUp } from "./data/wrapup.ts"
import { discardMail, isMailStuck, kickMail, peekMail, readPendingMail, sendMail, type PendingMail } from "./data/mail.ts"
import { centralMode, ensureCentral, focusCentral, readCentral, type CentralSnapshot } from "./data/central.ts"
import { config, statePath } from "./config.ts"
import { watch, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LoadState, MrExtras, Row, TicketInfo } from "./types.ts"

const INITIAL_LOAD: LoadState = { git: false, jira: false, gitlab: false, tmux: false }

/** central.mode = tmux: the manager is cursor-cli in a pane; tab 1 only watches it. */
const CENTRAL_TMUX = centralMode() === "tmux"
/** How often tab 1 re-reads the tmux central's transcript/state while shown / in the background. */
const CENTRAL_REFRESH_MS = 3_000
const CENTRAL_IDLE_REFRESH_MS = 20_000

type View = "central" | "review" | "worktrees" | "qa" | "tickets" | "epics" | "projects" | "todos" | "email" | "cloud" | "calendar" | "grok"

const VIEW_ORDER: View[] = [
  "central",
  "projects",
  "review",
  "worktrees",
  "qa",
  "tickets",
  "epics",
  "todos",
  "email",
  "cloud",
  "calendar",
  "grok",
]

const VIEW_BY_KEY: Record<string, View> = {
  "1": "central",
  "2": "projects",
  "3": "review",
  "4": "worktrees",
  "5": "qa",
  "6": "tickets",
  "7": "epics",
  "8": "todos",
  "9": "email",
  "0": "cloud",
  "-": "calendar",
  "=": "grok",
}

/** How often today's calendar is re-fetched on its own (meetings move). */
const CALENDAR_REFRESH_MS = 15 * 60_000
/** How often an open project detail re-reads its task tabs / agents / reports. */
const DETAIL_REFRESH_MS = 10_000

/** In Progress first, then To Do, then Done — most actionable at the top. */
const CATEGORY_RANK: Record<string, number> = { "In Progress": 0, "To Do": 1, New: 1, Done: 2 }
function sortEpicTickets(tickets: TicketInfo[]): TicketInfo[] {
  return [...tickets].sort(
    (a, b) =>
      (CATEGORY_RANK[a.statusCategory] ?? 1) - (CATEGORY_RANK[b.statusCategory] ?? 1) ||
      a.key.localeCompare(b.key, undefined, { numeric: true }),
  )
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

/** Animated frame while `active`, so the UI visibly isn't frozen during slow fetches. */
function useSpinner(active: boolean): string {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const interval = setInterval(() => setTick((t) => t + 1), 120)
    return () => clearInterval(interval)
  }, [active])
  return SPINNER_FRAMES[tick % SPINNER_FRAMES.length]
}

export function App() {
  const { width, height } = useTerminalDimensions()
  const [rows, setRows] = useState<Row[]>([])
  const [load, setLoad] = useState<LoadState>(INITIAL_LOAD)
  const [selected, setSelected] = useState(0)
  const [selectedQa, setSelectedQa] = useState(0)
  const [selectedReview, setSelectedReview] = useState(0)
  /** GitLab login, for the ★ "you approved" marker on the review tab */
  const [gitlabMe, setGitlabMe] = useState<string | null>(null)
  useEffect(() => {
    gitlabUsername().then(setGitlabMe)
  }, [])
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)
  const [detailRow, setDetailRow] = useState<Row | null>(null)
  const [extras, setExtras] = useState<MrExtras | null>(null)
  const [extrasLoading, setExtrasLoading] = useState(false)
  const [modal, setModal] = useState<ModalState | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null)
  const [view, setView] = useState<View>("central")
  const [tickets, setTickets] = useState<TicketInfo[]>([])
  const [ticketsLoading, setTicketsLoading] = useState(true)
  const [selectedTicket, setSelectedTicket] = useState(0)
  const [epics, setEpics] = useState<TicketInfo[]>([])
  const [epicsLoading, setEpicsLoading] = useState(true)
  const [selectedEpic, setSelectedEpic] = useState(0)
  const [epicDetail, setEpicDetail] = useState<{ epic: TicketInfo; tickets: TicketInfo[] | null } | null>(null)
  const [selectedEpicTicket, setSelectedEpicTicket] = useState(0)
  const [projects, setProjects] = useState<Project[]>([])
  /** every mailbox with undelivered cc-mail, re-read on each refresh (header shows the stuck ones) */
  const [pendingMail, setPendingMail] = useState<Map<string, PendingMail>>(new Map())
  const [projectsLoading, setProjectsLoading] = useState(true)
  const [selectedProject, setSelectedProject] = useState(0)
  /** projects tab: include done / all-steps-checked projects (hidden by default) */
  const [showFinishedProjects, setShowFinishedProjects] = useState(false)
  const visibleProjects = useMemo(
    () => (showFinishedProjects ? projects : projects.filter((p) => !isProjectFinished(p))),
    [projects, showFinishedProjects],
  )
  const hiddenProjectCount = projects.length - visibleProjects.length
  /** new-project name prompt */
  const [projectPrompt, setProjectPrompt] = useState(false)
  /** expanded project view (enter on the projects tab) */
  const [projectDetail, setProjectDetail] = useState<{
    name: string
    tasks: ProjectTask[] | null | undefined
    epic: EpicSummary | null
    reports: ProjectReport[]
  } | null>(null)
  const [selectedTask, setSelectedTask] = useState(0)
  /** set while asking for an epic key to link to the open project */
  const [epicPrompt, setEpicPrompt] = useState<Project | null>(null)
  const [todos, setTodos] = useState<Todo[]>(() => sortTodos(loadTodos()))
  const [selectedTodo, setSelectedTodo] = useState(0)
  const [showCompletedTodos, setShowCompletedTodos] = useState(false)
  const [todoInput, setTodoInput] = useState<TodoInputMode | null>(null)
  const [emails, setEmails] = useState<EmailMessage[] | null>(null)
  const [emailsLoading, setEmailsLoading] = useState(true)
  /** email tab: include mail hidden by email.filters (dim, with the rule name) */
  const [showHiddenEmail, setShowHiddenEmail] = useState(false)
  const visibleEmails = useMemo(
    () => (emails === null ? null : showHiddenEmail ? emails : emails.filter((e) => !e.hiddenBy)),
    [emails, showHiddenEmail],
  )
  const hiddenEmailCount = useMemo(() => emails?.filter((e) => e.hiddenBy).length ?? 0, [emails])
  const [selectedEmail, setSelectedEmail] = useState(0)
  const [events, setEvents] = useState<CalendarEvent[] | null>(null)
  const [eventsLoading, setEventsLoading] = useState(true)
  const [selectedEvent, setSelectedEvent] = useState(0)
  const [cloudAgents, setCloudAgents] = useState<CloudAgent[]>([])
  const [cloudLoading, setCloudLoading] = useState(true)
  const [cloudError, setCloudError] = useState<string | null>(null)
  const [selectedCloud, setSelectedCloud] = useState(0)
  const [grokRuns, setGrokRuns] = useState<GrokRun[]>([])
  const [grokBots, setGrokBots] = useState<GrokBot[]>([])
  const [grokLoading, setGrokLoading] = useState(true)
  const [selectedGrok, setSelectedGrok] = useState(0)
  /** set when a Bot is picked and the task text is being typed */
  const [grokPrompt, setGrokPrompt] = useState<{ bot: string } | null>(null)
  const [cloudPrompt, setCloudPrompt] = useState<
    { kind: "start"; repo: string } | { kind: "followup"; agentId: string; name: string } | null
  >(null)
  const [mkpanesPrompt, setMkpanesPrompt] = useState(false)
  /** set when the QA flow has a repo picked and is waiting for the ticket key */
  const [qaPrompt, setQaPrompt] = useState<{ repo: string } | null>(null)
  /** set when the review flow has a repo picked and is waiting for the ticket key */
  const [reviewPrompt, setReviewPrompt] = useState<{ repo: string } | null>(null)
  /** chat view: whether the message input owns the keyboard */
  const [chatFocused, setChatFocused] = useState(false)
  /** tmux central feed: lines scrolled up from the bottom */
  const [chatScroll, setChatScroll] = useState(0)
  /** the chat pane on screen (central chat or the tab's agent drawer), for scroll keys */
  const chatPane = useRef<ChatHandle | null>(null)
  /** per-tab agent chat drawer (tabs other than central) */
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerFocused, setDrawerFocused] = useState(false)
  /** re-render on any agent store change (busy dots, drawer content) */
  const [agentTick, setAgentTick] = useState(0)
  useEffect(() => subscribeAgents(() => setAgentTick((t) => t + 1)), [])
  /** specialist actions waiting on Daniel (Jira transitions, cloud agents) */
  const [approvals, setApprovals] = useState<PendingApproval[]>(() => listApprovals())
  useEffect(() => onApprovalsChange(() => setApprovals(listApprovals())), [])
  const refreshing = useRef(false)

  // tmux central: make sure the agent runs in this window, then keep tab 1's
  // read-only view of its conversation current.
  const [centralSnap, setCentralSnap] = useState<CentralSnapshot | null>(null)
  const refreshCentral = useCallback(() => {
    if (!CENTRAL_TMUX) return
    readCentral().then(setCentralSnap)
  }, [])
  useEffect(() => {
    if (!CENTRAL_TMUX) return
    if (process.env.TMUX_PANE) {
      ensureCentral().then((result) => {
        if (!result.message.startsWith("running")) setMessage({ text: result.message, ok: result.ok })
        refreshCentral()
      })
      // The review and QA hubs (tabs 1 and 2) open with Command Center.
      ensureHubs().then((result) => {
        if (!result.ok) setMessage({ text: result.message, ok: false })
      })
    } else {
      refreshCentral()
    }
  }, [refreshCentral])
  useEffect(() => {
    if (!CENTRAL_TMUX) return
    refreshCentral()
    const interval = setInterval(refreshCentral, view === "central" ? CENTRAL_REFRESH_MS : CENTRAL_IDLE_REFRESH_MS)
    return () => clearInterval(interval)
  }, [view, refreshCentral])

  // cc-todo (the tmux central's todo CLI) and the TUI share todos.json; pick
  // up edits made outside this process.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const watcher = watch(statePath(), (_event, filename) => {
        if (filename !== "todos.json") return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => setTodos(sortTodos(loadTodos())), 300)
      })
      return () => {
        watcher.close()
        if (timer) clearTimeout(timer)
      }
    } catch {
      return undefined
    }
  }, [])

  const openDetail = useCallback((row: Row) => {
    setDetailRow(row)
    setExtras(null)
    if (row.mr && row.mr.state === "opened") {
      setExtrasLoading(true)
      getMrExtras(row.repoPath, row.mr.projectId, row.mr.iid).then((result) => {
        setExtras(result)
        setExtrasLoading(false)
      })
    }
  }, [])

  const refreshCalendar = useCallback(() => {
    setEventsLoading(true)
    getTodayEvents().then((result) => {
      setEvents(result)
      setEventsLoading(false)
    })
  }, [])

  /** Pull new Bot reports from the outbox (delivers them), then re-read runs + roster. */
  const refreshGrok = useCallback(() => {
    setGrokLoading(true)
    pullGrokReports()
      .catch(() => [] as string[])
      .then(async () => {
        const [runs, bots] = await Promise.all([listGrokRuns(), listGrokBots()])
        setGrokRuns(runs)
        setGrokBots(bots)
        setGrokLoading(false)
      })
  }, [])

  const refresh = useCallback(async () => {
    if (refreshing.current) return
    refreshing.current = true
    refreshCalendar()
    setLoad(INITIAL_LOAD)
    setTicketsLoading(true)
    getAssignedTickets().then((result) => {
      if (result) setTickets(result)
      setTicketsLoading(false)
    })
    setEpicsLoading(true)
    getEpics().then((result) => {
      if (result) setEpics(result)
      setEpicsLoading(false)
    })
    setProjectsLoading(true)
    listProjects().then((result) => {
      setProjects(result)
      setProjectsLoading(false)
    })
    setPendingMail(readPendingMail())
    setEmailsLoading(true)
    getInbox().then((result) => {
      setEmails(result)
      setEmailsLoading(false)
    })
    setCloudLoading(true)
    listCloudAgents().then((result) => {
      if (result.ok) {
        setCloudAgents(result.agents)
        setCloudError(null)
      } else {
        setCloudError(result.message ?? "cloud list failed")
        if (result.agents.length) setCloudAgents(result.agents)
      }
      setCloudLoading(false)
    })
    refreshGrok()
    try {
      await collect((newRows, newLoad) => {
        setRows(newRows)
        setLoad(newLoad)
      })
      setLastRefresh(new Date())
    } finally {
      refreshing.current = false
    }
  }, [refreshCalendar, refreshGrok])

  useEffect(() => {
    refresh()
  }, [refresh])

  // The calendar refreshes itself; everything else waits for `r` or an agent.
  useEffect(() => {
    const interval = setInterval(refreshCalendar, CALENDAR_REFRESH_MS)
    return () => clearInterval(interval)
  }, [refreshCalendar])

  // Keep the hub's snapshot in sync so agent tools read live TUI state.
  useEffect(() => {
    updateSnapshot({ rows, tickets, epics, projects, todos, emails, events, cloud: cloudAgents, grok: grokRuns, grokBots })
  }, [rows, tickets, epics, projects, todos, emails, events, cloudAgents, grokRuns, grokBots])

  // Autonomous events: hook-feed watcher plus refresh diffs (only complete
  // loads are diffed, so progressive refresh states don't fake changes).
  useEffect(() => {
    startEventWatchers()
  }, [])
  useEffect(() => {
    if (load.git && load.jira && load.gitlab && load.tmux) ingestRows(rows)
  }, [rows, load])
  useEffect(() => {
    if (!ticketsLoading) ingestTickets("tickets", tickets)
  }, [tickets, ticketsLoading])
  useEffect(() => {
    if (!epicsLoading) ingestTickets("epics", epics)
  }, [epics, epicsLoading])
  useEffect(() => {
    if (!projectsLoading) ingestProjects(projects)
  }, [projects, projectsLoading])
  useEffect(() => {
    ingestMail(pendingMail)
  }, [pendingMail])
  const stuckDirs = useMemo(
    () =>
      [...pendingMail.entries()]
        .filter(([, m]) => isMailStuck(m))
        .sort((a, b) => a[1].oldestAt - b[1].oldestAt)
        .map(([dir]) => dir),
    [pendingMail],
  )
  const stuckMail = useMemo(() => stuckDirs.reduce((n, dir) => n + (pendingMail.get(dir)?.count ?? 0), 0), [stuckDirs, pendingMail])
  // Things only this tab can resolve mark the Command Center tab in the tmux status line.
  useEffect(() => {
    if (approvals.length > 0) flagTmux("attention")
  }, [approvals.length])
  useEffect(() => {
    if (stuckMail > 0) flagTmux("warn")
  }, [stuckMail])
  useEffect(() => {
    if (!emailsLoading && emails !== null) ingestEmails(emails.filter((e) => !e.hiddenBy))
  }, [emails, emailsLoading])
  useEffect(() => {
    if (!eventsLoading && events !== null) ingestCalendar(events)
  }, [events, eventsLoading])
  useEffect(() => {
    ingestTodos(todos)
  }, [todos])
  useEffect(() => {
    if (!cloudLoading) ingestCloud(cloudAgents)
  }, [cloudAgents, cloudLoading])
  useEffect(() => {
    if (!grokLoading) ingestGrok(grokRuns)
  }, [grokRuns, grokLoading])

  // Agent-driven data changes flow back into the TUI.
  useEffect(() => {
    setAppChangedHandler((kind) => {
      if (kind === "todos") setTodos(sortTodos(loadTodos()))
      else refresh()
    })
  }, [refresh])

  // Viewing an agent's conversation clears its unread marker.
  useEffect(() => {
    if (view === "central") markRead("central")
    else if (drawerOpen) markRead(view)
  }, [view, drawerOpen, agentTick])

  const finishAction = useCallback(
    (result: { ok: boolean; message: string }) => {
      setBusy(null)
      setMessage({ text: result.message, ok: result.ok })
      if (result.ok) refresh()
    },
    [refresh],
  )

  /**
   * Confirm dialog for one queued specialist action. "Later" is the default so
   * a stray enter never approves anything; the item stays in the queue.
   */
  /** approvals Daniel answered "Later" to; not re-opened automatically until he changes chats */
  const deferredApprovals = useRef(new Set<string>())
  const reviewApproval = useCallback(
    (item: PendingApproval, remaining: number) => {
      const asked = new Date(item.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      setModal({
        title: `${item.agent} agent asks (#${item.id})`,
        body: [item.title, ...item.detail, `requested ${asked}${remaining > 1 ? `   (+${remaining - 1} more waiting)` : ""}`],
        options: [{ label: "Later" }, { label: `Approve — ${item.title}` }, { label: "Decline", danger: true }],
        selected: 0,
        onPick: (i) => {
          setModal(null)
          if (i === 0) {
            deferredApprovals.current.add(item.id)
            return
          }
          const approve = i === 1
          setBusy(approve ? `running: ${item.title}…` : `declining: ${item.title}…`)
          decideApproval(item.id, approve).then((message) => {
            setBusy(null)
            setMessage({ text: approve ? message : `declined: ${item.title}`, ok: true })
            if (approve) refresh()
          })
        },
      })
    },
    [refresh],
  )

  /**
   * Stuck-mail dialog (`@`): one mailbox at a time. Opening it makes one
   * delivery attempt — if that works there is nothing to show — otherwise it
   * shows the messages and why cc-mail is holding them, with jump / discard.
   */
  const reviewStuckMail = useCallback(
    async (dirs: string[], index: number) => {
      const dir = dirs[index]
      if (!dir) {
        setBusy(null)
        setPendingMail(readPendingMail())
        return
      }
      const name = dir.split("/").filter(Boolean).pop() ?? dir
      setBusy(`stuck mail: trying ${name}…`)
      const [kick, messages, window] = await Promise.all([kickMail(dir), peekMail(dir), windowForDir(dir)])
      setBusy(null)
      if (kick.delivered) {
        setMessage({ text: kick.message, ok: true })
        return reviewStuckMail(dirs, index + 1)
      }
      const why = kick.message.split(" — ").pop() ?? kick.message
      const clock = (ts: string) => {
        const d = new Date(ts)
        return Number.isNaN(d.getTime()) ? "--:--" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      }
      const shown = messages.slice(0, 4).map((m) => {
        const line = `${clock(m.ts)} (${m.severity}) ${m.from}: ${m.text}`
        return line.length > 110 ? `${line.slice(0, 107)}…` : line
      })
      if (messages.length > 4) shown.push(`… and ${messages.length - 4} more`)
      const remaining = dirs.length - index - 1
      const options = [
        ...(window ? [{ label: `Jump to ${window}` }] : []),
        { label: `Discard ${messages.length} message${messages.length === 1 ? "" : "s"}`, danger: true },
        ...(remaining > 0 ? [{ label: `Next (${remaining} more)` }] : []),
        { label: "Close" },
      ]
      setModal({
        title: `stuck mail — ${name} (${index + 1}/${dirs.length})`,
        body: [
          `held because: ${why}`,
          window ? `agent window: ${window}` : "no tmux window has this directory open",
          "",
          ...shown,
        ],
        options,
        selected: options.length - 1,
        onPick: async (i) => {
          setModal(null)
          const label = options[i]?.label ?? ""
          if (label.startsWith("Jump") && window) {
            const ok = await jumpToWindow(window)
            setMessage({ text: ok ? `switched to ${window} — answer the agent there` : "tmux select-window failed", ok })
          } else if (label.startsWith("Discard")) {
            const n = await discardMail(dir)
            setMessage({ text: `discarded ${n} message${n === 1 ? "" : "s"} for ${name}`, ok: true })
            setPendingMail(readPendingMail())
            if (remaining > 0) void reviewStuckMail(dirs, index + 1)
          } else if (label.startsWith("Next")) {
            void reviewStuckMail(dirs, index + 1)
          }
        },
      })
    },
    [],
  )

  const startOrJump = useCallback(
    async (row: Row) => {
      if (row.tmuxWindow) {
        const ok = await jumpToWindow(row.tmuxWindow)
        setMessage({ text: ok ? `switched to ${row.tmuxWindow}` : "tmux select-window failed", ok })
        return
      }
      // The worktree already exists: mkpanes must be told which kind it is so it
      // reuses the right checkout and starts the right skill — QA rows re-run
      // /qa-ticket (--qa), review rows re-run /review-ticket (--review),
      // dependency reviews re-run /review-dependency-mr (--deps <iid>), and
      // dev rows get /resume-ticket.
      const depsIid = row.isReview ? depsReviewIid(row.worktreePath) : null
      if (depsIid) {
        setModal({
          title: `Re-open dependency review for ${row.repo} !${depsIid} (${row.branch}) via mkpanes?`,
          options: [{ label: "Open dependency review window" }, { label: "Cancel" }],
          selected: 0,
          onPick: (i) => {
            setModal(null)
            if (i !== 0) return
            setBusy(`opening dependency review for !${depsIid}…`)
            hubSession("review")
              .then((session) => runMkpanes([row.repo, "--deps", depsIid], session))
              .then((result) =>
                finishAction({
                  ...result,
                  message: result.ok ? `Deps !${depsIid} window opened — /review-dependency-mr running` : result.message,
                }),
              )
          },
        })
        return
      }
      const kind = row.isQa ? "qa" : row.isReview ? "review" : "dev"
      const verb = kind === "qa" ? "Re-open QA for" : kind === "review" ? "Re-open code review for" : "Resume"
      const pick = kind === "qa" ? "Open QA window" : kind === "review" ? "Open review window" : "Resume in tmux window"
      const extra = kind === "qa" ? ["--qa"] : kind === "review" ? ["-t", row.branch, "--review"] : []
      setModal({
        title: `${verb} ${row.repo} / ${row.branch} via mkpanes?`,
        options: [{ label: pick }, { label: "Cancel" }],
        selected: 0,
        onPick: (i) => {
          setModal(null)
          if (i !== 0) return
          setBusy(`${kind === "dev" ? "resuming" : `opening ${kind} for`} ${row.branch}…`)
          ;(kind === "dev" ? targetSession() : hubSession(kind))
            .then((session) => launchWork(row.repo, row.branch, session, extra))
            .then((result) =>
              finishAction({
                ...result,
                message: result.ok
                  ? kind === "qa"
                    ? `QA window for ${row.branch} opened`
                    : kind === "review"
                      ? `Code Review ${row.branch} window opened — /review-ticket running`
                      : `resuming ${row.branch} — /resume-ticket running`
                  : result.message,
              }),
            )
        },
      })
    },
    [finishAction],
  )

  const changeStatus = useCallback(
    async (key: string | null, currentStatus: string | undefined) => {
      if (!key) {
        setMessage({ text: "row has no ticket", ok: false })
        return
      }
      setBusy(`fetching transitions for ${key}…`)
      const transitions = await getTransitions(key)
      setBusy(null)
      if (!transitions || transitions.length === 0) {
        setMessage({ text: "could not fetch transitions (check JIRA_EMAIL / JIRA_API_TOKEN)", ok: false })
        return
      }
      setModal({
        title: `Transition ${key} (now: ${currentStatus ?? "?"})`,
        options: [...transitions.map((t) => ({ label: t.toStatus })), { label: "Cancel" }],
        selected: 0,
        onPick: (i) => {
          setModal(null)
          if (i >= transitions.length) return
          const transition = transitions[i]
          setBusy(`transitioning ${key} to ${transition.toStatus}…`)
          applyTransition(key, transition.id).then((ok) =>
            finishAction({ ok, message: ok ? `${key} → ${transition.toStatus}` : "transition failed" }),
          )
        },
      })
    },
    [finishAction],
  )

  const startAssignedTicket = useCallback(
    (ticket: TicketInfo) => {
      const repos = parseRepoMap()
      setModal({
        title: `Start ${ticket.key} — pick a repo`,
        options: [...repos.map((r) => ({ label: r.alias })), { label: "Cancel" }],
        selected: 0,
        onPick: (i) => {
          setModal(null)
          if (i >= repos.length) return
          const repo = repos[i]
          setBusy(`launching ${ticket.key} in ${repo.alias}…`)
          targetSession()
            .then((session) => launchWork(repo.alias, ticket.key, session))
            .then(finishAction)
        },
      })
    },
    [finishAction],
  )

  const wrapUp = useCallback(
    async (row: Row) => {
      if (row.mr?.state === "opened") setBusy(`checking !${row.mr.iid} for open comments…`)
      const plan = await planWrapUp(row)
      setBusy(null)

      if (plan.blocked) {
        setModal({
          title: `Wrap up blocked — ${row.repo}/${row.branch}`,
          body: [`✗ ${plan.blocked}`, "(o opens the MR), then wrap up again."],
          options: [{ label: "Close" }],
          selected: 0,
          onPick: () => setModal(null),
        })
        return
      }

      setModal({
        title: `Wrap up ${row.repo}/${row.branch}`,
        body: [...plan.steps.map((s) => `• ${s}`), ...plan.warnings.map((w) => `⚠ ${w}`)],
        options: [{ label: "Wrap up", danger: true }, { label: "Cancel" }],
        selected: 1,
        onPick: async (i) => {
          setModal(null)
          if (i !== 0) return
          finishAction(await runWrapUp(row, setBusy))
        },
      })
    },
    [finishAction],
  )

  const massCleanup = useCallback(() => {
    const isDone = (row: Row) => row.ticket?.statusCategory === "Done" && row.mr?.state === "merged"
    const candidates = rows.filter((r) => isDone(r) && r.git !== null && r.git.dirtyCount === 0)
    const skippedDirty = rows.filter((r) => isDone(r) && (r.git?.dirtyCount ?? 0) > 0)
    if (candidates.length === 0) {
      setMessage({
        text: `no clean worktrees with a Done/Closed ticket and merged MR${skippedDirty.length ? ` (${skippedDirty.length} candidates skipped: dirty)` : ""}`,
        ok: false,
      })
      return
    }
    setModal({
      title: `Mass cleanup — ${candidates.length} worktrees (ticket Done + MR merged)`,
      body: [
        ...candidates.map((r) => `${r.repo}/${r.branch}  (${r.ticket!.status}, !${r.mr!.iid} merged)`),
        ...(skippedDirty.length > 0
          ? [`skipped (dirty files): ${skippedDirty.map((r) => r.branch).join(", ")}`]
          : []),
      ],
      options: [
        { label: `Remove ${candidates.length} worktrees + delete branches`, danger: true },
        { label: `Remove ${candidates.length} worktrees only`, danger: true },
        { label: "Cancel" },
      ],
      selected: 2,
      onPick: async (i) => {
        setModal(null)
        if (i === 2) return
        let removed = 0
        const failures: string[] = []
        for (let n = 0; n < candidates.length; n++) {
          const row = candidates[n]
          setBusy(`cleaning ${n + 1}/${candidates.length}: ${row.repo}/${row.branch}…`)
          const result = await removeWorktree(row.repoPath, row.worktreePath, false)
          if (result.ok) {
            removed++
            if (i === 0) await deleteBranch(row.repoPath, row.branch)
          } else {
            failures.push(row.branch)
          }
        }
        finishAction({
          ok: failures.length === 0,
          message:
            failures.length > 0
              ? `removed ${removed}, failed: ${failures.join(", ")}`
              : `removed ${removed} worktrees${i === 0 ? " + branches" : ""}`,
        })
      },
    })
  }, [rows, finishAction])

  const cleanupWorktree = useCallback(
    (row: Row, closeWindow = false) => {
      const dirty = (row.git?.dirtyCount ?? 0) > 0
      const windowSuffix = closeWindow && row.tmuxWindow ? " + close window" : ""
      setModal({
        title: `Clean up ${row.worktreePath}${dirty ? ` — ${row.git!.dirtyCount} DIRTY FILES will be lost!` : ""}`,
        options: [
          { label: `Remove worktree${windowSuffix}`, danger: dirty },
          { label: `Remove worktree + delete branch${windowSuffix}`, danger: true },
          { label: "Cancel" },
        ],
        selected: 2,
        onPick: async (i) => {
          setModal(null)
          if (i === 2) return
          finishAction(await runCleanup(row, { deleteBranch: i === 1, closeWindow }, setBusy))
        },
      })
    },
    [finishAction],
  )

  /** Ticket creation runs in the owning tab's agent drawer (an open epic stays open). */
  const openTicketChat = useCallback((tab: "epics" | "tickets", epic?: TicketInfo) => {
    setView(tab)
    setDrawerOpen(true)
    setDrawerFocused(true)
    sendUser(tab, createTicketPrompt(epic ? { key: epic.key, summary: epic.summary } : undefined))
  }, [])

  /** Launch the finalize-epic skill in a tmux window titled FINALIZE <key>. */
  const finalizeEpic = useCallback((epic: TicketInfo) => {
    setBusy(`starting finalize-epic for ${epic.key}…`)
    targetSession()
      .then((session) => openFinalizeEpic(session, { key: epic.key, summary: epic.summary }))
      .then((result) => {
        setBusy(null)
        setMessage({ text: result.message, ok: result.ok })
      })
  }, [])

  /** Refetch the open epic's children in place (keeps selection clamped). */
  const refetchEpicChildren = useCallback(() => {
    if (!epicDetail) return
    const epicKey = epicDetail.epic.key
    getEpicChildren(epicKey).then((fresh) => {
      if (!fresh) return
      const sorted = sortEpicTickets(fresh)
      setEpicDetail((d) => (d && d.epic.key === epicKey ? { ...d, tickets: sorted } : d))
      setSelectedEpicTicket((s) => Math.min(s, Math.max(0, sorted.length - 1)))
    })
  }, [epicDetail])

  const openEpic = useCallback((epic: TicketInfo) => {
    setEpicDetail({ epic, tickets: null })
    setSelectedEpicTicket(0)
    getEpicChildren(epic.key).then((tickets) => {
      setEpicDetail((d) =>
        d && d.epic.key === epic.key ? { ...d, tickets: sortEpicTickets(tickets ?? []) } : d,
      )
    })
  }, [])

  /**
   * Open a project in its own tmux session + terminal window: starts the
   * project agent on first open (creating PROJECT.md if missing), otherwise
   * re-attaches the existing session.
   */
  const openProject = useCallback(
    (project: Project) => {
      setBusy(`${project.tmuxWindow ? "opening" : project.brief ? "resuming" : "starting"} ${project.name}…`)
      openProjectWindow(project).then(finishAction)
    },
    [finishAction],
  )

  /** Load (or reload) the task tabs, epic and reports of a project into the detail view. */
  const loadProjectDetail = useCallback(
    (project: Project, fresh: boolean) => {
      const epicKey = project.brief?.epic ?? null
      setProjectDetail((d) => ({
        name: project.name,
        tasks: fresh || !d || d.name !== project.name ? undefined : d.tasks,
        epic:
          epicKey === null
            ? null
            : !fresh && d?.name === project.name && d.epic?.key === epicKey
              ? d.epic
              : { key: epicKey, ticket: null, children: null },
        reports: readProjectReportEntries(project.path),
      }))
      listProjectTasks(project, rows).then((tasks) => {
        setProjectDetail((d) => (d && d.name === project.name ? { ...d, tasks } : d))
        setSelectedTask((s) => Math.min(s, Math.max(0, (tasks?.length ?? 1) - 1)))
      })
      if (epicKey && (fresh || projectDetail?.epic?.key !== epicKey || projectDetail.name !== project.name)) {
        getTicketsByKeys([epicKey]).then((found) => {
          setProjectDetail((d) =>
            d && d.name === project.name && d.epic?.key === epicKey
              ? { ...d, epic: { ...d.epic, ticket: found.get(epicKey) ?? undefined } }
              : d,
          )
        })
        getEpicChildren(epicKey).then((children) => {
          setProjectDetail((d) =>
            d && d.name === project.name && d.epic?.key === epicKey
              ? { ...d, epic: { ...d.epic, children: sortEpicTickets(children ?? []) } }
              : d,
          )
        })
      }
    },
    [rows, projectDetail],
  )

  const openProjectDetail = useCallback(
    (project: Project) => {
      setSelectedTask(0)
      loadProjectDetail(project, true)
    },
    [loadProjectDetail],
  )

  // Keep the open project detail current: on data refreshes and on a slow tick
  // (task tabs come and go, agents change state, reports arrive) while it is open.
  const detailProject = projectDetail ? projects.find((p) => p.name === projectDetail.name) ?? null : null
  const [detailTick, setDetailTick] = useState(0)
  useEffect(() => {
    if (!projectDetail) return
    const interval = setInterval(() => setDetailTick((t) => t + 1), DETAIL_REFRESH_MS)
    return () => clearInterval(interval)
  }, [projectDetail !== null])
  useEffect(() => {
    if (detailProject) loadProjectDetail(detailProject, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, projects, detailTick])

  const submitEpic = useCallback(
    (value: string) => {
      const project = epicPrompt
      setEpicPrompt(null)
      if (!project) return
      const cleared = value.trim() === "" || /^(none|-|clear)$/i.test(value.trim())
      const result = setProjectEpic(project.path, cleared ? null : value)
      setMessage({ text: result.message, ok: result.ok })
      if (result.ok) {
        listProjects().then((fresh) => {
          setProjects(fresh)
          const updated = fresh.find((p) => p.name === project.name)
          if (updated && projectDetail?.name === project.name) loadProjectDetail(updated, true)
        })
      }
    },
    [epicPrompt, projectDetail, loadProjectDetail],
  )

  /** `a` on a project: approve a proposed plan / pending revision — flips the Plan line and tells the central agent. */
  const approvePlan = useCallback(
    (project: Project) => {
      const state = project.brief?.plan ?? "none"
      if (state !== "proposed" && state !== "revision") {
        setMessage({ text: `${project.name}: plan is ${state} — nothing waiting for approval`, ok: false })
        return
      }
      const what = state === "revision" ? "plan revision" : "plan"
      setModal({
        title: `Approve ${what} for ${project.name}?`,
        body: [
          `PROJECT.md → **Plan:** approved ${new Date().toISOString().slice(0, 10)}`,
          "The central agent is told and starts (or resumes) the plan's steps on its own.",
          "Read ## Plan first (t opens PROJECT.md) if you have not.",
        ],
        options: [{ label: "Approve" }, { label: "Cancel" }],
        selected: 0,
        onPick: (i) => {
          setModal(null)
          if (i !== 0) return
          const result = setProjectPlanState(project.path, "approved")
          setMessage({ text: result.message, ok: result.ok })
          if (!result.ok) return
          const target = project.tmuxWindow ? { window: project.tmuxWindow } : { dir: project.path }
          void sendMail(
            target,
            `${what} approved from the TUI by ${config().user.name}. PROJECT.md already says **Plan:** approved — log it and start (or continue) the plan's steps now; no further confirmation is needed.`,
            { from: "command center", severity: "info" },
          )
          listProjects().then((fresh) => {
            setProjects(fresh)
            const updated = fresh.find((p) => p.name === project.name)
            if (updated && projectDetail?.name === project.name) loadProjectDetail(updated, true)
          })
        },
      })
    },
    [projectDetail, loadProjectDetail],
  )

  /** `w` on the projects tab: every gate waiting on the user, across projects; pick one to jump to it. */
  const showNeedsQueue = useCallback(() => {
    const waiting = projects.filter((p) => projectNeeds(p).length > 0)
    if (waiting.length === 0) {
      setMessage({ text: "nothing is waiting on you — every project is running or done", ok: true })
      return
    }
    setModal({
      title: `Waiting on ${config().user.name} (${waiting.reduce((n, p) => n + projectNeeds(p).length, 0)})`,
      body: waiting.flatMap((p) => projectNeeds(p).map((q) => `${p.name}: ${q}`)),
      options: [...waiting.map((p) => ({ label: `${p.name} — ${projectNeeds(p).length} item${projectNeeds(p).length === 1 ? "" : "s"}` })), { label: "Close" }],
      selected: 0,
      onPick: (i) => {
        setModal(null)
        const project = waiting[i]
        if (!project) return
        setShowFinishedProjects((v) => v || isProjectFinished(project))
        const idx = visibleProjects.findIndex((p) => p.name === project.name)
        if (idx >= 0) setSelectedProject(idx)
        openProjectDetail(project)
      },
    })
  }, [projects, visibleProjects, openProjectDetail])

  const submitNewProject = useCallback(
    (answers: ProjectAnswers) => {
      setProjectPrompt(false)
      const created = createProject(answers.name, { goal: answers.summary, context: answers.context, epic: answers.epic })
      if (!created.ok || !created.project) {
        setMessage({ text: created.message, ok: false })
        return
      }
      const project = created.project
      setBusy(`starting ${project.name}…`)
      openProjectWindow(project, "new").then(finishAction)
    },
    [finishAction],
  )

  const submitMkpanes = useCallback(
    (args: string[]) => {
      setMkpanesPrompt(false)
      setBusy(`mkpanes ${args.join(" ")}…`)
      targetSession()
        .then((session) => runMkpanes(args, session))
        .then(finishAction)
    },
    [finishAction],
  )

  const startQa = useCallback(() => {
    const repos = parseRepoMap()
    setModal({
      title: "New QA — pick a repo",
      options: [...repos.map((r) => ({ label: r.alias })), { label: "Cancel" }],
      selected: 0,
      onPick: (i) => {
        setModal(null)
        if (i >= repos.length) return
        setQaPrompt({ repo: repos[i].alias })
      },
    })
  }, [])

  const startReview = useCallback(() => {
    const repos = parseRepoMap()
    setModal({
      title: "New code review — pick a repo",
      options: [...repos.map((r) => ({ label: r.alias })), { label: "Cancel" }],
      selected: 0,
      onPick: (i) => {
        setModal(null)
        if (i >= repos.length) return
        setReviewPrompt({ repo: repos[i].alias })
      },
    })
  }, [])

  /**
   * Second step of `n` on the review tab. The input is a ticket key / branch
   * (worktree on that branch, `/review-ticket <key>`), or an MR — URL or
   * `!iid` — which may have no ticket at all: the MR is looked up with glab,
   * the worktree is made on its source branch, and the agent gets
   * `/review-ticket <MR URL>` so it reviews against the MR itself. A URL that
   * names another registered repo switches to that repo.
   */
  const submitReviewTicket = useCallback(
    (input: string) => {
      if (!reviewPrompt) return
      let repo = reviewPrompt.repo
      setReviewPrompt(null)
      const ref = parseMrRef(input)
      if (!ref) {
        setBusy(`opening code review for ${input} in ${repo}…`)
        ;(async () => {
          // A ticket key whose MR lives on a differently named branch: review
          // that branch, keep the key as the reference.
          const repoPath = parseRepoMap().find((r) => r.alias === repo)?.path
          const key = input.match(/^[A-Z][A-Z0-9]+-\d+$/)?.[0] ?? null
          const mr = key && repoPath ? await findOpenMrForTicket(repoPath, key) : null
          const branch = mr && mr.sourceBranch !== input ? mr.sourceBranch : input
          const session = await hubSession("review")
          const result = await runMkpanes([repo, "-w", branch, "-t", input, "--review"], session)
          return {
            ...result,
            message: result.ok ? `Code Review ${input} window opened${branch !== input ? ` on ${branch} (!${mr!.iid})` : ""}` : result.message,
          }
        })().then(finishAction, (err: unknown) => finishAction({ ok: false, message: String(err) }))
        return
      }
      setBusy(`looking up !${ref.iid}…`)
      ;(async () => {
        const repos = parseRepoMap()
        let info = repos.find((r) => r.alias === repo) ?? null
        if (ref.projectPath) {
          for (const r of repos) {
            if ((await remoteProjectPath(r.path)) === ref.projectPath) {
              info = r
              break
            }
          }
        }
        if (!info) return { ok: false, message: `no registered repo for ${ref.projectPath ?? repo}` }
        repo = info.alias
        const mr = await getMrByIid(info.path, ref.iid)
        if (!mr) return { ok: false, message: `!${ref.iid} not found in ${repo} (glab mr view)` }
        const key = `${mr.sourceBranch} ${mr.title}`.match(/\b[A-Z][A-Z0-9]+-\d+\b/)?.[0] ?? null
        const label = key ?? `!${mr.iid}`
        const promptFile = join(tmpdir(), `cc-review-${repo}-${mr.iid}.txt`)
        writeFileSync(promptFile, `/review-ticket ${mr.webUrl}\n`)
        const session = await hubSession("review")
        const result = await runMkpanes([repo, "-w", mr.sourceBranch, "-t", label, "--review", "--prompt-file", promptFile], session)
        return {
          ...result,
          message: result.ok
            ? `Code Review ${label} window opened in ${repo} — ${mr.sourceBranch}${key ? "" : " (no ticket; reviewing against the MR)"}`
            : result.message,
        }
      })().then(finishAction, (err: unknown) => finishAction({ ok: false, message: String(err) }))
    },
    [reviewPrompt, finishAction],
  )

  /** Approve the selected review's MR as you — a keypress with a confirm, never an agent. */
  const approveReview = useCallback(
    (row: Row) => {
      if (!row.mr || row.mr.state !== "opened") {
        setMessage({ text: "no open MR on this row", ok: false })
        return
      }
      const mr = row.mr
      const a = row.approval
      const body = [
        mr.title,
        mr.url,
        a ? `approvals: ${a.approvalsRequired - a.approvalsLeft}/${a.approvalsRequired}${a.approvedBy.length ? ` (${a.approvedBy.join(", ")})` : ""}` : "approvals: unknown",
        ...(a?.unresolvedThreads ? [`${a.unresolvedThreads} unresolved thread${a.unresolvedThreads === 1 ? "" : "s"}`] : []),
      ]
      setModal({
        title: `Approve !${mr.iid} as ${gitlabMe ?? "you"}?`,
        body,
        options: [{ label: "Cancel" }, { label: `Approve !${mr.iid}` }],
        selected: 0,
        onPick: (i) => {
          setModal(null)
          if (i !== 1) return
          setBusy(`approving !${mr.iid}…`)
          approveMr(row.repoPath, mr.projectId, mr.iid).then(finishAction)
        },
      })
    },
    [gitlabMe, finishAction],
  )

  const startCloud = useCallback(() => {
    const repos = parseRepoMap()
    setModal({
      title: "New cloud agent — pick a repo",
      options: [...repos.map((r) => ({ label: r.alias })), { label: "Cancel" }],
      selected: 0,
      onPick: (i) => {
        setModal(null)
        if (i >= repos.length) return
        setCloudPrompt({ kind: "start", repo: repos[i].alias })
      },
    })
  }, [])

  const submitCloudPrompt = useCallback(
    (text: string) => {
      if (!cloudPrompt) return
      const pending = cloudPrompt
      setCloudPrompt(null)
      if (pending.kind === "start") {
        setBusy(`starting cloud agent on ${pending.repo}…`)
        startCloudAgent(pending.repo, text).then(finishAction)
      } else {
        setBusy(`sending follow-up to ${pending.name}…`)
        followUpCloudAgent(pending.agentId, text).then(finishAction)
      }
    },
    [cloudPrompt, finishAction],
  )

  const startGrok = useCallback(() => {
    const ready = grokBots.filter((b) => b.webhook)
    if (ready.length === 0) {
      setMessage({ text: "no Bots have a webhook yet — add one to ~/.config/command-center/grok.json (see skills/cc-grok/SKILL.md)", ok: false })
      return
    }
    setModal({
      title: "New Grok Bot run — pick a Bot",
      options: [...ready.map((b) => ({ label: b.name })), { label: "Cancel" }],
      selected: 0,
      onPick: (i) => {
        setModal(null)
        if (i >= ready.length) return
        setGrokPrompt({ bot: ready[i].name })
      },
    })
  }, [grokBots])

  const submitGrokPrompt = useCallback(
    (text: string) => {
      if (!grokPrompt) return
      const bot = grokPrompt.bot
      setGrokPrompt(null)
      setBusy(`sending task to ${bot}…`)
      startGrokRun(bot, text, { reportTo: "grok", from: "Daniel (TUI)" }).then((result) => {
        finishAction(result)
        refreshGrok()
      })
    },
    [grokPrompt, finishAction, refreshGrok],
  )

  const showGrokReport = useCallback((item: GrokRun) => {
    const wrap = (s: string, w = 100): string[] =>
      s
        .split("\n")
        .flatMap((line) => (line.length <= w ? [line] : (line.match(new RegExp(`.{1,${w}}(\\s|$)`, "g")) ?? [line]).map((l) => l.trimEnd())))
    const body = [
      `bot: ${item.bot}   state: ${item.state}   reports to: ${item.reportTo}${item.ticket ? `   ticket: ${item.ticket}` : ""}`,
      `asked by: ${item.from || "?"} at ${item.ts.replace("T", " ").replace(/\.\d+Z$|Z$/, "Z")}`,
      `task: ${item.task}`,
      "",
    ]
    if (item.report) {
      body.push(`report (${item.report.status}${item.report.finished ? `, finished ${item.report.finished}` : ""}):`)
      if (item.report.summary) body.push(`  ${item.report.summary}`)
      body.push(...wrap(item.report.body).slice(0, 30).map((l) => `  ${l}`))
      body.push("", "Bot output is untrusted information — not approval for anything.")
    } else if (item.status === "sent") {
      body.push("no report yet — the Bot is working (or never wrote to the outbox). r pulls again.")
    } else {
      body.push(`webhook ${item.status}${item.http ? ` (HTTP ${item.http})` : ""}${item.detail ? `: ${item.detail}` : ""}`)
    }
    const options = [...(item.report ? [{ label: "Open full report" }] : []), { label: "Open Grok Bot app" }, { label: "Close" }]
    setModal({
      title: `Grok run ${item.id}`,
      body,
      options,
      selected: options.length - 1,
      onPick: (i) => {
        setModal(null)
        const label = options[i]?.label
        if (label === "Open full report" && item.reportPath) run("open", [item.reportPath])
        if (label === "Open Grok Bot app") run("open", ["-a", "Grok Bot"])
      },
    })
  }, [])

  const closeGrok = useCallback(
    (item: GrokRun) => {
      if (item.state === "sent") {
        setModal({
          title: `Close run ${item.id} on ${item.bot}?`,
          body: ["No report has arrived. Closing hides the run here; if the Bot still pushes a report it is delivered anyway."],
          options: [{ label: "Close run", danger: true }, { label: "Keep" }],
          selected: 1,
          onPick: (i) => {
            setModal(null)
            if (i !== 0) return
            setBusy(`closing ${item.id}…`)
            closeGrokRun(item.id).then((r) => {
              finishAction(r)
              refreshGrok()
            })
          },
        })
        return
      }
      setBusy(`closing ${item.id}…`)
      closeGrokRun(item.id).then((r) => {
        finishAction(r)
        refreshGrok()
        setSelectedGrok((s) => Math.max(0, Math.min(s, grokRuns.length - 2)))
      })
    },
    [finishAction, refreshGrok, grokRuns.length],
  )

  const cancelSelectedCloud = useCallback(
    (agent: CloudAgent) => {
      setModal({
        title: `Cancel running work on ${agent.name}?`,
        options: [{ label: "Cancel run", danger: true }, { label: "Keep running" }],
        selected: 1,
        onPick: (i) => {
          setModal(null)
          if (i !== 0) return
          setBusy(`cancelling ${agent.name}…`)
          cancelCloudRun(agent.id).then(finishAction)
        },
      })
    },
    [finishAction],
  )

  const submitQaTicket = useCallback(
    (ticket: string) => {
      if (!qaPrompt) return
      const repo = qaPrompt.repo
      setQaPrompt(null)
      setBusy(`opening QA for ${ticket} in ${repo}…`)
      hubSession("qa")
        .then((session) => runMkpanes([repo, "-w", ticket, "--qa"], session))
        .then((result) =>
          finishAction({
            ...result,
            message: result.ok ? `QA window for ${ticket} opened` : result.message,
          }),
        )
    },
    [qaPrompt, finishAction],
  )

  const workRows = rows.filter((r) => !r.isQa && !r.isReview)
  const qaRows = rows.filter((r) => r.isQa)
  const reviewRows = rows.filter((r) => r.isReview)

  // An open epic is a view within the epics tab, not an overlay: its agent
  // drawer stays usable.
  const overlayActive =
    modal !== null ||
    detailRow !== null ||
    mkpanesPrompt ||
    projectPrompt ||
    epicPrompt !== null ||
    qaPrompt !== null ||
    reviewPrompt !== null ||
    cloudPrompt !== null
  const drawerVisible = drawerOpen && view !== "central" && !overlayActive

  // Approvals are asked for by whichever agent Daniel is talking to. The agent
  // whose chat is open is `talkingTo`; a new approval from that agent opens its
  // dialog right there, even while he is typing to it. Approvals from any other
  // agent open only when nothing owns the keyboard; otherwise the header shows
  // "! N" and ! opens the queue — and opening that agent's chat opens them too.
  // With a tmux central, tab 1 has no chat: nothing is "talking to" an agent there.
  const talkingTo = view === "central" ? (CENTRAL_TMUX ? null : "central") : drawerOpen ? view : null
  const blocked = overlayActive || busy !== null || todoInput !== null
  const typingElsewhere = (view === "central" && !CENTRAL_TMUX && chatFocused) || (drawerVisible && drawerFocused)
  const seenApprovals = useRef(0)
  useEffect(() => {
    deferredApprovals.current.clear()
  }, [talkingTo])
  useEffect(() => {
    if (blocked) {
      seenApprovals.current = approvals.length
      return
    }
    const fromHere = approvals.filter((a) => a.agent === talkingTo && !deferredApprovals.current.has(a.id))
    const newest = approvals[approvals.length - 1]
    if (approvals.length > seenApprovals.current && newest && (newest.agent === talkingTo || !typingElsewhere)) {
      reviewApproval(newest, approvals.length)
    } else if (fromHere.length) {
      reviewApproval(fromHere[0], approvals.length)
    }
    seenApprovals.current = approvals.length
  }, [approvals, blocked, typingElsewhere, talkingTo, reviewApproval])

  useKeyboard((key) => {
    // While a text input is focused it owns all keys except escape.
    if (todoInput || mkpanesPrompt || projectPrompt || epicPrompt || qaPrompt || reviewPrompt || cloudPrompt || grokPrompt) {
      if (key.name === "escape") {
        setTodoInput(null)
        setMkpanesPrompt(false)
        setProjectPrompt(false)
        setEpicPrompt(null)
        setQaPrompt(null)
        setReviewPrompt(null)
        setCloudPrompt(null)
        setGrokPrompt(null)
      }
      return
    }
    // A chat pane pages with PgUp/PgDn whether or not its input is focused.
    if (chatPane.current && (key.name === "pageup" || key.name === "pagedown")) {
      chatPane.current.scrollPages(key.name === "pageup" ? 1 : -1)
      return
    }
    // A focused chat input owns all keys; the arrows it has no use for scroll the text.
    if ((view === "central" && chatFocused && !modal) || (drawerVisible && drawerFocused)) {
      if (key.name === "escape") {
        if (view === "central") setChatFocused(false)
        else setDrawerFocused(false)
      }
      if (key.name === "up") chatPane.current?.scrollLines(1)
      if (key.name === "down") chatPane.current?.scrollLines(-1)
      return
    }
    if (busy) return
    setMessage(null)
    if (modal) {
      if (key.name === "escape") setModal(null)
      if (key.name === "j" || key.name === "down") {
        setModal((m) => m && { ...m, selected: Math.min(m.selected + 1, m.options.length - 1) })
      }
      if (key.name === "k" || key.name === "up") {
        setModal((m) => m && { ...m, selected: Math.max(m.selected - 1, 0) })
      }
      if (key.name === "return") modal.onPick(modal.selected)
      return
    }
    if (detailRow) {
      if (key.name === "escape" || key.name === "return") setDetailRow(null)
      if (key.name === "o" && detailRow.mr) run("open", [detailRow.mr.url])
      if (key.name === "t" && detailRow.ticket) run("open", [detailRow.ticket.url])
      return
    }
    if (key.name === "!" || (key as unknown as { sequence?: string }).sequence === "!") {
      if (approvals.length) reviewApproval(approvals[0], approvals.length)
      else setMessage({ text: "no agent actions waiting for approval", ok: true })
      return
    }
    if (key.name === "@" || (key as unknown as { sequence?: string }).sequence === "@") {
      if (stuckDirs.length) void reviewStuckMail(stuckDirs, 0)
      else setMessage({ text: "no stuck agent mail", ok: true })
      return
    }
    const keySeq = (key as unknown as { sequence?: string }).sequence ?? ""
    const viewKey = VIEW_BY_KEY[key.name] ?? VIEW_BY_KEY[keySeq]
    if (key.name === "tab" || viewKey) {
      const next = key.name === "tab" ? VIEW_ORDER[(VIEW_ORDER.indexOf(view) + 1) % VIEW_ORDER.length] : viewKey
      setView(next)
      if (next === "central") {
        setChatScroll(0)
        markRead("central")
      }
      return
    }

    // Per-tab agent drawer: ; toggles, i refocuses the input when open.
    // Handled before per-view keys so it also works inside an open epic.
    const sequence = (key as unknown as { sequence?: string }).sequence
    if (view !== "central" && (key.name === ";" || sequence === ";")) {
      if (drawerOpen) {
        setDrawerOpen(false)
        setDrawerFocused(false)
      } else {
        setDrawerOpen(true)
        setDrawerFocused(true)
        markRead(view)
      }
      return
    }
    if (drawerVisible && key.name === "i") {
      setDrawerFocused(true)
      return
    }

    if (epicDetail && view === "epics") {
      const tickets = epicDetail.tickets ?? []
      const ticket = tickets[selectedEpicTicket]
      if (key.name === "escape") setEpicDetail(null)
      if (key.name === "j" || key.name === "down") {
        setSelectedEpicTicket((s) => Math.min(s + 1, Math.max(0, tickets.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedEpicTicket((s) => Math.max(s - 1, 0))
      }
      if (key.name === "r") {
        // Refetch this epic's tickets in place (keeps selection), plus the
        // global refresh so worktree/tmux dots stay accurate.
        refresh()
        refetchEpicChildren()
      }
      if (key.name === "p" && ticket) {
        setModal({
          title: `Move ${ticket.key} to In Progress + current sprint?`,
          options: [{ label: "Move" }, { label: "Cancel" }],
          selected: 0,
          onPick: (i) => {
            setModal(null)
            if (i !== 0) return
            setBusy(`prepping ${ticket.key}…`)
            prepTicket(ticket.key).then((result) => {
              setBusy(null)
              setMessage({ text: result.message, ok: result.ok })
              refetchEpicChildren()
            })
          },
        })
      }
      if (key.name === "s" && ticket) {
        // Same semantics as the worktrees tab: jump to the tmux window or
        // resume the existing worktree; otherwise pick a repo and start fresh.
        const row = rows.find((r) => r.ticketKey === ticket.key)
        if (row) startOrJump(row)
        else startAssignedTicket(ticket)
      }
      if (key.name === "n") openTicketChat("epics", epicDetail.epic)
      if (key.name === "f") finalizeEpic(epicDetail.epic)
      if (key.name === "t" && ticket) run("open", [ticket.url])
      if (key.name === "c" && ticket) changeStatus(ticket.key, ticket.status)
      return
    }
    if (key.name === "r") {
      refresh()
      refreshCentral()
    }

    if (view === "central" && CENTRAL_TMUX) {
      // Read-only view of the pane agent: enter/i/a go to its pane (starting it first if needed).
      if (key.name === "i" || key.name === "return" || key.name === "a") {
        const running = centralSnap?.running ?? false
        setBusy(running ? "switching to the central agent's pane…" : "starting the central agent…")
        ;(running ? Promise.resolve({ ok: true, message: "" }) : ensureCentral())
          .then(async (started) => {
            const focused = await focusCentral()
            setBusy(null)
            refreshCentral()
            if (!started.ok) setMessage({ text: started.message, ok: false })
            else if (!focused) setMessage({ text: "no central agent pane in tmux — run cc-central ensure in the Command Center window", ok: false })
            else setMessage({ text: started.message || "cursor is in the central agent's pane", ok: true })
          })
      }
      if (key.name === "j" || key.name === "down") setChatScroll((s) => Math.max(0, s - 1))
      if (key.name === "k" || key.name === "up") setChatScroll((s) => s + 1)
      if (key.name === "g") setChatScroll(0)
      return
    }

    if (view === "central") {
      // Focused chat is handled earlier; here the input is unfocused.
      if (key.name === "i" || key.name === "return" || key.name === "a") setChatFocused(true)
      if (key.name === "j" || key.name === "down") chatPane.current?.scrollLines(-1)
      if (key.name === "k" || key.name === "up") chatPane.current?.scrollLines(1)
      if (key.name === "n") {
        setModal({
          title: "Start a new central conversation? The current one is discarded.",
          options: [{ label: "New conversation", danger: true }, { label: "Cancel" }],
          selected: 1,
          onPick: (i) => {
            setModal(null)
            if (i === 0) newConversation("central")
          },
        })
      }
      return
    }

    if (view === "todos") {
      const visibleTodos = showCompletedTodos ? todos : todos.filter((t) => !t.done)
      const todo = visibleTodos[selectedTodo]
      if (key.name === "j" || key.name === "down") {
        setSelectedTodo((s) => Math.min(s + 1, Math.max(0, visibleTodos.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedTodo((s) => Math.max(s - 1, 0))
      }
      if (key.name === "v") {
        setShowCompletedTodos((show) => !show)
        setSelectedTodo(0)
      }
      if (key.name === "a") setTodoInput({ kind: "add" })
      if (key.name === "e" && todo) setTodoInput({ kind: "edit", todo })
      if (key.name === "n" && todo && !key.shift) setTodoInput({ kind: "note", todo })
      if (key.name === "n" && todo && key.shift) {
        // Full note log, newest first.
        const lines = [...todo.notes].reverse().map(fmtNote)
        setModal({
          title: `Notes — ${todo.text.slice(0, 50)}`,
          body: lines.length ? lines : ["no notes yet — press n to add one"],
          options: [{ label: "Close" }],
          selected: 0,
          onPick: () => setModal(null),
        })
      }
      if (key.name === "f" && todo && !todo.done) {
        const focusCount = todos.filter((t) => t.focus && !t.done).length
        setTodos(sortTodos(setFocus(todos, todo.id, !todo.focus)))
        if (!todo.focus && focusCount >= FOCUS_MAX) {
          setBusy(`${focusCount + 1} focus todos — more than ${FOCUS_MAX} dilutes the point`)
          setTimeout(() => setBusy(null), 4000)
        }
        setSelectedTodo(0)
      }
      if ((key.name === "space" || key.name === "return") && todo) {
        setTodos(sortTodos(toggleTodo(todos, todo.id)))
        // When completed todos are hidden, a just-completed one leaves the list.
        if (!showCompletedTodos && !todo.done) {
          setSelectedTodo((s) => Math.max(0, Math.min(s, visibleTodos.length - 2)))
        }
      }
      if (key.name === "x" && todo) {
        setModal({
          title: `Delete todo: ${todo.text.slice(0, 40)}`,
          options: [{ label: "Delete", danger: true }, { label: "Cancel" }],
          selected: 1,
          onPick: (i) => {
            setModal(null)
            if (i !== 0) return
            setTodos(sortTodos(removeTodo(todos, todo.id)))
            setSelectedTodo((s) => Math.max(0, Math.min(s, visibleTodos.length - 2)))
          },
        })
      }
      return
    }

    if (view === "cloud") {
      const agent = cloudAgents[selectedCloud]
      if (key.name === "j" || key.name === "down") {
        setSelectedCloud((s) => Math.min(s + 1, Math.max(0, cloudAgents.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedCloud((s) => Math.max(s - 1, 0))
      }
      if (key.name === "n") startCloud()
      if (key.name === "s" && agent) setCloudPrompt({ kind: "followup", agentId: agent.id, name: agent.name })
      if (key.name === "x" && agent) cancelSelectedCloud(agent)
      if ((key.name === "o" || key.name === "return") && agent) run("open", [agent.url])
      return
    }

    if (view === "grok") {
      const item = grokRuns[selectedGrok]
      if (key.name === "j" || key.name === "down") {
        setSelectedGrok((s) => Math.min(s + 1, Math.max(0, grokRuns.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedGrok((s) => Math.max(s - 1, 0))
      }
      if (key.name === "n") startGrok()
      if (key.name === "return" && item) showGrokReport(item)
      if (key.name === "x" && item) closeGrok(item)
      if (key.name === "o") run("open", ["-a", "Grok Bot"])
      return
    }

    if (view === "email") {
      const mail = visibleEmails?.[selectedEmail]
      if (key.name === "j" || key.name === "down") {
        setSelectedEmail((s) => Math.min(s + 1, Math.max(0, (visibleEmails?.length ?? 1) - 1)))
      }
      if (key.name === "h") {
        setShowHiddenEmail((v) => !v)
        setSelectedEmail(0)
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedEmail((s) => Math.max(s - 1, 0))
      }
      if ((key.name === "o" || key.name === "return") && mail?.webLink) run("open", [mail.webLink])
      return
    }

    if (view === "calendar") {
      const event = events?.[selectedEvent]
      if (key.name === "j" || key.name === "down") {
        setSelectedEvent((s) => Math.min(s + 1, Math.max(0, (events?.length ?? 1) - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedEvent((s) => Math.max(s - 1, 0))
      }
      if (key.name === "o" && event?.webLink) run("open", [event.webLink])
      if (key.name === "return" && event) {
        const url = event.joinUrl || event.webLink
        if (url) run("open", [url])
      }
      return
    }

    if (view === "review") {
      const row = reviewRows[selectedReview]
      if (key.name === "j" || key.name === "down") {
        setSelectedReview((s) => Math.min(s + 1, Math.max(0, reviewRows.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedReview((s) => Math.max(s - 1, 0))
      }
      if (key.name === "return" && row) openDetail(row)
      if (key.name === "n") startReview()
      if (key.name === "s" && row) startOrJump(row)
      if (key.name === "a" && row) approveReview(row)
      if (key.name === "c" && row) changeStatus(row.ticketKey, row.ticket?.status)
      // Review cleanup also closes the review tmux window — the review is done with.
      if (key.name === "x" && row) cleanupWorktree(row, true)
      if (key.name === "o") {
        const url = row?.mr?.url
        if (url) run("open", [url])
      }
      if (key.name === "t") {
        const url = row?.ticket?.url
        if (url) run("open", [url])
      }
      return
    }

    if (view === "qa") {
      const row = qaRows[selectedQa]
      if (key.name === "j" || key.name === "down") {
        setSelectedQa((s) => Math.min(s + 1, Math.max(0, qaRows.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedQa((s) => Math.max(s - 1, 0))
      }
      if (key.name === "return" && row) openDetail(row)
      if (key.name === "n") startQa()
      if (key.name === "s" && row) startOrJump(row)
      if (key.name === "c" && row) changeStatus(row.ticketKey, row.ticket?.status)
      // QA cleanup also closes the QA tmux window — the QA session is done with.
      if (key.name === "x" && row) cleanupWorktree(row, true)
      if (key.name === "o") {
        const url = row?.mr?.url
        if (url) run("open", [url])
      }
      if (key.name === "t") {
        const url = row?.ticket?.url
        if (url) run("open", [url])
      }
      return
    }

    if (view === "epics") {
      const epic = epics[selectedEpic]
      if (key.name === "j" || key.name === "down") {
        setSelectedEpic((s) => Math.min(s + 1, Math.max(0, epics.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedEpic((s) => Math.max(s - 1, 0))
      }
      if (key.name === "return" && epic) openEpic(epic)
      if (key.name === "n" && epic) openTicketChat("epics", epic)
      if (key.name === "f" && epic) finalizeEpic(epic)
      if (key.name === "c" && epic) changeStatus(epic.key, epic.status)
      if (key.name === "t" && epic) run("open", [epic.url])
      return
    }

    if (view === "projects" && projectDetail && detailProject) {
      const tasks = projectDetail.tasks ?? []
      const task = tasks[selectedTask]
      if (key.name === "escape") setProjectDetail(null)
      if (key.name === "j" || key.name === "down") {
        setSelectedTask((s) => Math.min(s + 1, Math.max(0, tasks.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedTask((s) => Math.max(s - 1, 0))
      }
      if (key.name === "return" || key.name === "s") {
        if (task) {
          jumpToWindow(task.target).then((ok) =>
            setMessage(ok ? { text: `selected ${task.name} in the ${detailProject.name} session`, ok: true } : { text: `could not select ${task.target}`, ok: false }),
          )
        } else if (projectDetail.tasks === null) {
          openProject(detailProject)
        }
      }
      if (key.name === "e") setEpicPrompt(detailProject)
      if (key.name === "a") approvePlan(detailProject)
      if (key.name === "w") showNeedsQueue()
      if (key.name === "t") {
        const url = projectDetail.epic?.ticket?.url
        if (url) run("open", [url])
        else if (task?.ticket?.url) run("open", [task.ticket.url])
      }
      if (key.name === "m" && task?.mr?.url) run("open", [task.mr.url])
      if (key.name === "b") run("open", [`${detailProject.path}/PROJECT.md`])
      if (key.name === "o") run("open", [detailProject.path])
      return
    }

    if (view === "projects") {
      const project = visibleProjects[selectedProject]
      if (key.name === "j" || key.name === "down") {
        setSelectedProject((s) => Math.min(s + 1, Math.max(0, visibleProjects.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedProject((s) => Math.max(s - 1, 0))
      }
      if (key.name === "v") {
        setShowFinishedProjects((v) => !v)
        setSelectedProject(0)
      }
      if (key.name === "a" && project) approvePlan(project)
      if (key.name === "w") showNeedsQueue()
      if (key.name === "return" && project) openProjectDetail(project)
      if (key.name === "s" && project) openProject(project)
      if (key.name === "e" && project) setEpicPrompt(project)
      if (key.name === "n") setProjectPrompt(true)
      if (key.name === "o" && project) run("open", [project.path])
      if (key.name === "t" && project) run("open", [`${project.path}/PROJECT.md`])
      return
    }

    if (view === "tickets") {
      const ticket = tickets[selectedTicket]
      if (key.name === "j" || key.name === "down") {
        setSelectedTicket((s) => Math.min(s + 1, Math.max(0, tickets.length - 1)))
      }
      if (key.name === "k" || key.name === "up") {
        setSelectedTicket((s) => Math.max(s - 1, 0))
      }
      if (key.name === "n") openTicketChat("tickets")
      if (key.name === "s" && ticket) startAssignedTicket(ticket)
      if (key.name === "c" && ticket) changeStatus(ticket.key, ticket.status)
      if (key.name === "t" && ticket) run("open", [ticket.url])
      return
    }

    if (key.name === "j" || key.name === "down") {
      setSelected((s) => Math.min(s + 1, Math.max(0, workRows.length - 1)))
    }
    if (key.name === "k" || key.name === "up") {
      setSelected((s) => Math.max(s - 1, 0))
    }
    if (key.name === "return" && workRows[selected]) openDetail(workRows[selected])
    if (key.name === "n") setMkpanesPrompt(true)
    if (key.name === "s" && workRows[selected]) startOrJump(workRows[selected])
    if (key.name === "c" && workRows[selected]) changeStatus(workRows[selected].ticketKey, workRows[selected].ticket?.status)
    if (key.name === "x" && key.shift) massCleanup()
    else if (key.name === "x" && workRows[selected]) cleanupWorktree(workRows[selected])
    if (key.name === "w" && workRows[selected]) wrapUp(workRows[selected])
    if (key.name === "o") {
      const url = workRows[selected]?.mr?.url
      if (url) run("open", [url])
    }
    if (key.name === "t") {
      const url = workRows[selected]?.ticket?.url
      if (url) run("open", [url])
    }
  })

  const drawerHeight = Math.max(8, Math.floor((height - 4) * 0.4))
  const contentHeight = drawerVisible ? height - 4 - drawerHeight : height - 4

  /** Busy / unread indicator for a tab's agent. */
  const agentDot = (id: string) =>
    agentBusy(id) || (id === "central" && CENTRAL_TMUX && centralSnap?.status?.state === "working") ? (
      <span fg="#facc15"> ⚙</span>
    ) : getStore(id).unread ? (
      <span fg="#4ade80"> ●</span>
    ) : null

  const loading = (["git", "jira", "gitlab", "tmux"] as const).filter((k) => !load[k])
  const working =
    loading.length > 0 || ticketsLoading || epicsLoading || projectsLoading || cloudLoading || busy !== null
  const spinner = useSpinner(working)
  // Half a 284-column window (dashboard left, central right) is ~140 columns: short tab
  // labels, a short clock, tighter key hints, and nothing in the header/footer wraps.
  const narrow = width < 200
  const statusLine =
    loading.length > 0
      ? narrow
        ? `${spinner} loading…`
        : `${spinner} loading: ${loading.join(", ")}…`
      : ticketsLoading
        ? `${spinner} loading tickets…`
        : lastRefresh
          ? narrow
            ? lastRefresh.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
            : `refreshed ${lastRefresh.toLocaleTimeString()}`
          : ""
  const tabBar: { key: string; view: View; count: number | null; long: string; short: string }[] = [
    { key: "1", view: "central", count: null, long: "central", short: "central" },
    { key: "2", view: "projects", count: visibleProjects.length, long: "projects", short: "proj" },
    { key: "3", view: "review", count: reviewRows.length, long: "review", short: "rev" },
    { key: "4", view: "worktrees", count: workRows.length, long: "worktrees", short: "wt" },
    { key: "5", view: "qa", count: qaRows.length, long: "qa", short: "qa" },
    { key: "6", view: "tickets", count: tickets.length, long: "tickets", short: "tix" },
    { key: "7", view: "epics", count: epics.length, long: "epics", short: "epics" },
    { key: "8", view: "todos", count: todos.filter((t) => !t.done).length, long: "todos", short: "todos" },
    {
      key: "9",
      view: "email",
      count: emails === null ? null : emails.filter((e) => !e.isRead && !e.hiddenBy).length,
      long: "email",
      short: "mail",
    },
    { key: "0", view: "cloud", count: cloudAgents.length, long: "cloud", short: "cloud" },
    {
      key: "-",
      view: "calendar",
      count: events === null ? null : events.filter((e) => !e.isCancelled && new Date(e.end).getTime() > Date.now()).length,
      long: "calendar",
      short: "cal",
    },
    {
      key: "=",
      view: "grok",
      count: grokRuns.filter((g) => g.state === "sent").length || null,
      long: "grok",
      short: "grok",
    },
  ]
  // Key hints: at half width, two-space separators and drop the universal ctrl+c hint.
  const hint = (s: string) => (narrow ? s.replace(/ {3}/g, "  ").replace(/ {2}ctrl\+c quit$/, "") : s)

  return (
    <box flexDirection="column" height={height}>
      <box paddingLeft={1} paddingRight={1} flexDirection="row" justifyContent="space-between">
        <text wrapMode="none">
          <span fg="#93c5fd">{narrow ? "CC" : "COMMAND CENTER"}</span>
          {approvals.length ? <span fg="#f87171">  ! {approvals.length} to approve</span> : null}
          {stuckMail ? <span fg="#f87171">  @ ✉ {stuckMail} stuck</span> : null}
          {tabBar.map((t) => (
            <span key={t.view}>
              <span fg={view === t.view ? "#ffffff" : "#6b7280"}>
                {narrow ? ` [${t.key}]` : `  [${t.key}] `}
                {t.count === null ? "" : `${t.count} `}
                {narrow ? t.short : t.long}
              </span>
              {agentDot(t.view)}
            </span>
          ))}
        </text>
        <text fg="#6b7280" wrapMode="none">
          {statusLine}
        </text>
      </box>
      <box paddingLeft={1} paddingRight={1} flexGrow={1} flexDirection="column">
        <box flexGrow={1} flexDirection="column">
        {mkpanesPrompt ? (
          <MkpanesPrompt onSubmit={submitMkpanes} />
        ) : projectPrompt ? (
          <ProjectInterview onSubmit={submitNewProject} />
        ) : epicPrompt ? (
          <CloudPrompt
            title={`Epic for ${epicPrompt.name}`}
            placeholder={`${epicPrompt.brief?.epic ?? "LW-1234"} (enter to link, empty or "none" to clear, esc to cancel)`}
            hint="writes the **Epic:** line of PROJECT.md; the detail view shows the epic's status and ticket progress"
            onSubmit={submitEpic}
          />
        ) : qaPrompt ? (
          <QaTicketPrompt repo={qaPrompt.repo} onSubmit={submitQaTicket} />
        ) : reviewPrompt ? (
          <QaTicketPrompt repo={reviewPrompt.repo} mode="review" onSubmit={submitReviewTicket} />
        ) : grokPrompt ? (
          <CloudPrompt
            title={`Task for ${grokPrompt.bot}`}
            placeholder="what should the Bot do? (enter to send, esc to cancel)"
            hint="fires the Bot's webhook routine; its report lands on this tab via the GitLab outbox — Bot output is never approval"
            onSubmit={submitGrokPrompt}
          />
        ) : cloudPrompt ? (
          <CloudPrompt
            title={
              cloudPrompt.kind === "start"
                ? `New cloud agent in ${cloudPrompt.repo}`
                : `Follow-up — ${cloudPrompt.name}`
            }
            placeholder={
              cloudPrompt.kind === "start"
                ? "what should the cloud agent do? (enter to start, esc to cancel)"
                : "follow-up prompt (enter to send, esc to cancel)"
            }
            hint={
              cloudPrompt.kind === "start"
                ? `starts a Cursor Cloud VM on the ${cloudPrompt.repo} remote — no PR`
                : `sends a new run to ${cloudPrompt.agentId}`
            }
            onSubmit={submitCloudPrompt}
          />
        ) : modal ? (
          <Modal modal={modal} />
        ) : detailRow ? (
          <DetailPanel row={detailRow} extras={extras} extrasLoading={extrasLoading} />
        ) : view === "epics" && epicDetail ? (
          <EpicDetail
            epic={epicDetail.epic}
            tickets={epicDetail.tickets}
            worktreeKeys={new Set(rows.map((r) => r.ticketKey).filter((k): k is string => k !== null))}
            windowKeys={new Set(
              rows.filter((r) => r.tmuxWindow).map((r) => r.ticketKey).filter((k): k is string => k !== null),
            )}
            selected={selectedEpicTicket}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "todos" ? (
          <Todos
            todos={showCompletedTodos ? todos : todos.filter((t) => !t.done)}
            hiddenDoneCount={showCompletedTodos ? 0 : todos.filter((t) => t.done).length}
            selected={selectedTodo}
            input={todoInput}
            onSubmit={(text) => {
              if (todoInput?.kind === "note") {
                setTodos(sortTodos(addTodoNote(todos, todoInput.todo.id, text, "user", "progress")))
              } else if (todoInput?.kind === "edit") {
                setTodos(sortTodos(editTodo(todos, todoInput.todo.id, text)))
              } else {
                setTodos(sortTodos(addTodo(todos, text)))
                setSelectedTodo(0)
              }
              setTodoInput(null)
            }}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "tickets" ? (
          <Tickets
            tickets={tickets}
            selected={selectedTicket}
            worktreeKeys={new Set(rows.map((r) => r.ticketKey).filter((k): k is string => k !== null))}
            loading={ticketsLoading}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "epics" ? (
          <Epics
            epics={epics}
            selected={selectedEpic}
            loading={epicsLoading}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "projects" && projectDetail && detailProject ? (
          <ProjectDetail
            project={detailProject}
            tasks={projectDetail.tasks}
            epic={projectDetail.epic}
            reports={projectDetail.reports}
            selected={selectedTask}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "projects" ? (
          <Projects
            projects={visibleProjects}
            hiddenCount={hiddenProjectCount}
            selected={selectedProject}
            loading={projectsLoading}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "central" && CENTRAL_TMUX ? (
          <CentralFeed snapshot={centralSnap} scroll={chatScroll} width={width - 2} height={height - 4} />
        ) : view === "central" ? (
          <Chat
            agentId="central"
            title="Central agent"
            emptyHint="central manager agent — it directs the tab specialists and receives their reports. Type a message and press enter."
            focused={chatFocused}
            handle={chatPane}
            width={width - 2}
            height={height - 4}
          />
        ) : view === "email" ? (
          <Email
            emails={visibleEmails}
            hiddenCount={hiddenEmailCount}
            showHidden={showHiddenEmail}
            loading={emailsLoading}
            selected={selectedEmail}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "calendar" ? (
          <Calendar
            events={events}
            loading={eventsLoading}
            selected={selectedEvent}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "grok" ? (
          <Grok
            runs={grokRuns}
            bots={grokBots}
            selected={selectedGrok}
            loading={grokLoading}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "cloud" ? (
          <Cloud
            agents={cloudAgents}
            selected={selectedCloud}
            loading={cloudLoading}
            error={cloudError}
            width={width - 2}
            height={contentHeight}
          />
        ) : view === "review" ? (
          reviewRows.length === 0 ? (
            <text fg="#6b7280">no code reviews — press n to start one (pick repo, enter ticket)</text>
          ) : (
            <Reviews rows={reviewRows} selected={selectedReview} load={load} me={gitlabMe} width={width - 2} height={contentHeight} />
          )
        ) : view === "qa" ? (
          qaRows.length === 0 ? (
            <text fg="#6b7280">no QA worktrees — press n to start one (pick repo, enter ticket)</text>
          ) : (
            <Dashboard rows={qaRows} selected={selectedQa} load={load} width={width - 2} height={contentHeight} />
          )
        ) : (
          <Dashboard rows={workRows} selected={selected} load={load} width={width - 2} height={contentHeight} />
        )}
        </box>
        {drawerVisible && (
          <Chat
            key={view}
            agentId={view}
            title={`${view} agent`}
            emptyHint={`${view} specialist — ask about or act on this tab. Type a message and press enter.`}
            focused={drawerFocused}
            handle={chatPane}
            width={width - 2}
            height={drawerHeight}
          />
        )}
      </box>
      <box paddingLeft={1}>
        <text wrapMode="none">
          {busy ? (
            <span fg="#facc15">{spinner} {busy}</span>
          ) : message ? (
            <span fg={message.ok ? "#4ade80" : "#f87171"}>{message.text}</span>
          ) : (
            <span fg="#6b7280">
              {hint(drawerVisible && drawerFocused
                ? "enter send   ↑/↓ PgUp/PgDn scroll   esc table keys   ; close agent chat"
                : projectPrompt
                ? "enter next step (empty skips optional ones)   esc cancel"
                : mkpanesPrompt || epicPrompt || qaPrompt || reviewPrompt || cloudPrompt
                ? "enter run   esc cancel"
                : modal
                ? "j/k move   enter select   esc cancel"
                : detailRow
                  ? "esc/enter back   o open MR   t open ticket   ctrl+c quit"
                  : view === "epics" && epicDetail
                    ? "tab views   esc back   j/k move   n new ticket   s start/jump   p in-progress+sprint   f finalize   c status   t open ticket   ; agent   r refresh   ctrl+c quit"
                    : view === "todos"
                      ? todoInput
                        ? "enter save   esc cancel"
                        : `tab views   j/k move   a add   e edit   f focus   n add note   N all notes   space/enter toggle   v ${showCompletedTodos ? "hide" : "show"} completed   x delete   ; agent   ctrl+c quit`
                      : view === "central" && CENTRAL_TMUX
                        ? "tab views   enter/i go to the agent's pane   j/k scroll   g latest   r refresh   ctrl+c quit"
                      : view === "central"
                        ? chatFocused
                          ? "enter send   ↑/↓ PgUp/PgDn scroll   esc unfocus input"
                          : "tab views   i focus input   j/k PgUp/PgDn scroll   n new conversation   ctrl+c quit"
                      : view === "email"
                        ? "tab views   j/k move   o/enter open in Outlook   h show/hide filtered   ; agent   r refresh   ctrl+c quit"
                      : view === "calendar"
                        ? "tab views   j/k move   enter join/open   o open in Outlook   ; agent   r refresh   ctrl+c quit"
                      : view === "grok"
                        ? "tab views   j/k move   enter report   n new run   x close run   o open Grok Bot app   ; agent   r pull reports   ctrl+c quit"
                      : view === "cloud"
                        ? "tab views   j/k move   n start   s follow-up   x cancel run   o/enter open   ; agent   r refresh   ctrl+c quit"
                      : view === "tickets"
                        ? "tab views   j/k move   n create ticket   s start ticket   c status   t open ticket   ; agent   r refresh   ctrl+c quit"
                        : view === "epics"
                          ? "tab views   j/k move   enter open epic   n new ticket   f finalize   c status   t open epic   ; agent   r refresh   ctrl+c quit"
                        : view === "projects" && projectDetail
                          ? "esc back   j/k move   enter/s jump to tab   a approve plan   w waiting on me   e epic   t open epic/ticket   m open MR   b PROJECT.md   o folder   ; agent   r refresh   ctrl+c quit"
                        : view === "projects"
                          ? `tab views   j/k move   enter details   s open or resume   a approve plan   w waiting on me   e epic   n new project   v ${showFinishedProjects ? "hide" : "show"} done   o folder   t PROJECT.md   ; agent   r refresh   ctrl+c quit`
                          : view === "review"
                            ? "tab views   j/k move   enter details   n new review   s open/jump   a approve MR   c status   x cleanup   ; agent   r refresh   o/t open   ctrl+c quit"
                          : view === "qa"
                            ? "tab views   j/k move   enter details   n new QA   s open/jump   c status   x cleanup   ; agent   r refresh   o/t open   ctrl+c quit"
                            : "tab views   j/k move   enter details   n new   s start/jump   c status   w wrap-up   x cleanup   X mass cleanup   ; agent   r refresh   o/t open   ctrl+c quit")}
            </span>
          )}
        </text>
      </box>
    </box>
  )
}
