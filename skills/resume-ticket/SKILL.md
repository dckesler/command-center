---
name: resume-ticket
description: Resume work on a Jira ticket whose worktree already exists — gather ticket context, local branch state, and any existing MR (pipeline, approvals, unresolved comments), then present a resume brief with suggested next steps. Use when picking work back up in an existing worktree, when invoked as `/resume-ticket <ticket-or-branch>`, or when mkpanes relaunches a window for a worktree that already existed. Unlike /start-ticket, this never reformats or edits the ticket.
---

# Resume Ticket Skill

Get Daniel back up to speed on a ticket he already started. The worktree exists, so the ticket was already prepped by `/start-ticket` — **do not reformat, reassign, or re-sprint it**. The job here is reconnaissance: what state is the ticket, the branch, and the MR in, and what should happen next?

## Known Constants

- **Cloud ID** (do not look up): `3be885af-99d6-4514-939e-3c99560b10eb`
- **Daniel Kesler** — account ID: `712020:1a6dc1ec-48ca-40bf-81ad-3cc54adc8642`, email: `dkesler@digi.com`. Do NOT call `atlassianUserInfo`.

## Tool Names

This skill refers to Atlassian MCP tools by short name (e.g. `getJiraIssue`). If your runtime exposes them under longer qualified names, resolve those — the short names always refer to the same underlying operation.

## Input

The argument is a ticket key or a branch name. Extract the Jira issue key by matching `[A-Z]+-\d+` (e.g. `feature/LW-17095-fix-thing` → `LW-17095`).

If no key can be extracted, treat the argument as a plain branch name: skip the Jira steps and still do the local + MR checks.

## Workflow

### Steps 1–3: Ticket, local branch and MR in one command (read-only)

From the worktree directory (the current directory when launched via mkpanes), run:

```bash
cc-ticket context <KEY> --dir . --comments
```

`--dir .` says "describe this worktree": without it, a key the branch name does not carry leaves the branch and MR parts out. With no key (the argument was a plain branch name), run `cc-ticket context --only branch,mr` instead. It prints the three parts below in one go and writes nothing — no Jira, git or GitLab write, and no `git fetch` unless you add `--fetch`. Add `--fetch` when the comparison must be against the latest origin ("fetch origin first if needed"): it fetches only the target branch.

**Step 1 — the ticket** (`== ticket ==`). Note:

- The summary, and the **Acceptance Criteria** / **QA Steps** blocks (`[acceptance criteria]`, `[qa steps]`; a missing block prints one line saying so).
- The `status:`. If it is not `In Progress`, that is a signal worth surfacing (e.g. bounced back from QA, or moved to Done while local work remains) — report it, and only transition it back to In Progress if Daniel asks. `assignee:` is on the same line.
- The `[comments]` block — especially anything since work started: QA feedback, reviewer notes, and the Universal Test Plan Agent's acceptance-criteria tests (printed in their own block). A `*` marks a comment newer than the branch's last commit; the header counts them. Comments are cut to 300 characters; re-run with `--full` when one matters in full.

Do **not** edit the ticket in any way during this skill.

**Step 2 — local branch state** (`== branch ==`):

- `dirty N files` / `clean` — uncommitted changes? (`git status --short` for the file names if you need them.)
- `ahead N · behind M` against the target branch, and `commits (N):` — the subjects made so far.
- `unpushed N (upstream …)` — unpushed commits; `no upstream (never pushed)` means the branch was never pushed.

**Step 3 — the MR** (`== merge request ==`):

- **No MR** (`none for branch …`) — note that the branch hasn't been pushed / no MR opened yet. `/push-branch` is the next step once the work is ready.
- **MR exists** — the status line gives:
  - State (open / merged / closed) and the URL (the line under it).
  - Pipeline status of the latest commit, `ci=status(sha)` against `sha=` (a different SHA means the pipeline is stale).
  - Approval state: `approvals=`.
  - The count of unresolved discussions: `threads=`. To list each unresolved thread briefly (author + gist; CodeAnt bot suggestions count here too), run `cc-mr status --json` and read `threads.items` (`author`, `snippet`) — `context` does not print them.
  - Whether the MR branch is behind the local branch (unpushed local commits) or ahead of it (someone else pushed): the `note:` line in the branch part says so when the MR's head commit is not the local HEAD.

If the MR is already **merged**, say so prominently — the remaining work is probably just wrap-up (`/wrap-up`), not more code.

**If `cc-ticket` is missing, or a part prints `FAILED` (or it exits non-zero), do the old steps for that part only** (never decode a token from the keychain or from `acli`):

- Ticket: `getJiraIssue` with the cloud ID and the key, requesting `["summary", "description", "status", "assignee", "issuetype", "comment"]`, and note the same things (summary, Acceptance Criteria / QA Steps, status, recent comments).
- Local: `git status --short`; `git log --oneline <default-branch>..HEAD` (fetch origin first if needed); `git rev-list --count @{upstream}..HEAD` (no upstream means the branch was never pushed).
- MR: `cc-mr status --json` from the worktree (one line on stderr and exit 1 mean there is no MR), then read `state`, `url`, `pipeline.status` (with `pipeline.sha` against `sha`), `approvals`, `threads.items`, and compare `sha` with `git rev-parse HEAD`.

### Step 4: Present the resume brief

Print a compact brief, then stop and let Daniel direct the work:

```
LW-17095 — [BE] (fix) - allow NA setting can't be removed
• Ticket:  In Progress, assigned to Daniel
           2 new comments since last commit (QA found an edge case — summarized below)
• Local:   4 commits ahead of main, 1 uncommitted file, 2 unpushed commits
• MR:      !4821 open — pipeline passed, no approvals yet, 3 unresolved threads
• Next:    address the 3 review threads, push, then /babysit-branch
<ticket URL>
<MR URL>
```

Tailor the **Next** line to the actual state, e.g.:

- No MR, work looks done locally → suggest `/push-branch`.
- MR open with unresolved comments / failing CI → suggest addressing them, then `/babysit-branch`.
- MR merged, ticket not Done → suggest `/wrap-up`.
- New QA/review comments on the ticket → summarize what they're asking for.

Then ask Daniel what he'd like to tackle first (or just proceed if he already said, e.g. "resume and fix the review comments").

## Critical Rules

- **Never edit the ticket** — no reformatting, no assignee/sprint/status changes. Status transitions only on explicit request.
- `cc-ticket` (and, in the fallback, the Atlassian MCP with the hardcoded cloud ID) only for Jira reads. If neither can read the ticket, do the git/MR checks anyway and say the Jira half was skipped.
- Read-only recon: this skill gathers state and proposes next steps — it does not push, merge, or resolve anything itself.
- If both the local branch and MR are missing meaningful work (no commits, no MR), say so — Daniel may actually want `/start-ticket` instead.
