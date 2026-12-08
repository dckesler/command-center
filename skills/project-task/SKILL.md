---
name: project-task
description: >-
  For a project's central agent: open a task tab (tmux window) inside the
  project's own tmux session running a worker cursor-cli agent that reports
  back to the central agent via cc-report project:<name>. Code work goes in a
  git worktree (--repo, --ticket/--branch) created like Command Center's
  worktrees; other work runs in the project dir. Also message a task tab or
  list them. Use when delegating a self-contained piece of project work, when
  the user says "open a tab for X", "spin off a task", "start ticket LW-#### for
  this project", "delegate X", or invokes /project-task.
---

# Delegate project work to a task tab

You are (or are acting for) the **central agent** of a `~/projects/<name>` project, in its tmux session. Self-contained work goes in its own tab so you stay free to manage. Resolve the binary: `project-task` on `PATH`, then `~/.local/bin/project-task`, then `~/.agents/skills/project-task/project-task`. The project is inferred from your cwd / tmux session; pass `--project <name>` only from elsewhere.

## Decide the kind of tab first

| The work is… | Use |
|---|---|
| code changes in a repo, with a Jira ticket | `project-task --repo <repo> --ticket <KEY> "<task>"` |
| code changes in a repo, no ticket | `project-task --repo <repo> --branch <name> "<title>" "<task>"` (or omit `--branch`: defaults to `<project>-<title-slug>`) |
| research, docs, drafts, reviews, anything not touching a repo | `project-task "<title>" "<task>" [--dir sub]` |

**Rule: code changes always happen in a worktree.** Never point a worker at a repo's main checkout, never clone into the project directory. If Daniel names a ticket or a repo, it is a worktree tab. If a plain tab discovers it needs repo changes, it reports back and you reopen it with `--repo`.

`<repo>` is a mkpanes alias (`lists`, `api`, `smartsense-one-skeleton`, … — the `case "$ARG"` block in `~/.local/bin/mkpanes` is the list) or a path to a git repo. Only aliased repos appear on Command Center's worktrees tab; if a repo you need is missing, tell Daniel to add the alias to mkpanes.

## What a worktree tab does

Delegates to `mkpanes <repo> -w <branch> -s <project-session> --prompt-file …`, so it behaves exactly like Command Center's worktrees:

- worktree `<repo>_<branch>` next to the repo; branch fetched from origin, reused if it exists, otherwise created from the default branch (`--from <base>` to override)
- vim / agent / shell panes; `nvm use && <install>` in a bottom pane when there is a `package.json`
- the worker prompt: with `--ticket`, start with `/start-ticket <KEY>` (plan → implement → `push-branch` → `babysit-branch`, no approval stop; questions come to you, not Daniel); without, commit on the branch and report done — you tell it whether to push
- tab name keeps the ticket key / branch so both the project session and the worktrees tab can find it

## Arguments

- **title**: short, unique, tab-friendly (≤ 40 chars, no `:` or `.`). With `--ticket` it defaults to the key.
- **task**: one paragraph. What to produce, where, how the worker knows it is done, constraints. With `--ticket` and no task text, the worker just works the ticket.
- One task per tab. Do not open a tab for something you can do in a minute.

The worker's prompt is saved to `.cc/tasks/<slug>.txt`. It tells the worker to run `cc-project brief --task '<title>'` (a short brief of `PROJECT.md`, not the whole file; it reads `PROJECT.md` itself only for the sections the brief lists as left out), never edit `PROJECT.md`, and report to you with `cc-report project:<name> "<title>: …"` on start, progress, blocked, and done.

## Reports from workers

They arrive in your chat as `[report HH:MM] (severity) <title>: <text>` and are appended to `.cc/inbox.jsonl`. For each:

1. Fold the result into `PROJECT.md` with the `cc-project` skill: `cc-project tick`, `cc-project state` (Current state), and `cc-project report "<one line>"` (Log line, then the report upward in one call). Add new Next steps by hand.
2. **Answer the worker yourself whenever the approved Plan or PROJECT.md settles it** — its implementation plan, which of two approaches, a scope edge, whether to push — with `project-task --message "<title>" "<answer>"`. You hold the plan Daniel approved; approving within it is your job, not his.
3. Escalate only a true ambiguity (two product-different readings, or scope the Plan does not cover): `cc-project need "<question> (<title>)"`, then `cc-project report --severity attention "needs you — <question>"`, and keep other steps moving. When he answers, `cc-project resolve "<start of the question>" "<answer>"` and relay with `--message`.
4. "MR ready for review" → pass upward once with `--severity attention` (Daniel's review is a gate; the ticket stays In Progress). When Daniel tells you he posted an MR for review → relay it with `--message` so the worker moves the ticket to Code Review — never move it yourself, never without his message. "MR merged / ticket Done" → run the `wrap-up` skill for that tab (worktree removed, tab closed), cc-project tick the step, cc-project log it, start the next step.
5. When a task finishes, send `cc-project report "<title> done — <one line>"` and start the next unblocked step from the Plan (keep `projects.maxParallelTasks` tabs busy).

## Checking on a worker: `--peek`

Before you capture a tab's pane by hand, run `project-task --peek` (it never types; `tmux capture-pane` is the only thing it runs against a pane). One line per task tab:

```text
SSONE-638 | wt smartsense-one-skeleton@SSONE-638 | working 13m | report 12m ago: "progress — MR !644 is green…" | mail 1 waiting 3m | ⚠ prompt: Run this command? git push origin HEAD  [y / tab / esc or n]
```

Fields, in order, each left out when it does not apply: the tab title; the ticket key and worktree (`wt <repo>@<branch>`); the agent's hook state and how long it has been in it (`working 13m`, `idle 2h`, `ended 9m`, `no state recorded`; a note such as `(pane looks idle)` or `(pane looks busy)` appears when the hook state and the pane disagree); the tab's newest `cc-report` and its age (severity shown unless `info`; cut to 140 characters); `mail N waiting <age>` for undelivered cc-mail (`dir shared with central` when the tab runs in the project directory, whose mailbox the central agent shares); and a pane reading:

- `⚠ prompt: <text>` — the last 15 lines of the agent's pane show a permission prompt (`Run this command?`, `Write to this file?`, …), an AskQuestion form, a plan approval (`Ready to build?`), a mode switch, the workspace-trust box, or a menu or `[y/n]` waiting for a key. The text is the prompt line plus the command or file it is about. The worker cannot continue until someone answers it in that pane; if it is not something the plan lets you decide, tell Daniel which tab.
- `✎ draft: "<text>"` — unsent text in the agent's input box. cc-mail never types over it, so mail waits for the worker's next turn.
- `pane: shell, no agent running` — the worker's agent exited and left a shell; `pane: no agent UI recognised` — unreadable, use `--raw`.

```bash
project-task --peek                          # every task tab (same as --all)
project-task --peek "<tab title>"            # one tab; exact title, else prefix or substring, also a ticket key
project-task --peek "<tab title>" --raw      # plus the last 40 pane lines (--lines N to change); only when the summary is not enough
project-task --peek --json                   # the same facts as JSON
```

An unknown or ambiguous title lists the tabs that exist and exits 1; a project whose tmux session is not running exits 1 too. Capture a pane yourself only when `--peek --raw` does not show what you need.

## Other commands

```bash
project-task --list                          # task tabs in this project, with their directories
project-task --message "<title>" "<text>"    # message a task tab's agent (delivered by hook while it works, typed only when it is idle and nobody is typing there)
```

## Rules

- Never open a tab named `central`.
- Do not start a second tab for the same work; use `--message` to steer the existing one.
- Open tabs only for steps of an approved Plan (`**Plan:** approved` in PROJECT.md), or for a spike that informs a plan you are writing. Nothing else starts before approval.
- Wrap up your own task tabs (`wrap-up` skill) once their MR is merged and the ticket is Done. Tabs with an open MR, an unmerged branch, or unanswered questions stay — Daniel decides those.
