---
name: push-branch
description: Push the current branch to origin and create a GitLab merge request using glab (or push follow-up commits to the branch's existing MR). Commits any outstanding changes first (calling out the message without waiting for confirmation), syncs AGENTS.md, runs pre/post-push hooks, creates the MR if none exists, and links it to the Jira ticket. Runs unattended; always hands off to /babysit-branch afterwards to wait on CI and triage review comments. Use when the user asks to push a branch, create an MR, open a merge request, or push fixes to an MR.
---

# Push Branch Skill

Commit any outstanding changes, push the current branch to origin, create a GitLab MR with an auto-derived title (or reuse the branch's existing open MR), link the MR to the Jira ticket, then hand off to `/babysit-branch` to wait on CI and triage review comments.

**Nothing here waits on Daniel.** The commit message, AGENTS.md additions, hook results and the MR link are called out in the chat as information and the skill keeps going. The only stop is a hook failure you cannot fix within the branch's own changes (Steps 0 and 3b); then also run `cc-report --severity attention "<KEY>: needs you — <why>"` when `cc-report` is on `PATH` and `$TMUX_PANE` is set, so his tab lights up.

**Every push ends in `/babysit-branch`.** This holds for the first push that opens the MR and for every follow-up push (review fixes, CI fixes, "one more thing" commits). A new SHA means a new pipeline and a new round of review — the branch is not babysat until that round is done too.


## Wake-up entry (read this first)

This skill does **not** use `ScheduleWakeup` — it runs straight through to MR creation and then hands off. If you are re-entered mid-run, determine which step you're in from the conversation history and jump there:

- Working tree dirty, branch not yet pushed → **Step 0** (commit), then continue.
- Working tree clean, branch not yet pushed / MR not yet created → **Step 1**.
- MR already created, Jira not yet linked → **Step 5b**.
- MR created and Jira linked → invoke `/babysit-branch` (Step 6 handoff).
- Pushing follow-up commits to a branch whose MR already exists (e.g. after `/babysit-branch` triage) → Step 0 (commit) → Step 3b → Step 4 (push) → Step 5 detects the existing MR and skips creation → Step 6 handoff. Never open a second MR for the same branch.

Always reuse the MR IID, MR URL, and repo slug captured earlier in the conversation rather than re-deriving them.

## Step 0: Commit Outstanding Changes

Before anything else, make sure the work is committed using our standard commit format.

1. Check for uncommitted changes and get the branch name:
   ```bash
   git branch --show-current; git status --short
   ```
2. If the working tree is **clean** (no output from `git status --short`), skip to Step 1 — everything is already committed.
3. If there are uncommitted changes:
   - Derive the ticket key from the branch name using the pattern `[A-Z]+-[0-9]+` (e.g., `LW-92`).
   - Review what changed to pick the right conventional commit type and a brief description:
     ```bash
     git diff HEAD --stat && git diff HEAD
     ```
   - Choose the **conventional commit type** that fits the change: `feat`, `fix`, `chore`, `refactor`, `test`, `docs`, `style`, `perf`, `build`, `ci`. Write a concise, imperative description.
   - Build the commit message in the format **for this repo** (see the table below):

     | Repo | Commit & MR title format | Example |
     |---|---|---|
     | `smartsense-one-skeleton` | `<type>: <description> (<TICKET>)` | `fix: rebuild charts when the theme changes (SSONE-328)` |
     | *(all others)* | `<TICKET> (<type>) - <description>` | `LW-92 (feat) - rename Store ID fields to Brand Store Id on web` |

     Detect the repo from the `origin` remote or the working directory. If the branch has no ticket key, omit the ticket portion.
   - **Call out the commit message** in one line (`Committing as: <message>`) and continue. Do not wait for confirmation — Daniel can amend the wording later if he wants to.
4. Stage everything, run the pre-commit hook (if present), then commit.

   Stage changes:
   ```bash
   git add -A
   ```

   Check for and run the pre-commit hook:
   ```bash
   if [ -f .git/hooks/pre-commit ]; then
     if [ ! -x .git/hooks/pre-commit ]; then
       echo "⚠️ .git/hooks/pre-commit exists but is not executable — skipping (run chmod +x .git/hooks/pre-commit to enable it)"
     else
       .git/hooks/pre-commit
     fi
   fi
   ```
   - If the hook **exits non-zero**: read its output. When the cause is in this branch's own changes and mechanical (formatting, lint, a type error, a test the change broke), fix it, re-stage and re-run the hook — up to three times. Otherwise show the output, say what you tried, and stop (see *Nothing here waits on Daniel* above for how to flag it). Do not commit over a failing hook and never bypass it.
   - If the hook passes, is absent, or is not executable: proceed to commit.

   ```bash
   git commit -m "<the message called out above>"
   ```
   Then continue to Step 1.

The MR title in Step 2 uses this same message verbatim, so the two always agree.

## Step 1: Gather Branch and Repo Info

Run as a single Bash call:

```bash
git branch --show-current; git remote get-url origin; git status
```

- If the working tree is **still** not clean after Step 0 (a hook failure you could not fix), stop — Step 0 has already said why.
- Parse the repo slug from the remote URL in `OWNER/REPO` or `GROUP/NAMESPACE/REPO` format for use with `-R`.

## Step 2: Derive the MR Title

The MR title is the same string as the commit message from Step 0, in the same
per-repo format. If you just wrote that commit, reuse it directly.

If you're re-entering mid-run and need to recover it, find the most recent commit
that mentions the ticket key:

```bash
branch=$(git branch --show-current) && git log --oneline -20 | grep -m1 "$branch" | sed 's/^[a-f0-9]* //'
```

- If a match is found, use that commit message as the MR title.
- If no match is found, derive one from the branch's diff against the target branch, in the same per-repo format. Do not ask.

Pass it explicitly with `-t` in Step 5 — do not rely on `glab` inferring a title
from the branch or commits.

## Step 3: Sync AGENTS.md

The working tree is clean by this point (Step 1 halts otherwise), so every prior change is already committed.

1. Look for an `AGENTS.md` at the repo root. **If none exists, skip this step entirely** and continue to Step 4. (Do not create one.)
2. Gather what may be worth documenting from two sources:
   - **The MR's changes** — fetch the latest default branch, then diff this branch against it:
     ```bash
     default=$(git symbolic-ref refs/remotes/origin/HEAD | sed 's|refs/remotes/origin/||') && git fetch origin "$default" && git diff "origin/$default"...HEAD --stat && git diff "origin/$default"...HEAD
     ```
   - **This conversation** — conventions, commands, gotchas, new scripts/directories, or architecture decisions that came up while doing the work.
3. Compare against the current `AGENTS.md` and identify **durable, project-level** facts that are missing — e.g. new build/test/lint commands, a new directory's purpose, naming or structural conventions, non-obvious gotchas. **Exclude** transient or task-specific notes; keep `AGENTS.md` lean.
4. If nothing meaningful is missing, skip the commit and continue to Step 4.
5. If there are additions, apply them, call out what was added (one line per fact), and commit on its own. When in doubt whether a fact is durable, leave it out — a missed note is cheap, a noisy `AGENTS.md` is not.
6. Commit:
   ```bash
   git add AGENTS.md && git commit -m "AGENTS.md updates"
   ```
   The push in Step 4 carries this commit, so it lands before the MR is created.

## Step 3b: Run Pre-Push Hook

Before pushing, check for and run the pre-push hook explicitly. This surfaces hook failures before the network call rather than mid-push.

1. Check whether the hook exists:
   ```bash
   ls -la .git/hooks/pre-push 2>/dev/null || echo "absent"
   ```
2. **Absent** — skip and proceed to Step 4.
3. **Present but not executable** — tell the user: "⚠️ `.git/hooks/pre-push` exists but is not executable — it will not fire on push. Run `chmod +x .git/hooks/pre-push` to enable it." Then proceed to Step 4.
4. **Present and executable** — construct the stdin payload that `git push` would send and run the hook:
   ```bash
   branch=$(git branch --show-current)
   local_sha=$(git rev-parse HEAD)
   remote_sha=$(git rev-parse "origin/$branch" 2>/dev/null || echo "0000000000000000000000000000000000000000")
   remote_url=$(git remote get-url origin)
   printf "refs/heads/%s %s refs/heads/%s %s\n" "$branch" "$local_sha" "$branch" "$remote_sha" \
     | .git/hooks/pre-push origin "$remote_url"
   ```
   - **Exits 0** → tell the user "✅ pre-push hook passed." Proceed to Step 4.
   - **Exits non-zero** → read the output. When the cause is in this branch's own changes and mechanical (same rule as the pre-commit hook), fix it, commit the fix in the Step 0 format, and re-run from Step 3b — up to three times. If it still fails, or the cause is outside the branch, show the output, say what you tried, and stop (flag it per *Nothing here waits on Daniel*). Never push with `--no-verify` unless Daniel explicitly says to.

## Step 4: Push the Branch

```bash
git push -u origin <branch>
```

## Step 5: Create the Merge Request (or reuse the existing one)

First, check whether the branch already has an open MR:

```bash
glab mr view --output json 2>/dev/null | jq -r '"\(.iid)\n\(.web_url)"'
```

If this prints an IID and URL, **reuse them** — print "Pushed to existing MR !<IID>." and skip to Step 6 (Step 5b has already run for this MR). Only create an MR when there is none.

Otherwise, detect the default branch:

```bash
git symbolic-ref refs/remotes/origin/HEAD | sed 's|refs/remotes/origin/||'
```

Then create the MR targeting that branch:

```bash
glab mr create \
  -t "<derived title>" \
  -d "" \
  --target-branch <default-branch> \
  --remove-source-branch \
  --yes \
  -R <repo-slug>
```

**Key flags:**
- `-t` — title derived in Step 2 (the MR title, not the AGENTS.md commit)
- `-d ""` — empty description required to avoid interactive prompt in non-interactive mode
- `--remove-source-branch` — delete branch after merge
- `--yes` — skip confirmation prompt

Output the MR URL to the user. **Capture the MR IID** — it's the trailing number in the URL (e.g., `3577` from `.../merge_requests/3577`). You'll need it for the babysit-branch handoff.

## Step 5b: Add the MR Link to the Jira Ticket

Now that the MR URL is captured, record it on the Jira ticket so the MR is linked from the issue.

1. Derive the ticket key from the branch name using the pattern `[A-Z]+-[0-9]+` (e.g., `LW-17033`). If the branch has no such key, skip this step (nothing to update) and continue to Step 6.
2. Run:
   ```bash
   cc-jira link-mr <TICKET> <MR URL>
   ```
   It reads the ticket's description and acts on its `Merge Request` line (our ticket template renders it as a `## Merge Request` heading), preserving the rest of the description verbatim:
   - `merge request: linked <url>` — the bare `Merge Request` line (or a `Merge Request: TBD` placeholder) now reads `Merge Request: <MR URL>`. Confirm in one line: "🔗 Linked MR on `<TICKET>`."
   - `merge request: already linked` — the description already has `Merge Request: ` followed by a URL, so nothing was written. Skip silently.
   - `merge request: no "Merge Request" placeholder on <TICKET> — skipped MR link` — nothing was written. Note it in one line ("No `Merge Request` placeholder on `<TICKET>` — skipped MR link.") and continue.
   It exits 0 in all three cases. `--dry-run` prints the write without making it.
3. If `cc-jira` is missing or exits non-zero, do it by hand (never decode a token from the keychain or from `acli`): `getJiraIssue` with `cloudId: 3be885af-99d6-4514-939e-3c99560b10eb`, the ticket as `issueIdOrKey`, `fields: ["description"]`, `responseContentFormat: "markdown"`; replace the bare `Merge Request` line with `Merge Request: <MR URL>` and preserve the rest verbatim (skip if the text already has `Merge Request: ` followed by a URL, or has no `Merge Request` text); write the full revised description back with `editJiraIssue`. Then confirm as above and continue to Step 6.

Continue to Step 6 either way.

## Step 6: Hand Off to babysit-branch

Invoke the `babysit-branch` skill at **Step 1**. It starts with `cc-mr wait-ci '!<IID>'` for the SHA just pushed, so **pass the MR IID** (plus the MR URL) — `cc-mr` resolves the project and the head commit from the MR itself. This includes the first push that opens the MR **and** every later push after review-comment fixes — never skip the CI wait because comments were already triaged once. Babysit-branch no longer needs the repo slug.
