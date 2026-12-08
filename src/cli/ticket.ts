/**
 * cc-ticket — everything an agent needs to pick up a Jira ticket in one
 * read-only printout: the ticket (fields, acceptance criteria, QA steps), the
 * local branch against its target, and the merge request line.
 *
 *   bun run src/cli/ticket.ts context [<KEY>] [options]   (wrapped by skills/cc-ticket/cc-ticket)
 *
 * Jira is read with GETs through src/data/jira.ts ($JIRA_EMAIL / $JIRA_API_TOKEN,
 * nothing else); git and glab run read-only; `git fetch` only under --fetch.
 * Each part is gathered on its own, so one failing does not hide the others.
 */
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { config } from "../config.ts"
import { adfMarkdown, adfSections, type Section } from "../data/adf.ts"
import { run } from "../data/exec.ts"
import { JiraHttpError, JiraNetworkError, jiraCredsStatus, redact } from "../data/jira.ts"
import { IssueNotFound, mrUrlOf, readIssue, type Issue } from "../data/jiraIssue.ts"
import { fmtStatus, type StatusReport } from "../data/mrStatus.ts"
import { ticketKeyFromBranch } from "../data/worktrees.ts"

const USAGE = `usage: cc-ticket context [<KEY>] [--dir <path>] [--only <parts>] [--json] [--comments] [--description] [--full] [--fetch]
  KEY: a Jira key (LW-123); a branch name containing one works too. Default: the key in the current branch name.

  cc-ticket context
      read-only, in three parts, each printed only when it applies:
      ticket          key, type, summary, status, assignee, sprint, Test Lead, labels, parent, links, the merge request URL on the
                      description, the description's section headings, and the Acceptance Criteria and QA Steps blocks as markdown
                      (lists, checkboxes, links and code kept; "QA Testing Steps" / "Test Cases" count as QA Steps)
      branch          when --dir is a git worktree: branch, the target branch (the MR's, else origin's default), commits ahead and behind,
                      unpushed commits, uncommitted files, the diff stat against the target, the last commit subjects
      merge request   when the branch has one: the \`cc-mr status\` line

  --dir <path>    the worktree to describe (default: the current directory; when a KEY is given and the branch there does not
                  carry it, the branch and merge request parts are left out unless --dir is given)
  --only <parts>  comma-separated parts to gather and print: ticket, branch, mr (default: all that apply)
  --json          the same data as one JSON object
  --comments      also the recent comments and the Universal Test Plan Agent's acceptance-criteria tests
  --description   the whole description instead of just the two blocks (Summary, Test Plan, Implementation Details, ...)
  --full          do not cut long blocks (each is capped, with a marker saying how much was cut)
  --fetch         run \`git fetch origin <target>\` first, so ahead/behind are against the latest target (the only write, to git's own refs)

Credentials: $JIRA_EMAIL and $JIRA_API_TOKEN from the environment, the site from jira.baseUrl / $JIRA_BASE_URL. Nothing is ever
printed from them. Jira gets GET requests only; glab and git run read-only commands.

A part that fails does not stop the others: its place in the output says what failed and why, and the exit code is that of the
first failed part (ticket, then branch, then merge request).

exit codes
  0   every part that applies was printed
  1   the ticket could not be read: a Jira request failed or got no answer
  3   $JIRA_EMAIL, $JIRA_API_TOKEN or the Jira site is not set (one line says which); the other parts are still printed
  4   the ticket does not exist (or the account cannot see it)
  5   Jira refused the credentials or the permission (401 / 403)
  6   the branch part failed: --dir is not a directory or not a git worktree, or git gave no HEAD
  7   the merge request part failed: glab could not answer (not logged in, offline); "no merge request" is not a failure
  64  usage error (also: no KEY given and none in the branch)
  70  unexpected error`

/** Universal Test Plan Agent (see the start-ticket skill, Step 2.5). */
const TEST_PLAN_AGENT = "712020:7fe93eba-773b-4af4-9aca-acdb60bf7113"
const AC_MARKER = "ACCEPTANCE-CRITERIA–DRIVEN TESTS"

const CAP_BLOCK = 5000
const CAP_DESCRIPTION = 15000
const CAP_TEST_PLAN = 3000
const CAP_COMMENT = 300
const CAP_STAT_FILES = 25
const CAP_COMMITS = 8
const COMMENTS_SHOWN = 5

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// arguments

interface Args {
  key: string | null
  /** --dir as given, null when defaulted */
  dir: string | null
  json: boolean
  full: boolean
  comments: boolean
  description: boolean
  fetch: boolean
  /** parts asked for with --only; all three when not given */
  only: Set<"ticket" | "branch" | "mr">
}

function parseArgs(argv: string[]): Args {
  const out: Args = { key: null, dir: null, json: false, full: false, comments: false, description: false, fetch: false, only: new Set(["ticket", "branch", "mr"]) }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--json") out.json = true
    else if (a === "--full") out.full = true
    else if (a === "--comments") out.comments = true
    else if (a === "--description") out.description = true
    else if (a === "--fetch") out.fetch = true
    else if (a === "--only") {
      const v = argv[++i]
      if (v === undefined) throw new UsageError("--only needs a list of parts (ticket, branch, mr)")
      const parts = v.split(",").map((x) => x.trim())
      for (const part of parts) if (part !== "ticket" && part !== "branch" && part !== "mr") throw new UsageError(`--only: unknown part "${part}" (ticket, branch, mr)`)
      out.only = new Set(parts as ("ticket" | "branch" | "mr")[])
    } else if (a === "--dir") {
      const v = argv[++i]
      if (v === undefined) throw new UsageError("--dir needs a path")
      out.dir = v
    } else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`)
    else if (out.key !== null) throw new UsageError(`expected one ticket key, got "${out.key}" and "${a}"`)
    else out.key = a
  }
  return out
}

/** `LW-123` from a key or a branch name containing one. */
function keyIn(text: string): string {
  const m = text.toUpperCase().match(/[A-Z][A-Z0-9]+-\d+/)
  if (!m) throw new UsageError(`no Jira key in "${text}"`)
  return m[0]
}

// ---------------------------------------------------------------------------
// parts

/** One part of the printout: its data, or why it failed (`code` is the exit code), or why it was left out. */
type Part<T> = { ok: true; data: T } | { ok: false; code: number; error: string } | { ok: true; skipped: string }

const failed = <T>(code: number, error: string): Part<T> => ({ ok: false, code, error: redact(error).replace(/\s+/g, " ").trim() })

interface Capped {
  text: string
  /** what was cut, when something was */
  cut: { lines: number; chars: number } | null
}

/** `text` up to `max` characters, cut at a line end; `--full` keeps it whole. */
function cap(text: string, max: number, full: boolean): Capped {
  if (full || text.length <= max) return { text, cut: null }
  const at = text.lastIndexOf("\n", max)
  const kept = text.slice(0, at > 0 ? at : max)
  return { text: kept, cut: { lines: text.slice(kept.length).split("\n").filter((l) => l !== "").length, chars: text.length - kept.length } }
}

const cutMark = (c: NonNullable<Capped["cut"]>) => `… [cut: ${c.lines} more line${c.lines === 1 ? "" : "s"}, ${c.chars} chars; --full shows everything]`

interface Block {
  /** the heading text it was found under, null when there is none */
  found: string | null
  text: string
  cut: Capped["cut"]
}

interface CommentLine {
  date: string
  author: string
  text: string
  /** newer than the branch's last commit */
  sinceLastCommit: boolean | null
  testPlanAgent: boolean
}

interface TicketData {
  key: string
  url: string
  type: string
  summary: string
  status: string
  assignee: string | null
  sprint: string
  testLead: string[]
  labels: string[]
  testPlanReviewed: boolean
  parent: string | null
  links: string[]
  mr: string | null
  sections: string[]
  templateMissing: string[]
  acceptanceCriteria: Block
  qaSteps: Block
  description: Block | null
  commentCount: number
  comments: { shown: CommentLine[]; older: number; sinceLastCommit: number | null; testPlanAgent: { date: string; block: Block | null } | null } | null
  latestComment: string | null
}

/** Sections the jira-ticket template calls for, with the titles that count as each. */
const TEMPLATE: { name: string; match: (t: string) => boolean }[] = [
  { name: "Branch Id", match: (t) => t.startsWith("branch id") },
  { name: "Merge Request", match: (t) => t.startsWith("merge request") },
  { name: "Summary", match: (t) => t === "summary" },
  { name: "Acceptance Criteria", match: (t) => isAcceptance(t) },
  { name: "Test Plan", match: (t) => t === "test plan" },
  { name: "QA Steps", match: (t) => isQaSteps(t) },
  { name: "Implementation Details", match: (t) => t === "implementation details" },
]

const norm = (title: string) => title.toLowerCase().replace(/[:#]+/g, " ").replace(/\s+/g, " ").trim()
const isAcceptance = (t: string) => /^(acceptance criteria|acceptance criterion|ac)( \(ac\))?$/.test(t)
const isQaSteps = (t: string) => /\bqa (testing |test )?steps\b/.test(t) || t === "test cases" || t === "testing steps" || t === "qa"

function blockOf(sections: Section[], match: (t: string) => boolean, max: number, full: boolean): Block {
  const hits = sections.filter((s) => s.title !== "" && match(norm(s.title)))
  if (hits.length === 0) return { found: null, text: "", cut: null }
  const body = hits.map((s) => s.body).filter((b) => b !== "").join("\n\n")
  const { text, cut } = cap(body, max, full)
  return { found: hits.map((s) => s.title).join(" + "), text, cut }
}

/** The ACCEPTANCE-CRITERIA–DRIVEN TESTS part of a Universal Test Plan Agent comment, or null when it has none. */
function testPlanSection(text: string): string | null {
  const lines = text.split("\n")
  const start = lines.findIndex((l) => l.trim().toUpperCase() === AC_MARKER)
  if (start < 0) return null
  const end = lines.findIndex((l, i) => i > start && /^\s*—\s*$/.test(l))
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join("\n")
    .trim()
}

const oneLine = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** The active sprint(s) by name; closed ones only as a count, so a long-lived ticket does not print twelve sprint names. */
function sprintOf(issue: Issue): string {
  const active = issue.sprints.filter((s) => s.state === "active").map((s) => s.name)
  const other = issue.sprints.length - active.length
  const past = other ? ` (+${other} past or future)` : ""
  return active.length ? `${active.join(", ")}${past}` : `none active${past}`
}

/** Jira writes offsets as +0000; JS wants +00:00. */
const jiraTime = (iso: string) => Date.parse(iso.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"))

function ticketData(issue: Issue, args: Args, lastCommitMs: number | null): TicketData {
  const sections = adfSections(issue.description)
  // "Branch Id: LW-1" and "Merge Request: <url>" carry their value in the heading; list the bare names
  const titles = sections.map((s) => s.title.replace(/^(Branch Id|Merge Request):.*$/i, "$1")).filter((t) => t !== "")
  const has = (m: (t: string) => boolean) => sections.some((s) => s.title !== "" && m(norm(s.title)))
  const mr = mrUrlOf(issue.description)
  const baseUrl = config().jira.baseUrl

  let description: Block | null = null
  if (args.description) {
    const { text, cut } = cap(adfMarkdown(issue.description), CAP_DESCRIPTION, args.full)
    description = { found: "", text, cut }
  }

  const sorted = issue.comments
  const latest = sorted[sorted.length - 1]
  let comments: TicketData["comments"] = null
  if (args.comments) {
    const lines: CommentLine[] = sorted.map((c) => ({
      date: c.created.slice(0, 10),
      author: c.author?.name ?? "unknown",
      text: adfMarkdown(c.body),
      sinceLastCommit: lastCommitMs === null ? null : jiraTime(c.created) > lastCommitMs,
      testPlanAgent: c.author?.id === TEST_PLAN_AGENT,
    }))
    const agentComment = [...sorted].reverse().find((c) => c.author?.id === TEST_PLAN_AGENT)
    let agent: NonNullable<TicketData["comments"]>["testPlanAgent"] = null
    if (agentComment) {
      const section = testPlanSection(adfMarkdown(agentComment.body))
      const capped = section === null ? null : cap(section, CAP_TEST_PLAN, args.full)
      agent = { date: agentComment.created.slice(0, 10), block: capped ? { found: AC_MARKER, text: capped.text, cut: capped.cut } : null }
    }
    comments = {
      shown: lines.slice(-COMMENTS_SHOWN).map((l) => ({ ...l, text: l.testPlanAgent ? "Universal Test Plan Agent test plan (its acceptance-criteria tests are below)" : oneLine(l.text, args.full ? 100_000 : CAP_COMMENT) })),
      older: Math.max(0, lines.length - COMMENTS_SHOWN),
      sinceLastCommit: lastCommitMs === null ? null : lines.filter((l) => l.sinceLastCommit).length,
      testPlanAgent: agent,
    }
  }

  return {
    key: issue.key,
    url: `${baseUrl}/browse/${issue.key}`,
    type: issue.type,
    summary: issue.summary,
    status: issue.status,
    assignee: issue.assignee?.name ?? null,
    sprint: sprintOf(issue),
    testLead: issue.testLeads.map((u) => u.name),
    labels: issue.labels,
    testPlanReviewed: issue.labels.includes("test_plan_reviewed"),
    parent: issue.parent,
    links: issue.links,
    mr,
    sections: titles,
    templateMissing: TEMPLATE.filter((t) => !has(t.match)).map((t) => t.name),
    acceptanceCriteria: blockOf(sections, isAcceptance, CAP_BLOCK, args.full),
    qaSteps: blockOf(sections, isQaSteps, CAP_BLOCK, args.full),
    description,
    commentCount: sorted.length,
    comments,
    latestComment: latest ? `${latest.created.slice(0, 10)} ${latest.author?.name ?? "unknown"}` : null,
  }
}

/** The ticket part: the credentials, the GET, the reduction. Every failure becomes a coded Part. */
async function ticketPart(key: string, args: Args, lastCommitMs: number | null): Promise<Part<TicketData>> {
  const creds = jiraCredsStatus()
  if (!creds.ok) return failed(3, `${creds.missing} is not set`)
  try {
    return { ok: true, data: ticketData(await readIssue(key, { comments: true }), args, lastCommitMs) }
  } catch (err) {
    if (err instanceof IssueNotFound) return failed(4, err.message)
    if (err instanceof JiraHttpError) return failed(err.status === 401 || err.status === 403 ? 5 : 1, `${key}: ${err.message}`)
    if (err instanceof JiraNetworkError) return failed(1, err.message)
    return failed(70, `unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ---------------------------------------------------------------------------
// branch

interface BranchData {
  dir: string
  branch: string | null
  head: string
  /** the ref compared against, e.g. origin/main; null when none could be found */
  target: string | null
  targetFrom: "merge request" | "origin default" | null
  ahead: number | null
  behind: number | null
  upstream: string | null
  unpushed: number | null
  dirty: number
  lastCommit: { sha: string; relative: string; epochMs: number } | null
  diffStat: { files: string[]; moreFiles: number; summary: string | null }
  commits: { lines: string[]; more: number }
  notes: string[]
}

const git = (dir: string, args: string[]) => run("git", ["-C", dir, ...args])

/** The ref to compare against: `origin/<mrTarget>` when the MR names one, else origin's default branch. */
async function targetRef(dir: string, mrTarget: string | null): Promise<{ ref: string | null; from: BranchData["targetFrom"]; note?: string }> {
  const exists = async (ref: string) => (await git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok
  if (mrTarget) {
    const ref = `origin/${mrTarget}`
    return (await exists(ref)) ? { ref, from: "merge request" } : { ref: null, from: null, note: `the merge request targets ${mrTarget} but ${ref} is not known locally (use --fetch)` }
  }
  const head = await git(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
  if (head.ok && head.stdout.trim()) return { ref: head.stdout.trim(), from: "origin default" }
  for (const name of ["main", "master", "develop"]) if (await exists(`origin/${name}`)) return { ref: `origin/${name}`, from: "origin default" }
  return { ref: null, from: null, note: "no target branch found (no merge request, no origin/HEAD, no origin/main|master|develop)" }
}

interface Probe {
  dir: string
  branch: string | null
  head: string
  /** committer time of HEAD, for "comments since the last commit" */
  lastCommitMs: number | null
}

/** Is `dir` a git worktree with a HEAD, and on which branch? The cheap look the other parts depend on. */
async function probeDir(dir: string, explicit: boolean): Promise<Part<Probe>> {
  if (!existsSync(dir)) return explicit ? failed(6, `${dir}: no such directory`) : { ok: true, skipped: `${dir} does not exist` }
  const inside = await git(dir, ["rev-parse", "--is-inside-work-tree"])
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return explicit ? failed(6, `${dir} is not a git worktree`) : { ok: true, skipped: `${dir} is not a git worktree` }
  }
  const headRes = await git(dir, ["rev-parse", "--short", "HEAD"])
  if (!headRes.ok) return failed(6, `${dir}: git has no HEAD here (${oneLine(headRes.stderr, 120) || "no commits"})`)
  const branch = (await git(dir, ["branch", "--show-current"])).stdout.trim() || null
  const ct = Number((await git(dir, ["log", "-1", "--format=%ct"])).stdout.trim())
  return { ok: true, data: { dir, branch, head: headRes.stdout.trim(), lastCommitMs: Number.isFinite(ct) && ct > 0 ? ct * 1000 : null } }
}

async function branchPart(probe: Probe, mrTarget: string | null, doFetch: boolean): Promise<Part<BranchData>> {
  const { dir, branch, head } = probe
  const notes: string[] = []

  const target = await targetRef(dir, mrTarget)
  if (target.note) notes.push(target.note)
  if (doFetch && target.ref) {
    const fetched = await git(dir, ["fetch", "-q", "origin", target.ref.replace(/^origin\//, "")])
    if (!fetched.ok) notes.push(`git fetch failed: ${oneLine(redact(fetched.stderr), 160)}`)
  }

  let ahead: number | null = null
  let behind: number | null = null
  const diffStat: BranchData["diffStat"] = { files: [], moreFiles: 0, summary: null }
  const commits: BranchData["commits"] = { lines: [], more: 0 }
  if (target.ref) {
    const counts = await git(dir, ["rev-list", "--left-right", "--count", `HEAD...${target.ref}`])
    if (counts.ok) [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number)
    else notes.push(`could not compare with ${target.ref}: ${oneLine(counts.stderr, 120)}`)
    const stat = await git(dir, ["diff", "--stat", `${target.ref}...HEAD`])
    if (stat.ok) {
      const lines = stat.stdout.split("\n").filter((l) => l.trim() !== "")
      if (lines.length > 0) diffStat.summary = lines[lines.length - 1].trim()
      diffStat.files = lines.slice(0, -1)
    }
    const log = await git(dir, ["log", "--format=%h %s", `${target.ref}..HEAD`])
    if (log.ok) commits.lines = log.stdout.split("\n").filter((l) => l !== "")
  }

  const status = await git(dir, ["status", "--porcelain"])
  const dirty = status.ok ? status.stdout.split("\n").filter((l) => l.trim()).length : 0

  const up = await git(dir, ["rev-parse", "--abbrev-ref", "@{upstream}"])
  const upstream = up.ok ? up.stdout.trim() : null
  let unpushed: number | null = null
  if (upstream) {
    const c = await git(dir, ["rev-list", "--count", "@{upstream}..HEAD"])
    if (c.ok) unpushed = Number(c.stdout.trim())
  }

  const last = await git(dir, ["log", "-1", "--format=%h%x09%cr%x09%ct"])
  const [sha, relative, ct] = last.stdout.trim().split("\t")
  const lastCommit = last.ok && sha ? { sha, relative, epochMs: Number(ct) * 1000 } : null

  return {
    ok: true,
    data: { dir, branch, head, target: target.ref, targetFrom: target.from, ahead, behind, upstream, unpushed, dirty, lastCommit, diffStat, commits, notes },
  }
}

/** How the checkout's HEAD relates to the MR's head commit, in words; null when they are the same commit. Read-only git. */
async function mrHeadNote(dir: string, mrSha: string): Promise<string | null> {
  const full = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim()
  if (!full || full === mrSha) return null
  const known = (await git(dir, ["cat-file", "-e", `${mrSha}^{commit}`])).ok
  const mr = mrSha.slice(0, 8)
  if (!known) return `the MR's head ${mr} is not in this checkout: someone pushed it, or it was never fetched here (git fetch to compare)`
  if ((await git(dir, ["merge-base", "--is-ancestor", mrSha, "HEAD"])).ok) {
    const n = (await git(dir, ["rev-list", "--count", `${mrSha}..HEAD`])).stdout.trim()
    return `local HEAD is ${n} commit${n === "1" ? "" : "s"} ahead of the MR's head ${mr} (unpushed work)`
  }
  if ((await git(dir, ["merge-base", "--is-ancestor", "HEAD", mrSha])).ok) {
    const n = (await git(dir, ["rev-list", "--count", `HEAD..${mrSha}`])).stdout.trim()
    return `the MR's head ${mr} is ${n} commit${n === "1" ? "" : "s"} ahead of local HEAD (someone pushed; pull before editing)`
  }
  return `local HEAD and the MR's head ${mr} have diverged`
}

// ---------------------------------------------------------------------------
// merge request

type MrData = { none: true; branch: string } | { none: false; line: string; report: StatusReport }

/** `cc-mr status --json` run in the worktree (a subprocess, so its lookup is the very one agents run by hand), the line from the shared formatter. */
async function mrPart(dir: string, branch: string): Promise<Part<MrData>> {
  const script = new URL("./mr.ts", import.meta.url).pathname
  const res = await run(process.execPath, ["run", script, "status", "--json"], { cwd: dir, timeoutMs: 90_000 })
  if (res.ok) {
    try {
      const report = JSON.parse(res.stdout) as StatusReport
      return { ok: true, data: { none: false, line: fmtStatus(report), report } }
    } catch {
      return failed(7, "cc-mr status printed something that is not JSON")
    }
  }
  // cc-mr exits 1 both for "no MR" and for "GitLab unreachable"; ask glab which it was.
  const probe = await run("glab", ["mr", "list", "--all", `--source-branch=${branch}`, "--output", "json", "--per-page", "1"], { cwd: dir })
  if (probe.ok) {
    try {
      if ((JSON.parse(probe.stdout) as unknown[]).length === 0) return { ok: true, data: { none: true, branch } }
    } catch {
      /* fall through to the failure */
    }
  }
  return failed(7, `glab could not answer (${oneLine(probe.stderr || res.stderr, 160) || "no output"})`)
}

// ---------------------------------------------------------------------------
// the report

interface Report {
  ok: boolean
  exit: number
  /** null for a part left out with --only */
  ticket: Part<TicketData> | null
  branch: Part<BranchData> | null
  mergeRequest: Part<MrData> | null
}

const list = (items: string[], none = "none") => (items.length ? items.join(", ") : none)

function renderBlock(label: string, b: Block, out: string[], sections: string[]): void {
  if (b.found === null) {
    out.push(`${label}: not found in the description (${sections.length ? `sections: ${sections.join(", ")}` : "the description has no headings"})`)
    return
  }
  if (b.text === "") {
    out.push(`${label}: the "${b.found}" section is empty`)
    return
  }
  out.push(`[${label}${b.found.toLowerCase() === label ? "" : ` — under "${b.found}"`}]`, b.text)
  if (b.cut) out.push(cutMark(b.cut))
}

function renderTicket(t: TicketData, args: Args): string[] {
  const out = [`${t.key}  ${t.type}  ${t.summary}`, t.url]
  out.push(`status: ${t.status} · assignee: ${t.assignee ?? "none"} · sprint: ${t.sprint}`)
  out.push(`test lead: ${list(t.testLead)} · labels: ${list(t.labels)}${t.testPlanReviewed ? " (test plan reviewed)" : ""}`)
  out.push(`parent: ${t.parent ?? "none"}`)
  out.push(`links: ${[...t.links, ...(t.mr ? [`MR ${t.mr}`] : [])].join("; ") || "none"}`)
  const names = t.sections.length > 14 ? [...t.sections.slice(0, 14), `+${t.sections.length - 14} more`] : t.sections
  out.push(`description sections: ${list(names, "none")}${t.templateMissing.length ? ` (template sections missing: ${t.templateMissing.join(", ")})` : ""}`)
  out.push(`comments: ${t.commentCount}${t.latestComment ? ` (latest ${t.latestComment})` : ""}`)
  out.push("")
  if (t.description) {
    out.push("[description]", t.description.text === "" ? "(empty)" : t.description.text)
    if (t.description.cut) out.push(cutMark(t.description.cut))
    if (t.acceptanceCriteria.found === null) out.push(`acceptance criteria: not found in the description`)
    if (t.qaSteps.found === null) out.push(`qa steps: not found in the description`)
  } else {
    renderBlock("acceptance criteria", t.acceptanceCriteria, out, t.sections)
    out.push("")
    renderBlock("qa steps", t.qaSteps, out, t.sections)
  }
  if (t.comments) {
    const c = t.comments
    out.push("", `[comments${c.sinceLastCommit === null ? "" : ` — ${c.sinceLastCommit} since the last commit`}]`)
    if (c.older) out.push(`(${c.older} older not shown)`)
    for (const l of c.shown) out.push(`${l.date} ${l.author}${l.sinceLastCommit ? " *" : ""}: ${l.text}`)
    if (c.testPlanAgent) {
      out.push("", `[test plan agent, ${c.testPlanAgent.date} — acceptance-criteria tests]`)
      if (c.testPlanAgent.block) {
        out.push(c.testPlanAgent.block.text)
        if (c.testPlanAgent.block.cut) out.push(cutMark(c.testPlanAgent.block.cut))
      } else out.push(`its comment has no "${AC_MARKER}" section`)
    }
  }
  return out
}

function renderBranch(b: BranchData, args: Args): string[] {
  const out: string[] = []
  out.push(`${b.branch ?? `(detached at ${b.head})`} @ ${b.head}${b.target ? ` → ${b.target} (${b.targetFrom === "merge request" ? "the MR's target" : "origin's default branch"})` : ""}`)
  const parts: string[] = []
  if (b.ahead !== null && b.behind !== null) parts.push(`ahead ${b.ahead}`, `behind ${b.behind}`)
  parts.push(b.upstream ? `unpushed ${b.unpushed ?? "?"} (upstream ${b.upstream})` : "no upstream (never pushed)")
  parts.push(b.dirty === 0 ? "clean" : `dirty ${b.dirty} file${b.dirty === 1 ? "" : "s"}`)
  if (b.lastCommit) parts.push(`last commit ${b.lastCommit.sha} ${b.lastCommit.relative}`)
  out.push(parts.join(" · "))
  for (const n of b.notes) out.push(`note: ${n}`)
  if (b.target && b.diffStat.summary) {
    out.push(`diff vs ${b.target}: ${b.diffStat.summary}`)
    const files = args.full ? b.diffStat.files : b.diffStat.files.slice(0, CAP_STAT_FILES)
    out.push(...files)
    if (files.length < b.diffStat.files.length) out.push(`… ${b.diffStat.files.length - files.length} more files; --full lists them all`)
  } else if (b.target && b.ahead === 0) out.push(`diff vs ${b.target}: none`)
  if (b.commits.lines.length) {
    const shown = args.full ? b.commits.lines : b.commits.lines.slice(0, CAP_COMMITS)
    out.push(`commits (${b.commits.lines.length}):`, ...shown.map((l) => `  ${l}`))
    if (shown.length < b.commits.lines.length) out.push(`  … ${b.commits.lines.length - shown.length} older; --full lists them all`)
  }
  return out
}

function renderText(r: Report, args: Args): string {
  const out: string[] = []
  const section = (name: string, part: Part<unknown> | null, body: (data: never) => string[]) => {
    if (part === null) return
    if (out.length) out.push("")
    if (!part.ok) out.push(`== ${name} == FAILED (exit ${part.code}): ${part.error}`)
    else if ("skipped" in part) out.push(`== ${name} == n/a: ${part.skipped}`)
    else out.push(`== ${name} ==`, ...body(part.data as never))
  }
  section("ticket", r.ticket, (t: TicketData) => renderTicket(t, args))
  section("branch", r.branch, (b: BranchData) => renderBranch(b, args))
  section("merge request", r.mergeRequest, (m: MrData) => (m.none ? [`none for branch ${m.branch}`] : [m.line, `${m.report.url}  ${m.report.title}`]))
  return out.join("\n")
}

// ---------------------------------------------------------------------------

async function cmdContext(argv: string[]): Promise<number> {
  const args = parseArgs(argv)
  const dir = resolve(args.dir ?? process.cwd())

  // The branch name decides the default key and the MR lookup, so look at the directory first.
  const probe = await probeDir(dir, args.dir !== null)
  const found = probe.ok && !("skipped" in probe) ? probe.data : null
  const branchKey = found?.branch ? ticketKeyFromBranch(found.branch) : null
  const key = args.key !== null ? keyIn(args.key) : branchKey
  if (!key && !found && args.only.has("ticket")) throw new UsageError("no ticket key given, and the directory is not a git worktree to take one from")

  // A key given by hand that the current directory's branch does not carry: this checkout is some other work, so its
  // branch and merge request would be printed as if they were the ticket's. Leave them out unless --dir pointed here.
  const foreign =
    found?.branch && args.key !== null && args.dir === null && branchKey?.toUpperCase() !== key
      ? `branch "${found.branch}" here does not carry ${key}; pass --dir <its worktree> (or --dir . to describe this checkout anyway)`
      : null
  const here = foreign ? null : found

  // Ticket and MR are independent network calls; the branch comparison waits for the MR's target branch.
  const wantTicket = args.only.has("ticket")
  const wantMr = args.only.has("mr")
  const [ticket, mr] = await Promise.all([
    !wantTicket
      ? Promise.resolve<Part<TicketData> | null>(null)
      : key
        ? ticketPart(key, args, here?.lastCommitMs ?? null)
        : Promise.resolve<Part<TicketData>>({ ok: true, skipped: `no Jira key in ${here?.branch ? `branch "${here.branch}"` : "a detached HEAD"}; pass one: cc-ticket context <KEY>` }),
    here?.branch && (wantMr || args.only.has("branch")) ? mrPart(dir, here.branch) : Promise.resolve(null),
  ])
  const mrTarget = mr && mr.ok && !("skipped" in mr) && !mr.data.none ? mr.data.report.targetBranch : null
  let branch: Part<BranchData> | null = null
  if (args.only.has("branch")) {
    branch = here ? await branchPart(here, mrTarget, args.fetch) : foreign ? { ok: true, skipped: foreign } : (probe as Part<BranchData>)
    if (branch.ok && !("skipped" in branch) && mr && mr.ok && !("skipped" in mr) && !mr.data.none) {
      const note = await mrHeadNote(dir, mr.data.report.sha)
      if (note) branch.data.notes.push(note)
    }
  }
  // --only mr in a directory that cannot have one: say why instead of printing nothing
  const mrShown = wantMr
    ? (mr ?? (here ? ({ ok: true, skipped: "a detached HEAD has no branch to look up" } as Part<MrData>) : foreign ? ({ ok: true, skipped: foreign } as Part<MrData>) : (probe as Part<MrData>)))
    : null

  const bad = [ticket, branch, mrShown].find((p): p is Extract<Part<unknown>, { ok: false }> => p !== null && !p.ok)
  const report: Report = { ok: !bad, exit: bad ? bad.code : 0, ticket, branch, mergeRequest: mrShown }
  console.log(args.json ? JSON.stringify(report) : renderText(report, args))
  return report.exit
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === "-h" || cmd === "--help" || cmd === "help" || rest.includes("-h") || rest.includes("--help")) {
    console.log(USAGE)
    return 0
  }
  try {
    if (cmd !== "context") throw new UsageError(`unknown command ${cmd}`)
    return await cmdContext(rest)
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`cc-ticket: ${redact(err.message)} (cc-ticket --help for usage and exit codes)`)
      return 64
    }
    console.error(`cc-ticket: unexpected error: ${redact(err instanceof Error ? err.message : String(err))}`)
    return 70
  }
}

process.exit(await main(process.argv.slice(2)))
