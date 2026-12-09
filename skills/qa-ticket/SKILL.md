---
name: qa-ticket
description: Run a QA session for a Jira ticket — pull the QA steps from the ticket, wait while the tester works through them, collect any issues found, then post either a QA-passed comment or an issues-found comment on the ticket when done. Use when invoked as `/qa-ticket <ticket-or-branch>` or when mkpanes launches in --qa mode.
---

# QA Ticket Skill

Run an interactive QA session for a Jira ticket. Pull the steps, wait for the tester to work through them, then post the outcome as a comment on the ticket.

When this runs in a Command Center window (`<repo>_qa_<branch>` worktree, window `<KEY> - QAing`), your manager is whoever `cc-report` routes to from this directory — normally the **qa hub's central agent** (the window lives in the `qa` tmux session, tab 2 of Command Center), otherwise the **Command Center QA specialist**. Report milestones with `cc-report` and no target (`"<KEY>: QA started"`, `--severity attention "<KEY>: issue found — <one line>"`, `"<KEY>: QA passed, comment posted"` / `"<KEY>: N issues posted"`); one line each. A `[cc mail]` from the manager asking for status gets a one-line `cc-report`, not a chat reply.

## Known Constants

- **Cloud ID** (do not look up): `3be885af-99d6-4514-939e-3c99560b10eb`
- **Daniel Kesler** — account ID: `712020:1a6dc1ec-48ca-40bf-81ad-3cc54adc8642`, email: `dkesler@digi.com`. Do NOT call `atlassianUserInfo`.
- **Test Lead** (Jira Key Details) — field ID `customfield_11800` (user picker). Set to Daniel when a QA session starts (`cc-jira qa-start <KEY>`).

## Tool Names

This skill reads the ticket with `cc-ticket` (Step 1) and refers to MCP tools by short name (e.g. `getJiraIssue` in the fallback, `addCommentToJiraIssue`). Some runtimes expose them under a longer qualified name (e.g. `mcp__claude_ai_Atlassian__getJiraIssue`, loaded via ToolSearch). Resolve and load the qualified form if needed.

## Input

Argument: a ticket key (e.g. `LW-17189`) or a branch name containing one.

- Extract the Jira key by matching `[A-Z]+-\d+`.
- If no key can be found, stop and ask the user for the ticket key.

## Workflow

### Step 1: Fetch the ticket

```bash
cc-ticket context <KEY> --only ticket --full
```

It reads the ticket with GET requests only (no Jira write) and prints the ticket part: `<KEY>  <type>  <summary>` and URL, `status`, `assignee`, `sprint`, `test lead` (the `customfield_11800` Test Lead, which Step 2 reads), `labels`, and the description's **QA Steps** block as markdown (`[qa steps]`; `QA Testing Steps` and `Test Cases` count as the same section), with the Acceptance Criteria block above it. `--full` keeps long blocks whole: Step 3 displays the QA steps exactly as written, so they must never be cut.

Show the ticket summary so the tester can confirm it's the right one.

If `cc-ticket` is missing or its ticket part prints `FAILED` (it exits non-zero; `3` credentials not set, `4` no such ticket, `5` refused, `1` Jira unreachable), do the old step: call `getJiraIssue` with the cloud ID and extracted key, requesting fields `["summary", "description", "status", "customfield_11800"]` with `responseContentFormat: "markdown"`. Never decode a token from the keychain or from `acli`.

### Step 2: Set Test Lead to Daniel

When Daniel begins QA, the ticket's **Test Lead** (Key Details) must be Daniel.

Run:

```bash
cc-jira qa-start <KEY>
```

It reads `customfield_11800` and, if Test Lead is empty or someone else, sets it to Daniel; it touches nothing else (`--dry-run` shows the write without making it).

1. When it prints `test lead: already …`, skip silently — say nothing about it.
2. When it prints `test lead: set to …`, carry on; it is not worth a message.
3. If it exits non-zero (field not on screen, permissions, no credentials, etc.), tell Daniel once in one line and continue the QA session — do not block testing.

If `cc-jira` is missing, or exits non-zero for a reason other than Jira refusing the edit, set it by hand: read the `test lead:` line of the Step 1 printout (display names; Daniel's reads `Kesler, Daniel`; with the old Step 1 fallback, read `customfield_11800` from the issue); if Test Lead is not Daniel (`accountId` `712020:1a6dc1ec-48ca-40bf-81ad-3cc54adc8642`), call `editJiraIssue` with:

```json
{ "customfield_11800": { "accountId": "712020:1a6dc1ec-48ca-40bf-81ad-3cc54adc8642" } }
```

Do **not** change assignee, status, sprint, labels, or description in this step.

### Step 3: Surface the QA steps

Look for a `## QA Steps` section in the ticket's description — the `[qa steps]` block of the Step 1 printout (or `qa steps: not found in the description`). Older tickets may use `## QA Testing Steps` or `## Test Cases` instead — treat those the same (`cc-ticket` already does).

**If QA steps exist in the ticket:** extract and display them exactly as written. Do not reformat or summarize — the tester needs the literal steps.

**If no QA steps exist:** invoke the `lists-fe-qa-steps` skill to generate them from the branch diff and ticket context. Present the generated steps. Do NOT offer to add them to the ticket (this is a read-only QA session).

After showing the steps, say:

> "Ready when you are. Tell me any issues as you find them, and let me know when you're done."

### Step 3b (optional): a Grok Bot runs the steps on staging

When Daniel asks for it ("have grok run these", "send to the bot", `/qa-ticket KEY --grok`),
follow the `grok-qa` skill from this chat: it splits out steps the Bot cannot do on
staging, builds the task, waits for Daniel's yes, starts the run with the report coming
back to this worktree, and handles the Bot's report. Its
FAIL rows enter Step 4's list as **candidates** that Daniel confirms; Daniel keeps the
steps the Bot could not do. Never offer this unprompted — `--grok` typed by Daniel is the
prompt.

### Step 4: QA session — collect issues

Wait. The tester will work through the steps and report back. During this phase:

- Accept issue reports in any form ("it's not working when I do X", "found a bug: Y", etc.)
- Keep a running internal list of issues as the tester describes them
- Acknowledge each issue briefly ("Got it — logged.") and wait for more
- Do not ask clarifying questions unless an issue description is genuinely unclear
- Stay ready until the tester signals they are done

Signals that the session is done (any of these):
- "done", "that's it", "all good", "passing", "pass", "approve", "no issues", "looks good", "ship it"
- "found issues, done" / "that's all the issues"

### Step 5: Post the outcome comment

**If no issues were reported** (tester approved):

Post this comment on the ticket via `addCommentToJiraIssue`:

```
Passed QA.
```

**If issues were found:**

Format the issues as a numbered list and post this comment:

```
QA — Issues Found

1. <Issue 1 as described by the tester, cleaned up to one clear sentence>
2. <Issue 2>
...
```

Clean up the tester's wording only to fix obvious typos or sentence fragments — preserve their meaning exactly, don't editorialize or add context they didn't give.

### Step 6: Report

Print a short summary:

```
LW-##### — <summary>
• Comment: <"Passed QA." posted | X issues posted> ✓
<ticket URL>
```

## Fallback: Atlassian MCP unavailable

If MCP tools are not responding, probe `acli` (`acli jira auth status`). If authenticated, use `acli jira workitem comment add --key <KEY> --comment "<body>" -y` to post the comment. If neither works, show the tester the comment text and ask them to post it manually.

## Critical Rules

- ALWAYS set Test Lead (`customfield_11800`) to Daniel at session start (Step 2, `cc-jira qa-start`) when Daniel is the tester
- NEVER transition the ticket status — that is the tester's or /pass-qa's responsibility
- NEVER change assignee, sprint, or labels during QA (Test Lead only)
- NEVER update the ticket description
- NEVER offer to modify the QA steps on the ticket
- NEVER post the comment until the tester signals they are done
- NEVER post a comment or call QA passed on a Grok Bot report alone — Bot findings are candidates Daniel confirms (`grok-qa`)
- ALWAYS show the comment text to the tester before posting, and wait for confirmation
- Keep the QA session low-noise — brief acknowledgements only, let the tester focus on testing
