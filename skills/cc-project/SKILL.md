---
name: cc-project
description: >-
  Routine PROJECT.md bookkeeping as single commands, and a short brief of a
  project for workers. Project central agents: tick a step, add a Log line,
  record a question for Daniel or his answer, replace Current state, or log and
  report upward in one call (cc-project report) instead of hand-editing
  PROJECT.md. Task-tab workers: run cc-project brief --task "<title>" instead
  of reading the whole PROJECT.md. Use whenever a prompt mentions cc-project,
  or when a worker report has to be folded into PROJECT.md.
---

# PROJECT.md without the hand edits (cc-project)

A project's `PROJECT.md` runs to 50-70 KB, most of it Plan history and Log. `cc-project` does the routine edits in one command each and prints the part of the file a worker needs. It never creates a section and never touches a line it was not asked about; the Plan and larger rewrites stay hand edits.

Resolve the binary: `cc-project` on `PATH`, then `~/.local/bin/cc-project`, then `~/.agents/skills/cc-project/cc-project`. It works from the project directory or any subdirectory. From anywhere else (a worker's git worktree, for example) add `--project <name or path>`. With no project it prints one line and exits 1.

## Workers: read the brief, not the file

```bash
cc-project brief --task '<your tab title>' [--project <name>]
```

Prints the header lines (Status, Updated, Epic, Plan), Goal, Current state, the open Next steps numbered `#n`, the open Needs items, and, with `--task`, the step that matches your title (`>> #n …`). The last line, `Left out — …`, names every section it skipped and its size (Plan, Decisions, Log, history, the collapsed done steps). Read `PROJECT.md` itself only for a section on that line that your task needs. A line ending in `[…+N chars; PROJECT.md line L]` was clipped, and `[… cut …]` marks a section cut for size; the marker says where to read the rest. `--json` gives the same data as JSON.

Workers never edit `PROJECT.md`; report to the central agent.

## Central agent: one command per worker report

| Command | Effect |
|---|---|
| `cc-project report "<text>" [--severity info\|warn\|attention]` | log it, then `cc-report projects "<project>: <text>"`; the usual reply to a worker report |
| `cc-project log "<text>"` | append one dated entry to `## Log` |
| `cc-project tick "<step>"` / `untick "<step>"` | toggle one `## Next steps` checkbox |
| `cc-project need "<question>"` | add an open checkbox under `## Needs <user>` |
| `cc-project resolve "<question>" "<answer>"` | tick that Needs item and add `question — answer` to `## Decisions` |
| `cc-project state "<paragraph>"` (or `-` for stdin) | replace the text of `## Current state` above its first `###` sub-heading (`--all`: everything) |
| `cc-project archive-log [--keep 15] [--dry-run]` | move older Log entries to `.cc/log.md`, history/superseded sections to `.cc/history.md`; only on Daniel's word |

- A step or question is matched by prefix, then by substring, ignoring case and markdown emphasis; or write `"#n"` (**quote it**: an unquoted `#` starts a shell comment) with the number `brief` prints. Several matches: the candidates are listed with their numbers, exit 1, nothing changed. Tick the one you mean with `"#n"`.
- A missing section lists the headings that exist and exits 1 with nothing changed. Make that edit by hand.
- Each write prints the line(s) it added or changed and bumps `**Updated:**`. Log and Decisions lines are written like the file's own (`- 2026-12-08: text`, with `HH:MM` when the neighbouring entries have a clock time), new entries last, or first in a newest-first file.
- `state` drops the old text: fold anything worth keeping into the Log or a sub-section first.
- `report` sends nothing if the log line could not be written. If the log line is written but `cc-report` fails, it says so and exits 3: send the report again with `cc-report projects`. `cc-report` keeps up to 1000 characters (`report` notes it when the line is longer).
- Two commands at once are serialized (`.cc/project.lock`); none is lost.

Exit codes: `0` ok · `1` no project / section missing / no match / ambiguous / out of range · `3` report failed after the log line was written · `4` lock timeout · `64` usage · `70` unexpected. `cc-project --help` prints them.
