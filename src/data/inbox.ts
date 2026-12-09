import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { config } from "../config.ts"

export type InboxSeverity = "info" | "warn" | "attention"

export interface InboxRecord {
  id: string
  ts: number
  from: string
  to: string
  severity: InboxSeverity
  summary: string
  ticket?: string
  dir?: string
  /**
   * Set when the relay router acted on this event instead of the specialist
   * ("forward" went straight to central, "drop" went nowhere). The record is
   * history only: read cursors never point at it and unreadInbox skips it.
   */
  routed?: "forward" | "drop"
}

interface CursorFile {
  feedOffset?: number
  lastFeedTs?: string
  consumers?: Record<string, string>
}

function dataDir(): string {
  return config().dirs.config
}

function inboxPath(): string {
  return join(dataDir(), "inbox.jsonl")
}

function archivePath(): string {
  return join(dataDir(), "inbox-archive.jsonl")
}

function cursorPath(): string {
  return join(dataDir(), "cursors.json")
}

function ensureDir(): void {
  mkdirSync(dataDir(), { recursive: true })
}

function readCursors(): CursorFile {
  if (!existsSync(cursorPath())) return {}
  try {
    return JSON.parse(readFileSync(cursorPath(), "utf8")) as CursorFile
  } catch {
    return {}
  }
}

function writeCursors(next: CursorFile): void {
  ensureDir()
  const tmp = `${cursorPath()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(next)}\n`)
  renameSync(tmp, cursorPath())
}

export function formatClock(ts: number = Date.now()): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${hh}:${mm}`
}

export function getFeedCursor(): { offset: number; lastTs: string | null; hasCursor: boolean } {
  const cursors = readCursors()
  if (cursors.feedOffset === undefined && !cursors.lastFeedTs) {
    return { offset: 0, lastTs: null, hasCursor: false }
  }
  return { offset: cursors.feedOffset ?? 0, lastTs: cursors.lastFeedTs ?? null, hasCursor: true }
}

export function setFeedOffset(offset: number, lastTs?: string | null): void {
  const prev = readCursors()
  writeCursors({
    ...prev,
    feedOffset: offset,
    lastFeedTs: lastTs ?? prev.lastFeedTs,
  })
}

export function newInboxId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function appendInbox(input: Omit<InboxRecord, "id" | "ts"> & { ts?: number }): InboxRecord {
  const record: InboxRecord = {
    id: newInboxId(),
    ts: input.ts ?? Date.now(),
    from: input.from,
    to: input.to,
    severity: input.severity,
    summary: input.summary,
    ticket: input.ticket,
    dir: input.dir,
    ...(input.routed ? { routed: input.routed } : {}),
  }
  ensureDir()
  writeFileSync(inboxPath(), `${JSON.stringify(record)}\n`, { flag: "a" })
  rotateInbox()
  return record
}

const INBOX_MAX_LINES = 4000
const INBOX_KEEP_LINES = 2000

/** Last 64 KB of a file as text ("" when missing). */
function tailText(path: string): string {
  if (!existsSync(path)) return ""
  const size = statSync(path).size
  const len = Math.min(size, 64 * 1024)
  const buf = Buffer.alloc(len)
  const fd = openSync(path, "r")
  try {
    readSync(fd, buf, 0, len, size - len)
  } finally {
    closeSync(fd)
  }
  return buf.toString("utf8")
}

function idOf(line: string): string | null {
  try {
    const id = (JSON.parse(line) as { id?: unknown }).id
    return typeof id === "string" ? id : null
  } catch {
    return null // partial or blank line
  }
}

/**
 * Keep the live inbox short. The oldest lines move to inbox-archive.jsonl
 * first, then the inbox is rewritten (temp file + rename). A crash between
 * the two steps leaves the lines in both files: the next trim skips what the
 * archive already ends with, and readers dedupe by id.
 */
function rotateInbox(): void {
  if (!existsSync(inboxPath())) return
  const raw = readFileSync(inboxPath(), "utf8")
  const lines = raw.split("\n").filter((l) => l.trim())
  if (lines.length <= INBOX_MAX_LINES) return
  const trimmed = lines.slice(0, -INBOX_KEEP_LINES)
  const kept = lines.slice(-INBOX_KEEP_LINES)
  const tail = tailText(archivePath())
  const archivedThrough = tail
    .split("\n")
    .reverse()
    .map(idOf)
    .find((id) => id !== null)
  let fresh = trimmed
  if (archivedThrough) {
    const at = trimmed.findIndex((l) => idOf(l) === archivedThrough)
    if (at >= 0) fresh = trimmed.slice(at + 1)
  }
  if (fresh.length > 0) {
    // a torn last line from an earlier crash must not swallow the first new one
    const needsBreak = tail !== "" && !tail.endsWith("\n")
    appendFileSync(archivePath(), `${needsBreak ? "\n" : ""}${fresh.join("\n")}\n`)
  }
  const tmp = `${inboxPath()}.tmp`
  writeFileSync(tmp, `${kept.join("\n")}\n`)
  renameSync(tmp, inboxPath())
}

function parseRecords(raw: string): InboxRecord[] {
  const out: InboxRecord[] = []
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as InboxRecord)
    } catch {
      // skip malformed
    }
  }
  return out
}

/** Trimmed history (oldest first); empty when nothing was ever archived. */
export function readInboxArchive(): InboxRecord[] {
  return existsSync(archivePath()) ? parseRecords(readFileSync(archivePath(), "utf8")) : []
}

/** Archive then live inbox, each record once (a crash mid-trim can leave a few in both). */
export function readInboxWithArchive(): InboxRecord[] {
  const seen = new Set<string>()
  return [...readInboxArchive(), ...readInbox()].filter((r) => {
    if (seen.has(r.id)) return false
    seen.add(r.id)
    return true
  })
}

/** Every record in the live inbox, routed ones included. */
export function readInbox(): InboxRecord[] {
  return existsSync(inboxPath()) ? parseRecords(readFileSync(inboxPath(), "utf8")) : []
}

/** Unread records for a consumer; routed records are history, never unread. */
export function unreadInbox(consumer: string): InboxRecord[] {
  const records = readInbox().filter((r) => r.to === consumer)
  const lastId = readCursors().consumers?.[consumer]
  const idx = lastId ? records.findIndex((r) => r.id === lastId) : -1
  return (idx === -1 ? records : records.slice(idx + 1)).filter((r) => !r.routed)
}

export function ackInbox(consumer: string, id: string): void {
  const prev = readCursors()
  writeCursors({
    ...prev,
    consumers: { ...prev.consumers, [consumer]: id },
  })
}

const ROUTED_MARK = { forward: " [forwarded to central]", drop: " [dropped]" } as const

/** One record per line for read_inbox scope=all: clock (with a date when not today), id, sender, severity, routed marker, text. */
function formatItem(r: InboxRecord): string {
  const d = new Date(r.ts)
  const day = d.toDateString() === new Date().toDateString() ? "" : `${d.getMonth() + 1}/${d.getDate()} `
  return `- [${day}${formatClock(r.ts)}] ${r.id} ${r.from} (${r.severity})${r.routed ? ROUTED_MARK[r.routed] : ""}: ${r.summary}`
}

/** The read_inbox scope=all listing. */
export function formatInboxList(records: InboxRecord[]): string {
  return `${records.length} item${records.length === 1 ? "" : "s"} (oldest first)\n${records.map(formatItem).join("\n")}`
}

export function formatCatchUp(records: InboxRecord[]): string {
  const lines = records.map((r) => `- [${formatClock(r.ts)}] ${r.id} ${r.from} (${r.severity}): ${r.summary}`)
  return `[catch-up] ${records.length} update${records.length === 1 ? "" : "s"} while you were down\n${lines.join("\n")}`
}

export function ticketKeyFromDir(dir: string): string | undefined {
  const match = dir.match(/([A-Z][A-Z0-9]+-\d+)/)
  return match?.[1]
}
