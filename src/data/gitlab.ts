import type { MrExtras, MrInfo } from "../types.ts"
import { run } from "./exec.ts"

let cachedUsername: string | null | undefined
/** GitLab username of the glab login (cached for the process). */
export async function gitlabUsername(cwd?: string): Promise<string | null> {
  if (cachedUsername !== undefined) return cachedUsername
  const res = await run("glab", ["api", "user"], cwd ? { cwd } : undefined)
  if (!res.ok) return (cachedUsername = null)
  try {
    cachedUsername = (JSON.parse(res.stdout) as { username?: string }).username ?? null
  } catch {
    cachedUsername = null
  }
  return cachedUsername
}

/** Approve an MR as the glab login. Only ever called from a TUI keypress. */
export async function approveMr(repoPath: string, projectId: number, iid: number): Promise<{ ok: boolean; message: string }> {
  const res = await run("glab", ["api", "-X", "POST", `projects/${projectId}/merge_requests/${iid}/approve`], { cwd: repoPath })
  if (res.ok) return { ok: true, message: `approved !${iid}` }
  const err = res.stderr.trim() || res.stdout.trim()
  return { ok: false, message: `approve !${iid} failed: ${err.slice(0, 160)}` }
}

interface GlabMr {
  iid: number
  project_id: number
  title: string
  state: "opened" | "merged" | "closed"
  draft: boolean
  has_conflicts: boolean
  detailed_merge_status?: string
  blocking_discussions_resolved?: boolean
  web_url: string
  source_branch: string
  description?: string | null
  head_pipeline?: { status: string } | null
  pipeline?: { status: string } | null
}

/** `https://gitlab…/group/project/-/merge_requests/123` or `!123` → iid (+ project path from a URL). */
export function parseMrRef(text: string): { iid: number; projectPath: string | null } | null {
  const t = text.trim()
  const url = t.match(/^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/(\d+)/)
  if (url) return { iid: Number(url[2]), projectPath: url[1] }
  const bang = t.match(/^!(\d+)$/)
  if (bang) return { iid: Number(bang[1]), projectPath: null }
  return null
}

/** `group/project` of a checkout's origin remote (ssh or https), or null. */
export async function remoteProjectPath(repoPath: string): Promise<string | null> {
  const res = await run("git", ["remote", "get-url", "origin"], { cwd: repoPath })
  if (!res.ok) return null
  return res.stdout.trim().replace(/^(git@[^:]+:|ssh:\/\/[^/]+\/|https?:\/\/[^/]+\/)/, "").replace(/\.git$/, "") || null
}

export interface MrSummary {
  iid: number
  projectId: number
  title: string
  state: "opened" | "merged" | "closed"
  webUrl: string
  sourceBranch: string
}

/** One MR by iid, resolved against the checkout's GitLab project. */
export async function getMrByIid(repoPath: string, iid: number): Promise<MrSummary | null> {
  const res = await run("glab", ["mr", "view", String(iid), "--output", "json"], { cwd: repoPath })
  if (!res.ok) return null
  try {
    const mr = JSON.parse(res.stdout) as GlabMr
    return { iid: mr.iid, projectId: mr.project_id, title: mr.title, state: mr.state, webUrl: mr.web_url, sourceBranch: mr.source_branch }
  } catch {
    return null
  }
}

/**
 * The open MR for a ticket when its branch is not named after the key: the
 * one whose source branch, title or description mentions the key (newest
 * first). Null when there is none or several ambiguous ones are equally new.
 */
export async function findOpenMrForTicket(repoPath: string, key: string): Promise<MrSummary | null> {
  const res = await run(
    "glab",
    ["api", `projects/:id/merge_requests?state=opened&search=${encodeURIComponent(key)}&in=title,description&order_by=updated_at&per_page=20`],
    { cwd: repoPath },
  )
  const byBranch = await run(
    "glab",
    ["api", `projects/:id/merge_requests?state=opened&source_branch=${encodeURIComponent(key)}`],
    { cwd: repoPath },
  )
  const seen = new Set<number>()
  const out: MrSummary[] = []
  for (const r of [byBranch, res]) {
    if (!r.ok) continue
    try {
      for (const mr of JSON.parse(r.stdout) as GlabMr[]) {
        if (seen.has(mr.iid)) continue
        const re = new RegExp(`\\b${key.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\b`, "i")
        if (!re.test(`${mr.source_branch} ${mr.title} ${mr.description ?? ""}`)) continue
        seen.add(mr.iid)
        out.push({ iid: mr.iid, projectId: mr.project_id, title: mr.title, state: mr.state, webUrl: mr.web_url, sourceBranch: mr.source_branch })
      }
    } catch {
      /* ignore */
    }
  }
  return out[0] ?? null
}

/**
 * Find the most recent MR for a branch (any state), then fetch pipeline status
 * if the list payload didn't include it. Runs `glab` inside the main repo
 * checkout so it resolves the GitLab project from the git remote.
 */
export async function getMrForBranch(repoPath: string, branch: string): Promise<MrInfo | null> {
  const list = await run(
    "glab",
    ["mr", "list", "--all", `--source-branch=${branch}`, "--output", "json", "--per-page", "5"],
    { cwd: repoPath },
  )
  if (!list.ok) return null

  let mrs: GlabMr[]
  try {
    mrs = JSON.parse(list.stdout)
  } catch {
    return null
  }
  if (!Array.isArray(mrs) || mrs.length === 0) return null

  // Prefer an open MR, then merged, then whatever is newest.
  const mr =
    mrs.find((m) => m.state === "opened") ??
    mrs.find((m) => m.state === "merged") ??
    mrs[0]

  let pipelineStatus = mr.head_pipeline?.status ?? mr.pipeline?.status ?? null
  let detailedMergeStatus = mr.detailed_merge_status ?? null
  let blockingDiscussionsResolved = mr.blocking_discussions_resolved ?? null

  // The list payload omits pipeline (and sometimes merge-status) info, so open
  // MRs get one detail call that provides pipeline + merge readiness together.
  if (mr.state === "opened") {
    const detail = await run(
      "glab",
      ["api", `projects/${mr.project_id}/merge_requests/${mr.iid}`],
      { cwd: repoPath },
    )
    if (detail.ok) {
      try {
        const parsed = JSON.parse(detail.stdout) as GlabMr
        pipelineStatus = parsed.head_pipeline?.status ?? parsed.pipeline?.status ?? pipelineStatus
        detailedMergeStatus = parsed.detailed_merge_status ?? detailedMergeStatus
        blockingDiscussionsResolved = parsed.blocking_discussions_resolved ?? blockingDiscussionsResolved
      } catch {
        // leave detail fields unknown
      }
    }
  }

  return {
    iid: mr.iid,
    projectId: mr.project_id,
    title: mr.title,
    state: mr.state,
    draft: mr.draft,
    hasConflicts: mr.has_conflicts,
    detailedMergeStatus,
    blockingDiscussionsResolved,
    pipelineStatus,
    url: mr.web_url,
  }
}

/**
 * Merge an MR. If a pipeline is running, glab enables auto-merge (merge when
 * pipeline succeeds) rather than failing. Removes the remote source branch.
 */
export async function mergeMr(repoPath: string, iid: number): Promise<{ ok: boolean; message: string }> {
  const res = await run("glab", ["mr", "merge", String(iid), "--yes", "--remove-source-branch"], {
    cwd: repoPath,
    timeoutMs: 120_000,
  })
  return {
    ok: res.ok,
    message: res.ok
      ? res.stdout.trim().split("\n").pop() ?? `!${iid} merged`
      : res.stderr.trim() || "merge failed",
  }
}

interface GlabApprovals {
  approved: boolean
  approvals_required: number
  approvals_left: number
  approved_by: { user: { username: string } }[]
}

interface GlabDiscussion {
  notes: { resolvable?: boolean; resolved?: boolean }[]
}

/** Approvals + unresolved-thread counts. Fetched only for the expanded row view. */
export async function getMrExtras(
  repoPath: string,
  projectId: number,
  iid: number,
): Promise<MrExtras | null> {
  const [approvalsRes, discussionsRes] = await Promise.all([
    run("glab", ["api", `projects/${projectId}/merge_requests/${iid}/approvals`], { cwd: repoPath }),
    run("glab", ["api", `projects/${projectId}/merge_requests/${iid}/discussions?per_page=100`], {
      cwd: repoPath,
    }),
  ])
  if (!approvalsRes.ok || !discussionsRes.ok) return null

  try {
    const approvals = JSON.parse(approvalsRes.stdout) as GlabApprovals
    const discussions = JSON.parse(discussionsRes.stdout) as GlabDiscussion[]

    let resolvableThreads = 0
    let unresolvedThreads = 0
    for (const discussion of discussions) {
      const resolvable = discussion.notes.filter((n) => n.resolvable)
      if (resolvable.length === 0) continue
      resolvableThreads++
      if (!resolvable.every((n) => n.resolved)) unresolvedThreads++
    }

    return {
      approved: approvals.approved,
      approvalsRequired: approvals.approvals_required,
      approvalsLeft: approvals.approvals_left,
      approvedBy: approvals.approved_by.map((a) => a.user.username),
      resolvableThreads,
      unresolvedThreads,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// MR detail, pipelines and jobs — read-only calls behind `cc-mr`

/** A pipeline as the pipelines APIs list it. */
export interface PipelineRef {
  id: number
  sha: string
  status: string
  /** push, merge_request_event, web, api, schedule, … */
  source: string
  ref: string
  url: string
  createdAt: string
}

/** One MR with everything the wait/status commands need. */
export interface MrDetail {
  iid: number
  projectId: number
  title: string
  state: "opened" | "merged" | "closed"
  draft: boolean
  /** the MR's head commit */
  sha: string
  sourceBranch: string
  targetBranch: string
  hasConflicts: boolean
  detailedMergeStatus: string | null
  blockingDiscussionsResolved: boolean | null
  url: string
  /** GitLab's own head pipeline; may belong to an older SHA */
  headPipeline: PipelineRef | null
}

interface GlabPipeline {
  id: number
  sha: string
  status: string
  source?: string
  ref?: string
  web_url: string
  created_at?: string
}

function toPipelineRef(p: GlabPipeline): PipelineRef {
  return { id: p.id, sha: p.sha, status: p.status, source: p.source ?? "", ref: p.ref ?? "", url: p.web_url, createdAt: p.created_at ?? "" }
}

/** `projects/:id/…` target of a project: ":id" (glab fills it from the cwd's remote), a numeric id, or a URL-encoded path. */
export type ProjectRef = number | string

/** Every page of a list endpoint (100 per page); null when any page fails. */
export async function glabApiPaged<T>(cwd: string | undefined, path: string, maxPages = 20): Promise<T[] | null> {
  const out: T[] = []
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes("?") ? "&" : "?"
    const res = await run("glab", ["api", `${path}${sep}per_page=100&page=${page}`], cwd ? { cwd } : undefined)
    if (!res.ok) return null
    let batch: T[]
    try {
      batch = JSON.parse(res.stdout) as T[]
    } catch {
      return null
    }
    if (!Array.isArray(batch)) return null
    out.push(...batch)
    if (batch.length < 100) break
  }
  return out
}

/** One MR by project and iid (the detail payload: head SHA, branches, merge status, head pipeline). */
export async function getMrDetail(cwd: string | undefined, project: ProjectRef, iid: number): Promise<MrDetail | null> {
  const res = await run("glab", ["api", `projects/${project}/merge_requests/${iid}`], cwd ? { cwd } : undefined)
  if (!res.ok) return null
  try {
    const mr = JSON.parse(res.stdout) as GlabMr & { sha: string; target_branch: string; head_pipeline?: GlabPipeline | null }
    return {
      iid: mr.iid,
      projectId: mr.project_id,
      title: mr.title,
      state: mr.state,
      draft: mr.draft,
      sha: mr.sha,
      sourceBranch: mr.source_branch,
      targetBranch: mr.target_branch,
      hasConflicts: mr.has_conflicts,
      detailedMergeStatus: mr.detailed_merge_status ?? null,
      blockingDiscussionsResolved: mr.blocking_discussions_resolved ?? null,
      url: mr.web_url,
      headPipeline: mr.head_pipeline ? toPipelineRef(mr.head_pipeline) : null,
    }
  } catch {
    return null
  }
}

/** Every pipeline GitLab ties to the MR (merge request pipelines and the source branch's push pipelines), newest first. */
export async function listMrPipelines(cwd: string | undefined, projectId: number, iid: number): Promise<PipelineRef[] | null> {
  const list = await glabApiPaged<GlabPipeline>(cwd, `projects/${projectId}/merge_requests/${iid}/pipelines`, 1)
  return list ? list.map(toPipelineRef) : null
}

/** Does the project ever create merge request pipelines? null when the call fails. */
export async function projectHasMrPipelines(cwd: string | undefined, projectId: number): Promise<boolean | null> {
  const res = await run("glab", ["api", `projects/${projectId}/pipelines?source=merge_request_event&per_page=1`], cwd ? { cwd } : undefined)
  if (!res.ok) return null
  try {
    return (JSON.parse(res.stdout) as unknown[]).length > 0
  } catch {
    return null
  }
}

export interface PipelineJob {
  id: number
  name: string
  stage: string
  status: string
  allowFailure: boolean
}

interface GlabJob {
  id: number
  name: string
  stage: string
  status: string
  allow_failure?: boolean
}

/** Jobs of a pipeline (retried attempts excluded), optionally only those in one status. */
export async function listPipelineJobs(
  cwd: string | undefined,
  projectId: number,
  pipelineId: number,
  scope?: string,
): Promise<PipelineJob[] | null> {
  const q = scope ? `?scope[]=${encodeURIComponent(scope)}` : ""
  const jobs = await glabApiPaged<GlabJob>(cwd, `projects/${projectId}/pipelines/${pipelineId}/jobs${q}`)
  return jobs ? jobs.map((j) => ({ id: j.id, name: j.name, stage: j.stage, status: j.status, allowFailure: j.allow_failure === true })) : null
}

/** Raw log of a job, or null when it has none / the call fails. */
export async function getJobTrace(cwd: string | undefined, projectId: number, jobId: number): Promise<string | null> {
  const res = await run("glab", ["api", `projects/${projectId}/jobs/${jobId}/trace`], { ...(cwd ? { cwd } : {}), timeoutMs: 60_000 })
  return res.ok ? res.stdout : null
}

/** Committer time of a commit (ISO string), or null. */
export async function getCommitTime(cwd: string | undefined, projectId: number, sha: string): Promise<string | null> {
  const res = await run("glab", ["api", `projects/${projectId}/repository/commits/${sha}`], cwd ? { cwd } : undefined)
  if (!res.ok) return null
  try {
    const c = JSON.parse(res.stdout) as { committed_date?: string; created_at?: string }
    return c.committed_date ?? c.created_at ?? null
  } catch {
    return null
  }
}

export interface MrApprovals {
  approved: boolean
  required: number
  left: number
  by: string[]
}

/** Approval state of one MR (one call; `getMrExtras` also reads the discussions). */
export async function getMrApprovals(cwd: string | undefined, projectId: number, iid: number): Promise<MrApprovals | null> {
  const res = await run("glab", ["api", `projects/${projectId}/merge_requests/${iid}/approvals`], cwd ? { cwd } : undefined)
  if (!res.ok) return null
  try {
    const a = JSON.parse(res.stdout) as GlabApprovals
    return { approved: a.approved, required: a.approvals_required, left: a.approvals_left, by: a.approved_by.map((x) => x.user.username) }
  } catch {
    return null
  }
}
