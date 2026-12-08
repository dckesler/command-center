/**
 * What an agent pane is doing right now, read from its text (tmux capture-pane).
 * Used by `project-task --peek` to tell a project's central agent that a worker
 * is stuck on a permission prompt or a menu without capturing the pane by hand.
 *
 * The patterns come from cursor-cli's own UI strings (the decision surface, the
 * AskQuestion form, the plan approval, the input-box placeholders) and from real
 * pane captures. Pure text in, no tmux calls. Two rules keep false alarms down:
 *   - a waiting UI is the last thing drawn: if the input box (the ▄▄▄ / ▀▀▀ bars)
 *     comes after a prompt-looking line, that line is history, not a prompt;
 *   - nothing here keys on a bare "?" or the word "allow".
 */

export type PaneKind = "prompt" | "draft" | "idle" | "running" | "shell" | "unknown"

export type PromptType =
  | "permission" // Run this command? / Write to this file? / … with a y / tab / esc menu
  | "question" // AskQuestion form (Question 1 of 2 …)
  | "plan" // Ready to build?
  | "mode-switch" // Switch to <mode> mode?
  | "trust" // Workspace Trust Required
  | "input" // the input box asks for a specific answer (rejection reason, plan revision, …)
  | "menu" // a selection list with a marked row, no input box
  | "key" // "[y/n]", "Press Enter to continue"

export interface PaneReading {
  kind: PaneKind
  promptType?: PromptType
  /** the prompt line (prompt), the unsent text (draft), else "" */
  text: string
}

/** Lines of the pane looked at. */
export const TAIL_LINES = 15

const BAR = /^\s*[▄▀]{8,}\s*$/
const TOP_BAR = /^\s*▄{8,}\s*$/
const BOTTOM_BAR = /^\s*▀{8,}\s*$/

/** cursor-cli's decision titles (src/components/prompt/decision-logic.ts). */
const DECISION_TITLE =
  /^(Run this command( outside the sandbox)?|Run this MCP tool|Delete this file|Write to this file|Read this file|Allow this web search|Allow this web fetch|Proceed with this edit)\?$/
/** Option rows end in their key hint: "Run (once) (y)", "Skip (esc or n)", "Add Shell(x) to allowlist? (tab)". */
const OPTION_HINT = /\((?:y|n|p|b|c|enter|tab|shift\+tab|esc(?: or n(?: or p)?)?|n or esc|p or esc)\)$/i
/** Labels of decision rows (decision-logic.ts), for a surface whose title is out of view or worded differently. */
const KNOWN_OPTION =
  /^(?:→\s+)?(?:Run \(once\)|Run outside sandbox \(once\)|Run Everything|Run in Sandbox|Skip(?: & tell the agent what to do instead)?|Reject(?: & propose changes)?|Proceed|Allow once|Allow search|Always allow .+|Allowlist MCP Tool|Add (?:Shell|Write)\(.*\) to allowlist\?|Add to allowlist|Delete|Keep|Fetch)\s+\([^)]*\)$/
const SELECTED_ROW = /^(?:→|›|▸|❯|▶)\s+\S/
const SHELL_PROMPT = /❯+(?:\s|$)|[$%#]\s*$/

/** Input-box placeholders of a box that is empty and ready (cc-mail's EMPTY_INPUT plus the mode variants). */
const EMPTY_PLACEHOLDER = /^(?:Add a follow-up(?: — \/plan to review and build)?|Plan, search, build anything|Run a command(?: — e\.g\., .*)?)$/
/** Placeholders cursor-cli shows while it waits for one specific answer. */
const WAITING_PLACEHOLDER =
  /^(?:Answer questions \(.*\)|Approve mode switch \(y\/n\)|Waiting for decision \(y\/n\/p\)\.\.\.|Edit the image prompt, then press Enter to generate|Tell the agent what to do instead \(.*\)|Describe how to revise the plan \(.*\))$/

const KEY_PROMPT =
  /(?:\[[yY]\/[nN]\]|\([yY]\/[nN]\)|\[[yY]\/n\]|\[y\/[nN]\]|\(y\/n\/p\)|\bPress (?:Enter|any key|Return|space)\b[^.]*|\(press enter[^)]*\))\s*[:?]?$/i
const MENU_FOOTER = /(?:↑\/↓|↑↓|\(Use arrow keys\)|arrow keys|navigate with|Enter (?:to )?(?:select|confirm|submit)|Esc to (?:skip|cancel|go back))/i

const RUNNING = /(?:^[\u2800-\u28ff]+\s+\S|ctrl\+c to stop|\bWaiting for approval\.\.\.)/

/** Right-aligned hints cursor-cli draws on the input line itself. */
const RIGHT_HINT = /\s{2,}(?:ctrl\+c to stop|i to insert)\s*$/

function clean(line: string): string {
  return line
    .replace(/^\s*[│┃]\s?/, "")
    .replace(/\s*[│┃]\s*$/, "")
    .trim()
}

/** Pane text as lines with trailing blanks dropped. */
export function paneLines(raw: string): string[] {
  const lines = raw.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""))
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  return lines
}

function oneLine(s: string, max = 160): string {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

interface InputBox {
  top: number
  bottom: number
  /** box content with the leading "→ " / "! " / "& " mode glyph removed */
  text: string
}

/** The agent's input box: last ▀ bar in the tail, the ▄ bar above it, the lines between. */
function findInputBox(lines: string[]): InputBox | null {
  const from = Math.max(0, lines.length - TAIL_LINES)
  let bottom = -1
  for (let i = lines.length - 1; i >= from; i--) {
    if (BOTTOM_BAR.test(lines[i])) {
      bottom = i
      break
    }
  }
  if (bottom < 0) return null
  let top = -1
  for (let i = bottom - 1; i >= Math.max(0, bottom - 40); i--) {
    if (TOP_BAR.test(lines[i])) {
      top = i
      break
    }
  }
  if (top < 0) return null
  const body = lines.slice(top + 1, bottom).map((l, i) => {
    const t = l.replace(RIGHT_HINT, "").trim()
    return i === 0 ? t.replace(/^(?:→|!|&)\s?/, "").trim() : t
  })
  return { top, bottom, text: body.filter(Boolean).join("\n").trim() }
}

function lastBarIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) if (BAR.test(lines[i])) return i
  return -1
}

/** The command or file a decision is about: the (at most two) lines just above the title, minus the tool row's status text. */
function contextAbove(lines: string[], idx: number): string {
  const out: string[] = []
  for (let i = idx - 1; i >= 0 && out.length < 2; i--) {
    const t = clean(lines[i]).replace(/\s*Waiting for approval\.\.\./, "").trim()
    if (!clean(lines[i])) {
      if (out.length) break
      continue
    }
    if (BAR.test(lines[i]) || OPTION_HINT.test(t) || /^[─━╭╮╰╯]+$/.test(t)) break
    if (t && t !== "$") out.unshift(t)
  }
  return out.join(" ")
}

export function classifyPane(raw: string): PaneReading {
  const lines = paneLines(raw)
  if (lines.length === 0) return { kind: "unknown", text: "" }
  const base = Math.max(0, lines.length - TAIL_LINES)
  const tail = lines.slice(base)
  const cleaned = tail.map(clean)
  const barAfter = lastBarIndex(lines)
  /** a waiting UI at absolute line `i` is live only when no input-box bar was drawn after it */
  const live = (i: number) => barAfter < i
  const box = findInputBox(lines)

  // Workspace trust: a boxed question that is the last thing on screen. Once
  // answered the box stays above the agent banner, so only the bottom one counts.
  const trustAt = cleaned.findIndex((l) => /Workspace Trust Required/.test(l))
  if (trustAt >= 0 && cleaned.some((l) => /\[a\] Trust this workspace/.test(l)) && !cleaned.some((l) => /Trusting workspace/.test(l))) {
    const lastLine = clean(lines[lines.length - 1])
    if (/^[╰└]/.test(lastLine) && !box) return { kind: "prompt", promptType: "trust", text: "Workspace Trust Required — [a] Trust this workspace / [q] Quit" }
  }

  // Input box shows a "waiting for one answer" placeholder (cursor-cli's own text).
  if (box && WAITING_PLACEHOLDER.test(box.text.split("\n")[0])) {
    const first = box.text.split("\n")[0]
    const type: PromptType = /^Answer questions/.test(first) ? "question" : /^Approve mode switch/.test(first) ? "mode-switch" : /^Waiting for decision/.test(first) ? "permission" : "input"
    const detail = type === "question" ? questionLine(lines, cleaned, base) : type === "permission" ? decisionLine(lines, cleaned, base) : ""
    return { kind: "prompt", promptType: type, text: oneLine(detail ? `${detail} — ${first}` : first) }
  }

  // AskQuestion form: "Question 1 of 2", its footer, option rows "› [ ]".
  const qAt = cleaned.findIndex((l) => /^Question \d+ of \d+$/.test(l))
  const qFooter = cleaned.findIndex((l) => /Space select/.test(l) && /Esc to skip|Enter next\/submit/.test(l))
  if ((qAt >= 0 && live(base + qAt)) || (qFooter >= 0 && live(base + qFooter))) {
    return { kind: "prompt", promptType: "question", text: oneLine(questionLine(lines, cleaned, base)) }
  }

  // Plan approval: "Ready to build?" followed by numbered options with key hints.
  const planAt = cleaned.findIndex((l) => l === "Ready to build?")
  if (planAt >= 0 && live(base + planAt) && cleaned.slice(planAt + 1).some((l) => OPTION_HINT.test(l))) {
    return { kind: "prompt", promptType: "plan", text: "Ready to build? — approve the plan (b local / c cloud / p propose changes)" }
  }

  // Mode switch: "Switch to <mode> mode?" with Approve / Reject rows.
  const modeAt = cleaned.findIndex((l) => /^Switch to .+ mode\?$/.test(l))
  if (modeAt >= 0 && live(base + modeAt) && cleaned.slice(modeAt + 1).some((l) => OPTION_HINT.test(l))) {
    return { kind: "prompt", promptType: "mode-switch", text: oneLine(`${cleaned[modeAt]} — Approve (y) / Reject (n or esc)`) }
  }

  // Permission decision: a decision title with key-hinted option rows, or the
  // tool row's "Waiting for approval...".
  const titleAt = cleaned.findIndex((l) => DECISION_TITLE.test(l))
  if (titleAt >= 0 && live(base + titleAt) && cleaned.slice(titleAt + 1).some((l) => OPTION_HINT.test(l))) {
    return { kind: "prompt", promptType: "permission", text: oneLine(decisionLine(lines, cleaned, base)) }
  }
  const known = cleaned.map((l, i) => ({ l, i })).filter((r) => KNOWN_OPTION.test(r.l))
  if (known.length >= 2 && live(base + known[0].i)) {
    const ctx = contextAbove(lines, base + known[0].i)
    const opts = known.slice(0, 3).map((r) => r.l.replace(/^→\s+/, "")).join(" / ")
    return { kind: "prompt", promptType: "permission", text: oneLine(`${ctx ? `${ctx} ` : ""}[${opts}]`) }
  }
  const waitAt = cleaned.findIndex((l) => /Waiting for approval\.\.\./.test(l))
  if (waitAt >= 0 && live(base + waitAt)) {
    return { kind: "prompt", promptType: "permission", text: oneLine(cleaned[waitAt]) }
  }

  if (!box) {
    // No input box: the agent UI is replaced by something, or this is not an agent.
    // A selection list needs both a marked row and a key-hint footer ("↑/↓ … Enter to select",
    // "(Use arrow keys)"); a bare "→ item" is just prose. Any bar means the agent UI is up.
    const marked = cleaned.findIndex((l) => SELECTED_ROW.test(l))
    if (marked >= 0 && !tail.some((l) => BAR.test(l)) && cleaned.some((l) => MENU_FOOTER.test(l))) {
      return { kind: "prompt", promptType: "menu", text: oneLine(menuLine(cleaned, marked)) }
    }
    const last = cleaned[cleaned.length - 1]
    if (KEY_PROMPT.test(last)) return { kind: "prompt", promptType: "key", text: oneLine(last) }
    if (cleaned.some((l) => RUNNING.test(l))) return { kind: "running", text: "" }
    if (SHELL_PROMPT.test(last) && !cleaned.some((l) => /Cursor Agent|Claude Code/.test(l))) return { kind: "shell", text: "" }
    return { kind: "unknown", text: "" }
  }

  // Input box present: unsent text, a busy agent, or an empty box.
  const first = box.text.split("\n")[0]
  if (box.text && !EMPTY_PLACEHOLDER.test(first)) return { kind: "draft", text: oneLine(box.text) }
  if (cleaned.some((l) => RUNNING.test(l)) || RIGHT_HINT.test(lines[box.top + 1] ?? "")) return { kind: "running", text: "" }
  return { kind: "idle", text: "" }
}

/** "Question 1 of 2 — 1. Confirm these picks, or re-roll?" from the question form's lines. */
function questionLine(lines: string[], cleaned: string[], base: number): string {
  const qAt = cleaned.findIndex((l) => /^Question \d+ of \d+$/.test(l))
  const from = qAt >= 0 ? base + qAt : Math.max(0, lines.length - 30)
  const head = qAt >= 0 ? cleaned[qAt] : "Question"
  for (let i = from + 1; i < Math.min(lines.length, from + 8); i++) {
    const m = clean(lines[i]).match(/^\d+\.\s+(.+)$/)
    if (m) return `${head}: ${m[1]}`
  }
  const cursorQ = cleaned.find((l) => /^\d+\.\s+\S/.test(l))
  return cursorQ ? `${head}: ${cursorQ.replace(/^\d+\.\s+/, "")}` : `${head} (answer the AskQuestion form)`
}

/** "Run this command? $ git push origin HEAD — Not in allowlist: git push  [y / tab / esc or n]" */
function decisionLine(lines: string[], cleaned: string[], base: number): string {
  const at = cleaned.findIndex((l) => DECISION_TITLE.test(l))
  if (at < 0) {
    // the surface is gone from view but the input box says a decision is pending: show the tool row
    const row = [...lines].reverse().find((l) => /Waiting for approval\.\.\./.test(l))
    return row ? clean(row) : "waiting for a decision"
  }
  const keys = [...new Set(cleaned.slice(at + 1).map((l) => l.match(OPTION_HINT)?.[0].slice(1, -1)).filter((k): k is string => !!k))]
  // a reason line ("Not in allowlist: …", "in <path>") sits right under the title
  const below = cleaned[at + 1] && !OPTION_HINT.test(cleaned[at + 1]) && !SELECTED_ROW.test(cleaned[at + 1]) ? cleaned[at + 1] : ""
  const fileOp = /^(Write to|Read this) /.test(cleaned[at])
  const above = fileOp ? "" : contextAbove(lines, base + at)
  const detail = [above, below].filter(Boolean).join(" — ")
  return `${cleaned[at]}${detail ? ` ${detail}` : ""}${keys.length ? `  [${keys.join(" / ")}]` : ""}`
}

function menuLine(cleaned: string[], selected: number): string {
  const title = [...cleaned.slice(0, selected)].reverse().find((l) => l && !SELECTED_ROW.test(l) && !/^[─━╭╮╰╯▄▀]+$/.test(l))
  const row = cleaned[selected].replace(/^(?:→|›|▸|❯|▶)\s+/, "")
  return title ? `${title} — selected: ${row}` : `selected: ${row}`
}
