/**
 * cc-jira — the routine Jira steps of the ticket workflow as single idempotent
 * commands: start a ticket, put it in the active sprint, set the Test Lead,
 * mark it as passing QA, link its merge request, and a compact view.
 *
 *   bun run src/cli/jira.ts <command> <KEY> …   (wrapped by skills/cc-jira/cc-jira)
 *
 * Every command reads the ticket first and writes only what differs, so a
 * second run writes nothing. Credentials are $JIRA_EMAIL / $JIRA_API_TOKEN and
 * nothing else (src/data/jira.ts); no output here ever contains them.
 */
import { config } from "../config.ts"
import {
  JiraHttpError,
  JiraNetworkError,
  adfText,
  jiraCredsStatus,
  jiraRequest,
  redact,
} from "../data/jira.ts"

const USAGE = `usage: cc-jira <command> <KEY> [options]
  KEY: a Jira key (LW-123); a branch name containing one works too

  cc-jira view <KEY> [--json]
      read-only: key, type, summary, status, assignee, sprint, Test Lead, labels, parent, links
  cc-jira start <KEY> [--dry-run] [--json]
      assign to the user, add to the active sprint, move to In Progress (each step skipped when already so)
  cc-jira sprint <KEY> [--dry-run] [--json]
      add to the active sprint when not in it, then read it back to confirm
  cc-jira qa-start <KEY> [--dry-run] [--json]
      set Test Lead to the user when it is empty or someone else; changes nothing else
  cc-jira pass-qa <KEY> [--dry-run] [--json]
      move to Ready For Deployment and comment "Passed QA." (the pass-qa skill's two steps)
  cc-jira link-mr <KEY> <merge-request-url> [--dry-run] [--json]
      put the URL on the description's "Merge Request" (or "Merge Request: TBD") line; skipped when a "Merge Request: <url>" is
      already there, or the description has no such line

Credentials: $JIRA_EMAIL and $JIRA_API_TOKEN from the environment, the site from jira.baseUrl / $JIRA_BASE_URL.
The user is user.jiraAccountId / user.name from config.json. Sprint: tickets of jira.sprintBoardProject (LW) join the
active sprint of board jira.sprintBoardId (595); other projects join their own open sprint
(project = X AND sprint in openSprints()).

--dry-run does the reads and prints each write it would make (method, path, body); it sends none.
--json prints one JSON object (steps, resulting state, error) instead of lines. Both go after the ticket key.
Transitions are looked up on the ticket, never hard-coded. If the target status is not reachable, the available
transitions are listed, nothing is changed and the exit code is 2. A step that fails stops the command and says which
steps were already applied.

exit codes
  0   done, or nothing to change (also --dry-run)
  1   a Jira request failed (HTTP error other than 401/403 and the ticket read's 404, or no answer); also a sprint
      that cannot be chosen (several active sprints) or a write that read back wrong
  2   the target status is not reachable from the ticket's status; the available transitions are printed
  3   $JIRA_EMAIL, $JIRA_API_TOKEN, the Jira site or user.jiraAccountId is not set (one line says which)
  4   the ticket does not exist (or the account cannot see it)
  5   Jira refused the credentials or the permission (401 / 403)
  6   sprint: the board has no active sprint (start skips the sprint step and goes on)
  64  usage error
  70  unexpected error`

const IN_PROGRESS = "In Progress"
const READY_FOR_DEPLOYMENT = "Ready For Deployment"
const PASSED_QA = "Passed QA."

class UsageError extends Error {}
/** A failure with its own exit code and message. */
class Fail extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

// ---------------------------------------------------------------------------
// arguments

interface Args {
  positional: string[]
  dryRun: boolean
  json: boolean
}

function parseArgs(argv: string[], allowDryRun: boolean): Args {
  const out: Args = { positional: [], dryRun: false, json: false }
  for (const a of argv) {
    if (a === "--json") out.json = true
    else if (a === "--dry-run" && allowDryRun) out.dryRun = true
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`)
    else out.positional.push(a)
  }
  return out
}

/** `LW-123` from a key or a branch name containing one. */
function ticketKey(text: string | undefined): string {
  const m = (text ?? "").toUpperCase().match(/[A-Z][A-Z0-9]+-\d+/)
  if (!m) throw new UsageError(text ? `no Jira key in "${text}"` : "missing ticket key")
  return m[0]
}

// ---------------------------------------------------------------------------
// reading a ticket

interface User {
  id: string
  name: string
}

interface SprintRef {
  id: number
  name: string
  state: string
}

interface Issue {
  key: string
  summary: string
  type: string
  status: string
  assignee: User | null
  sprints: SprintRef[]
  testLeads: User[]
  /** the Test Lead field holds a list, not a single user */
  testLeadIsList: boolean
  labels: string[]
  parent: string | null
  links: string[]
  /** ADF document, null when empty */
  description: unknown
}

interface RawUser {
  accountId?: string
  displayName?: string
}

function toUser(u: RawUser | null | undefined): User | null {
  return u?.accountId ? { id: u.accountId, name: u.displayName ?? u.accountId } : null
}

interface RawIssue {
  key: string
  fields: Record<string, unknown>
}

async function readIssue(key: string): Promise<Issue> {
  const cfg = config().jira
  const fields = ["summary", "status", "issuetype", "assignee", cfg.sprintField, cfg.testLeadField, "labels", "parent", "issuelinks", "description"]
  let raw: RawIssue
  try {
    raw = (await jiraRequest("GET", `/rest/api/3/issue/${key}?fields=${fields.join(",")}`)).data as RawIssue
  } catch (err) {
    if (err instanceof JiraHttpError && err.status === 404) throw new Fail(4, `${key}: not found (or this account cannot see it)`)
    throw err
  }
  const f = raw.fields
  const testLeadRaw = f[cfg.testLeadField]
  const parent = f.parent as { key: string; fields?: { summary?: string; issuetype?: { name?: string } } } | null | undefined
  const links = ((f.issuelinks ?? []) as {
    type: { inward: string; outward: string }
    inwardIssue?: { key: string; fields?: { status?: { name?: string } } }
    outwardIssue?: { key: string; fields?: { status?: { name?: string } } }
  }[]).map((l) => {
    const other = l.outwardIssue ?? l.inwardIssue
    const verb = l.outwardIssue ? l.type.outward : l.type.inward
    return `${verb} ${other?.key ?? "?"}${other?.fields?.status?.name ? ` (${other.fields.status.name})` : ""}`
  })
  return {
    key: raw.key,
    summary: String(f.summary ?? ""),
    type: (f.issuetype as { name?: string } | undefined)?.name ?? "?",
    status: (f.status as { name?: string } | undefined)?.name ?? "?",
    assignee: toUser(f.assignee as RawUser | null),
    sprints: ((f[cfg.sprintField] ?? []) as SprintRef[]).map((s) => ({ id: s.id, name: s.name, state: s.state })),
    testLeads: (Array.isArray(testLeadRaw) ? testLeadRaw : [testLeadRaw]).map((u) => toUser(u as RawUser | null)).filter((u): u is User => u !== null),
    testLeadIsList: Array.isArray(testLeadRaw),
    labels: (f.labels ?? []) as string[],
    parent: parent ? `${parent.key}${parent.fields?.summary ? ` ${parent.fields.summary}` : ""}${parent.fields?.issuetype?.name ? ` (${parent.fields.issuetype.name})` : ""}` : null,
    links,
    description: f.description ?? null,
  }
}

/** The merge request URL on a `Merge Request: <url>` line of the description, if any. */
function mrUrlOf(description: unknown): string | null {
  return adfText(description).match(/Merge Request:\s*(https?:\/\/\S+)/i)?.[1] ?? null
}

const activeSprints = (issue: Issue) => issue.sprints.filter((s) => s.state === "active")

function sprintLabel(issue: Issue): string {
  return issue.sprints.length === 0 ? "none" : issue.sprints.map((s) => (s.state === "active" ? s.name : `${s.name} (${s.state})`)).join(", ")
}

function resultState(issue: Issue): string {
  const act = activeSprints(issue)
  return [
    issue.status,
    `assignee ${issue.assignee?.name ?? "none"}`,
    `sprint ${act.length ? act.map((s) => s.name).join(", ") : "none"}`,
    `test lead ${issue.testLeads.length ? issue.testLeads.map((u) => u.name).join(", ") : "none"}`,
  ].join(" · ")
}

// ---------------------------------------------------------------------------
// the user, the sprint, the transitions

interface Me {
  id: string
  name: string
}

function me(): Me {
  const u = config().user
  if (!u.jiraAccountId) throw new Fail(3, "user.jiraAccountId is not set in config.json")
  return { id: u.jiraAccountId, name: u.name }
}

interface TargetSprint {
  sprint: SprintRef
  note?: string
}

/** The sprint a ticket of this project joins, or null when there is none (see USAGE for the rule). */
async function activeSprintFor(projectKey: string): Promise<TargetSprint | null> {
  const cfg = config().jira
  if (projectKey === cfg.sprintBoardProject) {
    const data = (await jiraRequest("GET", `/rest/agile/1.0/board/${cfg.sprintBoardId}/sprint?state=active`)).data as { values?: SprintRef[] }
    const list = data.values ?? []
    if (list.length === 0) return null
    const [first] = list
    return {
      sprint: { id: first.id, name: first.name, state: first.state },
      note: list.length > 1 ? `board ${cfg.sprintBoardId} has ${list.length} active sprints (${list.map((s) => s.name).join(", ")}); using the first` : undefined,
    }
  }
  // Same rule as the start-ticket skill: the open sprint any issue of the project already carries.
  const jql = encodeURIComponent(`project = ${projectKey} AND sprint in openSprints() ORDER BY updated DESC`)
  const data = (await jiraRequest("GET", `/rest/api/3/search/jql?jql=${jql}&fields=${cfg.sprintField}&maxResults=50`)).data as {
    issues?: { fields: Record<string, SprintRef[] | null> }[]
  }
  const found = new Map<number, SprintRef>()
  for (const issue of data.issues ?? []) {
    for (const s of issue.fields[cfg.sprintField] ?? []) if (s.state === "active") found.set(s.id, { id: s.id, name: s.name, state: s.state })
  }
  if (found.size === 0) return null
  if (found.size > 1) throw new Fail(1, `sprint: ${projectKey} has ${found.size} active sprints (${[...found.values()].map((s) => s.name).join(", ")}); cannot choose one`)
  return { sprint: [...found.values()][0] }
}

interface Transition {
  id: string
  name: string
  to: string
}

/** The transition that lands on `target`, or a Fail(2) listing the ones available. Reads only. */
async function findTransition(issue: Issue, target: string): Promise<Transition> {
  const data = (await jiraRequest("GET", `/rest/api/3/issue/${issue.key}/transitions`)).data as {
    transitions?: { id: string; name: string; to: { name: string } }[]
  }
  const all = (data.transitions ?? []).map((t) => ({ id: t.id, name: t.name, to: t.to.name }))
  const hit = all.find((t) => t.to.toLowerCase() === target.toLowerCase())
  if (hit) return hit
  const available = all.length ? all.map((t) => `${t.name} → ${t.to}`).join("; ") : "none"
  throw new Fail(2, `status: cannot reach "${target}" from "${issue.status}"; available transitions: ${available}`)
}

// ---------------------------------------------------------------------------
// running a command: step lines, dry-run, what was applied

type StepKind = "applied" | "already" | "skipped" | "would" | "failed"

/** The run in progress, so a failure anywhere can say what was already applied. */
let activeRun: Run | null = null

class Run {
  readonly steps: { step: string; kind: StepKind; text: string }[] = []
  readonly writes: { step: string; method: string; path: string; shown: string; printed: boolean }[] = []
  private pending: string[] = []
  private applied: string[] = []
  private current: string | null = null
  note: string | null = null

  constructor(
    readonly key: string,
    readonly opts: Args,
  ) {
    activeRun = this
  }

  /** The steps this run will write, in order; used to say what was left undone on a failure. */
  plan(steps: string[]): void {
    this.pending = steps
  }

  say(step: string, kind: StepKind, text: string): void {
    this.steps.push({ step, kind, text })
    if (this.opts.json) return
    console.log(`${step}: ${text}`)
    // Under --dry-run the write the step would make goes right under its line.
    for (const w of this.writes.filter((w) => w.step === step && !w.printed)) {
      w.printed = true
      if (this.opts.dryRun) console.log(`  [dry-run] ${w.method} ${w.path} ${w.shown}`)
    }
  }

  /** One write: sent, or only printed under --dry-run. `show` replaces the body in the dry-run line. */
  async write(step: string, method: string, path: string, body: unknown, show?: string): Promise<void> {
    this.current = step
    const shown = show ?? JSON.stringify(body)
    this.writes.push({ step, method, path, shown, printed: false })
    if (this.opts.dryRun) {
      this.current = null
      return
    }
    await jiraRequest(method, path, body)
    this.pending = this.pending.filter((s) => s !== step)
    this.applied.push(step)
    this.current = null
  }

  /** The step whose write was in flight (or refused) when the command stopped; null when no write had started. */
  get failingStep(): string | null {
    return this.current
  }

  /** The lines that go with a failure: which steps were already applied, which were not. */
  failureNotes(): string {
    if (this.opts.dryRun) return "dry run: nothing was changed"
    if (this.applied.length === 0) return "nothing was changed"
    const left = this.pending.filter((s) => s !== this.current)
    return `already applied: ${this.applied.join(", ")}${left.length ? `; not applied: ${left.join(", ")}` : ""}`
  }

  get wrote(): boolean {
    return !this.opts.dryRun && this.writes.length > 0
  }

  /** The closing line and (with --json) the object. */
  finish(issue: Issue, extra?: string): number {
    const head = `${this.key} — ${issue.summary.length > 60 ? `${issue.summary.slice(0, 59)}…` : issue.summary}`
    const tail = this.opts.dryRun
      ? this.writes.length
        ? `dry run: ${this.writes.length} write${this.writes.length === 1 ? "" : "s"} not sent`
        : "nothing to change, no writes made"
      : this.writes.length
        ? `${this.writes.length} write${this.writes.length === 1 ? "" : "s"} made`
        : "nothing to change, no writes made"
    const line = `${head}: ${resultState(issue)}${extra ? ` · ${extra}` : ""} (${tail})`
    if (this.opts.json) {
      console.log(
        JSON.stringify({
          ok: true,
          key: this.key,
          dryRun: this.opts.dryRun,
          steps: this.steps,
          writes: this.writes.map((w) => (this.opts.dryRun ? { method: w.method, path: w.path, body: w.shown } : { method: w.method, path: w.path })),
          state: { summary: issue.summary, status: issue.status, assignee: issue.assignee?.name ?? null, sprints: issue.sprints, testLead: issue.testLeads.map((u) => u.name), mr: mrUrlOf(issue.description) },
        }),
      )
    } else console.log(line)
    return 0
  }
}

// ---------------------------------------------------------------------------
// commands

async function cmdView(argv: string[]): Promise<number> {
  const args = parseArgs(argv, false)
  if (args.positional.length !== 1) throw new UsageError("view takes one ticket key")
  const key = ticketKey(args.positional[0])
  const issue = await readIssue(key)
  const mr = mrUrlOf(issue.description)
  if (args.json) {
    console.log(
      JSON.stringify({
        key: issue.key,
        type: issue.type,
        summary: issue.summary,
        status: issue.status,
        assignee: issue.assignee?.name ?? null,
        sprints: issue.sprints,
        testLead: issue.testLeads.map((u) => u.name),
        labels: issue.labels,
        testPlanReviewed: issue.labels.includes("test_plan_reviewed"),
        parent: issue.parent,
        links: issue.links,
        mr,
      }),
    )
    return 0
  }
  console.log(`${issue.key}  ${issue.type}  ${issue.summary}`)
  console.log(`status: ${issue.status} · assignee: ${issue.assignee?.name ?? "none"} · sprint: ${sprintLabel(issue)}`)
  console.log(`test lead: ${issue.testLeads.length ? issue.testLeads.map((u) => u.name).join(", ") : "none"} · labels: ${issue.labels.length ? issue.labels.join(", ") : "none"}${issue.labels.includes("test_plan_reviewed") ? " (test plan reviewed)" : ""}`)
  console.log(`parent: ${issue.parent ?? "none"}`)
  console.log(`links: ${[...issue.links, ...(mr ? [`MR ${mr}`] : [])].join("; ") || "none"}`)
  return 0
}

/** assignee step: already Daniel, or assign. */
async function assigneeStep(run: Run, issue: Issue, user: Me): Promise<void> {
  if (issue.assignee?.id === user.id) {
    run.say("assignee", "already", `already ${issue.assignee.name}`)
    return
  }
  await run.write("assignee", "PUT", `/rest/api/3/issue/${issue.key}/assignee`, { accountId: user.id })
  run.say("assignee", run.opts.dryRun ? "would" : "applied", `${run.opts.dryRun ? "would assign" : "assigned"} to ${user.name}${issue.assignee ? ` (was ${issue.assignee.name})` : " (was unassigned)"}`)
}

async function sprintStep(run: Run, issue: Issue, target: TargetSprint): Promise<void> {
  if (target.note) run.say("sprint", "skipped", `note: ${target.note}`)
  if (issue.sprints.some((s) => s.id === target.sprint.id)) {
    run.say("sprint", "already", `already in ${target.sprint.name}`)
    return
  }
  await run.write("sprint", "POST", `/rest/agile/1.0/sprint/${target.sprint.id}/issue`, { issues: [issue.key] })
  run.say("sprint", run.opts.dryRun ? "would" : "applied", `${run.opts.dryRun ? "would add" : "added"} to ${target.sprint.name}`)
}

async function transitionStep(run: Run, issue: Issue, target: string, transition: Transition | null): Promise<void> {
  if (!transition) {
    run.say("status", "already", `already ${issue.status}`)
    return
  }
  await run.write("status", "POST", `/rest/api/3/issue/${issue.key}/transitions`, { transition: { id: transition.id } })
  run.say("status", run.opts.dryRun ? "would" : "applied", `${run.opts.dryRun ? "would move " : ""}${issue.status} → ${target}`)
}

async function cmdStart(argv: string[]): Promise<number> {
  const args = parseArgs(argv, true)
  if (args.positional.length !== 1) throw new UsageError("start takes one ticket key")
  const key = ticketKey(args.positional[0])
  const user = me()
  const run = new Run(key, args)
  const issue = await readIssue(key)

  // Reads first, so a ticket that cannot reach In Progress is refused before anything is written.
  const target = await activeSprintFor(key.split("-")[0])
  const needStatus = issue.status.toLowerCase() !== IN_PROGRESS.toLowerCase()
  const transition = needStatus ? await findTransition(issue, IN_PROGRESS) : null
  run.plan([
    ...(issue.assignee?.id === user.id ? [] : ["assignee"]),
    ...(target && !issue.sprints.some((s) => s.id === target.sprint.id) ? ["sprint"] : []),
    ...(needStatus ? ["status"] : []),
  ])

  await assigneeStep(run, issue, user)
  if (target) await sprintStep(run, issue, target)
  else run.say("sprint", "skipped", `no active sprint for ${key.split("-")[0]} — skipped`)
  await transitionStep(run, issue, IN_PROGRESS, transition)
  return run.finish(run.wrote ? await readIssue(key) : issue)
}

async function cmdSprint(argv: string[]): Promise<number> {
  const args = parseArgs(argv, true)
  if (args.positional.length !== 1) throw new UsageError("sprint takes one ticket key")
  const key = ticketKey(args.positional[0])
  const run = new Run(key, args)
  const issue = await readIssue(key)
  const project = key.split("-")[0]
  const target = await activeSprintFor(project)
  if (!target) throw new Fail(6, `sprint: no active sprint for ${project}${project === config().jira.sprintBoardProject ? ` on board ${config().jira.sprintBoardId}` : ""}`)
  if (!issue.sprints.some((s) => s.id === target.sprint.id)) run.plan(["sprint"])
  await sprintStep(run, issue, target)
  if (!run.wrote) return run.finish(issue)
  const after = await readIssue(key)
  if (!after.sprints.some((s) => s.id === target.sprint.id)) {
    throw new Fail(1, `sprint: Jira accepted the add but ${key} does not show ${target.sprint.name} when read back`)
  }
  run.say("sprint", "applied", `confirmed: ${key} is in ${target.sprint.name}`)
  return run.finish(after)
}

async function cmdQaStart(argv: string[]): Promise<number> {
  const args = parseArgs(argv, true)
  if (args.positional.length !== 1) throw new UsageError("qa-start takes one ticket key")
  const key = ticketKey(args.positional[0])
  const user = me()
  const run = new Run(key, args)
  const issue = await readIssue(key)
  if (issue.testLeads.some((u) => u.id === user.id)) {
    run.say("test lead", "already", `already ${issue.testLeads.find((u) => u.id === user.id)?.name}`)
    return run.finish(issue)
  }
  const field = config().jira.testLeadField
  run.plan(["test lead"])
  const value = issue.testLeadIsList ? [{ accountId: user.id }] : { accountId: user.id }
  await run.write("test lead", "PUT", `/rest/api/3/issue/${key}`, { fields: { [field]: value } })
  const was = issue.testLeads.length ? issue.testLeads.map((u) => u.name).join(", ") : "empty"
  run.say("test lead", run.opts.dryRun ? "would" : "applied", `${run.opts.dryRun ? "would set" : "set"} to ${user.name} (was ${was})`)
  return run.finish(run.wrote ? await readIssue(key) : issue)
}

/** ADF for a one-paragraph comment. */
const commentDoc = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] })

async function cmdPassQa(argv: string[]): Promise<number> {
  const args = parseArgs(argv, true)
  if (args.positional.length !== 1) throw new UsageError("pass-qa takes one ticket key")
  const key = ticketKey(args.positional[0])
  const user = me()
  const run = new Run(key, args)
  const issue = await readIssue(key)

  const needStatus = issue.status.toLowerCase() !== READY_FOR_DEPLOYMENT.toLowerCase()
  const transition = needStatus ? await findTransition(issue, READY_FOR_DEPLOYMENT) : null
  // A ticket that is already Ready For Deployment only gets the comment when Daniel's "Passed QA." is not there yet.
  let needComment = true
  if (!needStatus) {
    const data = (await jiraRequest("GET", `/rest/api/3/issue/${key}/comment?orderBy=-created&maxResults=100`)).data as {
      comments?: { author?: RawUser; body?: unknown }[]
    }
    needComment = !(data.comments ?? []).some((c) => c.author?.accountId === user.id && adfText(c.body).trim() === PASSED_QA)
  }
  run.plan([...(needStatus ? ["status"] : []), ...(needComment ? ["comment"] : [])])

  await transitionStep(run, issue, READY_FOR_DEPLOYMENT, transition)
  if (needComment) {
    await run.write("comment", "POST", `/rest/api/3/issue/${key}/comment`, { body: commentDoc(PASSED_QA) })
    run.say("comment", run.opts.dryRun ? "would" : "applied", `${run.opts.dryRun ? "would add" : "added"} "${PASSED_QA}"`)
  } else run.say("comment", "already", `"${PASSED_QA}" already posted by ${user.name}`)
  return run.finish(run.wrote ? await readIssue(key) : issue)
}

type AdfNode = { type?: string; text?: string; content?: AdfNode[]; marks?: unknown[]; attrs?: unknown }

/** Replace the first bare "Merge Request" (or "Merge Request: TBD") heading/paragraph with `Merge Request: <url>`. Returns false when there is none. */
function putMrLink(node: AdfNode, url: string): boolean {
  if ((node.type === "heading" || node.type === "paragraph") && /^Merge Request:?(\s*TBD)?$/i.test(adfText(node).trim())) {
    node.content = [{ type: "text", text: `Merge Request: ${url}` }]
    return true
  }
  return (node.content ?? []).some((child) => putMrLink(child, url))
}

async function cmdLinkMr(argv: string[]): Promise<number> {
  const args = parseArgs(argv, true)
  if (args.positional.length !== 2) throw new UsageError("link-mr takes a ticket key and a merge request URL")
  const key = ticketKey(args.positional[0])
  const url = args.positional[1]
  if (!/^https?:\/\/\S+$/.test(url)) throw new UsageError(`"${url}" is not an http(s) URL`)
  const run = new Run(key, args)
  const issue = await readIssue(key)

  const existing = mrUrlOf(issue.description)
  if (existing) {
    run.say("merge request", "already", `already linked${existing === url ? "" : ` (to ${existing})`}`)
    return run.finish(issue, `MR ${existing}`)
  }
  const doc = structuredClone(issue.description) as AdfNode | null
  if (!doc || !putMrLink(doc, url)) {
    run.say("merge request", "skipped", `no "Merge Request" placeholder on ${key} — skipped MR link`)
    return run.finish(issue, "MR none")
  }
  run.plan(["merge request"])
  await run.write("merge request", "PUT", `/rest/api/3/issue/${key}`, { fields: { description: doc } }, `{"fields":{"description":<the ticket's description document, its Merge Request line now "Merge Request: ${url}">}}`)
  run.say("merge request", run.opts.dryRun ? "would" : "applied", `${run.opts.dryRun ? "would link" : "linked"} ${url}`)
  if (!run.wrote) return run.finish(issue, `MR ${url} (not sent)`)
  const after = await readIssue(key)
  if (mrUrlOf(after.description) !== url) throw new Fail(1, `merge request: Jira accepted the edit but ${key} does not show the link when read back`)
  return run.finish(after, `MR ${url}`)
}

// ---------------------------------------------------------------------------
// errors and exit codes

function exitFor(err: unknown): { code: number; message: string } {
  if (err instanceof Fail) return { code: err.code, message: err.message }
  if (err instanceof JiraHttpError) return { code: err.status === 401 || err.status === 403 ? 5 : 1, message: err.message }
  if (err instanceof JiraNetworkError) return { code: 1, message: err.message }
  return { code: 70, message: `unexpected error: ${err instanceof Error ? err.message : String(err)}` }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === "-h" || cmd === "--help" || cmd === "help" || rest.includes("-h") || rest.includes("--help")) {
    console.log(USAGE)
    return 0
  }
  const json = rest.includes("--json")
  try {
    if (!["view", "start", "sprint", "qa-start", "pass-qa", "link-mr"].includes(cmd)) throw new UsageError(`unknown command ${cmd}`)
    const creds = jiraCredsStatus()
    if (!creds.ok) throw new Fail(3, `${creds.missing} is not set`)
    switch (cmd) {
      case "view":
        return await cmdView(rest)
      case "start":
        return await cmdStart(rest)
      case "sprint":
        return await cmdSprint(rest)
      case "qa-start":
        return await cmdQaStart(rest)
      case "pass-qa":
        return await cmdPassQa(rest)
      default:
        return await cmdLinkMr(rest)
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`cc-jira: ${redact(err.message)} (cc-jira --help for usage and exit codes)`)
      return 64
    }
    const { code, message } = exitFor(err)
    const notes = cmd === "view" || code === 3 ? undefined : (activeRun?.failureNotes() ?? "nothing was changed")
    const step = activeRun?.failingStep
    const text = redact(step && !(err instanceof Fail) ? `${step}: ${message}` : message)
    console.error(`cc-jira: ${text}`)
    if (notes) console.error(`cc-jira: ${redact(notes)}`)
    if (json) console.log(JSON.stringify({ ok: false, exit: code, error: text, notes: notes ? redact(notes) : null }))
    return code
  }
}

process.exit(await main(process.argv.slice(2)))
