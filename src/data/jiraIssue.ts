/**
 * One Jira issue, read with a GET and reduced to what the ticket CLIs print
 * (cc-jira, cc-ticket): the fields, the sprint and Test Lead, the description as
 * an ADF document, and optionally the comments. No write lives here.
 */
import { config } from "../config.ts"
import { JiraHttpError, adfText, jiraRequest } from "./jira.ts"

export interface User {
  id: string
  name: string
}

export interface SprintRef {
  id: number
  name: string
  state: string
}

export interface IssueComment {
  author: User | null
  /** ISO timestamp as Jira returns it */
  created: string
  /** ADF document */
  body: unknown
}

export interface Issue {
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
  /** oldest first; only read when asked for */
  comments: IssueComment[]
}

/** The ticket does not exist, or this account cannot see it (HTTP 404). */
export class IssueNotFound extends Error {
  constructor(key: string) {
    super(`${key}: not found (or this account cannot see it)`)
  }
}

interface RawUser {
  accountId?: string
  displayName?: string
}

export function toUser(u: RawUser | null | undefined): User | null {
  return u?.accountId ? { id: u.accountId, name: u.displayName ?? u.accountId } : null
}

interface RawIssue {
  key: string
  fields: Record<string, unknown>
}

/** Read an issue. Throws IssueNotFound on 404; other failures are JiraHttpError / JiraNetworkError. */
export async function readIssue(key: string, opts: { comments?: boolean } = {}): Promise<Issue> {
  const cfg = config().jira
  const fields = ["summary", "status", "issuetype", "assignee", cfg.sprintField, cfg.testLeadField, "labels", "parent", "issuelinks", "description", ...(opts.comments ? ["comment"] : [])]
  let raw: RawIssue
  try {
    raw = (await jiraRequest("GET", `/rest/api/3/issue/${key}?fields=${fields.join(",")}`)).data as RawIssue
  } catch (err) {
    if (err instanceof JiraHttpError && err.status === 404) throw new IssueNotFound(key)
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
  const comments = ((f.comment as { comments?: { author?: RawUser; created?: string; body?: unknown }[] } | undefined)?.comments ?? []).map((c) => ({
    author: toUser(c.author),
    created: c.created ?? "",
    body: c.body ?? null,
  }))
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
    comments,
  }
}

/** The merge request URL on a `Merge Request: <url>` line of the description, if any. */
export function mrUrlOf(description: unknown): string | null {
  return adfText(description).match(/Merge Request:\s*(https?:\/\/\S+)/i)?.[1] ?? null
}

/** The sprints of an issue as one phrase: active ones by name, others with their state, `none` when empty. */
export function sprintLabel(issue: Issue): string {
  return issue.sprints.length === 0 ? "none" : issue.sprints.map((s) => (s.state === "active" ? s.name : `${s.name} (${s.state})`)).join(", ")
}
