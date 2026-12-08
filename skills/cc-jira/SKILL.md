---
name: cc-jira
description: >-
  The routine Jira steps of Daniel's ticket workflow as single idempotent shell
  commands: assign a ticket to Daniel, put it in the active sprint and move it
  to In Progress (start), add it to the sprint (sprint), set Test Lead to
  Daniel when QA begins (qa-start), mark it as passing QA (pass-qa), put a merge
  request URL on its Merge Request line (link-mr), and a compact view (labels,
  sprint, Test Lead, parent, links). Use instead of walking those Jira calls by
  hand, and never decode a token from the keychain to make them. Use whenever
  "cc-jira" is mentioned.
---

# Jira ticket steps in one command (cc-jira)

Each command reads the ticket first and writes only what differs, so running it twice makes no writes the second time and says so. It uses `$JIRA_EMAIL` and `$JIRA_API_TOKEN` from the environment and nothing else: it never reads the keychain, never calls `acli` for auth, and never prints the token. Do not work around a missing variable; report it.

```bash
cc-jira view     <KEY> [--json]
cc-jira start    <KEY> [--dry-run] [--json]
cc-jira sprint   <KEY> [--dry-run] [--json]
cc-jira qa-start <KEY> [--dry-run] [--json]
cc-jira pass-qa  <KEY> [--dry-run] [--json]
cc-jira link-mr  <KEY> <merge-request-url> [--dry-run] [--json]
```

Resolve the binary: `cc-jira` on `PATH`, then `~/.local/bin/cc-jira`, then `~/.agents/skills/cc-jira/cc-jira`. `KEY` is `LW-123`; a branch name containing one works too.

| Command | What it does, each step skipped when already so |
|---|---|
| `view` | read-only: key, type, summary, status, assignee, sprint, Test Lead, labels (`test_plan_reviewed` means the test plan is approved), parent, links |
| `start` | assignee → Daniel · add to the active sprint · transition to In Progress |
| `sprint` | add to the active sprint, then read the ticket back to confirm |
| `qa-start` | Test Lead → Daniel when empty or someone else; changes nothing else |
| `pass-qa` | transition to Ready For Deployment · comment `Passed QA.` |
| `link-mr` | put the URL on the description's `Merge Request` line (`Merge Request: <url>`); skipped when a `Merge Request: <url>` is already there or the description has no `Merge Request` (or `Merge Request: TBD`) line |

## Output

One line per step (`assignee: already Daniel Kesler`, `sprint: added to 27C3-M`, `status: To Do → In Progress`), then one closing line with the ticket's resulting state and `(nothing to change, no writes made)` or `(N writes made)`. `--json` prints one object instead.

`--dry-run` does the reads and prints each write it would make, `[dry-run] PUT /rest/api/3/issue/LW-1/assignee {"accountId":"…"}`, and sends none. Use it when you are not sure what a command will do to a ticket.

A step that fails stops the command and prints, on stderr, Jira's status and message plus `already applied: …; not applied: …` (or `nothing was changed`). Re-running is safe: it picks up where the failure left off.

## Sprint

LW tickets join the active sprint of board 595 (`jira.sprintBoardId`); tickets of any other project join that project's own open sprint, found the way `start-ticket` always did (`project = X AND sprint in openSprints()`). `start` with no active sprint prints `sprint: no active sprint … — skipped` and still does the assignee and the status; tell Daniel. `sprint` with none exits 6.

## Transitions

Found on the ticket, never hard-coded. When the target status is not reachable from where the ticket is, `cc-jira` lists the transitions that are available, changes nothing and exits 2. Do not guess another transition; tell Daniel.

## Exit codes

`0` done or nothing to change (also `--dry-run`) · `1` a Jira request failed, an ambiguous sprint, or a write that read back wrong · `2` target status not reachable (transitions listed) · `3` `$JIRA_EMAIL`, `$JIRA_API_TOKEN`, the Jira site or `user.jiraAccountId` is not set (one line says which) · `4` no such ticket · `5` Jira refused the credentials or permission (401/403) · `6` `sprint`: no active sprint · `64` usage · `70` unexpected. `cc-jira --help` prints them.

On a non-zero exit, the skill you are following has the old manual steps as a fallback; use them only for what `cc-jira` said was not applied. Do not retry with credentials from anywhere else.
