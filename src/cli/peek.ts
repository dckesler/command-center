/**
 * project-task --peek — one line per task tab of a project: what its worker is
 * doing, so the project's central agent stops capturing and grepping tmux panes
 * by hand. Per tab: hook state and how long, the last report and its age,
 * cc-mail waiting for it, and a warning when its pane shows a permission prompt,
 * a question or a menu (or an unsent draft that mail cannot get past).
 *
 *   bun run src/cli/peek.ts [<tab title>|--all] [--raw [--lines N]] [--json] [--project <name>]
 *   (wrapped by `project-task --peek`)
 *
 * Read-only: `tmux capture-pane` is the only command run against a pane; nothing is typed.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { PROJECTS_DIR, TICKET_KEY, projectRootOf } from "../data/projects.ts"
import { capturePaneText, listPeekTabs, type PeekTab } from "../data/peek.ts"
import { classifyPane, paneLines, type PaneReading } from "../data/paneState.ts"
import { projectSessionName } from "../data/tmux.ts"

const USAGE = `usage: project-task --peek [<tab title>|--all] [--raw] [--lines N] [--json] [--project <name>]

  One line per task tab: title | ticket, worktree | hook state and age | last report and age | cc-mail waiting | pane warning.
  No tab means --all. A title matches exactly, else by prefix or substring (also a ticket key).
  --raw        add the last lines of the tab's agent pane under its line (blank lines and the input-box bars left out)
  --lines N    lines for --raw (default 40)
  --json       one JSON object per tab instead of text

  ⚠ prompt: <text>   the pane is waiting on a permission prompt, a question, a plan approval or a menu (the line says which)
  ✎ draft: "<text>"  unsent text sits in the input box: cc-mail cannot be typed over it and waits for the next turn

exit codes
  0   printed (also: the project has no task tabs)
  1   no such project, its tmux session is not running, or the tab title matches nothing / several tabs (they are listed)
  64  usage error
  70  unexpected error`

class UsageError extends Error {}
/** A request peek will not act on; the message says what exists instead. */
class Refuse extends Error {}

const REPORT_MAX = 140
const DRAFT_MAX = 70
const RAW_LINE_MAX = 200
const RAW_DEFAULT_LINES = 40
/** Hook events land within seconds of the pane changing; a younger state is not compared with the pane. */
const HOOK_LAG_MS = 90 * 1000

// ---------------------------------------------------------------------------
// arguments

interface Args {
  positional: string[]
  project?: string
  all: boolean
  raw: boolean
  json: boolean
  lines: number
  help: boolean
}

function parseArgs(argv: string[]): Args {
  const out: Args = { positional: [], all: false, raw: false, json: false, lines: RAW_DEFAULT_LINES, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--project") {
      const v = argv[++i]
      if (!v) throw new UsageError("--project needs a value")
      out.project = v
    } else if (a === "--lines") {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1 || n > 400) throw new UsageError("--lines needs a number from 1 to 400")
      out.lines = n
    } else if (a === "--all") out.all = true
    else if (a === "--raw") out.raw = true
    else if (a === "--json") out.json = true
    else if (a === "-h" || a === "--help") out.help = true
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`)
    else out.positional.push(a)
  }
  if (out.positional.length > 1) throw new UsageError("expected at most one tab title (quote titles that contain spaces)")
  if (out.all && out.positional.length) throw new UsageError("--all and a tab title do not go together")
  return out
}

function resolveProject(flag: string | undefined): { name: string; path: string } {
  let path: string | null
  if (flag) {
    const given = flag.startsWith("~/") ? join(homedir(), flag.slice(2)) : flag
    const candidate = /[\\/]/.test(given) || given.startsWith(".") ? resolve(given) : join(PROJECTS_DIR, given)
    if (!existsSync(candidate)) throw new Refuse(`project-task --peek: no project "${flag}" (looked for ${candidate})`)
    path = projectRootOf(candidate) ?? candidate
  } else {
    path = projectRootOf(process.cwd())
    if (!path) throw new Refuse(`project-task --peek: ${process.cwd()} is not inside a project under ${PROJECTS_DIR} — pass --project <name>`)
  }
  return { name: basename(path), path }
}

// ---------------------------------------------------------------------------
// formatting

/** "45s", "12m", "3h", "2h10m", "4d" */
function fmtAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h}h${m % 60}m` : `${h}h`
  return `${Math.floor(h / 24)}d`
}

function cut(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function ageOf(iso: string, now: number): number {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : now - t
}

function worktreePart(tab: PeekTab): string | null {
  if (!tab.task.worktree) return null
  const repo = tab.task.repo ?? basename(tab.task.path)
  return `wt ${repo}${tab.branch ? `@${tab.branch}` : ""}`
}

function reportPart(tab: PeekTab, now: number): string {
  const r = tab.task.lastReport
  if (!r) return "no reports"
  const text = r.text.replace(new RegExp(`^${r.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*`), "")
  const sev = r.severity === "info" ? "" : `(${r.severity}) `
  return `report ${sev}${r.ts ? `${fmtAge(ageOf(r.ts, now))} ago` : "?"}: "${cut(text, REPORT_MAX)}"`
}

function statePart(tab: PeekTab, now: number, reading: PaneReading | null): string {
  const s = tab.state
  if (!s) return "no state recorded"
  const age = ageOf(s.since, now)
  const via = s.by === "dir" ? " (by dir)" : ""
  // The hook feed and the pane can disagree (a hook that did not fire, a killed agent); say so once the state is older than a hook's lag.
  const settled = age > HOOK_LAG_MS
  const pane = reading?.kind
  const agentUi = pane === "idle" || pane === "draft" || pane === "running" || pane === "prompt"
  let note = ""
  if (s.state === "ended") note = agentUi && settled ? " (pane still shows an agent)" : " (agent not running)"
  else if ((s.state === "working" || s.state === "start") && settled && (pane === "idle" || pane === "draft")) note = " (pane looks idle)"
  else if (s.state === "idle" && settled && pane === "running") note = " (pane looks busy)"
  return `${s.state} ${fmtAge(age)}${via}${note}`
}

function mailPart(tab: PeekTab, now: number): string | null {
  const m = tab.mail
  if (!m) return null
  const waited = m.oldestAt ? ` waiting ${fmtAge(now - m.oldestAt)}` : ""
  return `mail ${m.count}${waited}${tab.mailShared ? " (dir shared with central)" : ""}`
}

function panePart(reading: PaneReading | null): string | null {
  if (!reading) return "pane: not captured"
  switch (reading.kind) {
    case "prompt":
      return `⚠ prompt: ${reading.text}`
    case "draft":
      return `✎ draft: "${cut(reading.text, DRAFT_MAX)}" (mail waits behind it)`
    case "shell":
      return "pane: shell, no agent running"
    case "unknown":
      return "pane: no agent UI recognised (try --raw)"
    default:
      return null
  }
}

function peekLine(tab: PeekTab, reading: PaneReading | null, now = Date.now()): string {
  const key = tab.ticketKey
  const parts = [
    tab.task.name,
    key && !tab.task.name.includes(key) ? key : null,
    worktreePart(tab),
    statePart(tab, now, reading),
    reportPart(tab, now),
    mailPart(tab, now),
    panePart(reading),
  ].filter((x): x is string => !!x)
  return parts.join(" | ")
}

/** The last `count` meaningful lines of a pane: no blanks, no input-box bars, long lines cut. */
function rawLines(text: string, count: number): string[] {
  return paneLines(text)
    .filter((l) => l.trim() && !/^\s*[▄▀]{8,}\s*$/.test(l))
    .slice(-count)
    .map((l) => {
      const t = l.replace(/^\s{1,2}/, "")
      return t.length > RAW_LINE_MAX ? `${t.slice(0, RAW_LINE_MAX - 1)}…` : t
    })
}

// ---------------------------------------------------------------------------
// matching

function matchTabs(tabs: PeekTab[], title: string): PeekTab[] {
  const q = title.trim().toLowerCase()
  const exact = tabs.filter((t) => t.task.name.toLowerCase() === q)
  if (exact.length) return exact
  const keyed = TICKET_KEY.test(title) ? tabs.filter((t) => t.ticketKey?.toLowerCase() === q) : []
  if (keyed.length) return keyed
  const prefix = tabs.filter((t) => t.task.name.toLowerCase().startsWith(q))
  if (prefix.length) return prefix
  return tabs.filter((t) => t.task.name.toLowerCase().includes(q))
}

// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  try {
    const args = parseArgs(argv)
    if (args.help) {
      console.log(USAGE)
      return 0
    }
    const project = resolveProject(args.project)
    const res = await listPeekTabs(project)
    if (!res.ok) {
      const session = projectSessionName(project.name)
      throw new Refuse(`project-task: project session "${session}" is not running — run: start-project ${project.name}`)
    }
    let tabs = res.tabs
    if (args.positional.length) {
      const title = args.positional[0]
      const hit = matchTabs(tabs, title)
      if (hit.length !== 1) {
        const names = tabs.map((t) => `  ${t.task.name}`)
        const why = hit.length === 0 ? `no task tab matches "${title}"` : `"${title}" matches ${hit.length} tabs`
        const shown = hit.length === 0 ? names : hit.map((t) => `  ${t.task.name}`)
        throw new Refuse([`project-task --peek: ${why} in ${project.name}. ${hit.length === 0 ? "Task tabs:" : "Matching tabs:"}`, ...(shown.length ? shown : ["  (none)"])].join("\n"))
      }
      tabs = hit
    }
    if (tabs.length === 0) {
      console.log(`no task tabs in ${project.name}`)
      return 0
    }
    const now = Date.now()
    const texts = await Promise.all(tabs.map((t) => (t.agentPane ? capturePaneText(t.agentPane, Math.max(60, args.lines + 20)) : Promise.resolve(null))))
    const readings = texts.map((txt) => (txt === null ? null : classifyPane(txt)))
    if (args.json) {
      const out = tabs.map((t, i) => ({
        tab: t.task.name,
        target: t.task.target,
        ticket: t.ticketKey,
        worktree: t.task.worktree ? { repo: t.task.repo, branch: t.branch, path: t.task.path } : null,
        state: t.state ? { state: t.state.state, since: t.state.since, ageSeconds: Math.round(ageOf(t.state.since, now) / 1000), by: t.state.by } : null,
        lastReport: t.task.lastReport,
        mail: t.mail ? { count: t.mail.count, oldestAt: t.mail.oldestAt ? new Date(t.mail.oldestAt).toISOString() : null, from: t.mail.oldestFrom, shared: t.mailShared } : null,
        pane: readings[i],
        raw: args.raw && texts[i] !== null ? rawLines(texts[i] as string, args.lines) : undefined,
      }))
      console.log(JSON.stringify(out, null, 1))
      return 0
    }
    tabs.forEach((t, i) => {
      console.log(peekLine(t, readings[i], now))
      if (args.raw) {
        const txt = texts[i]
        if (txt === null) console.log("    (pane not captured)")
        else for (const l of rawLines(txt, args.lines)) console.log(`    ${l}`)
      }
    })
    return 0
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`project-task --peek: ${err.message} (see project-task --help)`)
      return 64
    }
    if (err instanceof Refuse) {
      console.error(err.message)
      return 1
    }
    console.error(`project-task --peek: unexpected error: ${err instanceof Error ? err.message : String(err)}`)
    return 70
  }
}

process.exit(await main(process.argv.slice(2)))
