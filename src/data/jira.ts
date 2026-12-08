import type { TicketInfo, TransitionOption } from "../types.ts"
import { run } from "./exec.ts"
import { config } from "../config.ts"

/** Jira site (config.jira.baseUrl / JIRA_BASE_URL). */
const JIRA_BASE = config().jira.baseUrl

/**
 * Transitions use the Jira REST API directly (acli can execute a transition by
 * status name but cannot list the valid ones). Credentials come from the
 * JIRA_EMAIL / JIRA_API_TOKEN env vars already exported in the user's shell.
 */
function restAuth(): { base: string; headers: Record<string, string> } | null {
  const email = process.env.JIRA_EMAIL
  const token = process.env.JIRA_API_TOKEN
  if (!email || !token) return null
  const base = JIRA_BASE
  return {
    base,
    headers: {
      Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
  }
}

export async function getTransitions(key: string): Promise<TransitionOption[] | null> {
  const auth = restAuth()
  if (!auth) return null
  try {
    const res = await fetch(`${auth.base}/rest/api/3/issue/${key}/transitions`, { headers: auth.headers })
    if (!res.ok) return null
    const data = (await res.json()) as { transitions: { id: string; name: string; to: { name: string } }[] }
    return data.transitions.map((t) => ({ id: t.id, name: t.name, toStatus: t.to.name }))
  } catch {
    return null
  }
}

interface RestIssue {
  key: string
  fields: {
    summary: string
    status: { name: string; statusCategory: { name: string } }
    issuetype: { name: string }
    priority: { name: string } | null
    updated: string
    assignee?: { displayName: string } | null
  }
}

async function searchRest(jql: string, maxResults = 100): Promise<TicketInfo[] | null> {
  const auth = restAuth()
  if (!auth) return null
  const params = new URLSearchParams({
    jql,
    fields: "summary,status,issuetype,priority,updated,assignee",
    maxResults: String(maxResults),
  })
  try {
    const res = await fetch(`${auth.base}/rest/api/3/search/jql?${params}`, { headers: auth.headers })
    if (!res.ok) return null
    const data = (await res.json()) as { issues: RestIssue[] }
    return data.issues.map((issue) => ({
      key: issue.key,
      summary: issue.fields.summary,
      status: issue.fields.status.name,
      statusCategory: issue.fields.status.statusCategory.name,
      type: issue.fields.issuetype.name,
      url: `${JIRA_BASE}/browse/${issue.key}`,
      priority: issue.fields.priority?.name,
      updated: issue.fields.updated,
      assignee: issue.fields.assignee?.displayName,
    }))
  } catch {
    return null
  }
}

/**
 * Assigned tickets that aren't Done/Closed, excluding epics (those live on
 * the projects tab). Sorted closest-to-shipped first; Backlog last. Uses REST
 * (not acli) because acli's search doesn't allow requesting the `updated` field.
 */
export async function getAssignedTickets(): Promise<TicketInfo[] | null> {
  const tickets = await searchRest(
    "assignee = currentUser() AND statusCategory != Done AND issuetype != Epic ORDER BY updated DESC",
  )
  return tickets ? sortAssignedTickets(tickets) : null
}

/**
 * Pipeline order: closer to shipped sorts first. Unknown statuses sit just
 * above Backlog. Ties break on most recently updated.
 */
const STATUS_RANK: Record<string, number> = {
  "ready for deployment": 0,
  "waiting for release": 0,
  "in test": 1,
  "in validation": 1,
  "validation": 1,
  "verifying": 1,
  "planning qa": 1,
  "in code review": 2,
  "in review": 2,
  "awaiting review": 2,
  "review": 2,
  "remediating": 3,
  "in progress": 4,
  "implementation": 4,
  "assembling": 4,
  "shaping": 4,
  "blocked": 5,
  "needs attention": 5,
  "awaiting direction": 5,
  "awaiting decision": 5,
  "selected for development": 6,
  "to do": 7,
  "refine": 7,
  "researching": 7,
  backlog: 9,
}

const UNKNOWN_STATUS_RANK = 8

export function sortAssignedTickets(tickets: TicketInfo[]): TicketInfo[] {
  return [...tickets].sort((a, b) => {
    const rankA = STATUS_RANK[a.status.toLowerCase()] ?? UNKNOWN_STATUS_RANK
    const rankB = STATUS_RANK[b.status.toLowerCase()] ?? UNKNOWN_STATUS_RANK
    if (rankA !== rankB) return rankA - rankB
    const updatedA = a.updated ? Date.parse(a.updated) : 0
    const updatedB = b.updated ? Date.parse(b.updated) : 0
    return updatedB - updatedA
  })
}

/** Open epics assigned to the user, for the projects view. */
export function getEpics(): Promise<TicketInfo[] | null> {
  return searchRest(
    "assignee = currentUser() AND issuetype = Epic AND statusCategory != Done ORDER BY updated DESC",
    50,
  )
}

/**
 * All tickets inside an epic. On Jira Cloud, epic children are linked via the
 * `parent` field; fall back to the legacy "Epic Link" field if that finds nothing.
 */
export async function getEpicChildren(epicKey: string): Promise<TicketInfo[] | null> {
  const byParent = await searchRest(`parent = ${epicKey} ORDER BY key ASC`)
  if (byParent && byParent.length > 0) return byParent
  const byEpicLink = await searchRest(`"Epic Link" = ${epicKey} ORDER BY key ASC`)
  return byEpicLink ?? byParent
}

/** Jira sprint field (same constant the start-ticket skill uses). */
const SPRINT_FIELD = config().jira.sprintField

interface SprintValue {
  id: number
  state?: string
  name?: string
}

/**
 * Numeric id of the project's open sprint, resolved the same way as the
 * start-ticket skill: any issue already in openSprints() carries the sprint
 * object in its sprint field.
 */
async function getCurrentSprintId(projectKey: string): Promise<number | null> {
  const auth = restAuth()
  if (!auth) return null
  const params = new URLSearchParams({
    jql: `project = ${projectKey} AND sprint in openSprints() ORDER BY updated DESC`,
    fields: SPRINT_FIELD,
    maxResults: "1",
  })
  try {
    const res = await fetch(`${auth.base}/rest/api/3/search/jql?${params}`, { headers: auth.headers })
    if (!res.ok) return null
    const data = (await res.json()) as { issues: { fields: Record<string, SprintValue[] | null> }[] }
    const sprints = data.issues[0]?.fields[SPRINT_FIELD] ?? []
    const active = sprints.find((s) => s.state === "active") ?? sprints[sprints.length - 1]
    return active?.id ?? null
  } catch {
    return null
  }
}

/**
 * Quick "start prep": ensure the ticket is In Progress and in the current
 * sprint. Skips anything already correct; reports what changed per part.
 */
export async function prepTicket(key: string): Promise<{ ok: boolean; message: string }> {
  const auth = restAuth()
  if (!auth) return { ok: false, message: "JIRA_EMAIL / JIRA_API_TOKEN not set" }
  const notes: string[] = []

  let status: string
  let ticketSprints: SprintValue[]
  try {
    const res = await fetch(`${auth.base}/rest/api/3/issue/${key}?fields=status,${SPRINT_FIELD}`, {
      headers: auth.headers,
    })
    if (!res.ok) return { ok: false, message: `could not fetch ${key} (${res.status})` }
    const issue = (await res.json()) as {
      fields: { status: { name: string } } & Record<string, SprintValue[] | null>
    }
    status = issue.fields.status.name
    ticketSprints = (issue.fields[SPRINT_FIELD] as SprintValue[] | null) ?? []
  } catch {
    return { ok: false, message: `could not fetch ${key}` }
  }

  const sprintId = await getCurrentSprintId(key.split("-")[0])
  if (!sprintId) {
    notes.push("⚠ no open sprint found")
  } else if (ticketSprints.some((s) => s.id === sprintId)) {
    notes.push("sprint ✓")
  } else {
    try {
      const res = await fetch(`${auth.base}/rest/api/3/issue/${key}`, {
        method: "PUT",
        headers: auth.headers,
        body: JSON.stringify({ fields: { [SPRINT_FIELD]: sprintId } }),
      })
      notes.push(res.ok ? "→ current sprint" : `⚠ sprint update failed (${res.status})`)
    } catch {
      notes.push("⚠ sprint update failed")
    }
  }

  if (status === "In Progress") {
    notes.push("status ✓")
  } else {
    const transitions = await getTransitions(key)
    const transition = transitions?.find((t) => t.toStatus.toLowerCase() === "in progress")
    if (!transition) {
      notes.push(`⚠ no In Progress transition from ${status}`)
    } else if (await applyTransition(key, transition.id)) {
      notes.push(`${status} → In Progress`)
    } else {
      notes.push("⚠ transition failed")
    }
  }

  return { ok: !notes.some((n) => n.startsWith("⚠")), message: `${key}: ${notes.join(" · ")}` }
}

export async function applyTransition(key: string, transitionId: string): Promise<boolean> {
  const auth = restAuth()
  if (!auth) return false
  try {
    const res = await fetch(`${auth.base}/rest/api/3/issue/${key}/transitions`, {
      method: "POST",
      headers: auth.headers,
      body: JSON.stringify({ transition: { id: transitionId } }),
    })
    return res.ok
  } catch {
    return false
  }
}

interface AcliIssue {
  key: string
  fields: {
    summary: string
    status: { name: string; statusCategory: { name: string } }
    issuetype: { name: string }
  }
}

function toTicketInfo(issue: AcliIssue): TicketInfo {
  return {
    key: issue.key,
    summary: issue.fields.summary,
    status: issue.fields.status.name,
    statusCategory: issue.fields.status.statusCategory.name,
    type: issue.fields.issuetype.name,
    url: `${JIRA_BASE}/browse/${issue.key}`,
  }
}

async function searchJql(jql: string, limit = 100): Promise<TicketInfo[] | null> {
  const res = await run("acli", ["jira", "workitem", "search", "--jql", jql, "--json", "--limit", String(limit)], {
    timeoutMs: 60_000,
  })
  if (!res.ok) return null
  try {
    const issues = JSON.parse(res.stdout) as AcliIssue[]
    return issues.map(toTicketInfo)
  } catch {
    return null
  }
}

/**
 * Look up tickets by key in one JQL query. `key in (...)` fails wholesale if
 * any key doesn't exist in Jira, so fall back to per-key queries on failure.
 */
export async function getTicketsByKeys(keys: string[]): Promise<Map<string, TicketInfo>> {
  const result = new Map<string, TicketInfo>()
  if (keys.length === 0) return result

  const unique = [...new Set(keys)]
  const batch = await searchJql(`key in (${unique.join(",")})`, unique.length)
  if (batch) {
    for (const t of batch) result.set(t.key, t)
    return result
  }

  const perKey = await Promise.all(unique.map((k) => searchJql(`key = ${k}`, 1)))
  for (const tickets of perKey) {
    if (tickets?.[0]) result.set(tickets[0].key, tickets[0])
  }
  return result
}

// ---------------------------------------------------------------------------
// REST client for cc-jira (src/cli/jira.ts)
//
// Credentials come only from $JIRA_EMAIL / $JIRA_API_TOKEN: no keychain, no
// acli, no fallback. Nothing in this section returns or prints the token, the
// email-and-token pair or an Authorization header; error text goes through
// `redact` first.

/** Result of looking for the Jira credentials and site in the environment and config. */
export type JiraCreds = { ok: true; baseUrl: string } | { ok: false; missing: string }

export function jiraCredsStatus(): JiraCreds {
  if (!process.env.JIRA_EMAIL) return { ok: false, missing: "JIRA_EMAIL" }
  if (!process.env.JIRA_API_TOKEN) return { ok: false, missing: "JIRA_API_TOKEN" }
  const baseUrl = config().jira.baseUrl
  if (!baseUrl) return { ok: false, missing: "jira.baseUrl (config.json) / JIRA_BASE_URL" }
  return { ok: true, baseUrl }
}

/** Remove the token, the email and the base64 pair from text that may be shown. */
export function redact(text: string): string {
  const email = process.env.JIRA_EMAIL
  const token = process.env.JIRA_API_TOKEN
  let out = text.replace(/\bBasic\s+[A-Za-z0-9+/=_-]{12,}/g, "[redacted]")
  if (email && token) out = out.split(Buffer.from(`${email}:${token}`).toString("base64")).join("[redacted]")
  if (token) out = out.split(token).join("[redacted]")
  if (email) out = out.split(email).join("[redacted]")
  return out
}

/** A non-2xx answer from Jira: the status and Jira's own message, nothing else. */
export class JiraHttpError extends Error {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly detail: string,
  ) {
    super(`HTTP ${status}${statusText ? ` ${statusText}` : ""}${detail ? `: ${detail}` : ""}`)
  }
}

/** The request never got an answer (DNS, refused, timeout). */
export class JiraNetworkError extends Error {}

/** Jira's error body (`errorMessages`, `errors`, or the agile API's `message`) as one short line. */
function errorDetail(raw: string): string {
  let text = raw
  try {
    const body = JSON.parse(raw) as { errorMessages?: string[]; errors?: Record<string, string>; message?: string }
    const parts = [
      ...(body.errorMessages ?? []),
      ...Object.entries(body.errors ?? {}).map(([field, msg]) => `${field}: ${msg}`),
      ...(body.message ? [body.message] : []),
    ]
    text = parts.join("; ")
  } catch {
    text = /<\s*html/i.test(raw) ? "" : raw
  }
  text = redact(text).replace(/\s+/g, " ").trim()
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** One Jira REST call. `path` starts with `/rest/…`. Throws JiraHttpError / JiraNetworkError. */
export async function jiraRequest(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  const creds = jiraCredsStatus()
  if (!creds.ok) throw new Error(`${creds.missing} is not set`)
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString("base64")
  let res: Response
  try {
    res = await fetch(`${creds.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    throw new JiraNetworkError(`could not reach Jira (${redact(err instanceof Error ? err.message : String(err))})`)
  }
  const raw = await res.text()
  if (!res.ok) throw new JiraHttpError(res.status, res.statusText, errorDetail(raw))
  if (!raw) return { status: res.status, data: null }
  try {
    return { status: res.status, data: JSON.parse(raw) }
  } catch {
    return { status: res.status, data: null }
  }
}

/** Plain text of an Atlassian Document Format node (block nodes end a line). */
export function adfText(node: unknown): string {
  if (!node || typeof node !== "object") return ""
  const n = node as { type?: string; text?: string; content?: unknown[] }
  if (n.type === "text") return n.text ?? ""
  if (n.type === "hardBreak") return "\n"
  const inner = (n.content ?? []).map(adfText).join("")
  return n.type && n.type !== "doc" && n.type !== "text" && n.content ? `${inner}\n` : inner
}
