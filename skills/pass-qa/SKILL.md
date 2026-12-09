---
name: pass-qa
description: Mark a Jira ticket as passing QA — transitions it to "Ready For Deployment" and adds a comment from Daniel saying he passed the QA. Use when the user says "pass QA", "QA passed", "mark as QA passed", or invokes /pass-qa. Accepts an optional ticket key argument; infers from the current git branch if omitted.
---

# Pass QA Skill

Move a Jira ticket to "Ready For Deployment" and add a QA-passed comment from Daniel.

## Known Constants

- **Cloud ID** (do not look up): `3be885af-99d6-4514-939e-3c99560b10eb`
- **Daniel Kesler** — account ID: `712020:1a6dc1ec-48ca-40bf-81ad-3cc54adc8642`, email: `dkesler@digi.com`. Do NOT call `atlassianUserInfo`.

## Tool Names

This skill refers to MCP tools by short name (e.g. `getJiraIssue`). Some runtimes expose them under a longer qualified name (e.g. `mcp__claude_ai_Atlassian__getJiraIssue`, loaded via ToolSearch). Resolve and load the qualified form if needed — the short names always refer to the same Atlassian operations.

## Input

Optional argument: a ticket key (e.g. `LW-17189`) or a branch name containing one (e.g. `LW-17189-fix-thing`).

- Extract the Jira key by matching `[A-Z]+-\d+`.
- If no argument is given, run `git branch --show-current` via Bash and extract the key from the branch name the same way.
- If no key can be found either way, stop and ask the user for the ticket key.

## Workflow

### Step 1: Fetch the ticket

Run `cc-jira view <KEY>` (read-only). Confirm the ticket exists and show its summary and status to the user so they can verify it's the right one. If `cc-jira` is missing or cannot read it, call `getJiraIssue` with the cloud ID and extracted key, requesting fields `["summary", "status"]`.

### Step 2: Transition and comment

Run:

```bash
cc-jira pass-qa <KEY>
```

It does Steps 2 and 3 of this skill, in order:

1. Reads the ticket's available transitions and finds the one whose target status is `Ready For Deployment` (case-insensitive). If there is none it changes nothing, lists the transitions that are available, and exits 2: tell the user and stop — do not guess another transition and do not comment. If the ticket is already `Ready For Deployment` it skips the transition.
2. Applies the transition.
3. Adds the comment `Passed QA.` (a plain comment made by Daniel's credentials). If the ticket is already `Ready For Deployment` and Daniel's `Passed QA.` comment is already on it, it skips the comment, so running it twice posts nothing the second time.

`cc-jira pass-qa <KEY> --dry-run` prints the two writes without making them.

If `cc-jira` is missing or exits non-zero for a reason other than exit 2, do it by hand and only for what it said was not applied (never decode a token from the keychain or from `acli`): `getTransitionsForJiraIssue`, find the transition whose target status name is `Ready For Deployment` (if none, tell the user and stop), `transitionJiraIssue` with that ID; then `addCommentToJiraIssue` with the body

```
Passed QA.
```

This comment is made by Daniel's authenticated session — no need to set author explicitly.

### Step 3: Report

Print a one-line confirmation (from the `cc-jira pass-qa` output):

```
LW-##### — <summary>
• Status:  → Ready For Deployment ✓
• Comment: "Passed QA." added ✓
<ticket URL>
```
