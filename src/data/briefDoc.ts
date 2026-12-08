/**
 * A line-oriented model of a PROJECT.md for cc-project: where the `## ` sections
 * are (ignoring fenced code), which lines are checkbox items or dated entries
 * (with the lines that continue them), and the small edits cc-project makes.
 *
 * Every edit works on whole lines and leaves the other lines untouched, so
 * `lines.join("\n")` of an unedited document is the original text byte for
 * byte (trailing whitespace, CRLF, a missing final newline included).
 *
 * This sits beside `parseBrief` in projects.ts and never replaces it: the TUI
 * and cc-dash keep reading briefs through parseBrief.
 */

export interface Section {
  /** heading text after `## `, trimmed */
  title: string
  /** index of the heading line */
  start: number
  /** index after the section's last line (next `## ` heading or end of file) */
  end: number
}

export interface Doc {
  /** raw lines (a trailing "\r" is kept); a file ending in a newline ends with "" */
  lines: string[]
  /** the lines without a trailing "\r" — what the matchers look at */
  text: string[]
  /** inside a fenced code block, fence lines included */
  fence: boolean[]
  sections: Section[]
  /** appended to lines this module creates ("\r" in a CRLF file) */
  cr: string
}

/** One checkbox item or one dated entry, with the lines that continue it. */
export interface Block {
  start: number
  /** exclusive; trailing blank lines are not part of the block */
  end: number
  indent: number
  /** checkbox mark (" ", "x", "~", …) or null for a plain bullet */
  mark: string | null
  /** text after the bullet (and the checkbox) on the first line */
  text: string
  /** 1-based position among the section's top-level checkboxes (0 for bullets) */
  n: number
  /** unticked checkboxes nested inside this block */
  nestedOpen: number
}

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/
const HEADING2 = /^##\s+(\S.*)$/
const ANY_HEADING = /^(#{1,6})\s/
const BULLET = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const CHECK = /^(\s*)[-*+]\s+\[([ xX~\/-])\]\s+(.*)$/

export function parseDoc(raw: string): Doc {
  const lines = raw.split("\n")
  const text = lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))
  const fence: boolean[] = []
  let open: { ch: string; len: number } | null = null
  for (const l of text) {
    const m = l.match(FENCE)
    if (!open) {
      // an opening backtick fence may not carry a backtick in its info string
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
        open = { ch: m[1][0], len: m[1].length }
        fence.push(true)
      } else fence.push(false)
    } else {
      fence.push(true)
      if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === "") open = null
    }
  }
  const heads: { title: string; start: number }[] = []
  text.forEach((l, i) => {
    if (fence[i]) return
    const m = l.match(HEADING2)
    if (m) heads.push({ title: m[1].replace(/\s+#+\s*$/, "").trim(), start: i })
  })
  const sections = heads.map((h, k) => ({ ...h, end: k + 1 < heads.length ? heads[k + 1].start : lines.length }))
  const crlf = lines.length > 1 && lines[0].endsWith("\r")
  return { lines, text, fence, sections, cr: crlf ? "\r" : "" }
}

export function docText(doc: Doc): string {
  return doc.lines.join("\n")
}

/** Re-derive the model after lines were spliced. */
export function reparse(doc: Doc): Doc {
  return parseDoc(docText(doc))
}

export const SECTION_NAMES = {
  goal: /^goal$/i,
  state: /^current state$/i,
  steps: /^next steps$/i,
  needs: /^needs\b/i,
  decisions: /^decisions$/i,
  log: /^log$/i,
} as const
export type SectionKey = keyof typeof SECTION_NAMES

/** A heading that marks material cc-project leaves out of briefs and moves on archive. */
export function isHistoryHeading(title: string): boolean {
  return /history|superseded/i.test(title)
}

export function findSection(doc: Doc, key: SectionKey): Section | null {
  return doc.sections.find((s) => SECTION_NAMES[key].test(s.title) && !isHistoryHeading(s.title)) ?? null
}

const indentOf = (l: string) => l.match(/^[ \t]*/)![0].replace(/\t/g, "    ").length

/** Items of a section: `check` = top-level checkboxes, `bullet` = top-level list entries. */
export function scanBlocks(doc: Doc, sec: Section, kind: "check" | "bullet"): Block[] {
  const lo = sec.start + 1
  const hi = sec.end
  const starts: { i: number; indent: number; mark: string | null; text: string }[] = []
  for (let i = lo; i < hi; i++) {
    if (doc.fence[i]) continue
    if (kind === "check") {
      const m = doc.text[i].match(CHECK)
      if (m) starts.push({ i, indent: indentOf(m[1]), mark: m[2], text: m[3].trimEnd() })
    } else {
      const m = doc.text[i].match(BULLET)
      if (m) starts.push({ i, indent: indentOf(m[1]), mark: null, text: m[3].trimEnd() })
    }
  }
  if (starts.length === 0) return []
  const top = Math.min(...starts.map((s) => s.indent))
  const blocks: Block[] = []
  let n = 0
  for (const s of starts) {
    if (s.indent !== top) continue
    if (blocks.length && s.i < blocks[blocks.length - 1].end) continue
    let last = s.i
    let j = s.i + 1
    while (j < hi) {
      const t = doc.text[j]
      if (doc.fence[j]) {
        // a fenced block belongs to the item when it is indented under it, or follows it directly
        if (indentOf(t) > top || j === last + 1) {
          while (j < hi && doc.fence[j]) j++
          last = j - 1
          continue
        }
        break
      }
      if (t.trim() === "") {
        j++
        continue
      }
      if (ANY_HEADING.test(t)) break
      const ind = indentOf(t)
      if (ind > top) {
        last = j
        j++
        continue
      }
      if (BULLET.test(t)) break
      if (j > last + 1) break
      last = j // lazy continuation: text right under the item with no blank line
      j++
    }
    let nestedOpen = 0
    for (let k = s.i + 1; k <= last; k++) if (!doc.fence[k] && /^\s*[-*+]\s+\[ \]\s/.test(doc.text[k])) nestedOpen++
    if (kind === "check") n++
    blocks.push({ start: s.i, end: last + 1, indent: top, mark: s.mark, text: s.text, n: kind === "check" ? n : 0, nestedOpen })
  }
  return blocks
}

// ---------------------------------------------------------------------------
// matching

/** Lowercase, no markdown emphasis, single spaces — what prefix/substring matching compares. */
export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim()
}

export type Match =
  | { kind: "hits"; hits: Block[] }
  | { kind: "bad-number"; max: number }

/**
 * `#n` picks a block by its number; otherwise a block matches by prefix
 * first, and only when nothing starts with the text, by substring.
 */
export function matchBlocks(blocks: Block[], query: string, pool?: (b: Block) => boolean): Match {
  const num = query.trim().match(/^#(\d+)$/)
  if (num) {
    const hit = blocks.find((b) => b.n === Number(num[1]))
    return hit ? { kind: "hits", hits: [hit] } : { kind: "bad-number", max: blocks.length }
  }
  const q = normalizeText(query)
  const from = pool ? blocks.filter(pool) : blocks
  if (!q) return { kind: "hits", hits: [] }
  const prefix = from.filter((b) => normalizeText(b.text).startsWith(q))
  if (prefix.length) return { kind: "hits", hits: prefix }
  return { kind: "hits", hits: from.filter((b) => normalizeText(b.text).includes(q)) }
}

// ---------------------------------------------------------------------------
// dated entries (Log, Decisions)

const DATED = /^(\d{4}-\d{2}-\d{2})\b/

/**
 * oldest-first (new entries go last) unless the file is plainly newest-first:
 * its first dated entry is later than its last one and more adjacent pairs go
 * down than up. Files with mixed order (an older run of entries pasted in
 * reverse) count as oldest-first.
 */
export function entryOrder(blocks: Block[]): "oldest-first" | "newest-first" {
  const dates = blocks.map((b) => b.text.match(DATED)?.[1]).filter((d): d is string => !!d)
  if (dates.length < 2 || dates[0] <= dates[dates.length - 1]) return "oldest-first"
  let up = 0
  let down = 0
  for (let i = 1; i < dates.length; i++) {
    if (dates[i] > dates[i - 1]) up++
    else if (dates[i] < dates[i - 1]) down++
  }
  return down > up ? "newest-first" : "oldest-first"
}

/**
 * A sortable "YYYY-MM-DD HH:MM" per entry; an undated entry takes the key of
 * the dated one before it (or after it, at the top of the list).
 */
export function entryKeys(blocks: Block[]): string[] {
  const own = blocks.map((b) => {
    const m = b.text.match(/^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?/)
    return m ? `${m[1]} ${m[2] ?? "00:00"}` : null
  })
  let carry: string | null = own.find((k) => k !== null) ?? null
  return own.map((k) => {
    if (k) carry = k
    return carry ?? ""
  })
}

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

export function localDate(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function localTime(d = new Date()): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * The line for a new Log / Decisions entry, written like the entries around it:
 * `- 2026-12-08: text`, or `- 2026-12-08 14:05: text` when the entries nearest
 * to where it goes carry a clock time.
 */
export function entryLine(blocks: Block[], text: string, now = new Date()): { line: string; order: "oldest-first" | "newest-first" } {
  const order = entryOrder(blocks)
  const near = order === "newest-first" ? blocks.slice(0, 8) : blocks.slice(-8)
  const dated = near.filter((b) => DATED.test(b.text))
  const timed = dated.filter((b) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b/.test(b.text))
  const stamp = timed.length * 2 > dated.length ? `${localDate(now)} ${localTime(now)}` : localDate(now)
  return { line: `- ${stamp}: ${oneLine(text)}`, order }
}

/** Collapse whitespace and newlines so a text can never become several lines or a heading. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

// ---------------------------------------------------------------------------
// edits (they splice `doc.lines`; call reparse() before using the doc again)

/**
 * Insert a new list line into a section: after its last entry (`end`), before
 * its first (`start`), or, when it has none, after the section's text with a
 * blank line between. Never creates a section. Returns the index it went to.
 */
export function insertEntry(doc: Doc, sec: Section, blocks: Block[], newLine: string, where: "end" | "start"): number {
  const line = newLine + doc.cr
  if (blocks.length) {
    const at = where === "end" ? blocks[blocks.length - 1].end : blocks[0].start
    doc.lines.splice(at, 0, line)
    return at
  }
  let last = sec.start
  for (let i = sec.start + 1; i < sec.end; i++) if (doc.text[i].trim()) last = i
  const at = last + 1
  const ins = ["" + doc.cr, line]
  // everything between `at` and the section's end is blank; only a heading right after needs a gap
  if (at >= sec.end && doc.lines[at] !== undefined) ins.push("" + doc.cr)
  doc.lines.splice(at, 0, ...ins)
  return at + 1
}

/** Set the first `[ ]`-style mark of a checkbox line. */
export function setMark(doc: Doc, index: number, mark: string): string {
  const raw = doc.lines[index]
  const next = raw.replace(/^(\s*[-*+]\s+\[)[^\]](\])/, `$1${mark}$2`)
  doc.lines[index] = next
  return next
}

/** Bump the `**Updated:**` header line (before the first section) to `date`. Returns the new line, or null when it was current or absent. */
export function bumpUpdated(doc: Doc, date: string): string | null {
  const stop = doc.sections.length ? doc.sections[0].start : doc.lines.length
  for (let i = 0; i < stop; i++) {
    if (doc.fence[i]) continue
    const m = doc.text[i].match(/^(\**Updated:?\**:?\s*)(.*)$/i)
    if (!m) continue
    const rest = m[2]
    const next = /\d{4}-\d{2}-\d{2}/.test(rest) ? m[1] + rest.replace(/\d{4}-\d{2}-\d{2}/, date) : m[1] + date
    if (next === doc.text[i]) return null
    doc.lines[i] = next + (doc.lines[i].endsWith("\r") ? "\r" : "")
    return next
  }
  return null
}

/** Header lines (Status, Updated, Epic, Plan) as written, in file order. */
export function headerLines(doc: Doc): string[] {
  const stop = doc.sections.length ? doc.sections[0].start : doc.lines.length
  const out: string[] = []
  for (let i = 0; i < stop; i++) {
    if (!doc.fence[i] && /^\**(Status|Updated|Epic|Plan):?\**:?\s/i.test(doc.text[i])) out.push(doc.text[i].trimEnd())
  }
  return out
}

export function sectionChars(doc: Doc, from: number, to: number): number {
  let n = 0
  for (let i = from; i < to; i++) n += doc.text[i].length + 1
  return n
}
