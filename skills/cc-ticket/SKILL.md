---
name: cc-ticket
description: >-
  Everything needed to pick up a Jira ticket in one read-only command: the
  ticket (status, assignee, sprint, Test Lead, labels, parent, links, the merge
  request URL, the Acceptance Criteria and QA Steps from the description), the
  local branch against its target (ahead/behind, unpushed, uncommitted files,
  diff stat, last commits) and the merge request status line. Use at the start
  of start-ticket, resume-ticket, review-ticket and qa-ticket, or whenever you
  would otherwise fetch the ticket, run several git commands and look up the MR
  by hand. Never writes to Jira, git or GitLab. Use whenever "cc-ticket" is
  mentioned.
---

# Ticket, branch and merge request in one command (cc-ticket)

Each separate lookup of the ticket JSON, the git state and the MR is a full model turn. `cc-ticket context` gathers them in one read-only call and prints them compactly. It reads Jira with `GET`s using `$JIRA_EMAIL` and `$JIRA_API_TOKEN` from the environment and nothing else: it never reads the keychain, never calls `acli` for auth, never prints the token. Do not work around a missing variable; report it. It runs only read-only `git` and `glab` commands, and runs `git fetch` only when you pass `--fetch`.

```bash
cc-ticket context [<KEY>] [--dir <path>] [--only ticket,branch,mr] [--json] [--comments] [--description] [--full] [--fetch]
```

Resolve the binary: `cc-ticket` on `PATH`, then `~/.local/bin/cc-ticket`, then `~/.agents/skills/cc-ticket/cc-ticket`. `KEY` is `LW-123` (a branch name containing one works too); with none it uses the key in the current branch name. `--dir` is the worktree to describe (default: the current directory). When you give a `KEY` and the branch in the current directory does not carry it, that checkout is some other work: the branch and merge request parts print `n/a` with the reason. Pass `--dir <the ticket's worktree>` (or `--dir .` to describe the current checkout anyway).

## What it prints

Three parts, each only when it applies:

```
== ticket ==
LW-18494  Bug  [FE] (fix) - allow toggling off flags on list items that already have flags
https://…/browse/LW-18494
status: IN CODE REVIEW · assignee: Kesler, Daniel · sprint: 27C3-M
test lead: none · labels: test_plan_reviewed (test plan reviewed)
parent: LW-18077 27C3 - Maintenance (Epic)
links: MR https://gitlab.com/…/merge_requests/3890
description sections: Branch Id, Merge Request, Summary, Acceptance Criteria, Test Plan, QA Steps, Implementation Details
comments: 1 (latest 2026-12-08 Rees, Jonathan)

[acceptance criteria]
- …
[qa steps]
- **Preconditions:** …

== branch ==
LW-18494 @ b42a64021f → origin/master (the MR's target)
ahead 2 · behind 0 · unpushed 0 (upstream origin/LW-18494) · clean · last commit b42a64021f 22 minutes ago
diff vs origin/master: 4 files changed, 265 insertions(+), 9 deletions(-)
 <the git diff --stat lines>
commits (2):
  b42a64021f LW-18494 (fix) - …

== merge request ==
!3890 opened draft=no sha=b42a6402 ci=manual(b42a6402) merge=not_approved conflicts=no approvals=0/1 threads=0 jira=IN CODE REVIEW
https://gitlab.com/…/merge_requests/3890  LW-18494 (fix) - …
```

- **Ticket.** `labels` shows `test_plan_reviewed` when the test plan is approved. The Acceptance Criteria and QA Steps blocks are markdown: lists, `- [ ]` / `- [x]` checkboxes, links and code are kept. `QA Testing Steps` and `Test Cases` count as QA Steps. A block that is missing prints one line saying so (with the headings the description does have), and `description sections:` lists the headings and which template sections (Branch Id, Merge Request, Summary, Acceptance Criteria, Test Plan, QA Steps, Implementation Details) are not there. A block longer than 5000 characters is cut at a line end with `… [cut: N more lines, M chars; --full shows everything]`.
- **Branch.** The target is the MR's target branch when there is an MR, else origin's default branch; the comparison is against the local `origin/<target>` (no fetch). `note:` lines say when the MR's head commit is not the local HEAD (unpushed work, or someone pushed). The diff stat is the `git diff --stat origin/<target>...HEAD` lines (first 25 files), then up to 8 commit subjects.
- **Merge request.** The `cc-mr status` line, then the URL and title. `none for branch <name>` when the branch has no MR.

| Flag | Adds |
|---|---|
| `--comments` | the last 5 comments (each cut to 300 characters, `*` = newer than the branch's last commit) and the Universal Test Plan Agent's `ACCEPTANCE-CRITERIA–DRIVEN TESTS` section when it commented |
| `--description` | the whole description as markdown (Summary, Test Plan, Implementation Details, repro, …) in place of the two blocks |
| `--only ticket,branch,mr` | gather and print only those parts |
| `--full` | no cuts: whole blocks, every diff-stat file and commit, whole comments |
| `--fetch` | `git fetch origin <target>` first, so ahead/behind are against the latest target (the only thing it ever writes, to git's own refs) |
| `--json` | one JSON object with the same data: `{ok, exit, ticket, branch, mergeRequest}`; each part is `{ok:true, data}`, `{ok:false, code, error}` or `{ok:true, skipped}` |

## What it does not print

The full description (use `--description`), the thread-by-thread MR comments (`cc-mr status --json`, `cc-mrs threads !<iid>`), the MR's author and description (`glab mr view`), the diff itself, and anything that would need a write. When a part you need is not here, fetch that one thing; do not repeat what `context` already printed.

## Partial failure and exit codes

A part that fails does not stop the others. Its place in the output reads `== ticket == FAILED (exit 4): …` (or `branch`, `merge request`) and the rest is still printed. The exit code is that of the first failed part (ticket, branch, merge request):

`0` every part that applies was printed · `1` the ticket could not be read (a Jira request failed or got no answer) · `3` `$JIRA_EMAIL`, `$JIRA_API_TOKEN` or the Jira site is not set (one line says which) · `4` no such ticket, or the account cannot see it (Jira also answers like this to some bad credentials) · `5` Jira refused the credentials or permission (401/403) · `6` the branch part failed: `--dir` is not a directory or not a git worktree · `7` the merge request part failed: `glab` could not answer (`none for branch` is not a failure) · `64` usage (also: no key given and none in the branch) · `70` unexpected. `cc-ticket --help` prints them.

On a non-zero exit the skill you are following has the old manual steps as a fallback; use them only for the part that failed. Do not retry with credentials from anywhere else.
