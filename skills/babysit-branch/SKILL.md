---
name: babysit-branch
description: Get a GitLab MR merge-ready — resolve conflicts with the target branch, poll the CI/CD pipeline until it reaches a terminal state (updating from the target branch when a failure looks unrelated), then collect unresolved MR review comments (any author, including CodeAnt and humans), triage them autonomously — fix the ones worth fixing in the working tree, close the rest with a reason — push the fixes with /push-branch without asking, and loop back to CI polling after every push until CI is green on the current HEAD with no open threads — then notify Daniel that the MR is ready for his review. The Jira ticket stays In Progress through all of that; it moves to Code Review only after Daniel says he has posted the MR for review. Asks only when a decision genuinely needs him. Can be invoked standalone on any branch that already has an open MR, or handed off from /push-branch. Use when the user asks to watch CI, babysit a branch, or wait for review comments, and ALWAYS after pushing new commits to a branch that has an open MR.
---

# Babysit Branch Skill

Wait on the CI/CD pipeline of the current branch's open GitLab MR until it reaches a terminal state. Then wait for review comments to settle, collect unresolved discussions from **any author** (humans and bots), and **triage them yourself**: fix every comment that is worth fixing, close the rest with a reason, summarize what you did, and push the fixes with `/push-branch` — which lands back here for the new pipeline. Keep looping until CI is green on the current `HEAD` and no thread is open, then tell Daniel the MR is ready for his review. **The Jira ticket stays `In Progress` the whole time.** Daniel reviews the MR himself; when he approves he posts it for the team's review and tells you — only then does the ticket move to `IN CODE REVIEW` (Step 6).

Daniel is not watching. He hears from this skill at exactly two kinds of moment: **the MR is ready** (Step 5), and **a question only he can answer** — a conflict where both sides are intentional (Step 1a), a CI failure you cannot fix within the MR's scope (Step 1c), a reviewer question about product intent (Step 4). Everything else — which comments to fix, whether to push, whether to update from the target branch, whether to retry a flaky job — is your call. Never ask "ready to push?" or "fix or continue?". Never move the ticket to Code Review on your own — not on a green pipeline, not on "ready for review"; only on Daniel's word that he posted it.

## Running the wait commands

The waiting is done by one blocking command, `cc-mr` (`wait-ci`, `wait-review`; `cc-mr status` reads the MR once). Run it from inside the repo checkout so `glab` resolves the project, and make **one call**: in the foreground, with the longest timeout your shell tool allows. If the tool returns before the command finishes because it moved it to the background, wait on that same shell (for example with `AwaitShell`). Never start a second `cc-mr`, and never poll with `sleep` or by re-running it. Progress goes to stderr; the **last stdout line is the result**, and the exit code tells you which branch to take. Refer to the MR as `'!<MR_IID>'` (quoted).

## Notifying Daniel

When you reach Step 5 or stop on a question, say it in the chat **and**, when `cc-report` is on `PATH` and `$TMUX_PANE` is set, run one of:

```bash
cc-report --severity attention "<KEY>: MR ready for review — <MR URL>"
cc-report --severity attention "<KEY>: needs you — <the question in a few words>"
```

`cc-report` picks the destination itself (the project's central agent, or Command Center's worktrees tab) and marks this tmux tab, so Daniel sees it without watching the pane. Status lines ("pipeline running", "2 fixed, 1 closed") stay in the chat — do not report them.

**Standing rule — any push restarts the CI wait.** Whenever new commits land on a branch with an open MR (via `/push-branch`, a manual `git push`, or a fix you committed yourself), re-enter this skill at **Step 1** for the new `HEAD` SHA. A push means a new pipeline and a fresh round of bot/human review; never treat the MR as babysat because an earlier SHA was.

## Where am I? (read this first when resuming)

After an interruption, or when a message arrives mid-run, work out the phase from the conversation history and jump straight there — do not re-derive MR info if it is already known. If a `cc-mr` command was running when you were interrupted, wait on that same shell rather than starting another.

- MR info not yet captured and not handed from `/push-branch` → **Step 0** (derive MR info).
- MR info known, no `wait-ci` result yet for the current head → **Step 1**.
- CI pipeline failed, not yet diagnosed → **Step 1c** (diagnose and act: fix / update / retry / escalate). Escalated and waiting on Daniel → act on his answer when it arrives (a fix → `/push-branch`; "carry on" → Step 2).
- CI pipeline reached a terminal state (non-failed, or held only by the QA Audit gate), review comments not yet read → **Step 2**.
- Review comments read, triage not yet done → **Step 3** then **Step 4** (fix / close autonomously). Triage runs straight through, with no waiting in between.
- Triage done with fixes sitting in the working tree → `/push-branch` (Step 4a hands off itself; if you are here, the push has not happened — run it now).
- Blocked on a question for Daniel with no pipeline in flight → do not run a wait command; wait for his answer. If a pipeline **is** in flight while a question is open (Step 4a's left-open items after a push), keep going with `cc-mr wait-ci` and act on the answer whenever it arrives (Step 4b).
- MR has conflicts with its target branch (`wait-ci` exited 4) and they are not yet resolved → **Step 1a**. If you already asked how to resolve a genuine intent conflict, wait for the answer.
- New commits were pushed to the MR since the last `wait-ci` (a `/push-branch` handoff after triage, a manual push) → **Step 1** for the **new** head. Treat the new push as a fresh round of review: the first `wait-review` after it is read without `--full` (see Step 3).
- Step 5 printed (MR ready) and Daniel has not yet said he posted the MR for review → wait. His message that he posted it → **Step 6** (move the ticket to Code Review). His review feedback instead → fix it, `/push-branch`, back to Step 1; the ticket stays In Progress.
- A message that the MR has unresolved review threads again — from Daniel, or a `[cc mail]` from `cc-mrs` / central after he asked for a pass on his MRs — at any point after Step 5 → **Step 1** if CI is not green on the current head, otherwise **Step 3** (`cc-mr wait-review '!<MR_IID>' --max 0s` reads the comments at once) → **Step 4** on the new threads, then `/push-branch` and the usual loop back to Step 5. Whatever status the ticket has by then (In Progress or IN CODE REVIEW) stays; never move it in either direction for this.

Always reuse the MR IID, MR URL, and branch captured earlier in the conversation rather than re-deriving them.

**Loop:** CI → review comments → autonomous triage → summary → `/push-branch` → back to CI. Do not print Step 5 until that loop has nothing left to do: CI terminal on the current head, no conflicts with the target branch, no open resolvable threads, no untriaged general comments, and no fixes sitting unpushed in the working tree.

Track `ROUNDS` — pushes this skill has caused for this MR. After **5** rounds without reaching Step 5, stop and escalate per *Notifying Daniel*: something is oscillating (a bot re-flagging your fix, a test that fails differently each run) and another round will not fix it.

## Step 0: Derive MR Info (standalone entry only)

Skip this step entirely if the MR IID and MR URL are already known from the conversation (e.g. handed off from `/push-branch`).

Run as a single Bash call:

```bash
git branch --show-current && cc-mr status --json | jq -r '"\(.iid)\t\(.url)\t\(.state)"'
```

- The first line is the **branch name**. The second is the **MR IID**, **MR URL** and state, tab-separated.
- If `cc-mr` finds no MR (exit 1, one line on stderr) or the state is not `opened`, tell the user: "No open MR found for this branch. Push one first with `/push-branch`, or open an MR manually in GitLab." Then stop.

Once captured, proceed to Step 1.

## Step 1a: Conflicts with the target branch

`cc-mr wait-ci` checks mergeability once, before it waits on any pipeline — a conflicted MR can go green and still be unmergeable. It prints `conflicts <target_branch>` and exits 4. (Other `detailed_merge_status` values such as `ci_still_running`, `discussions_not_resolved` or `not_approved` are expected mid-loop; only a conflict needs action here.) Resolve it now, before CI runs on a commit that cannot merge:

1. `git fetch origin <target_branch>` and `git merge origin/<target_branch>` (match the repo's habit — use `git rebase origin/<target_branch>` only if the repo's MRs are normally rebased and the branch is not shared).
2. For each conflicted file, read both sides and the surrounding code. Keep the intent of **both** the branch and the target: a target-side rename or signature change applies to the branch's new code too; a branch-side fix is not dropped because the target touched the same lines.
3. If the two sides want incompatible things (both changed the same behaviour on purpose), `git merge --abort`, show the conflicting hunks with one line on what each side intends, and ask Daniel which wins per *Notifying Daniel*. **Do not run a wait command** — wait for the answer.
4. After resolving, run the repo's checks on the touched files, then continue to `/push-branch` — this is a push, so it hands back here at Step 1 for the new head.

## Step 1: Wait for the CI Pipeline

```bash
cc-mr wait-ci '!<MR_IID>'
```

It waits for the pipeline of the MR's **current head SHA** — not an older pipeline that has not been superseded yet. It prefers the merge request pipeline, and falls back to the branch's push pipeline for repos that never create one (e.g. `smartsense4/core`). If it warns on stderr that local `HEAD` differs from the MR's head, you have local commits that are not on the MR (or the branch is behind): the result is about the MR's code, not yours — push first.

Read the last stdout line and the exit code:

| exit | last line | do |
|---|---|---|
| 0 | `success <url>` | "✅ Pipeline passed for `<branch>`." → Step 2 |
| 1 | `failed <url>` | "❌ Pipeline failed for `<branch>`." The failed jobs and their log tails are printed above it → **Step 1c** |
| 1 | `canceled <url>` | "⚠️ Pipeline was canceled for `<branch>`." → Step 2 |
| 1 | `skipped <url>` | "Pipeline skipped — only manual jobs are configured. No automated CI ran." → Step 2 |
| 2 | `timeout <state> …` | run `wait-ci` once more; a second timeout is an escalation: say what state it is stuck in (and if the line ends `(GitLab could not be reached)`, say that) per *Notifying Daniel* |
| 3 | `manual <url>` | the automated jobs passed and a manual gate holds the pipeline. The line above names the jobs (`waiting on manual jobs: <stage> / <name>, …`). If **every** job named is in the `QA Audit` stage, treat CI as passed → Step 2, and name the QA Audit gate in the Step 5 message as still outstanding. Any other manual job is a question for Daniel (per *Notifying Daniel*). **You never play a manual job.** |
| 4 | `conflicts <target>` | **Step 1a** |
| 5 | `head moved <old>→<new>` | someone pushed while you waited: start Step 1 again for the new head |
| 1 (stderr only) / 64 / 70 | no MR / usage / unexpected | fix the command or the MR ref, or tell Daniel what `cc-mr` said |

Do not include the pipeline URL in any terminal state message. Regardless of which terminal state was reached, proceed to Step 2 unless the table says otherwise (review comments are independent of the CI outcome). Do not touch the Jira ticket here — a green pipeline does not move it (see Step 6). Do NOT print the MR/Jira links yet and do NOT end the loop — the links print only at the very end (Step 5).

## Step 1c: Diagnose Pipeline Failure

This runs **once**, immediately after `wait-ci` reports `failed`. Skip entirely for any other result.

`wait-ci` has already printed what you need: each failed job as `<stage> / <name>` followed by the last 40 lines of its log (ANSI stripped, lines cut at 200 characters, logs for at most 3 jobs, then `... and N more failed jobs`). Read that output; do not fetch the logs again. If it says `no failed jobs in the pipeline`, note "No failed jobs found in pipeline — it may have been a pipeline-level error." and continue to Step 2; a job with `(no log available)` gets "No log available for `<job_name>`."

1. **Write a concise failure summary** in the chat (information, not a question):
   - List each failed job by `<stage> / <job_name>`.
   - Under each job, show the last ~20 meaningful lines of its log. Focus on error lines — lines containing `error`, `Error`, `ERROR`, `FAILED`, `fatal`, `exit code`, or `npm ERR!` are most useful; include the surrounding 3 lines of context.
   - If `wait-ci` reported more than 3 failed jobs, note "… and N more failed jobs. See the pipeline in GitLab for the full list."

2. **Decide whether the failure is this MR's.** A failure is in scope when the failing job exercises files this MR changed, or the error names a symbol, test or path the MR touched. When it looks unrelated (a job this MR did not affect, a flaky integration test, an infrastructure error), check whether the branch is behind its target — another MR may already have fixed it:
   ```bash
   git fetch -q origin <target_branch> && git rev-list --count HEAD..origin/<target_branch>
   ```
   A non-zero count means the branch is behind. Say so in the summary.

3. **Act — do not ask.** Take the first option that fits:
   - **Fix** — the failure is this MR's and the cause is clear from the log (lint, type error, a test the change broke, a missing import, a snapshot the change legitimately altered). Fix it in the working tree, run the failing check locally when you can, show the diff, and run `/push-branch` (Step 0 commits with the standard message; same branch, same MR — never a second MR). It hands back here at Step 1 for the new pipeline.
   - **Update** — the failure looks unrelated and the branch is behind its target. `git merge origin/<target_branch>` (conflicts per Step 1a), then `/push-branch`. The new pipeline tells you whether it was really unrelated.
   - **Retry** — the failure looks unrelated, the branch is current, and the log reads like infrastructure or flake (runner lost, network timeout, a test the MR did not touch that passed on the previous pipeline). Retry each failed job once — `glab api -X POST "projects/:id/jobs/<JOB_ID>/retry"` — and go back to Step 1. The job ids are not in `wait-ci`'s output; the pipeline id is the trailing number of the URL on its `failed` line:
     ```bash
     glab api "projects/:id/pipelines/<PIPELINE_ID>/jobs?scope[]=failed&per_page=100" | jq -r '.[] | select(.allow_failure | not) | "\(.id)\t\(.stage)\t\(.name)"'
     ```
     One retry per SHA; a second identical failure is not flake.
   - **Escalate** — none of the above fits: the cause is unclear, a real fix would break the scope rule below, the same job has failed after two fix rounds, or the retry failed again. Say what failed, what you tried and what you think it needs, then stop per *Notifying Daniel*. When Daniel answers, do what he says (a fix → `/push-branch`; "carry on" → Step 2).

   **Scope rule for any CI fix you make yourself.** Fix the code this MR changed. Never edit `.gitlab-ci.yml`, CI scripts, lint/type/test configuration, thresholds, timeouts or retry counts to make a failure pass; never skip, delete or `.only` a test to get green; never change code outside the MR's scope. If a genuine fix would require any of those, do not do it — report what you found and why it needs a human decision, then ask.

## Step 2: Wait for Review Comments

After CI is terminal, wait until review activity has settled enough to read the comments. Prefer waiting for CodeAnt's finished signal when that bot is reviewing, but **do not require CodeAnt** — human reviewers and other bots count too.

```bash
cc-mr wait-review '!<MR_IID>'
```

On the **first round for an MR** — you have not read this MR's comments in this conversation — add `--full` to that call (Step 3 says why).

It waits until CodeAnt has finished reviewing the current head (an old "finished" comment from a previous SHA does not count), or until there has been no CodeAnt activity for about a minute, or for at most 5 minutes (`--max` changes that); then it prints the open comments (Step 3). It exits 0. If it ends without CodeAnt having finished, a line on stderr says so; carry on with what is there.

## Step 3: Collect the Open Review Comments

`wait-review` prints one JSON line per open discussion from **any author** — resolvable threads *and* general MR comments — excluding CodeAnt's completion and status comments, then a last line `N open: R threads, G general (K new since head)`. Each entry has `discussion_id`, `author`, `is_bot`, `resolvable`, `notes`, `last_author`, `updated_at`, `since_head`, `file`, `line` and `body` (and `"truncated": true` when an old bot summary was cut to 300 characters). Keep the `discussion_id` for each item — you need it to reply and resolve in Step 4.

What to triage:

- **Resolvable threads** (`resolvable: true`): every one, every round. This is the `R` in the count line.
- **General comments** (`resolvable: false`): a plain MR comment, a bot summary (Snyk, Bugbot, CodeAnt's nitpicks and risk summaries). They cannot be resolved, so they never leave the list. On the **first round for an MR**, Step 2 ran with `--full` so every body is whole: triage **all** of them. On later rounds triage the ones with `since_head: true` (new, or edited in place since the head commit); a general comment with `since_head: false` was already seen in an earlier round. Treat as triaged any general comment you already handled in this conversation, by `discussion_id`.

If there is nothing to triage, say so in one line and skip straight to Step 5. Otherwise **do not list the comments for the user to pick from and do not ask anything** — go straight to Step 4.

## Step 4: Triage and Fix Autonomously

Decide for every open comment whether it is worth fixing, then act. Read the referenced code before deciding; do not judge from the comment text alone.

**Fix** a comment when it points at a real defect or a clear improvement that is in scope for this MR: correctness bugs, missing error handling or null checks the code path actually hits, security findings, a test the change should have had, misleading names or comments, dead code the MR introduced, style that violates the repo's own conventions. A human reviewer's request counts as worth fixing unless it is factually wrong — bias toward doing what a teammate asked.

**Close** a comment (resolve with a short reply) when it is: already addressed by the current code, factually mistaken about what the code does, out of scope for this MR (pre-existing code the MR did not touch, a refactor that belongs in its own ticket), a bot nit that contradicts the repo's conventions, a duplicate of another thread, or purely informational. Never close a human's comment as "out of scope" or "disagree" without saying why in the reply.

**Escalate** (neither fix nor close — leave open and list it in the summary) only when the right answer depends on product intent or information you do not have, e.g. "should this be configurable?" or a reviewer asking a question only the author can answer.

For each **fix**: make the change in the working tree; run the repo's relevant checks on what you touched (typecheck / lint / the affected tests — whatever `AGENTS.md` or `package.json` says); run `snyk_code_scan` on modified first-party code if applicable. Then reply on the thread and resolve it:

```bash
glab api -X POST "projects/:id/merge_requests/<MR_IID>/discussions/<DISCUSSION_ID>/notes" \
  -f body="Fixed: <one line — what changed>"
glab api -X PUT "projects/:id/merge_requests/<MR_IID>/discussions/<DISCUSSION_ID>?resolved=true"
```

For each **close**:

```bash
glab api -X POST "projects/:id/merge_requests/<MR_IID>/discussions/<DISCUSSION_ID>/notes" \
  -f body="Closing: <brief reason>"
glab api -X PUT "projects/:id/merge_requests/<MR_IID>/discussions/<DISCUSSION_ID>?resolved=true"
```

**General comments** (`resolvable: false`) cannot be resolved, so there is no resolve call. Decide fix / close / escalate the same way, and then:

- Act on anything actionable in it (a fix goes in the working tree like any other).
- Reply once to a **human's** general comment, saying what you did or why not (`POST .../discussions/<DISCUSSION_ID>/notes` as above; if GitLab refuses a reply to a plain note, post a new MR note that quotes it with `POST projects/:id/merge_requests/<MR_IID>/notes`). Do not reply again on later rounds.
- Do **not** reply to a bot's summary comment.
- List it in the Step 4a summary like any other (a general comment that needed nothing goes under *Closed* with its reason).

Resolve fixed threads now (before the push) so the user's summary and GitLab agree; the fix itself reaches the MR on the next push.

In these `glab api` paths glab fills `:id` in from the current repo (run them inside the checkout); if that fails, substitute the URL-encoded repo slug from `git remote get-url origin`, e.g. `projects/group%2Fsub%2Frepo/...`.

**Do not commit and do not push here.** Leave the fixes in the working tree — Step 4a hands off to `/push-branch`, whose Step 0 commits them with the standard message and pushes.

### Step 4a: Summarize and Push

Print one summary with three groups (omit empty groups):

```
Review triage for `<branch>` — N fixed, M closed, K left open

Fixed
1. <author> — <file:line> — <what the comment asked> → <what you changed>
…

Closed
2. <author> — <file:line> — <what the comment asked> → <why closed>
…

Left open (needs you)
3. <author> — <file:line> — <the question, verbatim or near>
```

Then act on it without asking:

- **Anything fixed** → run `/push-branch` now. It commits (calling out the message), pushes to the same branch and MR (never a second MR), and hands back here at **Step 1** for the new `HEAD`. Increment `ROUNDS`.
- **Nothing fixed, nothing left open** → Step 5.
- **Items left open** → these are questions only Daniel can answer. They are already in the summary under *Left open*; send one `cc-report --severity attention "<KEY>: needs you — <N> review question(s) on !<IID>"` per *Notifying Daniel*. If a push also happened, keep waiting on CI as normal; if not, do not run a wait command — wait. When his answers arrive, handle them per Step 4b.

### Step 4b: Messages from Daniel mid-loop

- **Answers to left-open items** → fold each in as a fix or a close per Step 4; push via `/push-branch` if code changed.
- **Disagrees with a fix or a close** → revert or adjust the fix, or re-open the thread with `glab api -X PUT "...?resolved=false"` and a reply saying why; push if code changed.
- **Stop / not now** → stop. Say what is uncommitted in the working tree and that running `/push-branch` later resumes the loop.

## Step 5: Final Output — MR URL and Jira Ticket URL

Once CI is terminal for the current head **and** no review comments remain untriaged **and** nothing from triage is sitting unpushed in the working tree, confirm the MR is actually mergeable:

```bash
cc-mr status '!<MR_IID>'
```

```
!615 opened draft=no sha=1a2b3c4d ci=success(1a2b3c4d) merge=not_approved conflicts=no approvals=0/1 threads=0 jira=In Progress
```

Read these fields:

- `ci=` must be terminal **for the sha in `sha=`** (the same 8 characters). A different SHA in the parentheses means the pipeline is stale: back to Step 1. `ci=manual(...)` held only by the QA Audit gate (Step 1) is fine; name the gate.
- `conflicts=yes` (or `merge=conflict`) → back to **Step 1a**.
- `threads=` is not `0` (or `merge=discussions_not_resolved`) → a thread was opened or re-opened since triage; back to **Step 3**. (General comments are not in `threads=`: you track those yourself from Step 3.)
- `merge=not_approved` (or anything else that needs a person) is **not** yours to fix — name it in the final line so Daniel knows what is still outstanding. If Step 1 found the QA Audit gate holding the pipeline, name that too ("QA Audit still to run"); you do not play it.

This is the moment Daniel is meant to hear from this skill. Print the block below **and** send `cc-report --severity attention "<KEY>: MR ready for review — <MR URL>"` per *Notifying Daniel*.

If he answers with "let me look" / "open it in tuicr" rather than posting it, run the `local-review` skill (`cc-review local open --commits`): the branch's commits open in tuicr beside you, his comments come back as a list, you fix them, `/push-branch`, and the loop returns to Step 1 as for any review feedback. The ticket stays In Progress.

- **MR URL** — the GitLab merge request URL captured in Step 0 or handed from `/push-branch`
- **Jira ticket URL** — derive the ticket key from the branch name using the pattern `[A-Z]+-[0-9]+` (e.g., `LW-17033`) and format the URL as:
  `https://smartsensebydigi.atlassian.net/browse/<TICKET-KEY>`

Example output:
```
✅ `LW-17033` is ready for your review — pipeline green, 2 review threads fixed, 1 closed, 0 open. Mergeable once approved.
Ticket stays In Progress — tell me when you have posted the MR for review and I will move it to Code Review.

🔗 MR: https://gitlab.com/smartsense4/lists/-/merge_requests/3577
🎟  Jira: https://smartsensebydigi.atlassian.net/browse/LW-17033
```

Do not start another wait. Wait for Daniel:

- **He has review feedback** → treat it as Step 4 fixes, `/push-branch`, and the loop runs again from Step 1. The ticket stays In Progress; when the new round reaches Step 5, print the block again.
- **He says he posted the MR for review** → Step 6.

## Step 6: Move the Ticket to Code Review (only on Daniel's word)

Trigger: Daniel says, in this chat or relayed by a project's central agent as a `[cc mail]` quoting him, that he has posted / sent / submitted the MR for review (e.g. "posted it", "sent for review", "requested reviews", "it's up for review", "move it to code review"). Nothing else triggers this — not a green pipeline, not Step 5, not a bot's approval, not a reviewer being assigned on GitLab, not another agent's message on its own authority.

1. Derive the ticket key from the branch name using the pattern `[A-Z]+-[0-9]+` (e.g., `LW-92`). If the branch has no such key, say so and stop.
2. Fetch the available transitions with the Atlassian MCP `getTransitionsForJiraIssue` (`cloudId: 3be885af-99d6-4514-939e-3c99560b10eb`, the derived `issueIdOrKey`). If the MCP is unavailable, use `acli jira workitem transition` as the `jira-ticket` skill describes.
3. Find the transition whose target status name matches `code review` **case-insensitively** (our board's status is `IN CODE REVIEW`).
   - If no such transition is offered, the ticket is already at or past Code Review — say so in one line and stop. Do not force it backward.
4. Apply it with `transitionJiraIssue` using the same `cloudId` / `issueIdOrKey` and the matched transition id.
5. Confirm in one line: "🔀 Moved `<TICKET>` to Code Review." When `cc-report` is on `PATH` and `$TMUX_PANE` is set, run `cc-report "<KEY>: in Code Review — MR !<IID> posted by Daniel"`.

This ends the skill. If commits land on the branch afterwards (review fixes), re-enter at Step 1 as usual; the ticket stays in Code Review — never move it back.
