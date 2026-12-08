import { config } from "../config.ts"
import { FOCUS_CADENCE_MS, FOCUS_MAX } from "../data/todos.ts"
import type { InboxSeverity } from "../data/inbox.ts"
import { REPORT_STORE_MAX, cutChars } from "../data/reportText.ts"

/**
 * Deterministic relay router: decides per event line, with ordered rules and
 * no LLM, whether it goes to central directly (forward), is dropped, or is
 * left to the tab's specialist (llm). Pure and import-light on purpose (no
 * hub, no agents) so scripts can replay real lines through it.
 */

/** Where a line came from: an explicit cc-report, a hook state line, or any other event source. */
export type RelayKind = "report" | "state" | "event"
export type RelayVerdict = "forward" | "drop" | "llm"
export type RelayMode = "off" | "shadow" | "on"

export interface RelayConfig {
  mode: RelayMode
  tabs: string[]
}

export interface RelayInput {
  tab: string
  /** the line as pushEvent sees it; a leading "[HH:MM] " stamp is stripped before matching */
  line: string
  /** severity the event arrived with */
  severity: InboxSeverity
  kind: RelayKind
}

export interface Classification {
  verdict: RelayVerdict
  rule: string
  /** forward only: severity to report at */
  severity?: InboxSeverity
  /** forward only: one report per entry */
  texts?: string[]
}

/** What pushEvent does with a line. `specialist` = today's digest path. */
export interface RouteDecision extends Classification {
  /** the tab is switched on (mode on and listed), so forward/drop are acted on */
  applied: boolean
  action: "forward" | "drop" | "specialist"
}

/** Forwarded reports keep what an agent's cc-report kept: the stored-report bound. */
export const RELAY_REPORT_MAX = REPORT_STORE_MAX

interface Rule {
  id: string
  tabs?: string[]
  /** line sources the rule applies to (default: event) */
  kinds?: RelayKind[]
  match: RegExp | ((line: string, input: RelayInput) => boolean)
  verdict: RelayVerdict
  /** fixed severity, or a function of the line; default is the severity the event arrived with */
  severity?: InboxSeverity | ((line: string, input: RelayInput) => InboxSeverity)
  /** forward: the reports to send (default: the line as is). Empty = the rule does not apply after all. */
  template?: (line: string, input: RelayInput) => string[]
}

const STAMP = /^\[\d{2}:\d{2}\] /
const ALL_KINDS: RelayKind[] = ["report", "state", "event"]

const clean = (s: string): string => s.replace(/\s+/g, " ").trim()

// ---------------------------------------------------------------------------
// parsers (each mirrors the exact text one source in events.ts produces)

/** `<subject> starts in <N>m (<where>) — <organizer>` / `<subject> starts now …` */
function parseReminder(line: string): { subject: string; minutes: number; where: string } | null {
  const m = /^([^\n]+?) starts (?:in (\d+)m|(now))(.*)$/.exec(line)
  if (!m) return null
  let rest = m[4]
  const dash = rest.lastIndexOf(" — ")
  if (dash >= 0) rest = rest.slice(0, dash)
  const where = /^ \((.*)\)$/.exec(rest)
  if (rest && !where) return null
  return { subject: m[1], minutes: m[3] ? 0 : Number(m[2]), where: where?.[1] ?? "" }
}

function reminderTemplate(line: string): string[] {
  const r = parseReminder(line)
  if (!r) return []
  const where = r.where.replace(/Microsoft Teams Meeting/gi, "Teams")
  return [`${r.subject} ${r.minutes > 0 ? `in ${r.minutes}m` : "now"}${where ? ` (${where})` : ""}`]
}

/** `focus check: "<text>" (id=…) — no progress for <time>; last note <note>` */
function focusCheckTemplate(line: string): string[] {
  const m = /^focus check: "(.*)" \(id=\S+?\) — no progress for ([^;]+?)(?:; last note ([\s\S]*)|; no notes yet)$/.exec(line)
  if (!m) return []
  return [`focus: ${m[1]} — no progress for ${m[2]}; last: ${m[3] ? lastNote(m[3]) : "none"}`]
}

/** fmtNote's "Nov 18 14:23 central (check-in): text" → "text (Nov 18 14:23)", the way the specialist words it. */
function lastNote(note: string): string {
  const m = /^((?:.+? )?\d{2}:\d{2}) (?:user|todos|central)(?: \(check-in\))?: ([\s\S]*)$/.exec(note)
  return clean(m ? `${m[2]} (${m[1]})` : note)
}

/** "1h05" / "45m" / "3h" → minutes */
function minutesOf(time: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m?)?$/.exec(time)
  if (!m || (!m[1] && !m[2])) return NaN
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)
}

function focusStartedTemplate(line: string): string[] {
  if (/^focus day started — no focus todos are set;/.test(line)) {
    return [`focus: nothing set for today — ask ${config().user.name} to pick up to ${FOCUS_MAX}`]
  }
  const head = /^focus day started — (\d+) focus todos?(?: \(\d+ carried over from an earlier day\))?(?:; (\d+) already past the cadence — treat those as focus checks)?:\n([\s\S]*)$/.exec(line)
  if (!head) return []
  const items = [...head[3].matchAll(/^- (.*?) \(last progress (\d+h(?:\d{2})?|\d+m) ago(?:; latest: [\s\S]*?)?\)(?=\n- |(?![\s\S]))/gm)]
  if (items.length !== Number(head[1])) return []
  const cadence = FOCUS_CADENCE_MS / 60_000
  const stalled = items.filter((i) => minutesOf(i[2]) >= cadence)
  if (stalled.length !== Number(head[2] ?? 0)) return []
  const names = items.map((i) => i[1]).join("; ")
  const late = stalled.length ? `. stalled: ${stalled.map((i) => `${i[1]} (${i[2]})`).join("; ")}` : ""
  return [`focus today: ${names}${late}`]
}

/** One report per focus todo from the end-of-day recap. */
function focusEndedTemplate(line: string): string[] {
  const head = /^focus day ended — recap for central:\n([\s\S]*)$/.exec(line)
  if (!head || !head[1].startsWith("- ")) return []
  const out: string[] = []
  for (const item of head[1].slice(2).split("\n- ")) {
    const m = /^(.*?): (?:no progress recorded today|(\d+) progress notes? today — ([\s\S]*))$/.exec(item)
    if (!m) return []
    out.push(m[2] ? `recap: ${m[1]}: ${m[2]} progress note${m[2] === "1" ? "" : "s"} — ${clean(m[3])}` : `recap: ${m[1]}: no progress today`)
  }
  return out
}

const CI_TERMINAL = /^(?:\S+: )?CI went \S+ → (success|failed|canceled) on !\d+$/
const MR_FINAL = /^(?:\S+: )?MR !\d+ went \S+ → (merged|closed)$/
const NEW_COMMITS = /^(?:\S+: )?\d+ new commits?: /
const AGENT_STATE = /^(?:ticket|project) agent in .+? is now (attention|idle|ended)\b/

// ---------------------------------------------------------------------------
// the rule table: first match wins

const RULES: Rule[] = [
  // an agent already wrote these as one-liners; keep the reporter's severity
  { id: "report", kinds: ["report"], match: /./, verdict: "forward" },

  // email triage is judgment
  { id: "email", tabs: ["email"], match: /./, verdict: "llm" },

  // hook states: attention stays with the specialist (it reads the pane and quotes the prompt)
  { id: "state-attention", kinds: ["state"], match: (l) => AGENT_STATE.exec(l)?.[1] === "attention", verdict: "llm" },
  {
    id: "state-quiet",
    kinds: ["state"],
    match: (l) => /^(idle|ended)$/.test(AGENT_STATE.exec(l)?.[1] ?? "") && !/ \| last said: "/.test(l),
    verdict: "drop",
  },
  { id: "state-said", kinds: ["state"], match: (l) => /^(idle|ended)$/.test(AGENT_STATE.exec(l)?.[1] ?? ""), verdict: "llm" },

  { id: "calendar-reminder", tabs: ["calendar"], match: (l) => parseReminder(l) !== null, verdict: "forward", severity: "attention", template: reminderTemplate },

  { id: "focus-check", tabs: ["todos"], match: /^focus check: /, verdict: "forward", template: focusCheckTemplate },
  { id: "focus-started", tabs: ["todos"], match: /^focus day started — /, verdict: "forward", template: focusStartedTemplate },
  { id: "focus-ended", tabs: ["todos"], match: /^focus day ended — /, verdict: "forward", template: focusEndedTemplate },

  { id: "ticket-change", match: /^(?:\S+: )?ticket [A-Z][A-Z0-9]*-\d+ went [^\n]+ → [^\n]+$|^new ticket: /, verdict: "forward", severity: "info" },

  { id: "ci-terminal", match: CI_TERMINAL, verdict: "forward", severity: (l) => (/→ failed on /.test(l) ? "warn" : "info") },
  { id: "mr-final", match: MR_FINAL, verdict: "forward", severity: "info" },

  { id: "grok-finished", tabs: ["grok"], match: /^run \S+ on .+? went \S+ → (done|failed)\b/, verdict: "forward" },

  // a commit line has no MR/CI change in it, unless a subject mentions one
  { id: "commits-bare", match: (l) => NEW_COMMITS.test(l) && !/(MR|pipeline|CI|merged|closed)/.test(l), verdict: "drop" },

  // nothing emits this text today; kept so a conflict can never arrive silently at info
  { id: "mr-conflict", match: (l) => !NEW_COMMITS.test(l) && /\bconflicts?\b/i.test(l) && /!\d+/.test(l), verdict: "forward", severity: "warn" },

  { id: "unmatched", kinds: ALL_KINDS, match: /./, verdict: "llm" },
]

/** Rule ids in order, for scripts and docs. */
export const RELAY_RULE_IDS: string[] = RULES.map((r) => r.id)

export function classify(input: RelayInput): Classification {
  const line = input.line.replace(STAMP, "")
  for (const rule of RULES) {
    if (rule.tabs && !rule.tabs.includes(input.tab)) continue
    if (!(rule.kinds ?? ["event"]).includes(input.kind)) continue
    if (typeof rule.match === "function" ? !rule.match(line, input) : !rule.match.test(line)) continue
    if (rule.verdict !== "forward") return { verdict: rule.verdict, rule: rule.id }
    const texts = (rule.template ? rule.template(line, input) : [line]).map((t) => cutChars(clean(t), RELAY_REPORT_MAX)).filter(Boolean)
    if (texts.length === 0) continue
    const severity = typeof rule.severity === "function" ? rule.severity(line, input) : (rule.severity ?? input.severity)
    return { verdict: "forward", rule: rule.id, severity, texts }
  }
  return { verdict: "llm", rule: "unmatched" }
}

/**
 * The routing decision for one line, or null when the router is off (or the
 * tab is central, which has no specialist to route around). Pure: pushEvent
 * only acts on the result.
 */
export function routeEvent(relay: RelayConfig, input: RelayInput): RouteDecision | null {
  if (relay.mode === "off" || input.tab === "central") return null
  const result = classify(input)
  const applied = relay.mode === "on" && relay.tabs.includes(input.tab)
  const action = applied && result.verdict !== "llm" ? result.verdict : "specialist"
  return { ...result, applied, action }
}
