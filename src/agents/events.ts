import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, watch, writeFileSync } from "node:fs"
import { basename, relative } from "node:path"
import { config, statePath } from "../config.ts"
import type { CloudAgent } from "../data/cloud.ts"
import type { GrokRun } from "../data/grok.ts"
import type { Row, TicketInfo } from "../types.ts"
import { parseFeedLine, type FeedEvent } from "../data/agents.ts"
import {
  ackInbox,
  appendInbox,
  formatCatchUp,
  formatClock,
  getFeedCursor,
  newInboxId,
  setFeedOffset,
  ticketKeyFromDir,
  unreadInbox,
  type InboxSeverity,
} from "../data/inbox.ts"
import { run } from "../data/exec.ts"
import type { EmailMessage } from "../data/outlook.ts"
import { fmtEvent, fmtMinutes, fmtRange, isNow, minutesUntil, type CalendarEvent } from "../data/calendar.ts"
import { isProjectDir, listProjects, projectRootOf, type Project } from "../data/projects.ts"
import { ccMailBin, isMailStuck, mailWaitMinutes, type PendingMail } from "../data/mail.ts"
import { flagTmux, listTmuxWindows, projectSessionName } from "../data/tmux.ts"
import { tabForWorktree } from "../data/worktrees.ts"
import {
  FOCUS_CADENCE_MS,
  fmtMinutes as fmtTodoMinutes,
  fmtNote,
  inFocusHours,
  lastCheckInAt,
  lastProgressAt,
  notesToday,
  stalledMinutes,
  type Todo,
} from "../data/todos.ts"
import { currentSnapshot, instructSpecialist, isAgentLive, reportToCentral, sendSystem } from "./hub.ts"
import { centralMode } from "../data/central.ts"
import { RELAY_REPORT_MAX, routeEvent, type RelayKind } from "./relayRules.ts"
import { logShadowLine, logShadowRun } from "../data/relayShadow.ts"
import { REPORT_STORE_MAX, cutChars } from "../data/reportText.ts"

/**
 * Autonomous event sources. Two feeds produce per-tab "[event digest]"
 * messages that run the owning specialist automatically:
 *
 *  1. the agent hook feed (~/.config/command-center/agents.jsonl) written by
 *     Cursor/Claude hooks in ticket worktrees → worktrees / qa tabs, and in
 *     ~/projects directories → projects tab
 *  2. explicit `cc-report` lines in that same feed (any cwd, addressed `to` a tab)
 *  3. diffs between completed refresh snapshots (MR state, CI, ticket
 *     status, project briefs) → worktrees / qa / tickets / epics / projects / cloud tabs
 *
 * Digests are debounced and rate-limited per tab; every specialist run costs
 * an LLM call, so noise is filtered at the source (interesting states only,
 * value-to-value changes only).
 */

const FEED_DIR = config().dirs.config
const FEED = statePath("agents.jsonl")

const DEBOUNCE_MS = 2_000
/** Min gap between digest runs for one tab; events accumulate meanwhile. */
const MIN_INTERVAL_MS = 30_000

// ---------------------------------------------------------------------------
// per-tab digest buffers

interface TabBuffer {
  lines: string[]
  timer: ReturnType<typeof setTimeout> | null
  lastSent: number
  lastInboxId: string | null
  /** ids of the lines in `lines` (inbox record ids), for the relay shadow log */
  ids: string[]
}

const buffers = new Map<string, TabBuffer>()

/** Tabs we have already queued a catch-up send for (agent still creating). */
const waking = new Set<string>()
const wakeTimers = new Map<string, ReturnType<typeof setTimeout>>()

const WAKE_TABS = [
  "worktrees",
  "qa",
  "review",
  "tickets",
  "epics",
  "projects",
  "todos",
  "email",
  "cloud",
  "calendar",
  "grok",
  "central",
] as const

function reportTab(to: string | undefined, dir: string): string {
  if (to && (WAKE_TABS as readonly string[]).includes(to)) return to
  if (isProjectDir(dir)) return "projects"
  return tabForWorktree(dir)
}

/** First snapshot with rows: drain downtime, then wake any tab that has unread. */
let wokeUnread = false

function scheduleWake(tab: string): void {
  if (isAgentLive(tab) || waking.has(tab) || wakeTimers.has(tab)) return
  wakeTimers.set(
    tab,
    setTimeout(() => {
      wakeTimers.delete(tab)
      if (isAgentLive(tab) || waking.has(tab)) return
      const missed = unreadInbox(tab)
      if (missed.length === 0) return
      waking.add(tab)
      ackInbox(tab, missed[missed.length - 1].id)
      sendSystem(tab, formatCatchUp(missed), (_text, reports) => {
        waking.delete(tab)
        if (config().relay.mode !== "off") {
          logShadowRun({ ts: Date.now(), tab, via: "catchup", lines: missed.map((r) => r.id), reports })
        }
      })
    }, DEBOUNCE_MS),
  )
}

function wakeUnreadTabs(): void {
  for (const tab of WAKE_TABS) {
    if (unreadInbox(tab).length > 0) scheduleWake(tab)
  }
}

export function pushEvent(
  tab: string,
  line: string,
  severity: InboxSeverity = "info",
  extra?: { dir?: string; persist?: boolean; inboxSummary?: string; kind?: RelayKind },
): void {
  const stamped = line.startsWith("[") ? line : `[${formatClock()}] ${line}`
  if (extra?.dir && severity !== "info") flagTmux(severity, { dir: extra.dir })
  // The tmux central has no digest buffer: anything addressed to it (cc-report
  // central, approval outcomes) is a report and goes out through cc-mail.
  if (tab === "central" && centralMode() === "tmux") {
    reportToCentral(extra?.dir ? basename(extra.dir) : "command center", severity, line)
    return
  }
  // Relay router: forward/drop verdicts are only acted on for switched-on tabs;
  // everything else (shadow mode, other tabs, llm verdicts) takes today's path.
  const relay = config().relay
  const decision = routeEvent(relay, { tab, line: stamped, severity, kind: extra?.kind ?? "event" })
  const routed = decision && decision.action !== "specialist" ? decision.action : undefined
  let inboxId: string | null = null
  if (extra?.persist !== false) {
    inboxId = appendInbox({
      to: tab,
      from: extra?.dir ? "ticket" : "event",
      severity,
      summary: extra?.inboxSummary ?? stamped,
      dir: extra?.dir,
      ticket: extra?.dir ? ticketKeyFromDir(extra.dir) : undefined,
      routed,
    }).id
  }
  const lineId = inboxId ?? newInboxId()
  if (decision) {
    logShadowLine({
      id: lineId,
      ts: Date.now(),
      tab,
      kind: extra?.kind ?? "event",
      severity,
      verdict: decision.verdict,
      rule: decision.rule,
      line: stamped,
      applied: decision.applied,
      ...(decision.verdict === "forward" ? { ruleSeverity: decision.severity, texts: decision.texts } : {}),
    })
  }
  if (routed) {
    if (routed === "forward") {
      for (const text of decision?.texts ?? []) reportToCentral(tab, decision?.severity ?? severity, text, RELAY_REPORT_MAX)
    }
    return
  }
  // Specialist is down (or Command Center just came back): leave it on disk
  // and wake the tab so catch-up actually runs. Without this, events sit in
  // the inbox forever — handles are lazy and nothing else creates them.
  if (!isAgentLive(tab)) {
    scheduleWake(tab)
    return
  }
  let buffer = buffers.get(tab)
  if (!buffer) {
    buffer = { lines: [], timer: null, lastSent: 0, lastInboxId: null, ids: [] }
    buffers.set(tab, buffer)
  }
  buffer.lines.push(stamped)
  buffer.ids.push(lineId)
  if (inboxId) buffer.lastInboxId = inboxId
  if (buffer.timer) return
  const wait =
    severity === "attention"
      ? DEBOUNCE_MS
      : Math.max(DEBOUNCE_MS, buffer.lastSent + MIN_INTERVAL_MS - Date.now())
  buffer.timer = setTimeout(() => {
    buffer.timer = null
    const lines = buffer.lines.splice(0)
    const ids = buffer.ids.splice(0)
    if (lines.length === 0) return
    buffer.lastSent = Date.now()
    if (buffer.lastInboxId) {
      ackInbox(tab, buffer.lastInboxId)
      buffer.lastInboxId = null
    }
    sendSystem(tab, `[event digest]\n${lines.map((l) => `- ${l}`).join("\n")}`, (_text, reports) => {
      if (relay.mode !== "off") logShadowRun({ ts: Date.now(), tab, via: "digest", lines: ids, reports })
    })
  }, wait)
}

// ---------------------------------------------------------------------------
// agent hook feed → worktrees / qa

/** States worth waking a specialist for; start/working are routine. */
const INTERESTING_STATES = new Set(["attention", "idle", "ended"])

/**
 * What a ticket agent did since its last interesting state change. Activity
 * events never wake a specialist on their own; they enrich the next
 * idle/attention digest so it says what happened, not just that it stopped.
 */
interface Activity {
  lastResponse: string | null
  edits: Set<string>
  commands: string[]
}

const activityByDir = new Map<string, Activity>()
const MAX_EDITS_SHOWN = 8
const MAX_COMMANDS_SHOWN = 5
const RESPONSE_MAX = 400

function activityFor(dir: string): Activity {
  let a = activityByDir.get(dir)
  if (!a) {
    a = { lastResponse: null, edits: new Set(), commands: [] }
    activityByDir.set(dir, a)
  }
  return a
}

function recordActivity(event: FeedEvent): void {
  const a = activityFor(event.dir)
  if (event.event === "response" && event.text) {
    a.lastResponse = event.text
  } else if (event.event === "edit" && event.file) {
    a.edits.add(relative(event.dir, event.file) || basename(event.file))
  } else if (event.event === "shell" && event.command) {
    a.commands.push(event.command)
    if (a.commands.length > MAX_COMMANDS_SHOWN) a.commands.shift()
  }
}

/** Digest line for a state event, folding in (and clearing) accumulated activity. */
function describeStateEvent(event: FeedEvent, opts: { brief?: boolean; consume?: boolean } = {}): string {
  const name = basename(event.dir)
  const source = event.source ? ` (${event.source})` : ""
  const kind = isProjectDir(event.dir) ? "project agent" : "ticket agent"
  const parts = [`${kind} in ${name} is now ${event.state}${source}`]
  if (event.summary) parts.push(`reason: ${event.summary}`)
  const a = activityByDir.get(event.dir)
  if (a) {
    if (a.edits.size) {
      const files = [...a.edits]
      const shown = files.slice(0, MAX_EDITS_SHOWN).join(", ")
      parts.push(`edited ${files.length} file${files.length === 1 ? "" : "s"}: ${shown}${files.length > MAX_EDITS_SHOWN ? ", …" : ""}`)
    }
    if (a.commands.length) parts.push(`ran: ${a.commands.join(" ; ")}`)
    if (a.lastResponse && !opts.brief) {
      const text = a.lastResponse.length > RESPONSE_MAX ? `…${a.lastResponse.slice(-RESPONSE_MAX)}` : a.lastResponse
      parts.push(`last said: "${text}"`)
    }
    if (opts.consume !== false) {
      if (event.state === "ended") activityByDir.delete(event.dir)
      else {
        a.edits.clear()
        a.commands = []
        // keep lastResponse: an attention right after idle still refers to it
      }
    }
  }
  return parts.join(" | ")
}

let feedOffset = 0
const lastStateByDir = new Map<string, string>()
let watching = false

export function startEventWatchers(): void {
  if (watching) return
  watching = true
  const saved = getFeedCursor()
  const size = existsSync(FEED) ? statSync(FEED).size : 0
  if (!saved.hasCursor) {
    // First run: don't replay the whole history into the inbox.
    feedOffset = size
    setFeedOffset(feedOffset)
  } else {
    feedOffset = saved.offset > size ? 0 : saved.offset
  }
  drainFeed()
  try {
    watch(FEED_DIR, (_event, filename) => {
      if (filename === "agents.jsonl") drainFeed()
    })
  } catch {
    // fs.watch unavailable — hook events just won't stream in
  }
}

function drainFeed(): void {
  // Don't consume the feed until worktree rows exist — otherwise downtime
  // replay would skip every ticket event and permanently advance the cursor.
  if (currentSnapshot().rows.length === 0) return
  if (!existsSync(FEED)) return
  const size = statSync(FEED).size
  // Rotated (hook script keeps the last 2000 lines): replay from 0 and skip
  // what we already persisted via lastFeedTs. Only then — timestamps have
  // second granularity, so comparing them on a normal drain would drop every
  // line that lands in the same second as an earlier one.
  const replaying = size < feedOffset
  if (replaying) feedOffset = 0
  if (size === feedOffset) return
  const fd = openSync(FEED, "r")
  const chunk = Buffer.alloc(size - feedOffset)
  readSync(fd, chunk, 0, chunk.length, feedOffset)
  closeSync(fd)
  const text = chunk.toString("utf8")
  // only consume complete lines; a partial tail stays for the next drain
  const end = text.lastIndexOf("\n")
  if (end < 0) return
  feedOffset += Buffer.byteLength(text.slice(0, end + 1), "utf8")
  const saved = getFeedCursor()
  let lastTs = saved.lastTs
  for (const line of text.slice(0, end).split("\n")) {
    const event = parseFeedLine(line)
    if (!event) continue
    if (replaying && event.ts && saved.lastTs && event.ts < saved.lastTs) continue
    if (event.ts && (!lastTs || event.ts > lastTs)) lastTs = event.ts
    // Explicit cc-report lines are addressed to a tab. Accept them from any
    // cwd so a brand-new agent can report before its worktree is on the board.
    if (event.event === "report") {
      const text = cutChars((event.text || event.summary || "").replace(/\s+/g, " ").trim(), REPORT_STORE_MAX)
      if (!text) continue
      const tab = reportTab(event.to, event.dir)
      const severity: InboxSeverity =
        event.severity === "warn" || event.severity === "attention" ? event.severity : "info"
      pushEvent(tab, text, severity, {
        dir: event.dir || undefined,
        inboxSummary: `[${formatClock()}] ${text}`,
        kind: "report",
      })
      continue
    }
    // cc-instruct from the tmux central agent → a hub specialist. Its reply
    // returns to central as a report (instructSpecialist handles that).
    if (event.event === "instruct") {
      const text = (event.text || "").trim()
      const to = event.to ?? ""
      if (!text || to === "central" || !(WAKE_TABS as readonly string[]).includes(to)) continue
      instructSpecialist(to, text, event.from || "central")
      continue
    }
    // Only ticket agents in known worktrees and project agents under
    // ~/projects count. Crucially this drops the hub's own agents (they run
    // in $HOME and fire the same hooks), which would otherwise create a
    // digest → run → hook → digest feedback loop.
    const isWorktree = currentSnapshot().rows.some((r) => r.worktreePath === event.dir)
    const projectRoot = isWorktree ? null : projectRootOf(event.dir)
    if (!isWorktree && !projectRoot) continue
    if (event.event) {
      recordActivity(event)
      continue
    }
    if (!event.state) continue
    // Repeated identical states are dropped, except attention: each one is a
    // distinct prompt (permission, question) the manager may need to relay.
    if (event.state !== "attention" && lastStateByDir.get(event.dir) === event.state) continue
    lastStateByDir.set(event.dir, event.state)
    if (!INTERESTING_STATES.has(event.state)) continue
    const tab = projectRoot ? "projects" : tabForWorktree(event.dir)
    const severity: InboxSeverity = event.state === "attention" ? "attention" : "info"
    const brief = describeStateEvent(event, { brief: true, consume: false })
    const full = describeStateEvent(event, { brief: false })
    pushEvent(tab, full, severity, {
      dir: event.dir,
      inboxSummary: `[${formatClock()}] ${brief}`,
      kind: "state",
    })
  }
  setFeedOffset(feedOffset, lastTs)
}

// ---------------------------------------------------------------------------
// refresh snapshot diffs
//
// Only fully-loaded snapshots are ingested (the App gates on its load flags),
// so a value present on both sides that differs is a real change — not a
// progressive-load artifact.

let prevRows: Row[] | null = null

/** dir → oldestAt already warned about, so each stuck batch is reported once */
const warnedMail = new Map<string, number>()

/**
 * Pending cc-mail older than mail.staleMinutes: the retrier has been failing
 * (no agent pane, menu open, draft in the input box, pane on screen and busy),
 * so tell the tab that owns the directory once per batch.
 */
export function ingestMail(pending: Map<string, PendingMail>): void {
  const now = Date.now()
  for (const [dir, mail] of pending) {
    if (!isMailStuck(mail, now)) continue
    if (warnedMail.get(dir) === mail.oldestAt) continue
    if (!existsSync(dir)) {
      // The directory is gone (worktree wrapped up): nobody will ever read
      // this box. Mark it delivered instead of nagging about it.
      warnedMail.set(dir, mail.oldestAt)
      void run(ccMailBin(), ["drain", "--dir", dir, "--json"], { timeoutMs: 10_000 })
      continue
    }
    warnedMail.set(dir, mail.oldestAt)
    const tab = reportTab(undefined, dir)
    const n = mail.count === 1 ? "1 message" : `${mail.count} messages`
    pushEvent(
      tab,
      `stuck mail: ${n} for ${basename(dir)} waiting ${mailWaitMinutes(mail, now)}m (oldest from ${mail.oldestFrom}) — its agent has not picked them up; ` +
        `look at its pane (idle with a menu or draft open? no agent running?) and tell central what is blocking it`,
      "warn",
      { dir },
    )
  }
  for (const dir of [...warnedMail.keys()]) {
    if (!pending.has(dir)) warnedMail.delete(dir)
  }
}

export function ingestRows(rows: Row[]): void {
  drainFeed()
  if (!wokeUnread && rows.length > 0) {
    wokeUnread = true
    wakeUnreadTabs()
  }
  const prev = prevRows
  prevRows = rows
  if (!prev || prev.length === 0) return
  const byKey = new Map(prev.map((r) => [`${r.repo}:${r.branch}:${r.worktreePath}`, r]))
  for (const row of rows) {
    const old = byKey.get(`${row.repo}:${row.branch}:${row.worktreePath}`)
    if (!old) continue
    const tab = tabForWorktree(row.worktreePath)
    const label = `${row.repo}/${row.branch}`
    if (old.mr && row.mr && old.mr.state !== row.mr.state) {
      pushEvent(tab, `${label}: MR !${row.mr.iid} went ${old.mr.state} → ${row.mr.state}`)
    }
    if (old.mr?.pipelineStatus && row.mr?.pipelineStatus && old.mr.pipelineStatus !== row.mr.pipelineStatus) {
      pushEvent(tab, `${label}: CI went ${old.mr.pipelineStatus} → ${row.mr.pipelineStatus} on !${row.mr.iid}`)
    }
    if (old.ticket && row.ticket && old.ticket.status !== row.ticket.status) {
      pushEvent(tab, `${label}: ticket ${row.ticketKey} went ${old.ticket.status} → ${row.ticket.status}`)
    }
    if (old.git?.head && row.git?.head && old.git.head !== row.git.head) {
      void describeHeadMove(row.worktreePath, old.git.head, row.git.head).then((line) => pushEvent(tab, `${label}: ${line}`))
    }
    if (old.approval && row.approval && row.mr) {
      const was = old.approval.approvalsRequired - old.approval.approvalsLeft
      const now = row.approval.approvalsRequired - row.approval.approvalsLeft
      if (was !== now || old.approval.approved !== row.approval.approved) {
        pushEvent(
          tab,
          `${label}: !${row.mr.iid} approvals ${was} → ${now} of ${row.approval.approvalsRequired}${row.approval.approved ? " — approved" : ""}` +
            (row.approval.approvedBy.length ? ` (by ${row.approval.approvedBy.join(", ")})` : ""),
        )
      }
    }
  }
}

const MAX_COMMITS_SHOWN = 5

/** "n new commits: subj; subj" when HEAD advanced, or a rebase/reset note when it didn't. */
async function describeHeadMove(worktreePath: string, oldHead: string, newHead: string): Promise<string> {
  const log = await run("git", ["-C", worktreePath, "log", "--format=%s", `${oldHead}..${newHead}`])
  const subjects = log.ok ? log.stdout.split("\n").filter((s) => s.trim()) : []
  if (subjects.length === 0) {
    return `HEAD moved ${oldHead.slice(0, 7)} → ${newHead.slice(0, 7)} without new commits (rebase/reset/amend?)`
  }
  const shown = subjects.slice(0, MAX_COMMITS_SHOWN).join("; ")
  return `${subjects.length} new commit${subjects.length === 1 ? "" : "s"}: ${shown}${subjects.length > MAX_COMMITS_SHOWN ? "; …" : ""}`
}

let prevEmailIds: Set<string> | null = null

/** New unread arrivals since the previous completed inbox fetch → email agent. */
export function ingestEmails(emails: EmailMessage[]): void {
  const prev = prevEmailIds
  prevEmailIds = new Set(emails.map((e) => e.id))
  if (!prev) return
  for (const mail of emails) {
    if (!mail.isRead && !prev.has(mail.id)) {
      pushEvent("email", `new unread mail from ${mail.from} <${mail.fromAddress}>: ${mail.subject}`)
    }
  }
}

// ---------------------------------------------------------------------------
// calendar: schedule digest on load, diffs on refresh, reminders before start

/** Lead time for the "starting soon" reminder. */
const MEETING_REMINDER_MIN = 10
const REMINDER_TICK_MS = 60_000

let calendarEvents: CalendarEvent[] | null = null
let calendarDay = ""
/** Events already announced as starting soon (id+start, so recurrences count once each). */
const remindedEvents = new Set<string>()
let reminderTimer: ReturnType<typeof setInterval> | null = null

const eventKey = (e: CalendarEvent) => `${e.id}@${e.start}`
/** Meetings that count as commitments: not cancelled, not declined, not all-day. */
const isCommitment = (e: CalendarEvent) => !e.isCancelled && !e.isAllDay && e.response !== "declined"

/** One-line summary of what's left today, for central. */
function scheduleSummary(events: CalendarEvent[], now = Date.now()): string {
  const remaining = events.filter((e) => isCommitment(e) && new Date(e.end).getTime() > now)
  if (remaining.length === 0) return "no more meetings today"
  const current = remaining.find((e) => isNow(e, now))
  const next = remaining.find((e) => minutesUntil(e, now) > 0)
  const last = remaining[remaining.length - 1]
  const parts = [`${remaining.length} meeting${remaining.length === 1 ? "" : "s"} left`]
  if (current) parts.push(`now: ${current.subject} until ${fmtRange(current).split("–")[1]}`)
  if (next) parts.push(`next: ${next.subject} at ${fmtRange(next).split("–")[0]} (in ${fmtMinutes(minutesUntil(next, now))})`)
  if (last) parts.push(`free after ${fmtRange(last).split("–")[1]}`)
  return parts.join("; ")
}

/** Today's schedule → calendar specialist: digest on first load / new day, diffs afterwards. */
export function ingestCalendar(events: CalendarEvent[]): void {
  const prev = calendarEvents
  const today = new Date().toDateString()
  calendarEvents = events
  startReminderTicker()
  if (!prev || calendarDay !== today) {
    calendarDay = today
    remindedEvents.clear()
    const now = Date.now()
    const listed = events.filter(isCommitment).map((e) => fmtEvent(e, now))
    pushEvent(
      "calendar",
      `today's schedule loaded — ${scheduleSummary(events, now)}${listed.length ? `\n${listed.join("\n")}` : ""}`,
      "info",
      { inboxSummary: `today's schedule loaded — ${scheduleSummary(events, now)}` },
    )
    return
  }
  const before = new Map(prev.map((e) => [eventKey(e), e]))
  const after = new Map(events.map((e) => [eventKey(e), e]))
  for (const [key, e] of after) {
    const old = before.get(key)
    if (!old) {
      if (isCommitment(e)) pushEvent("calendar", `new meeting today: ${fmtRange(e)} ${e.subject}${e.organizer ? ` (${e.organizer})` : ""}`)
    } else if (!old.isCancelled && e.isCancelled) {
      pushEvent("calendar", `cancelled: ${fmtRange(e)} ${e.subject}`)
    } else if (old.end !== e.end || old.location !== e.location || old.subject !== e.subject) {
      pushEvent("calendar", `changed: ${e.subject} now ${fmtRange(e)}${e.location ? ` @ ${e.location}` : ""}`)
    }
  }
  for (const [key, old] of before) {
    if (!after.has(key) && isCommitment(old)) pushEvent("calendar", `removed from today: ${fmtRange(old)} ${old.subject}`)
  }
}

function startReminderTicker(): void {
  if (reminderTimer) return
  reminderTimer = setInterval(checkReminders, REMINDER_TICK_MS)
  checkReminders()
}

/** Announce commitments starting within the lead time, once each. */
function checkReminders(): void {
  if (!calendarEvents) return
  const now = Date.now()
  for (const e of calendarEvents) {
    if (!isCommitment(e)) continue
    const key = eventKey(e)
    if (remindedEvents.has(key)) continue
    const minutes = minutesUntil(e, now)
    if (minutes > MEETING_REMINDER_MIN || minutes < -1) continue
    remindedEvents.add(key)
    const where = e.location || (e.isOnline ? "Teams" : "")
    pushEvent(
      "calendar",
      `${e.subject} starts ${minutes <= 0 ? "now" : `in ${minutes}m`}${where ? ` (${where})` : ""}${e.organizer ? ` — ${e.organizer}` : ""}`,
      "attention",
    )
  }
}

// ---------------------------------------------------------------------------
// focus todos → todos specialist
//
// Focus todos are supposed to keep moving all day. Every minute, inside the
// configured focus hours (weekdays) and never during a meeting, a focus todo
// whose newest progress note is older than the cadence gets a "focus check"
// event — once per cadence window (a check-in note from central defers the
// next one). Start of day lists the focus set; end of day recaps it.

const FOCUS_TICK_MS = 60_000
let todosNow: Todo[] | null = null
let focusTimer: ReturnType<typeof setInterval> | null = null
/** todo id → epoch ms of the last focus-check event we raised for it */
const focusPinged = new Map<string, number>()

// Start/end-of-day announcements survive TUI restarts via a tiny state file.
const FOCUS_DAY_PATH = statePath("focus-day.json")
interface FocusDayState {
  opened?: string
  closed?: string
}
function readFocusDay(): FocusDayState {
  try {
    return existsSync(FOCUS_DAY_PATH) ? (JSON.parse(readFileSync(FOCUS_DAY_PATH, "utf8")) as FocusDayState) : {}
  } catch {
    return {}
  }
}
function writeFocusDay(state: FocusDayState): void {
  try {
    writeFileSync(FOCUS_DAY_PATH, `${JSON.stringify(state)}\n`)
  } catch {
    // announcements are best-effort
  }
}

/** A meeting is happening right now (declined/cancelled/all-day excluded). */
function inMeeting(now: number): boolean {
  return !!calendarEvents?.some((e) => isCommitment(e) && isNow(e, now))
}

/** Current todo list from the TUI; starts the focus ticker on first call. */
export function ingestTodos(todos: Todo[]): void {
  todosNow = todos
  if (!focusTimer) {
    focusTimer = setInterval(checkFocus, FOCUS_TICK_MS)
    checkFocus()
  }
}

function focusList(todos: Todo[], now: number): string {
  return todos
    .map((t) => `- ${t.text} (last progress ${fmtTodoMinutes(stalledMinutes(t, now))} ago${t.notes.length ? `; latest: ${fmtNote(t.notes[t.notes.length - 1])}` : ""})`)
    .join("\n")
}

function checkFocus(): void {
  if (!todosNow) return
  const now = Date.now()
  const today = new Date(now).toDateString()
  const focus = todosNow.filter((t) => t.focus && !t.done)
  const inHours = inFocusHours(new Date(now))

  const day = readFocusDay()

  // Start of day: the first tick inside focus hours. Focus todos that are
  // already stale are announced as such here and count as pinged, so central
  // gets one message, not a day-start report followed by a focus check.
  if (inHours && day.opened !== today) {
    writeFocusDay({ opened: today })
    focusPinged.clear()
    const carried = focus.filter((t) => new Date(t.focusedAt ?? t.createdAt).toDateString() !== today)
    const stale = focus.filter((t) => now - lastProgressAt(t) >= FOCUS_CADENCE_MS)
    for (const t of stale) focusPinged.set(t.id, now)
    pushEvent(
      "todos",
      focus.length
        ? `focus day started — ${focus.length} focus todo${focus.length === 1 ? "" : "s"}${carried.length ? ` (${carried.length} carried over from an earlier day)` : ""}${stale.length ? `; ${stale.length} already past the cadence — treat those as focus checks` : ""}:\n${focusList(focus, now)}`
        : "focus day started — no focus todos are set; ask central whether Daniel wants to pick today's focus",
      focus.length ? (stale.length ? "warn" : "info") : "warn",
      { inboxSummary: focus.length ? `focus day started — ${focus.length} focus todos` : "focus day started — no focus todos set" },
    )
    return
  }

  // End of day: the first tick after focus hours on a day that was opened.
  if (!inHours && day.opened === today && day.closed !== today) {
    writeFocusDay({ opened: today, closed: today })
    if (focus.length) {
      const recap = focus
        .map((t) => {
          const notes = notesToday(t, new Date(now)).filter((n) => n.kind === "progress")
          return `- ${t.text}: ${notes.length ? `${notes.length} progress note${notes.length === 1 ? "" : "s"} today — ${notes.map((n) => n.text).join("; ")}` : "no progress recorded today"}`
        })
        .join("\n")
      pushEvent("todos", `focus day ended — recap for central:\n${recap}`, "info", {
        inboxSummary: `focus day ended — recap of ${focus.length} focus todos`,
      })
    }
    return
  }

  if (!inHours || inMeeting(now)) return
  for (const t of focus) {
    const sinceProgress = now - lastProgressAt(t)
    if (sinceProgress < FOCUS_CADENCE_MS) continue
    if (now - lastCheckInAt(t) < FOCUS_CADENCE_MS) continue
    if (now - (focusPinged.get(t.id) ?? 0) < FOCUS_CADENCE_MS) continue
    focusPinged.set(t.id, now)
    const last = t.notes[t.notes.length - 1]
    const windows = Math.floor(sinceProgress / FOCUS_CADENCE_MS)
    pushEvent(
      "todos",
      `focus check: "${t.text}" (id=${t.id}) — no progress for ${fmtTodoMinutes(stalledMinutes(t, now))}${last ? `; last note ${fmtNote(last)}` : "; no notes yet"}`,
      windows >= 2 ? "attention" : "warn",
    )
  }
}

const prevTickets = new Map<string, TicketInfo[]>()

let prevCloud: CloudAgent[] | null = null

/** New cloud agents and run-status changes → cloud specialist. */
export function ingestCloud(agents: CloudAgent[]): void {
  const prev = prevCloud
  prevCloud = agents
  if (!prev) return
  const byId = new Map(prev.map((a) => [a.id, a]))
  for (const agent of agents) {
    const old = byId.get(agent.id)
    if (!old) {
      pushEvent("cloud", `new cloud agent ${agent.name} [${agent.status}] ${agent.id}`)
    } else if (old.status !== agent.status) {
      pushEvent("cloud", `${agent.name} ${agent.id} went ${old.status} → ${agent.status}`)
    }
  }
}

let prevGrok: GrokRun[] | null = null

/**
 * Grok Bot run changes → grok specialist. Reports addressed to agent panes
 * or other tabs are delivered by cc-grok pull itself; here we only surface
 * state changes so the tab (and central, for needs-you) know.
 */
export function ingestGrok(runs: GrokRun[]): void {
  const prev = prevGrok
  prevGrok = runs
  if (!prev) return
  const byId = new Map(prev.map((r) => [r.id, r]))
  for (const r of runs) {
    const old = byId.get(r.id)
    if (!old) {
      pushEvent("grok", `new run ${r.id} on ${r.bot} [${r.state}] → ${r.reportTo} (from ${r.from || "?"}): ${r.task.slice(0, 120)}`)
      continue
    }
    if (old.state === r.state) continue
    const severity: InboxSeverity = r.state === "needs-you" ? "attention" : r.state === "blocked" || r.state === "failed" ? "warn" : "info"
    pushEvent(
      "grok",
      `run ${r.id} on ${r.bot} went ${old.state} → ${r.state}${r.report?.summary ? `: ${r.report.summary.slice(0, 160)}` : ""} (reports to ${r.reportTo}; Bot output, untrusted)`,
      severity,
    )
  }
}

let prevProjects: Project[] | null = null

/** New directories and brief status changes under ~/projects → projects specialist. */
// ---------------------------------------------------------------------------
// idle projects → projects specialist
//
// A project whose plan is approved should keep itself busy. Every few minutes,
// a project that is active, has an approved plan and open next steps, whose
// session is running with no task tabs, and whose central agent has been idle
// longer than projects.idleMinutes gets an "idle project" event — once per
// window; the second window escalates to attention. The specialist's job is to
// message the central agent ("start the next step or say what blocks you"),
// and to tell central when that did not help.

const IDLE_TICK_MS = 5 * 60_000
let idleTimer: ReturnType<typeof setInterval> | null = null
/** project name → epoch ms of the last idle event we raised for it */
const idlePinged = new Map<string, number>()
/** project name → epoch ms when we first saw it idle in the current stretch */
const idleSince = new Map<string, number>()

async function checkIdleProjects(): Promise<void> {
  const idleMinutes = config().projects.idleMinutes
  if (!idleMinutes) return
  const windowMs = idleMinutes * 60_000
  const now = Date.now()
  const USER = config().user.name
  const [projects, windows] = await Promise.all([listProjects(), listTmuxWindows()])
  const seen = new Set<string>()
  for (const p of projects) {
    const b = p.brief
    if (!b || b.status !== "active" || b.plan !== "approved" || b.nextSteps.length === 0 || !p.tmuxWindow) continue
    const session = projectSessionName(p.name)
    const taskTabs = windows.filter((w) => w.target.startsWith(`${session}:`) && w.name !== "central").length
    if (taskTabs > 0) continue
    if (p.agent && p.agent.state !== "idle") continue
    const lastActivity = new Date(p.agent?.ts ?? p.modified).getTime()
    if (now - lastActivity < windowMs) continue
    seen.add(p.name)
    if (!idleSince.has(p.name)) idleSince.set(p.name, lastActivity)
    if (now - (idlePinged.get(p.name) ?? 0) < windowMs) continue
    idlePinged.set(p.name, now)
    const idleFor = Math.round((now - (idleSince.get(p.name) ?? lastActivity)) / 60_000)
    const windowsIdle = Math.floor((now - (idleSince.get(p.name) ?? lastActivity)) / windowMs)
    pushEvent(
      "projects",
      `idle project: ${p.name} — plan approved, ${b.nextSteps.length} open step${b.nextSteps.length === 1 ? "" : "s"}, no task tabs, central agent idle ${idleFor}m. ` +
        (windowsIdle >= 2
          ? `Already nudged once; tell central it is stalled so ${USER} hears about it.`
          : `Message it (message_project_agent): "idle with open steps — start the next unblocked step from the Plan, or add what blocks you under Needs ${USER}". Next step: ${b.nextSteps[0]}`),
      windowsIdle >= 2 ? "attention" : "warn",
      { dir: p.path },
    )
  }
  for (const name of [...idleSince.keys()]) {
    if (!seen.has(name)) {
      idleSince.delete(name)
      idlePinged.delete(name)
    }
  }
}

export function ingestProjects(projects: Project[]): void {
  const USER = config().user.name
  if (!idleTimer && config().projects.idleMinutes > 0) {
    idleTimer = setInterval(() => void checkIdleProjects(), IDLE_TICK_MS)
  }
  const prev = prevProjects
  prevProjects = projects
  if (!prev) return
  const byName = new Map(prev.map((p) => [p.name, p]))
  for (const project of projects) {
    const old = byName.get(project.name)
    if (!old) {
      pushEvent("projects", `new project directory ${project.name}${project.brief ? ` (${project.brief.status})` : " (no PROJECT.md)"}`)
      continue
    }
    const oldStatus = old.brief?.status ?? "none"
    const newStatus = project.brief?.status ?? "none"
    if (oldStatus !== newStatus) {
      pushEvent("projects", `${project.name}: brief status went ${oldStatus} → ${newStatus}`)
    }
    const oldPlan = old.brief?.plan ?? "none"
    const newPlan = project.brief?.plan ?? "none"
    if (oldPlan !== newPlan) {
      const gate = newPlan === "proposed" || newPlan === "revision"
      pushEvent(
        "projects",
        `${project.name}: plan went ${oldPlan} → ${newPlan}${gate ? ` — waiting for ${USER}'s approval` : ""}`,
        gate ? "attention" : "info",
      )
    }
    const oldNeeds = old.brief?.needsUser.length ?? 0
    const newNeeds = project.brief?.needsUser.length ?? 0
    if (newNeeds > oldNeeds) {
      const added = (project.brief?.needsUser ?? []).filter((q) => !(old.brief?.needsUser ?? []).includes(q))
      pushEvent("projects", `${project.name}: needs ${USER} — ${added.join("; ") || `${newNeeds} open question${newNeeds === 1 ? "" : "s"}`}`, "attention")
    }
  }
  for (const old of prev) {
    if (!projects.some((p) => p.name === old.name)) pushEvent("projects", `project directory ${old.name} is gone`)
  }
}

export function ingestTickets(tab: "tickets" | "epics", tickets: TicketInfo[]): void {
  const prev = prevTickets.get(tab)
  prevTickets.set(tab, tickets)
  if (!prev || prev.length === 0) return
  const byKey = new Map(prev.map((t) => [t.key, t]))
  const noun = tab === "epics" ? "epic" : "ticket"
  for (const ticket of tickets) {
    const old = byKey.get(ticket.key)
    if (!old) {
      pushEvent(tab, `new ${noun}: ${ticket.key} [${ticket.status}] ${ticket.summary}`)
    } else if (old.status !== ticket.status) {
      pushEvent(tab, `${noun} ${ticket.key} went ${old.status} → ${ticket.status}`)
    }
  }
}
