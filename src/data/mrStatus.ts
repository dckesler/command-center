/** The one-line MR status (`cc-mr status`) and the report it prints with --json; shared with cc-ticket. */
import type { MrApprovals } from "./gitlab.ts"
import type { ThreadSummary } from "./mrs.ts"

const short = (sha: string) => sha.slice(0, 8)

export interface StatusReport {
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

export function fmtStatus(r: StatusReport): string {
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
