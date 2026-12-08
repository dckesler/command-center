/**
 * Everything `project-task --peek` shows about one task tab, gathered from the
 * hook feed, the project's report inbox, cc-mail and the agent's pane.
 * Read-only: the one command that touches a pane is `tmux capture-pane`.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { statePath } from "../config.ts"
import { parseFeedLine, type AgentState } from "./agents.ts"
import { readPendingMail, pendingMailFor, type PendingMail } from "./mail.ts"
import { TICKET_KEY, listProjectTasks, type Project, type ProjectTask } from "./projects.ts"
import { run } from "./exec.ts"
import { projectSessionName } from "./tmux.ts"

/** Hook state of one agent and how long it has been in it. */
export interface TabAgentState {
  state: AgentState
  /** ISO of the first event of the current run of this state */
  since: string
  /** ISO of the newest event */
  ts: string
  source: string
  /** "pane" = matched on the agent's tmux pane id, "dir" = matched on its directory (older events) */
  by: "pane" | "dir"
}

interface Run {
  state: AgentState
  since: string
  ts: string
  source: string
}

const FEED = statePath("agents.jsonl")

/**
 * Latest hook state per tmux pane (and per directory), with the start of the
 * current run. Unlike readAgentStatuses() it keeps "ended" and old events, and
 * it tells apart agents that share a directory (plain task tabs and the central
 * agent all run in the project directory). The cursor and claude hooks both
 * fire for the same event, and `start` lands in the same second as the first
 * `working`; neither moves the state.
 */
export function readStateRuns(): { byPane: Map<string, TabAgentState>; byDir: Map<string, TabAgentState> } {
  const byPane = new Map<string, Run>()
  const byDir = new Map<string, Run>()
  if (!existsSync(FEED)) return { byPane: new Map(), byDir: new Map() }
  const apply = (map: Map<string, Run>, key: string, e: { state: AgentState; ts: string; source: string }) => {
    const cur = map.get(key)
    if (cur && e.state === "start" && cur.ts === e.ts) return
    if (cur && cur.state === e.state) {
      cur.ts = e.ts
      cur.source = e.source
      return
    }
    map.set(key, { state: e.state, since: e.ts, ts: e.ts, source: e.source })
  }
  for (const line of readFileSync(FEED, "utf8").split("\n")) {
    const e = parseFeedLine(line)
    if (!e?.state) continue
    const ev = { state: e.state, ts: e.ts, source: e.source }
    if (e.pane) apply(byPane, e.pane, ev)
    apply(byDir, e.dir, ev)
  }
  const wrap = (m: Map<string, Run>, by: "pane" | "dir") => new Map([...m].map(([k, r]) => [k, { ...r, by } as TabAgentState]))
  return { byPane: wrap(byPane, "pane"), byDir: wrap(byDir, "dir") }
}

export interface PeekTab {
  task: ProjectTask
  /** tmux pane id of the tab's agent (window option @agent_pane), null when unknown */
  agentPane: string | null
  /** working directory of the agent pane */
  agentDir: string
  branch: string | null
  /** Jira key from the tab title, else the worktree's branch or directory name */
  ticketKey: string | null
  state: TabAgentState | null
  mail: PendingMail | null
  /** the mailbox is the project directory's, shared with the central agent and other plain tabs */
  mailShared: boolean
}

function canon(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

/** Branch of a linked worktree, read from its .git file and HEAD (no git process). */
export function worktreeBranch(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git")
    if (!statSync(dotGit).isFile()) return null
    const gitdir = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    if (!gitdir) return null
    const head = readFileSync(join(gitdir, "HEAD"), "utf8").trim()
    return head.match(/^ref: refs\/heads\/(.+)$/)?.[1] ?? null
  } catch {
    return null
  }
}

export type PeekTabs = { ok: true; tabs: PeekTab[] } | { ok: false; reason: "no-session" }

/** Task tabs (not the central window) of a project's session, with state, mail and agent pane. null session → ok:false. */
export async function listPeekTabs(project: { name: string; path: string }): Promise<PeekTabs> {
  const asProject: Project = { name: project.name, path: project.path, brief: null, modified: "", tmuxWindow: null, agent: null, mail: null }
  const tasks = await listProjectTasks(asProject)
  if (!tasks) return { ok: false, reason: "no-session" }
  const session = projectSessionName(project.name)
  // One read-only listing: which pane is each window's agent, and where is it.
  const panes = await run("tmux", ["list-panes", "-s", "-t", `=${session}`, "-F", "#{window_index}\t#{@agent_pane}\t#{pane_id}\t#{pane_current_path}\t#{pane_active}"])
  const byWindow = new Map<string, { agentPane: string; panes: Map<string, string>; active: string }>()
  if (panes.ok) {
    for (const line of panes.stdout.split("\n")) {
      const [idx, agent, id, path, active] = line.split("\t")
      if (!id) continue
      const w = byWindow.get(idx) ?? { agentPane: "", panes: new Map(), active: "" }
      w.panes.set(id, path)
      if (agent) w.agentPane = agent
      if (active === "1") w.active = id
      byWindow.set(idx, w)
    }
  }
  const { byPane, byDir } = readStateRuns()
  const mail = readPendingMail()
  const tabs: PeekTab[] = []
  for (const task of tasks) {
    if (task.role === "central") continue
    const idx = task.target.split(":")[1]
    const w = byWindow.get(idx)
    const agentPane = w ? w.agentPane || w.active || null : null
    const agentDir = (agentPane && w?.panes.get(agentPane)) || task.path
    const state = (agentPane && byPane.get(agentPane)) || (task.worktree ? byDir.get(agentDir) ?? byDir.get(task.path) : undefined) || null
    const branch = task.worktree ? worktreeBranch(task.path) : null
    tabs.push({
      task,
      agentPane,
      agentDir,
      branch,
      ticketKey: task.ticketKey ?? (task.worktree ? (branch?.match(TICKET_KEY)?.[0] ?? basename(task.path).match(TICKET_KEY)?.[0] ?? null) : null),
      state,
      mail: pendingMailFor(mail, agentDir),
      mailShared: canon(agentDir) === canon(project.path),
    })
  }
  return { ok: true, tabs }
}

/** Visible text of a pane plus a little scrollback (`tmux capture-pane -p -J`). The only command --peek runs against a pane. */
export async function capturePaneText(pane: string, scrollback = 60): Promise<string | null> {
  const res = await run("tmux", ["capture-pane", "-p", "-J", "-S", `-${scrollback}`, "-t", pane], { timeoutMs: 10_000 })
  return res.ok ? res.stdout : null
}
