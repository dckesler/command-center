/**
 * cc-mr — one MR, read-only: its status on one line, and blocking waits for CI,
 * review comments, the merge and the QA Audit jobs. Agents run a wait command
 * once and block on it instead of polling GitLab from inside their loop.
 *
 *   bun run src/cli/mr.ts <command> [ref] [options]   (wrapped by skills/cc-mr/cc-mr)
 *
 * Every call is a GET: nothing here plays, retries or cancels a job, merges, or
 * posts or resolves a comment.
 */
import { run } from "../data/exec.ts"
import {
  findOpenMrForTicket,
  getCommitTime,
  getJobTrace,
  getMrApprovals,
  getMrDetail,
  getMrForBranch,
  listMrPipelines,
  listPipelineJobs,
  parseMrRef,
  projectHasMrPipelines,
  type MrApprovals,
  type MrDetail,
  type PipelineJob,
  type PipelineRef,
  type ProjectRef,
} from "../data/gitlab.ts"
import { getTicketsByKeys } from "../data/jira.ts"
import { ageOf, fetchDiscussions, isBotAuthor, threadsFromDiscussions, type GlabDiscussion, type GlabNote, type ThreadSummary } from "../data/mrs.ts"
import { ticketKeyFromBranch } from "../data/worktrees.ts"

const USAGE = `usage: cc-mr <command> [ref] [options]
  ref: !iid | MR URL | branch | Jira key (LW-123); default is the current branch of the working directory

  cc-mr status [ref] [--json]
      one line: state, draft, head sha, CI of that sha, merge status, conflicts, approvals, open threads, Jira status
  cc-mr wait-ci [ref] [--timeout 45m] [--interval 30s]
      block until the pipeline for the MR's current head SHA is terminal (conflicts are checked first); failed jobs and
      their log tails are printed before "failed", the manual jobs holding the pipeline before "manual"
  cc-mr wait-review [ref] [--max 5m] [--interval 30s] [--full]
      wait for CodeAnt / reviewers to settle, then print every open comment as one JSON line, then
      "N open: R threads, G general (K new since head)". Entries carry updated_at and since_head (updated at or after the
      head commit); an old bot summary comment (is_bot, not resolvable, since_head false) is cut to 300 characters with
      "truncated": true. --full keeps every body whole (use it the first round on an MR).
  cc-mr wait-merge [ref] [--timeout 20m] [--interval 10s]
      block until the MR is merged or closed
  cc-mr wait-audit [ref] [--timeout 3m] [--interval 10s]
      block until no QA Audit job is pending or running; one "<name> <status>" line per job, then "audit N/M success"

Durations: 30s, 5m, 1h. The wait commands are meant to be run ONCE and blocked on (backgrounded, or in the
foreground with a long timeout), never re-run in a polling loop. The result is always the last stdout line;
progress goes to stderr at most once a minute. All calls are read-only against GitLab.

exit codes
  0   status: always; wait-ci: success; wait-review: done (the count line); wait-merge: merged; wait-audit: all QA Audit jobs success (or no such stage)
  1   no MR found for the ref; wait-ci: failed, canceled or skipped; wait-merge: closed; wait-audit: a job did not succeed;
      wait-review: GitLab could not be reached
  2   timeout (wait-ci, wait-merge, wait-audit)
  3   wait-ci: the pipeline is manual (waiting for someone to play a job)
  4   wait-ci: the MR has conflicts with its target branch (printed before any polling)
  5   wait-ci: the MR's head moved while waiting (new push)
  64  usage error
  70  unexpected error

Needs glab logged in; run it from inside the repo checkout, or pass an MR URL.`

const DEFAULT_GRACE_MS = 120_000
const MR_EVENT = "merge_request_event"

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// arguments

interface Args {
  positional: string[]
  values: Map<string, string>
  bools: Set<string>
}

function parseArgs(argv: string[], valueFlags: string[], boolFlags: string[] = []): Args {
  const out: Args = { positional: [], values: new Map(), bools: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (valueFlags.includes(a)) {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      out.values.set(a, v)
    } else if (boolFlags.includes(a)) out.bools.add(a)
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`)
    else out.positional.push(a)
  }
  if (out.positional.length > 1) throw new UsageError(`expected at most one MR ref, got ${out.positional.join(" ")}`)
  return out
}

/** `30s`, `5m`, `1h` (a bare number is seconds) → milliseconds. */
function parseDuration(text: string): number {
  const m = text.trim().match(/^(\d+(?:\.\d+)?)\s*([smh]?)$/i)
  if (!m) throw new UsageError(`bad duration "${text}" (use 30s, 5m or 1h)`)
  const unit = { "": 1000, s: 1000, m: 60_000, h: 3_600_000 }[m[2].toLowerCase() as "" | "s" | "m" | "h"]
  return Math.round(Number(m[1]) * unit)
}

function durationFlag(args: Args, name: string, fallback: string): number {
  return parseDuration(args.values.get(name) ?? fallback)
}

function intervalFlag(args: Args, fallback: string): number {
  return Math.max(1000, durationFlag(args, "--interval", fallback))
}

// ---------------------------------------------------------------------------
// resolving the MR

interface Target {
  /** working directory glab runs in (resolves ":id" refs and branch lookups) */
  cwd: string
  detail: MrDetail
  /** the ref was the working directory's own branch */
  fromCwdBranch: boolean
}

const KEY_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/

async function currentBranch(cwd: string): Promise<string | null> {
  const res = await run("git", ["branch", "--show-current"], { cwd })
  const branch = res.stdout.trim()
  return res.ok && branch ? branch : null
}

/** The MR a ref points at; null (with a line on stderr) when there is none. */
async function resolveTarget(ref: string | undefined): Promise<Target | null> {
  const cwd = process.cwd()
  const fail = (what: string): null => {
    console.error(`cc-mr: no MR found for ${what} (or GitLab could not be reached)`)
    return null
  }
  const byIid = async (project: ProjectRef, iid: number, what: string): Promise<Target | null> => {
    const detail = await getMrDetail(cwd, project, iid)
    return detail ? { cwd, detail, fromCwdBranch: false } : fail(what)
  }
  const bySummary = async (mr: { iid: number; projectId: number } | null, what: string, fromCwdBranch = false): Promise<Target | null> => {
    if (!mr) return fail(what)
    const detail = await getMrDetail(cwd, mr.projectId, mr.iid)
    return detail ? { cwd, detail, fromCwdBranch } : fail(what)
  }

  if (!ref) {
    const branch = await currentBranch(cwd)
    if (!branch) {
      console.error("cc-mr: no ref given and the working directory is not on a branch")
      return null
    }
    return bySummary(await getMrForBranch(cwd, branch), `branch ${branch}`, true)
  }

  const text = ref.trim()
  const parsed = parseMrRef(text) ?? (/^\d+$/.test(text) ? { iid: Number(text), projectPath: null } : null)
  if (parsed) {
    const project: ProjectRef = parsed.projectPath ? encodeURIComponent(parsed.projectPath) : ":id"
    return byIid(project, parsed.iid, text)
  }
  if (KEY_RE.test(text)) {
    const open = await findOpenMrForTicket(cwd, text)
    return bySummary(open ?? (await getMrForBranch(cwd, text)), `ticket ${text}`)
  }
  return bySummary(await getMrForBranch(cwd, text), `branch ${text}`)
}

async function targetFor(args: Args): Promise<Target | null> {
  return resolveTarget(args.positional[0])
}

// ---------------------------------------------------------------------------
// pipeline selection

const TERMINAL = new Set(["success", "failed", "canceled", "skipped", "manual"])

/** The pipeline that decides an MR's CI for its current head SHA. */
class PipelineSelector {
  private mrPipelines: boolean | null = null

  /**
   * Prefer the merge request pipeline for `d.sha`. Fall back to the source
   * branch's push pipeline for the same SHA — at once when the repo never makes
   * MR pipelines, otherwise only once the push pipeline is two minutes old
   * (the MR pipeline has not shown up by then, and the push one is usually
   * `skipped`). A pipeline for another SHA never counts. Null when GitLab could
   * not be reached; `{ pipeline: null }` when there is none (yet).
   */
  async select(cwd: string, d: MrDetail, graceMs = DEFAULT_GRACE_MS): Promise<{ pipeline: PipelineRef | null } | null> {
    const list = await listMrPipelines(cwd, d.projectId, d.iid)
    if (!list) return null
    const mr = list.find((p) => p.source === MR_EVENT && p.sha === d.sha)
    if (mr) return { pipeline: mr }
    const push = list.find((p) => p.sha === d.sha && p.source !== MR_EVENT && p.source !== "parent_pipeline" && p.source !== "pipeline" && p.ref === d.sourceBranch)
    if (!push) return { pipeline: null }
    if (this.mrPipelines === null) {
      if (list.some((p) => p.source === MR_EVENT)) this.mrPipelines = true
      else {
        const any = await projectHasMrPipelines(cwd, d.projectId)
        if (any === null) return null
        this.mrPipelines = any
      }
    }
    if (!this.mrPipelines) return { pipeline: push }
    const age = Date.now() - new Date(push.createdAt).getTime()
    return { pipeline: age >= graceMs ? push : null }
  }
}

// ---------------------------------------------------------------------------
// shared bits

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** stderr progress, at most one line a minute. */
function progressLogger(): (msg: string) => void {
  let last = 0
  return (msg) => {
    const now = Date.now()
    if (last && now - last < 60_000) return
    last = now
    console.error(`cc-mr: ${msg}`)
  }
}

const short = (sha: string) => sha.slice(0, 8)
const UNREACHABLE = "(GitLab could not be reached)"

function elapsed(startMs: number): string {
  const s = Math.round((Date.now() - startMs) / 1000)
  return s < 120 ? `${s}s` : `${Math.round(s / 60)}m`
}

/** Warn when the working directory's HEAD is not the commit the MR is at. */
async function warnIfLocalHeadDiffers(t: Target): Promise<void> {
  if (!t.fromCwdBranch) return
  const res = await run("git", ["rev-parse", "HEAD"], { cwd: t.cwd })
  const head = res.stdout.trim()
  if (res.ok && head && head !== t.detail.sha) {
    console.error(`cc-mr: local HEAD ${short(head)} differs from the MR's head ${short(t.detail.sha)}; waiting on the MR's`)
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

/** Last `lines` lines of a job log: ANSI and carriage-return progress stripped, lines cut to 200 characters. */
function tailLog(raw: string, lines = 40): string[] {
  const clean = raw
    .replace(ANSI_RE, "")
    .split("\n")
    .map((l) => l.replace(/\r+$/, "").split("\r").pop() ?? "")
    .map((l) => (l.length > 200 ? `${l.slice(0, 197)}...` : l))
  return clean.filter((l) => l.trim() !== "").slice(-lines)
}

// ---------------------------------------------------------------------------
// status

interface StatusReport {
  iid: number
  title: string
  url: string
  state: string
  draft: boolean
  sha: string
  sourceBranch: string
  targetBranch: string
  pipeline: { id: number; status: string; sha: string; source: string; url: string } | null
  detailedMergeStatus: string | null
  hasConflicts: boolean
  blockingDiscussionsResolved: boolean | null
  approvals: MrApprovals | null
  threads: { open: number; human: number; bot: number; newestHumanAge: string | null; items: ThreadSummary[] } | null
  jira: { key: string; status: string } | null
}

function fmtApprovals(a: MrApprovals | null): string {
  if (!a) return "?"
  const got = a.required - a.left
  return `${got}/${a.required}${a.by.length ? ` (${a.by.join(", ")})` : ""}`
}

function fmtThreads(t: StatusReport["threads"]): string {
  if (!t) return "?"
  if (t.open === 0) return "0"
  const parts: string[] = []
  if (t.human) parts.push(`${t.human} human${t.newestHumanAge ? ` ${t.newestHumanAge}` : ""}`)
  if (t.bot) parts.push(`${t.bot} bot`)
  return `${t.open} open (${parts.join(", ")})`
}

function fmtStatus(r: StatusReport): string {
  const ci = r.pipeline ? `${r.pipeline.status}(${short(r.pipeline.sha)})` : "none"
  const parts = [
    `!${r.iid}`,
    r.state,
    `draft=${r.draft ? "yes" : "no"}`,
    `sha=${short(r.sha)}`,
    `ci=${ci}`,
    `merge=${r.detailedMergeStatus ?? "?"}`,
    `conflicts=${r.hasConflicts ? "yes" : "no"}`,
    `approvals=${fmtApprovals(r.approvals)}`,
    `threads=${fmtThreads(r.threads)}`,
  ]
  if (r.jira) parts.push(`jira=${r.jira.status}`)
  return parts.join(" ")
}

async function jiraStatus(branch: string): Promise<StatusReport["jira"]> {
  const key = ticketKeyFromBranch(branch)
  if (!key) return null
  try {
    const status = (await getTicketsByKeys([key])).get(key)?.status
    return status ? { key, status } : null
  } catch {
    return null
  }
}

async function cmdStatus(argv: string[]): Promise<number> {
  const args = parseArgs(argv, [], ["--json"])
  const t = await targetFor(args)
  if (!t) return 1
  const d = t.detail
  const [selection, approvals, discussions, jira] = await Promise.all([
    new PipelineSelector().select(t.cwd, d),
    getMrApprovals(t.cwd, d.projectId, d.iid),
    fetchDiscussions(t.cwd, d.projectId, d.iid),
    jiraStatus(d.sourceBranch),
  ])
  // a failed pipeline lookup falls back to GitLab's own head pipeline (its sha shows when it is stale)
  const pipeline = selection ? selection.pipeline : d.headPipeline

  let threads: StatusReport["threads"] = null
  if (discussions) {
    const items = threadsFromDiscussions(discussions)
    const humans = items.filter((x) => !x.isBot)
    const newest = humans.reduce<ThreadSummary | null>((a, b) => (a && a.updatedAt > b.updatedAt ? a : b), null)
    threads = { open: items.length, human: humans.length, bot: items.length - humans.length, newestHumanAge: newest ? ageOf(newest.updatedAt) : null, items }
  }

  const report: StatusReport = {
    iid: d.iid,
    title: d.title,
    url: d.url,
    state: d.state,
    draft: d.draft,
    sha: d.sha,
    sourceBranch: d.sourceBranch,
    targetBranch: d.targetBranch,
    pipeline: pipeline ? { id: pipeline.id, status: pipeline.status, sha: pipeline.sha, source: pipeline.source, url: pipeline.url } : null,
    detailedMergeStatus: d.detailedMergeStatus,
    hasConflicts: d.hasConflicts,
    blockingDiscussionsResolved: d.blockingDiscussionsResolved,
    approvals,
    threads,
    jira,
  }
  console.log(args.bools.has("--json") ? JSON.stringify(report) : fmtStatus(report))
  return 0
}

// ---------------------------------------------------------------------------
// wait-ci

/** Print each failed job (up to 3) with the tail of its log. */
async function printFailedJobs(t: Target, pipeline: PipelineRef): Promise<void> {
  const jobs = await listPipelineJobs(t.cwd, t.detail.projectId, pipeline.id, "failed")
  if (!jobs) {
    console.log("could not list the failed jobs")
    return
  }
  const failed = jobs.filter((j) => !j.allowFailure)
  if (failed.length === 0) console.log("no failed jobs in the pipeline (a pipeline-level failure or a downstream one)")
  for (const job of failed.slice(0, 3)) {
    console.log(`${job.stage} / ${job.name}`)
    const trace = await getJobTrace(t.cwd, t.detail.projectId, job.id)
    const lines = trace ? tailLog(trace) : []
    if (lines.length === 0) console.log("  (no log available)")
    for (const line of lines) console.log(`  ${line}`)
  }
  if (failed.length > 3) console.log(`... and ${failed.length - 3} more failed job${failed.length - 3 === 1 ? "" : "s"} (logs not fetched)`)
}

/** One line naming the manual jobs a `manual` pipeline is held by (blocking ones when there are any). */
async function printManualJobs(t: Target, pipeline: PipelineRef): Promise<void> {
  const jobs = await listPipelineJobs(t.cwd, t.detail.projectId, pipeline.id, "manual")
  if (!jobs) {
    console.log("waiting on manual jobs: (could not list them)")
    return
  }
  const blocking = jobs.filter((j) => !j.allowFailure)
  const named = (blocking.length ? blocking : jobs).map((j) => `${j.stage} / ${j.name}`)
  if (named.length === 0) return
  const more = named.length > 6 ? ` (+${named.length - 6} more)` : ""
  console.log(`waiting on manual jobs: ${named.slice(0, 6).join(", ")}${more}`)
}

async function cmdWaitCi(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["--timeout", "--interval"])
  const timeoutMs = durationFlag(args, "--timeout", "45m")
  const intervalMs = intervalFlag(args, "30s")
  const t = await targetFor(args)
  if (!t) return 1

  if (t.detail.state === "opened" && t.detail.hasConflicts) {
    console.log(`conflicts ${t.detail.targetBranch}`)
    return 4
  }
  await warnIfLocalHeadDiffers(t)

  const sha = t.detail.sha
  const selector = new PipelineSelector()
  const progress = progressLogger()
  const start = Date.now()
  const deadline = start + timeoutMs
  let first = true
  let lastState = "unknown"
  let lastUrl: string | null = null
  let lastOk = true

  for (;;) {
    const d = first ? t.detail : await getMrDetail(t.cwd, t.detail.projectId, t.detail.iid)
    first = false
    const selection = d ? await selector.select(t.cwd, d) : null
    lastOk = d !== null && selection !== null
    if (d && d.sha !== sha) {
      console.log(`head moved ${short(sha)}→${short(d.sha)}`)
      return 5
    }
    if (d && selection) {
      const p = selection.pipeline
      lastState = p?.status ?? "none"
      lastUrl = p?.url ?? null
      if (p && TERMINAL.has(p.status)) {
        switch (p.status) {
          case "success":
            console.log(`success ${p.url}`)
            return 0
          case "manual":
            await printManualJobs(t, p)
            console.log(`manual ${p.url}`)
            return 3
          case "failed":
            await printFailedJobs(t, p)
            console.log(`failed ${p.url}`)
            return 1
          default:
            console.log(`${p.status} ${p.url}`)
            return 1
        }
      }
      progress(`!${t.detail.iid} ${short(sha)}: pipeline ${lastState}${p ? ` ${p.url}` : ""} (${elapsed(start)})`)
    } else {
      progress(`!${t.detail.iid}: GitLab could not be reached, retrying (${elapsed(start)})`)
    }
    const left = deadline - Date.now()
    if (left <= 0) break
    await sleep(Math.min(intervalMs, left))
  }
  console.log(`timeout ${lastState} ${lastUrl ?? "none"}${lastOk ? "" : ` ${UNREACHABLE}`}`)
  return 2
}

// ---------------------------------------------------------------------------
// wait-review

const isCodeant = (n: GlabNote) => /codeant/i.test(n.author?.username ?? "") || /codeant/i.test(n.author?.name ?? "")
const isCodeantDone = (n: GlabNote) => /CodeAnt AI finished reviewing your PR./i.test(n.body) || /✅ Reviewed your PR/i.test(n.body)
/**
 * CodeAnt's current Review Status table writes a row per review, e.g.
 * "✅&nbsp; `#6447a` Incremental review completed | `bf15364` | …", which the
 * two phrases above never match. A completed row for the head commit counts too.
 */
function isCodeantRowDone(n: GlabNote, headSha: string): boolean {
  const sha7 = headSha.slice(0, 7)
  return n.body
    .replace(/&nbsp;/g, " ")
    .split("\n")
    .some((line) => line.includes(`\`${sha7}\``) && /✅.*(review completed|reviewed your PR)/i.test(line))
}
/** CodeAnt's completion comment and its in-place "Review Status" table: noise, not a thread to triage. */
const isCodeantStatus = (n: GlabNote) => isCodeant(n) && (isCodeantDone(n) || /Review Status/i.test(n.body))
const noteTime = (n: GlabNote) => new Date(n.updated_at ?? n.created_at).getTime()

/** CodeAnt activity on the MR since the head commit: has it finished, has it shown up at all. */
function codeantActivity(discussions: GlabDiscussion[], sinceMs: number, headSha: string): { done: boolean; seen: boolean } {
  let done = false
  let seen = false
  for (const d of discussions) {
    for (const n of d.notes) {
      if (!isCodeant(n) || !(noteTime(n) >= sinceMs)) continue
      seen = true
      if (isCodeantDone(n) || isCodeantRowDone(n, headSha)) done = true
    }
  }
  return { done, seen }
}

interface OpenComment {
  discussion_id: string
  author: string
  is_bot: boolean
  resolvable: boolean
  notes: number
  last_author: string
  /** newest non-system note in the discussion */
  updated_at: string
  /** updated_at is at or after the head commit: new (or edited in place) since the last push */
  since_head: boolean
  file: string | null
  line: number | null
  body: string
  /** body was cut to BODY_CUT characters (old bot summary comment) */
  truncated?: true
}

const BODY_CUT = 300

/** Babysit Step 3's rule: first note not a system note, not CodeAnt's status noise, not resolved. Plain comments count. */
function openComments(discussions: GlabDiscussion[], sinceMs: number, full: boolean): OpenComment[] {
  const out: OpenComment[] = []
  for (const d of discussions) {
    const first = d.notes[0]
    if (!first || first.system || isCodeantStatus(first) || first.resolved) continue
    const human = d.notes.filter((n) => !n.system)
    const last = human[human.length - 1] ?? first
    const newest = human.reduce((a, b) => (noteTime(b) > noteTime(a) ? b : a), first)
    const updatedAt = newest.updated_at ?? newest.created_at
    const sinceHead = new Date(updatedAt).getTime() >= sinceMs
    const pos = first.position
    const resolvable = d.notes.some((n) => n.resolvable)
    const isBot = isBotAuthor(first.author.username, first.author.name)
    // an old bot summary comment (never resolvable, not touched since the head commit) costs 300 characters, not its full body
    const cut = !full && isBot && !resolvable && !sinceHead && first.body.length > BODY_CUT
    out.push({
      discussion_id: d.id,
      author: first.author.name || first.author.username || "unknown",
      is_bot: isBot,
      resolvable,
      notes: human.length,
      last_author: last.author.name || last.author.username || "unknown",
      updated_at: updatedAt,
      since_head: sinceHead,
      file: pos?.new_path ?? pos?.old_path ?? null,
      line: pos?.new_line ?? pos?.old_line ?? null,
      body: cut ? first.body.slice(0, BODY_CUT) : first.body,
      ...(cut ? { truncated: true as const } : {}),
    })
  }
  return out
}

async function cmdWaitReview(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["--max", "--interval"], ["--full"])
  const maxMs = durationFlag(args, "--max", "5m")
  const intervalMs = intervalFlag(args, "30s")
  const t = await targetFor(args)
  if (!t) return 1
  const d = t.detail

  const progress = progressLogger()
  const start = Date.now()
  const deadline = start + maxMs
  let sinceMs: number | null = null
  let discussions: GlabDiscussion[] | null = null
  let codeant = { done: false, seen: false }
  let polls = 0

  for (;;) {
    if (sinceMs === null) {
      const iso = await getCommitTime(t.cwd, d.projectId, d.sha)
      if (iso) sinceMs = new Date(iso).getTime()
    }
    const fetched = sinceMs === null ? null : await fetchDiscussions(t.cwd, d.projectId, d.iid)
    if (fetched && sinceMs !== null) {
      discussions = fetched
      codeant = codeantActivity(fetched, sinceMs, d.sha)
      // babysit-branch Step 2: CodeAnt done; or none seen after 2 polls; or 10 polls
      if (codeant.done || (!codeant.seen && polls >= 2) || polls >= 10) break
      progress(`!${d.iid}: waiting on review comments${codeant.seen ? " (CodeAnt reviewing)" : ""} (${elapsed(start)})`)
    } else {
      progress(`!${d.iid}: GitLab could not be reached, retrying (${elapsed(start)})`)
    }
    const left = deadline - Date.now()
    if (left <= 0) break
    await sleep(Math.min(intervalMs, left))
    polls++
  }

  if (!discussions) {
    console.log(`GitLab could not be reached: no review comments read for !${d.iid}`)
    return 1
  }
  if (codeant.seen && !codeant.done) console.error("cc-mr: CodeAnt had not finished when the wait ended; its comments may still be arriving")
  const open = openComments(discussions, sinceMs ?? 0, args.bools.has("--full"))
  for (const c of open) console.log(JSON.stringify(c))
  const threads = open.filter((c) => c.resolvable).length
  const general = open.filter((c) => !c.resolvable)
  console.log(`${open.length} open: ${threads} threads, ${general.length} general (${general.filter((c) => c.since_head).length} new since head)`)
  return 0
}

// ---------------------------------------------------------------------------
// wait-merge, wait-audit

const AUDIT_STAGE = "QA Audit"
const ACTIVE_JOB = new Set(["pending", "running", "waiting_for_resource", "preparing", "scheduled"])

async function cmdWaitMerge(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["--timeout", "--interval"])
  const timeoutMs = durationFlag(args, "--timeout", "20m")
  const intervalMs = intervalFlag(args, "10s")
  const t = await targetFor(args)
  if (!t) return 1

  const progress = progressLogger()
  const start = Date.now()
  const deadline = start + timeoutMs
  let latest: MrDetail = t.detail
  let first = true
  let lastOk = true

  for (;;) {
    const d = first ? t.detail : await getMrDetail(t.cwd, t.detail.projectId, t.detail.iid)
    first = false
    lastOk = d !== null
    if (d) {
      latest = d
      if (d.state === "merged") {
        console.log("merged")
        return 0
      }
      if (d.state === "closed") {
        console.log("closed")
        return 1
      }
      progress(`!${d.iid}: still open, ${d.detailedMergeStatus ?? "?"} ci=${d.headPipeline?.status ?? "none"} (${elapsed(start)})`)
    } else {
      progress(`!${t.detail.iid}: GitLab could not be reached, retrying (${elapsed(start)})`)
    }
    const left = deadline - Date.now()
    if (left <= 0) break
    await sleep(Math.min(intervalMs, left))
  }

  const pipeline = latest.headPipeline
  if (pipeline) {
    const jobs = await listPipelineJobs(t.cwd, latest.projectId, pipeline.id)
    const notRun = (jobs ?? []).filter((j) => j.stage === AUDIT_STAGE && j.status === "manual")
    if (notRun.length) console.log(`${AUDIT_STAGE} jobs not run: ${notRun.map((j) => j.name).join(", ")}`)
  }
  console.log(`opened ${latest.detailedMergeStatus ?? "?"} ci=${pipeline?.status ?? "none"}${lastOk ? "" : ` ${UNREACHABLE}`}`)
  return 2
}

async function cmdWaitAudit(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["--timeout", "--interval"])
  const timeoutMs = durationFlag(args, "--timeout", "3m")
  const intervalMs = intervalFlag(args, "10s")
  const t = await targetFor(args)
  if (!t) return 1

  const progress = progressLogger()
  const start = Date.now()
  const deadline = start + timeoutMs
  let first = true
  let jobs: PipelineJob[] | null = null
  let noPipeline = false
  let lastOk = true

  for (;;) {
    const d = first ? t.detail : await getMrDetail(t.cwd, t.detail.projectId, t.detail.iid)
    first = false
    lastOk = d !== null
    noPipeline = false
    if (d) {
      if (!d.headPipeline) noPipeline = true
      else {
        const all = await listPipelineJobs(t.cwd, d.projectId, d.headPipeline.id)
        lastOk = all !== null
        if (all) {
          jobs = all.filter((j) => j.stage === AUDIT_STAGE)
          if (!jobs.some((j) => ACTIVE_JOB.has(j.status))) break
          progress(`!${d.iid}: ${jobs.filter((j) => ACTIVE_JOB.has(j.status)).length} ${AUDIT_STAGE} job(s) still running (${elapsed(start)})`)
        }
      }
    }
    if (!lastOk) progress(`!${t.detail.iid}: GitLab could not be reached, retrying (${elapsed(start)})`)
    const left = deadline - Date.now()
    if (left <= 0) {
      const done = jobs?.filter((j) => j.status === "success").length ?? 0
      for (const j of jobs ?? []) console.log(`${j.name} ${j.status}`)
      const why = !jobs ? (noPipeline && lastOk ? "no pipeline yet" : "no job data") : "still running"
      console.log(`audit ${jobs ? `${done}/${jobs.length}` : "?/?"} success (timeout: ${why}${lastOk ? "" : ` ${UNREACHABLE}`})`)
      return 2
    }
    await sleep(Math.min(intervalMs, left))
  }

  if (!jobs || jobs.length === 0) {
    console.log("no QA Audit stage")
    return 0
  }
  const ok = jobs.filter((j) => j.status === "success").length
  for (const j of jobs) console.log(`${j.name} ${j.status}`)
  console.log(`audit ${ok}/${jobs.length} success`)
  return ok === jobs.length ? 0 : 1
}

// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(USAGE)
    return 0
  }
  if (rest.includes("-h") || rest.includes("--help")) {
    console.log(USAGE)
    return 0
  }
  try {
    switch (cmd) {
      case "status":
        return await cmdStatus(rest)
      case "wait-ci":
        return await cmdWaitCi(rest)
      case "wait-review":
        return await cmdWaitReview(rest)
      case "wait-merge":
        return await cmdWaitMerge(rest)
      case "wait-audit":
        return await cmdWaitAudit(rest)
      default:
        throw new UsageError(`unknown command ${cmd}`)
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`cc-mr: ${err.message} (cc-mr --help for usage and exit codes)`)
      return 64
    }
    console.error(`cc-mr: unexpected error: ${err instanceof Error ? err.message : String(err)}`)
    return 70
  }
}

process.exit(await main(process.argv.slice(2)))
