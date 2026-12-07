---
name: cc-mr
description: >-
  Read one GitLab merge request from the shell and wait on it without polling
  from your own loop: a one-line status (state, head SHA, CI of that SHA, merge
  status, conflicts, approvals, open threads, Jira status), and blocking
  commands that wait for the CI pipeline, the review comments, the merge or
  the QA Audit jobs and return the result. Use when you babysit a branch,
  wrap up an MR, or need the canonical state of an MR, instead of re-running
  glab/jq snippets. Read-only against GitLab. Use whenever "cc-mr" is mentioned.
---

# One MR, one command (cc-mr)

Every `glab`/`jq` poll you run costs a full model request. `cc-mr` moves the waiting into one blocking command: run it once, get the result. It never plays, retries or cancels a job, never merges, and never posts or resolves a comment — those stay separate steps you do yourself.

```bash
cc-mr status      [ref] [--json]
cc-mr wait-ci     [ref] [--timeout 45m] [--interval 30s]
cc-mr wait-review [ref] [--max 5m]      [--interval 30s] [--full]
cc-mr wait-merge  [ref] [--timeout 20m] [--interval 10s]
cc-mr wait-audit  [ref] [--timeout 3m]  [--interval 10s]
```

Resolve the binary: `cc-mr` on `PATH`, then `~/.local/bin/cc-mr`, then `~/.agents/skills/cc-mr/cc-mr`. Needs `glab` logged in. `ref` is `!iid`, an MR URL, a branch, or a Jira key; with none it uses the current branch of the working directory (run from inside the repo checkout). No MR found: one line on stderr, exit 1.

## Run the wait commands once

The wait commands block until they have an answer. Run one **once** and wait for it — in the background with a single `AwaitShell`, or in the foreground with a timeout longer than the command's own `--timeout`. **Never** re-run one in a polling loop or wrap it in `sleep`: it already polls for you, retries a failed `glab` call on the next interval, and the result is always the **last stdout line**. Progress goes to stderr, at most once a minute; ignore it.

## status

```
!615 opened draft=no sha=1a2b3c4d ci=success(1a2b3c4d) merge=mergeable conflicts=no approvals=1/1 (gbird) threads=2 open (1 human 3h, 1 bot) jira=In Progress
```

`sha` is the MR's head commit; the SHA in `ci=…(…)` belongs to the pipeline reported, so a stale pipeline shows. `merge` is GitLab's `detailed_merge_status`; `threads` counts unresolved resolvable threads (the `cc-mrs` definition) with the age of the newest human one. `jira=` is left out when the branch has no ticket key. Exit 0. `--json` prints the full object.

## wait-ci

Checks conflicts once, then waits for the pipeline of the MR's **current head SHA** (the merge request pipeline; the push pipeline when the repo has none). If the head moves while waiting it stops.

| last stdout line | exit | meaning |
|---|---|---|
| `success <url>` | 0 | green |
| `failed <url>` | 1 | red; failed jobs (`<stage> / <name>` plus the last 40 log lines, up to 3 jobs) are printed before it |
| `canceled <url>` / `skipped <url>` | 1 | nothing ran |
| `timeout <state> <url or none>` | 2 | still not terminal; ` (GitLab could not be reached)` is appended when the last poll failed |
| `manual <url>` | 3 | held by a manual gate; the line before it, `waiting on manual jobs: <stage> / <name>, …` (6 at most, then `(+N more)`), names the jobs, so a QA Audit gate is told apart from an earlier manual job |
| `conflicts <target_branch>` | 4 | conflicts; nothing was polled |
| `head moved <old>→<new>` | 5 | a new push; start over for the new SHA |

## wait-review

Waits for CodeAnt to finish reviewing the head commit (or for 2 polls with no CodeAnt activity, or 10 polls; `--max` bounds the wait), then prints every **open** comment — any author, plain comments included — as one JSON line, and a count line last. Exit 0.

```
{"discussion_id":"…","author":"…","is_bot":false,"resolvable":true,"notes":2,"last_author":"…","updated_at":"2026-12-07T19:11:19.218Z","since_head":true,"file":"src/a.ts","line":12,"body":"…"}
8 open: 4 threads, 4 general (3 new since head)
```

- `resolvable:true` is a review thread: triage it, then reply and resolve. `resolvable:false` is a general MR comment; it can never be resolved, so it stays in the list on every round.
- `updated_at` is the newest non-system note in the discussion; `since_head` is true when that is at or after the head commit. Bots edit their summary comments in place on each push, so an edited one shows `since_head:true`.
- **First round on an MR: run with `--full` and triage every entry.** Later rounds (without `--full`): triage the general comments with `since_head:true`; a general comment with `since_head:false` was already seen in an earlier round. Resolvable threads are triaged every round.
- Without `--full`, an old bot summary (`is_bot`, not resolvable, `since_head:false`) is cut to its first 300 characters and marked `"truncated":true`. Everything else keeps its full body.
- Count line: `N open: R threads, G general (K new since head)` — R resolvable entries, G non-resolvable, K non-resolvable with `since_head:true`.

CodeAnt's completion and status comments are left out.

## wait-merge

`merged` → exit 0; `closed` → exit 1; still open at the timeout → `opened <detailed_merge_status> ci=<status>`, exit 2, preceded by a `QA Audit jobs not run: …` line when the head pipeline has QA Audit jobs that nobody has played.

## wait-audit

For the QA Audit stage of the head pipeline: waits until no job is pending or running, prints `<name> <status>` per job, then `audit N/M success`. Exit 0 when all succeeded, 1 otherwise, 2 on timeout. No such stage → `no QA Audit stage`, exit 0. Playing a QA Audit job is an attestation that needs Daniel's explicit yes; `cc-mr` never does it — you play the job yourself, then run `wait-audit`.

## Exit codes

`0` ok · `1` not found / failed / closed / not all green · `2` timeout · `3` manual · `4` conflicts · `5` head moved · `64` usage error · `70` unexpected error. `cc-mr --help` prints the full table.
