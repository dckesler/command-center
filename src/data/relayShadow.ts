import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { statePath } from "../config.ts"
import type { InboxSeverity } from "./inbox.ts"
import type { RelayKind, RelayVerdict } from "../agents/relayRules.ts"

/**
 * relay-shadow.jsonl: what the relay router would have done with each event
 * line, next to what the specialist then did with the digest that carried it.
 * Written by the TUI (events.ts), read by scripts/relay-shadow.ts. Best
 * effort: logging must never break event delivery.
 */

export interface ShadowLine {
  type: "line"
  /** the inbox record id (or a fresh id when the event was not persisted) */
  id: string
  ts: number
  tab: string
  kind: RelayKind
  /** severity the event arrived with */
  severity: InboxSeverity
  verdict: RelayVerdict
  rule: string
  line: string
  /** the tab is switched on, so forward/drop verdicts were acted on (no specialist run follows) */
  applied: boolean
  /** forward only: what the rule would send to central */
  ruleSeverity?: InboxSeverity
  texts?: string[]
}

export interface ShadowRun {
  type: "run"
  ts: number
  tab: string
  /** digest = an [event digest]; catchup = a [catch-up] after the specialist was down */
  via: "digest" | "catchup"
  /** ids of the lines the run carried */
  lines: string[]
  reported: boolean
  reports: { severity: string; summary: string }[]
}

export type ShadowRecord = ShadowLine | ShadowRun

/** Past this size the file is cut back to its newest lines. */
const MAX_BYTES = 8 * 1024 * 1024
const KEEP_LINES = 10_000
const LINE_MAX = 1500

export function relayShadowPath(): string {
  return statePath("relay-shadow.jsonl")
}

function append(record: ShadowRecord): void {
  try {
    const path = relayShadowPath()
    appendFileSync(path, `${JSON.stringify(record)}\n`)
    if (statSync(path).size > MAX_BYTES) {
      const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim())
      const tmp = `${path}.tmp`
      writeFileSync(tmp, `${lines.slice(-KEEP_LINES).join("\n")}\n`)
      renameSync(tmp, path)
    }
  } catch {
    // advisory log
  }
}

export function logShadowLine(record: Omit<ShadowLine, "type">): void {
  append({ type: "line", ...record, line: record.line.slice(0, LINE_MAX) })
}

export function logShadowRun(record: Omit<ShadowRun, "type" | "reported">): void {
  append({ type: "run", ...record, reported: record.reports.length > 0 })
}

/** Records oldest first; malformed lines are skipped. */
export function readShadowLog(path = relayShadowPath()): ShadowRecord[] {
  if (!existsSync(path)) return []
  const out: ShadowRecord[] = []
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as ShadowRecord)
    } catch {
      // skip malformed
    }
  }
  return out
}
