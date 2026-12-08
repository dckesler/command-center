/**
 * cc-project — routine bookkeeping on a project's PROJECT.md, and a short
 * brief of it for workers. The central agent's usual reply to a worker report
 * (tick a step, add a Log line, pass it upward) becomes one command, and a
 * worker reads the brief instead of the whole file.
 *
 *   bun run src/cli/project.ts <command> …   (wrapped by skills/cc-project/cc-project)
 *
 * Every write is atomic (temp file + rename), serialized with a lock, bumps
 * `**Updated:**`, changes only the lines the command names, and never creates
 * a section. The markdown model lives in src/data/briefDoc.ts; parseBrief in
 * src/data/projects.ts is untouched.
 */
import { spawnSync } from "node:child_process"
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  bumpUpdated,
  docText,
  entryKeys,
  entryLine,
  entryOrder,
  findSection,
  headerLines,
  insertEntry,
  isHistoryHeading,
  localDate,
  matchBlocks,
  oneLine,
  parseDoc,
  scanBlocks,
  sectionChars,
  setMark,
  type Block,
  type Doc,
  type Section,
  type SectionKey,
} from "../data/briefDoc.ts"
import { PROJECTS_DIR, briefPath, isProjectDir, projectRootOf } from "../data/projects.ts"

const USAGE = `usage: cc-project <command> [options]     (run inside a project directory, or add --project <name|path>)

  cc-project brief [--task "<title>"] [--json]
      read-only: header lines, Goal, Current state, Next steps (open ones numbered #n), open Needs items; leaves out Plan,
      Decisions, Log, history/superseded sections and any other section, and ends with one line listing what was left out
  cc-project log "<text>"
      append one dated entry to ## Log
  cc-project report "<text>" [--severity info|warn|attention]
      log, then cc-report projects "<project>: <text>"
  cc-project tick "<step text | #n>"  /  untick "<step text | #n>"
      toggle one ## Next steps checkbox (text matches by prefix, then substring; quote "#n")
  cc-project need "<question>"
      add an open checkbox to ## Needs <user>
  cc-project resolve "<question text | #n>" "<answer>"
      tick the matching open Needs item and add "question — answer" to ## Decisions
  cc-project state "<paragraph>" [--all]       ("-" reads the text from stdin)
      replace the text of ## Current state above its first ### sub-heading (--all: the whole body)
  cc-project archive-log [--keep 15] [--dry-run]
      move all but the newest N Log entries to .cc/log.md and every history/superseded ## section to .cc/history.md

A missing section, no match or several matches change nothing and exit 1, listing what is there.

exit codes
  0   done (also: nothing to change)
  1   no project / no PROJECT.md / section missing / no match / ambiguous match / number out of range
  3   report: the log line was written but cc-report failed or is missing
  4   could not get the PROJECT.md lock
  64  usage error
  70  unexpected error`

class UsageError extends Error {}
/** A request cc-project will not act on; the message says what exists instead. */
class Refuse extends Error {}
class LockTimeout extends Error {}

// ---------------------------------------------------------------------------
// arguments

interface Args {
  positional: string[]
  values: Map<string, string>
  bools: Set<string>
}

function parseArgs(argv: string[], valueFlags: string[], boolFlags: string[] = []): Args {
  const out: Args = { positional: [], values: new Map(), bools: new Set() }
  let rest = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (rest) out.positional.push(a)
    else if (a === "--") rest = true
    else if (valueFlags.includes(a)) {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      out.values.set(a, v)
    } else if (boolFlags.includes(a)) out.bools.add(a)
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`)
    else out.positional.push(a)
  }
  return out
}

function oneArg(args: Args, what: string): string {
  if (args.positional.length !== 1 || !args.positional[0].trim()) throw new UsageError(`expected exactly one ${what}`)
  return args.positional[0]
}

// ---------------------------------------------------------------------------
// which project

interface Proj {
  name: string
  root: string
  file: string
}

function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** The project directory containing `dir` (symlinked path forms included), or null. */
function rootContaining(dir: string): string | null {
  const direct = projectRootOf(dir)
  if (direct) return direct
  const base = real(PROJECTS_DIR)
  const here = real(dir)
  if (!here.startsWith(`${base}/`)) return null
  const root = join(PROJECTS_DIR, here.slice(base.length + 1).split("/")[0])
  if (isProjectDir(root)) return root
  // hub projects (reviews, qa) are excluded from the project list but keep a PROJECT.md
  return existsSync(briefPath(root)) ? root : null
}

function resolveProject(flag: string | undefined): Proj {
  let root: string | null
  if (flag) {
    const given = flag.startsWith("~/") ? join(homedir(), flag.slice(2)) : flag
    const path = /[\\/]/.test(given) || given.startsWith(".") ? resolve(given) : join(PROJECTS_DIR, given)
    if (!existsSync(path)) throw new Refuse(`cc-project: no project "${flag}" (looked for ${path})`)
    root = rootContaining(path) ?? path
  } else {
    root = rootContaining(process.cwd())
    if (!root) throw new Refuse(`cc-project: ${process.cwd()} is not inside a project under ${PROJECTS_DIR} — pass --project <name|path>`)
  }
  return { name: basename(root), root, file: briefPath(root) }
}

function readDoc(p: Proj): Doc {
  if (!existsSync(p.file)) throw new Refuse(`cc-project: ${p.root} has no PROJECT.md`)
  return parseDoc(readFileSync(p.file, "utf8"))
}

// ---------------------------------------------------------------------------
// atomic writes and the lock

function writeAtomic(path: string, data: string): void {
  const target = existsSync(path) ? realpathSync(path) : path
  const mode = existsSync(target) ? statSync(target).mode & 0o7777 : 0o644
  mkdirSync(dirname(target), { recursive: true })
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(tmp, data)
    chmodSync(tmp, mode)
    renameSync(tmp, target)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Run `fn` holding <project>/.cc/project.lock (a directory: mkdir is atomic). A lock older than 30 s is a crashed writer's and is taken over. */
async function withLock<T>(p: Proj, fn: () => T): Promise<T> {
  const dir = join(p.root, ".cc")
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, "project.lock")
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > 30_000) {
        const gone = `${lock}.stale-${process.pid}-${Date.now()}`
        renameSync(lock, gone)
        rmSync(gone, { recursive: true, force: true })
        continue
      }
    } catch {
      continue // released between the two calls
    }
    if (Date.now() > deadline) throw new LockTimeout(`could not get ${lock} in 15 s`)
    await sleep(15 + Math.random() * 35)
  }
  try {
    return fn()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

/**
 * Read PROJECT.md under the lock, let `edit` splice the doc and return the
 * lines worth showing, bump Updated, write atomically, print what changed.
 * `edit` returns null when there is nothing to write.
 */
async function mutate(p: Proj, label: string, edit: (doc: Doc) => string[] | null): Promise<void> {
  const result = await withLock(p, () => {
    const doc = readDoc(p)
    const before = docText(doc)
    const shown = edit(doc)
    if (shown === null) return { shown: [] as string[], wrote: false }
    const bumped = bumpUpdated(doc, localDate())
    if (bumped) shown.push(`~ ${bumped}`)
    const after = docText(doc)
    if (after !== before) writeAtomic(p.file, after)
    return { shown, wrote: after !== before }
  })
  if (result.wrote) {
    console.log(`${p.name}: ${label} → ${p.file}`)
    for (const l of result.shown) console.log(clip(l))
  }
}

function clip(line: string, max = 220): string {
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

// ---------------------------------------------------------------------------
// sections

const SECTION_LABEL: Record<SectionKey, string> = {
  goal: "## Goal",
  state: "## Current state",
  steps: "## Next steps",
  needs: "## Needs <user>",
  decisions: "## Decisions",
  log: "## Log",
}

function headingsOf(doc: Doc): string {
  return doc.sections.length ? doc.sections.map((s) => `## ${s.title}`).join(" | ") : "(no ## sections)"
}

function requireSection(doc: Doc, p: Proj, key: SectionKey): Section {
  const sec = findSection(doc, key)
  if (!sec) {
    throw new Refuse(
      `cc-project: ${p.file} has no ${SECTION_LABEL[key]} section — nothing changed.\n` +
        `headings present: ${headingsOf(doc)}\nedit it by hand (cc-project never creates a section).`,
    )
  }
  return sec
}

function describe(b: Block, max = 100): string {
  return `#${b.n} [${b.mark ?? "-"}] ${b.text.length > max ? `${b.text.slice(0, max - 1)}…` : b.text}`
}

/** Pick exactly one block, or refuse listing the candidates (several matches) or the open ones (none). */
function pickOne(blocks: Block[], query: string, pool: (b: Block) => boolean, what: string, section: string): { hit: Block; already: boolean } {
  const m = matchBlocks(blocks, query, pool)
  if (m.kind === "bad-number") {
    throw new Refuse(`cc-project: ${query} is out of range — ${section} has ${m.max} checkbox${m.max === 1 ? "" : "es"} (#1-#${m.max}); nothing changed`)
  }
  if (m.hits.length === 1) return { hit: m.hits[0], already: !pool(m.hits[0]) }
  if (m.hits.length > 1) {
    throw new Refuse(
      `cc-project: "${query}" matches ${m.hits.length} ${what} — nothing changed; pick one with "#n":\n` + m.hits.map((b) => `  ${describe(b)}`).join("\n"),
    )
  }
  // nothing among the candidates: maybe it is already in the other state
  const all = matchBlocks(blocks, query)
  if (all.kind === "hits" && all.hits.length === 1) return { hit: all.hits[0], already: true }
  const left = blocks.filter(pool)
  if (all.kind === "hits" && all.hits.length > 1) {
    throw new Refuse(`cc-project: "${query}" matches ${all.hits.length} ${what} in other states — nothing changed:\n` + all.hits.map((b) => `  ${describe(b)}`).join("\n"))
  }
  throw new Refuse(
    `cc-project: no ${what.replace(/s$/, "")} matches "${query}" — nothing changed.` +
      (left.length ? `\nthose that apply (${left.length}):\n${left.slice(0, 12).map((b) => `  ${describe(b)}`).join("\n")}${left.length > 12 ? `\n  … ${left.length - 12} more` : ""}` : ""),
  )
}

// ---------------------------------------------------------------------------
// brief

/** Characters the four printed sections may use together (about 4,250 tokens); the rest of the brief is a few hundred. */
const BODY_BUDGET = 17_000
/** A Next-steps or Needs line longer than this is clipped (status narratives run to several KB). */
const LINE_MAX = 700

interface OutLine {
  text: string
  /** 0-based line in PROJECT.md */
  src: number
}

interface CutNote {
  section: string
  /** 1-based first and last line of the part left out */
  from: number
  to: number
  chars: number
}

function tidy(lines: OutLine[]): OutLine[] {
  const out: OutLine[] = []
  for (const l of lines) {
    if (!l.text.trim()) {
      if (out.length && out[out.length - 1].text.trim()) out.push({ text: "", src: l.src })
    } else out.push({ text: l.text.trimEnd(), src: l.src })
  }
  while (out.length && !out[out.length - 1].text.trim()) out.pop()
  return out
}

/** Lines from `skipped` ranges removed (sub-sections about history, closed items); returns the left-out sub-sections too. */
function bodyLines(doc: Doc, sec: Section, extraSkip: (i: number) => boolean = () => false): { lines: OutLine[]; subs: { title: string; chars: number }[] } {
  const lines: OutLine[] = []
  const subs: { title: string; chars: number }[] = []
  let skipLevel = 0
  let subStart = -1
  let subTitle = ""
  const closeSub = (to: number) => {
    if (subStart >= 0) subs.push({ title: subTitle, chars: sectionChars(doc, subStart, to) })
    subStart = -1
    skipLevel = 0
  }
  for (let i = sec.start + 1; i < sec.end; i++) {
    const h = doc.fence[i] ? null : doc.text[i].match(/^(#{3,6})\s+(\S.*)$/)
    if (h) {
      if (skipLevel && h[1].length <= skipLevel) closeSub(i)
      if (!skipLevel && isHistoryHeading(h[2])) {
        skipLevel = h[1].length
        subStart = i
        subTitle = `${sec.title} / ${h[2].trim()}`
      }
    }
    if (skipLevel) continue
    if (extraSkip(i)) continue
    lines.push({ text: doc.text[i], src: i })
  }
  closeSub(sec.end)
  return { lines: tidy(lines), subs }
}

/** Clip one long line at a word boundary, saying how much went and where to read it. */
function clipLine(l: OutLine, max = LINE_MAX): OutLine {
  if (l.text.length <= max) return l
  let at = l.text.lastIndexOf(" ", max)
  if (at < max - 80) at = max
  return { text: `${l.text.slice(0, at)} […+${l.text.length - at} chars; PROJECT.md line ${l.src + 1}]`, src: l.src }
}

/** Share `budget` among sections: those under their fair share keep everything, the rest split what is left. */
function allocate(sizes: number[], budget: number): number[] {
  const caps: number[] = new Array(sizes.length).fill(0)
  let left = budget
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b])
  order.forEach((idx, k) => {
    caps[idx] = Math.max(0, Math.min(sizes[idx], Math.floor(left / (order.length - k))))
    left -= caps[idx]
  })
  return caps
}

const linesSize = (lines: OutLine[]) => lines.reduce((n, l) => n + l.text.length + 1, 0)

function capLines(lines: OutLine[], cap: number, section: string, end: number, cuts: CutNote[]): string[] {
  const out: string[] = []
  let used = 0
  for (let k = 0; k < lines.length; k++) {
    const add = lines[k].text.length + 1
    if (used + add > cap && out.length > 0) {
      const rest = lines.slice(k)
      const chars = rest.reduce((n, l) => n + l.text.length + 1, 0)
      const cut = { section, from: lines[k].src + 1, to: end, chars }
      cuts.push(cut)
      out.push(`[… cut ${chars} chars of "${section}" (${rest.length} lines); read PROJECT.md lines ${cut.from}-${cut.to}]`)
      return out
    }
    out.push(lines[k].text)
    used += add
  }
  return out
}

function ranges(nums: number[]): string {
  const out: string[] = []
  for (let i = 0; i < nums.length; ) {
    let j = i
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++
    out.push(j > i ? `#${nums[i]}-#${nums[j]}` : `#${nums[i]}`)
    i = j + 1
  }
  return out.join(", ")
}

const kb = (chars: number) => (chars < 1000 ? `${chars}c` : `${(chars / 1000).toFixed(1)}K`)

interface BriefData {
  project: string
  file: string
  chars: number
  header: string[]
  goal: string[] | null
  currentState: string[] | null
  nextSteps: { total: number; open: { n: number; text: string }[]; done: number[]; dropped: number[]; lines: string[] } | null
  needs: { open: { n: number; text: string }[]; resolved: number; lines: string[]; title: string } | null
  task: { query: string; via: string; matches: { n: number; mark: string; text: string }[] } | null
  leftOut: { title: string; chars: number }[]
  cut: CutNote[]
}

const TICKET = /\b[A-Z][A-Z0-9]+-\d+\b/g

function buildBrief(doc: Doc, p: Proj, task: string | undefined): BriefData {
  const cuts: CutNote[] = []
  const leftOut: { title: string; chars: number }[] = []
  const printed = new Set<Section>()
  const data: BriefData = {
    project: p.name,
    file: p.file,
    chars: docText(doc).length,
    header: headerLines(doc),
    goal: null,
    currentState: null,
    nextSteps: null,
    needs: null,
    task: null,
    leftOut,
    cut: cuts,
  }

  // sections are collected first, then trimmed together so the brief stays inside BODY_BUDGET
  const pending: { sec: Section; lines: OutLine[]; set: (lines: string[]) => void }[] = []

  const goal = findSection(doc, "goal")
  if (goal) {
    printed.add(goal)
    const b = bodyLines(doc, goal)
    pending.push({ sec: goal, lines: b.lines, set: (l) => (data.goal = l) })
    for (const s of b.subs) leftOut.push(s)
  }

  const state = findSection(doc, "state")
  if (state) {
    printed.add(state)
    const b = bodyLines(doc, state)
    pending.push({ sec: state, lines: b.lines, set: (l) => (data.currentState = l) })
    for (const s of b.subs) leftOut.push(s)
  }

  const steps = findSection(doc, "steps")
  let stepBlocks: Block[] = []
  if (steps) {
    printed.add(steps)
    stepBlocks = scanBlocks(doc, steps, "check")
    const closed = stepBlocks.filter((b) => b.mark !== " ")
    const skipped = new Set<number>()
    for (const b of closed) for (let i = b.start; i < b.end; i++) skipped.add(i)
    const b = bodyLines(doc, steps, (i) => skipped.has(i))
    const openBy = new Map(stepBlocks.filter((x) => x.mark === " ").map((x) => [x.start, x]))
    const shown = b.lines.map((l) => {
      const o = openBy.get(l.src)
      return clipLine(o ? { text: `#${o.n} [ ] ${o.text}`, src: l.src } : l)
    })
    const open = stepBlocks.filter((x) => x.mark === " ").map((x) => ({ n: x.n, text: x.text }))
    const done = closed.filter((x) => x.mark === "x" || x.mark === "X").map((x) => x.n)
    const dropped = closed.filter((x) => x.mark !== "x" && x.mark !== "X").map((x) => x.n)
    const collapsed = closed.reduce((n, x) => n + sectionChars(doc, x.start, x.end), 0)
    const summary =
      `(${stepBlocks.length} checkbox${stepBlocks.length === 1 ? "" : "es"}: ${open.length} open, shown below; done ${done.length ? ranges(done) : "none"}` +
      `${dropped.length ? `; dropped/other ${ranges(dropped)}` : ""}; refer to a step as "#n")`
    data.nextSteps = { total: stepBlocks.length, open, done, dropped, lines: [summary] }
    pending.push({ sec: steps, lines: shown, set: (l) => data.nextSteps!.lines.push(...l) })
    if (closed.length) leftOut.push({ title: `Next steps: ${closed.length} done/dropped step${closed.length === 1 ? "" : "s"}`, chars: collapsed })
    for (const s of b.subs) leftOut.push(s)
  }

  const needs = findSection(doc, "needs")
  if (needs) {
    printed.add(needs)
    const blocks = scanBlocks(doc, needs, "check")
    const open = blocks.filter((x) => x.mark === " ")
    const lines: OutLine[] = []
    for (const b of open) {
      lines.push(clipLine({ text: `#${b.n} [ ] ${b.text}`, src: b.start }))
      for (let i = b.start + 1; i < b.end; i++) lines.push(clipLine({ text: doc.text[i], src: i }))
    }
    const closedBlocks = blocks.filter((x) => x.mark !== " ")
    data.needs = {
      title: needs.title,
      open: open.map((x) => ({ n: x.n, text: x.text })),
      resolved: closedBlocks.length,
      lines: [],
    }
    pending.push({ sec: needs, lines, set: (l) => data.needs!.lines.push(...l) })
    if (closedBlocks.length) {
      leftOut.push({ title: `${needs.title}: ${closedBlocks.length} resolved item${closedBlocks.length === 1 ? "" : "s"}`, chars: closedBlocks.reduce((n, x) => n + sectionChars(doc, x.start, x.end), 0) })
    }
  }

  const caps = allocate(pending.map((x) => linesSize(x.lines)), BODY_BUDGET)
  pending.forEach((x, k) => x.set(capLines(x.lines, caps[k], x.sec.title, x.sec.end, cuts)))

  for (const s of doc.sections) if (!printed.has(s)) leftOut.push({ title: s.title, chars: sectionChars(doc, s.start, s.end) })

  if (task !== undefined) {
    const sel = (b: Block) => b.mark === " "
    let m = matchBlocks(stepBlocks, task, sel)
    let hits = m.kind === "hits" ? m.hits : []
    let via = "prefix/substring"
    if (!hits.length) {
      m = matchBlocks(stepBlocks, task)
      hits = m.kind === "hits" ? m.hits : []
    }
    if (!hits.length) {
      const keys = task.match(TICKET) ?? []
      const byKey = stepBlocks.filter((b) => keys.some((k) => b.text.includes(k)))
      const open = byKey.filter(sel)
      hits = open.length ? open : byKey
      via = "ticket key"
    }
    data.task = {
      query: task,
      via: hits.length ? via : "none",
      matches: hits.slice(0, 4).map((b) => ({ n: b.n, mark: b.mark ?? " ", text: clipLine({ text: b.text, src: b.start }).text })),
    }
  }
  return data
}

function renderBrief(d: BriefData): string {
  const out: string[] = [`# ${d.project} — brief of ${d.file} (${d.chars} chars in full)`]
  if (d.header.length) out.push(...d.header)
  if (d.goal) out.push("", "## Goal", ...d.goal)
  if (d.currentState) out.push("", "## Current state", ...d.currentState)
  if (d.nextSteps) out.push("", "## Next steps", ...d.nextSteps.lines)
  if (d.task) {
    out.push("")
    if (!d.task.matches.length) out.push(`Task "${d.task.query}": no Next-steps item matches it — read ## Plan in PROJECT.md if you need more.`)
    else {
      out.push(`Task "${d.task.query}" matches ${d.task.matches.length === 1 ? "step" : "steps"} (${d.task.via}):`)
      for (const m of d.task.matches) out.push(`>> #${m.n} [${m.mark}] ${m.text}`)
    }
  }
  if (d.needs) {
    out.push("", `## ${d.needs.title}`)
    out.push(...(d.needs.open.length ? d.needs.lines : ["(nothing open)"]))
  }
  const left = d.leftOut.map((l) => `${l.title} ${kb(l.chars)}`)
  out.push("", `Left out — read PROJECT.md if your task needs them: ${left.length ? left.join("; ") : "nothing"}.`)
  return out.join("\n")
}

function cmdBrief(p: Proj, args: Args): number {
  const doc = readDoc(p)
  const data = buildBrief(doc, p, args.values.get("--task"))
  console.log(args.bools.has("--json") ? JSON.stringify(data, null, 1) : renderBrief(data))
  return 0
}

// ---------------------------------------------------------------------------
// writes

function cmdLog(p: Proj, text: string, label = "log"): Promise<void> {
  const clean = oneLine(text)
  if (!clean) throw new UsageError("the log text is empty")
  return mutate(p, label, (doc) => {
    const sec = requireSection(doc, p, "log")
    const blocks = scanBlocks(doc, sec, "bullet")
    const { line, order } = entryLine(blocks, clean)
    insertEntry(doc, sec, blocks, line, order === "newest-first" ? "start" : "end")
    return [`+ ${line}`]
  })
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** cc-report from PATH (first hit wins, like the shell), else ~/.local/bin, else this checkout's copy. */
function reportBinary(): string | null {
  const candidates = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, "cc-report"))
  candidates.push(join(homedir(), ".local", "bin", "cc-report"), join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "cc-report", "cc-report"))
  return candidates.find(isExecutable) ?? null
}

/** How many characters the installed cc-report keeps (its TEXT_MAX), so the note is right before and after cc-report is updated. */
function reportLimit(bin: string): number {
  try {
    const m = readFileSync(bin, "utf8").match(/^TEXT_MAX=(\d+)/m)
    if (m) return Number(m[1])
  } catch {
    // unreadable: assume the old limit
  }
  return 160
}

async function cmdReport(p: Proj, args: Args): Promise<number> {
  const text = oneLine(oneArg(args, "report text"))
  const severity = args.values.get("--severity") ?? "info"
  if (!["info", "warn", "attention"].includes(severity)) throw new UsageError(`--severity must be info, warn or attention (got "${severity}")`)
  await cmdLog(p, text, "log")
  const line = `${p.name}: ${text}`
  const bin = reportBinary()
  if (!bin) {
    console.error(`cc-project: log line written, but cc-report was not found (PATH, ~/.local/bin) — nothing was reported upward`)
    return 3
  }
  const limit = reportLimit(bin)
  if (line.length > limit) console.log(`note: the report is ${line.length} characters; cc-report keeps the first ${limit}`)
  const res = spawnSync(bin, ["projects", "--severity", severity, line], { encoding: "utf8", cwd: process.cwd(), timeout: 30_000 })
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim()
  if (res.error || res.status !== 0) {
    console.error(`cc-project: log line written, but cc-report failed (${res.error ? res.error.message : `exit ${res.status}`})${out ? `: ${out}` : ""} — report it again with cc-report projects`)
    return 3
  }
  console.log(`report: ${out || `sent to projects (${severity}): ${line}`}`)
  return 0
}

async function cmdTick(p: Proj, query: string, on: boolean): Promise<void> {
  const verb = on ? "tick" : "untick"
  await mutate(p, verb, (doc) => {
    const sec = requireSection(doc, p, "steps")
    const blocks = scanBlocks(doc, sec, "check")
    if (!blocks.length) throw new Refuse(`cc-project: ${p.file} has no checkbox items under ## ${sec.title} — nothing changed`)
    const { hit } = pickOne(blocks, query, (b) => (on ? b.mark === " " : b.mark === "x" || b.mark === "X"), "Next steps", "## Next steps")
    if (hit.mark !== " " && hit.mark !== "x" && hit.mark !== "X") {
      throw new Refuse(`cc-project: ${describe(hit)} is marked [${hit.mark}] (dropped or special) — ${verb} leaves it alone; edit it by hand`)
    }
    if ((hit.mark !== " ") === on) {
      console.log(`no change: ${describe(hit)} is already ${on ? "ticked" : "unticked"}`)
      return null
    }
    const next = setMark(doc, hit.start, on ? "x" : " ")
    const shown = [`~ ${next.trimEnd()}`]
    if (on && hit.nestedOpen) shown.push(`note: ${hit.nestedOpen} nested checkbox${hit.nestedOpen === 1 ? " under it is" : "es under it are"} still open (cc-project does not touch nested items)`)
    return shown
  })
}

function cmdNeed(p: Proj, question: string): Promise<void> {
  const q = oneLine(question)
  if (!q) throw new UsageError("the question is empty")
  return mutate(p, "need", (doc) => {
    const sec = requireSection(doc, p, "needs")
    const blocks = scanBlocks(doc, sec, "check")
    const line = `- [ ] ${q}`
    insertEntry(doc, sec, blocks, line, "end")
    return [`+ ${line}`]
  })
}

function cmdResolve(p: Proj, query: string, answerRaw: string): Promise<void> {
  const answer = oneLine(answerRaw)
  if (!answer) throw new UsageError("the answer is empty")
  return mutate(p, "resolve", (doc) => {
    const needs = requireSection(doc, p, "needs")
    const decisions = requireSection(doc, p, "decisions")
    const blocks = scanBlocks(doc, needs, "check")
    if (!blocks.length) throw new Refuse(`cc-project: ${p.file} has no checkbox items under ## ${needs.title} — nothing changed`)
    const { hit, already } = pickOne(blocks, query, (b) => b.mark === " ", `items under ## ${needs.title}`, `## ${needs.title}`)
    if (already) {
      throw new Refuse(`cc-project: ${describe(hit)} is already marked [${hit.mark}] — nothing changed`)
    }
    const question = hit.text
    const dec = scanBlocks(doc, decisions, "bullet")
    const { line, order } = entryLine(dec, `${question} — ${answer}`)
    // the Decisions line goes in first or second depending on file order; the tick never shifts lines
    const ticked = setMark(doc, hit.start, "x")
    insertEntry(doc, decisions, dec, line, order === "newest-first" ? "start" : "end")
    return [`~ ${ticked.trimEnd()}`, `+ ${line}  (in ## ${decisions.title})`]
  })
}

function cmdState(p: Proj, text: string, all: boolean): Promise<void> {
  const body = text.replace(/\s+$/, "")
  if (!body.trim()) throw new UsageError("the text is empty")
  const newLines = body.split("\n")
  if (newLines.some((l) => /^#{1,2}\s/.test(l))) throw new UsageError("the text has a line starting with # or ## — that would create a heading; write it by hand")
  const probe = parseDoc(`${body}\n\n`)
  if (probe.fence[probe.fence.length - 1]) throw new UsageError("the text opens a code fence it never closes")
  return mutate(p, "state", (doc) => {
    const sec = requireSection(doc, p, "state")
    let hi = sec.end
    const subs: string[] = []
    for (let i = sec.start + 1; i < sec.end; i++) {
      const h = doc.fence[i] ? null : doc.text[i].match(/^#{3,6}\s+(\S.*)$/)
      if (h) {
        subs.push(h[1].trim())
        if (!all && hi === sec.end) hi = i
      }
    }
    let first = -1
    let last = -1
    for (let i = sec.start + 1; i < hi; i++) {
      if (doc.text[i].trim()) {
        if (first < 0) first = i
        last = i
      }
    }
    const add = newLines.map((l) => l + doc.cr)
    let removed: number
    let chars: number
    if (first < 0) {
      removed = 0
      chars = 0
      doc.lines.splice(sec.start + 1, hi - sec.start - 1, "" + doc.cr, ...add, "" + doc.cr)
    } else {
      removed = last - first + 1
      chars = sectionChars(doc, first, last + 1)
      doc.lines.splice(first, removed, ...add)
    }
    const shown = [`~ replaced ${removed} line${removed === 1 ? "" : "s"} (${chars} chars) of ## ${sec.title} with ${newLines.length} line${newLines.length === 1 ? "" : "s"}:`]
    for (const l of newLines.slice(0, 3)) shown.push(`+ ${l}`)
    if (newLines.length > 3) shown.push(`+ … ${newLines.length - 3} more lines`)
    if (!all && subs.length) shown.push(`kept ${subs.length} sub-section${subs.length === 1 ? "" : "s"} below it: ${subs.map((s) => `### ${s}`).join(", ")} (--all replaces them too)`)
    return shown
  })
}

// ---------------------------------------------------------------------------
// archive-log

const LOG_POINTER = "_Older entries are in .cc/log.md._"

interface Edit {
  from: number
  to: number
  with: string[]
}

function appendArchive(path: string, title: string, raw: string[], date: string, cr: string): void {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : `# ${title}\n`
  const sep = existing.endsWith("\n") ? "" : "\n"
  writeAtomic(path, `${existing}${sep}\n<!-- archived ${date} from PROJECT.md -->${cr}\n${raw.join("\n")}\n`)
}

async function cmdArchive(p: Proj, args: Args): Promise<void> {
  const keepRaw = args.values.get("--keep") ?? "15"
  if (!/^\d+$/.test(keepRaw)) throw new UsageError(`--keep needs a number (got "${keepRaw}")`)
  const keep = Number(keepRaw)
  const dry = args.bools.has("--dry-run")
  const date = localDate()

  const work = () => {
    const doc = readDoc(p)
    const log = requireSection(doc, p, "log")
    const entries = scanBlocks(doc, log, "bullet")
    const order = entryOrder(entries)
    const edits: Edit[] = []
    const info: string[] = []
    let logMoved: string[] = []

    const move = entries.length - keep
    if (move > 0) {
      // the newest `keep` entries by date stay wherever they are (file order is not trusted: some briefs hold an
      // older run pasted in reverse); equal dates fall back to position
      const keys = entryKeys(entries)
      const idx = entries.map((_, i) => i)
      const newestFirst = [...idx].sort((x, y) => keys[y].localeCompare(keys[x]) || (order === "oldest-first" ? y - x : x - y))
      const kept = new Set(newestFirst.slice(0, keep))
      const moved = idx.filter((i) => !kept.has(i))
      const groups: { first: number; last: number; from: number; to: number }[] = []
      for (const i of moved) {
        const g = groups[groups.length - 1]
        if (g && g.last === i - 1) {
          g.last = i
          g.to = entries[i].end
        } else groups.push({ first: i, last: i, from: entries[i].start, to: entries[i].end })
      }
      const hasPointer = doc.text.slice(log.start + 1, log.end).some((l, k) => !doc.fence[log.start + 1 + k] && l.includes(".cc/log.md"))
      groups.forEach((g, k) => {
        logMoved.push(...doc.lines.slice(g.from, g.to))
        const repl: string[] = []
        if (!hasPointer && k === (order === "oldest-first" ? 0 : groups.length - 1)) {
          if (order === "oldest-first") {
            repl.push(LOG_POINTER + doc.cr)
            if ((doc.text[g.to] ?? "").trim() !== "") repl.push("" + doc.cr)
          } else {
            if (g.from > 0 && doc.text[g.from - 1].trim() !== "") repl.push("" + doc.cr)
            repl.push(LOG_POINTER + doc.cr)
          }
        }
        edits.push({ from: g.from, to: g.to, with: repl })
      })
      const day = (k: string) => k.replace(/ 00:00$/, "")
      const movedKeys = moved.map((i) => day(keys[i])).sort()
      const keptKeys = [...kept].map((i) => day(keys[i])).sort()
      info.push(
        `Log: ${moved.length} of ${entries.length} entries → .cc/log.md (dated ${movedKeys[0]} … ${movedKeys[movedKeys.length - 1]}; lines ${groups.map((g) => `${g.from + 1}-${g.to}`).join(", ")}); keeping the newest ${keep} (from ${keptKeys[0] || "undated"})`,
        `  first moved: ${clip(entries[moved[0]].text, 90)}`,
        `  last moved:  ${clip(entries[moved[moved.length - 1]].text, 90)}`,
      )
    } else info.push(`Log: ${entries.length} entr${entries.length === 1 ? "y" : "ies"}, keeping ${keep} — nothing to move`)

    const history = doc.sections.filter((s) => isHistoryHeading(s.title))
    const historyMoved: string[][] = []
    for (const s of history) {
      let trailing = 0
      while (s.end - 1 - trailing > s.start && doc.text[s.end - 1 - trailing].trim() === "") trailing++
      const repl: string[] = []
      if (s.start > 0 && doc.text[s.start - 1].trim() !== "") repl.push("" + doc.cr)
      repl.push(`_Moved to .cc/history.md: ${s.title}_${doc.cr}`)
      for (let k = 0; k < trailing; k++) repl.push("" + doc.cr)
      edits.push({ from: s.start, to: s.end, with: repl })
      historyMoved.push(doc.lines.slice(s.start, s.end))
      info.push(`History: section "${s.title}" (${kb(sectionChars(doc, s.start, s.end))}, lines ${s.start + 1}-${s.end}) → .cc/history.md`)
    }
    if (!history.length) info.push("History: no section with history/superseded in its heading")

    if (!edits.length) return { info, wrote: false }
    if (dry) return { info, wrote: false }

    // archives first, PROJECT.md second: a crash in between leaves a duplicate, never a loss
    if (logMoved.length) appendArchive(join(p.root, ".cc", "log.md"), `${p.name}: archived Log entries`, logMoved, date, doc.cr)
    if (historyMoved.length) appendArchive(join(p.root, ".cc", "history.md"), `${p.name}: archived sections`, historyMoved.flat(), date, doc.cr)
    for (const e of edits.sort((a, b) => b.from - a.from)) doc.lines.splice(e.from, e.to - e.from, ...e.with)
    bumpUpdated(doc, date)
    writeAtomic(p.file, docText(doc))
    return { info, wrote: true }
  }
  // a dry run only reads, so it neither locks nor creates .cc
  const result = dry ? work() : await withLock(p, work)
  console.log(`${p.name}: archive-log${dry ? " (dry run, nothing written)" : ""} → ${p.file}`)
  for (const l of result.info) console.log(l)
  if (!result.wrote && !dry) console.log("nothing moved")
}

// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === "-h" || cmd === "--help" || cmd === "help" || rest.includes("-h") || rest.includes("--help")) {
    console.log(USAGE)
    return 0
  }
  try {
    const known = ["brief", "log", "report", "tick", "untick", "need", "resolve", "state", "archive-log"]
    if (!known.includes(cmd)) throw new UsageError(`unknown command ${cmd}`)
    const args = parseArgs(rest, ["--project", "--task", "--severity", "--keep"], ["--json", "--dry-run", "--all"])
    const stray = (...allowed: string[]) => {
      for (const f of [...args.values.keys(), ...args.bools]) if (f !== "--project" && !allowed.includes(f)) throw new UsageError(`${cmd} does not take ${f}`)
    }
    const arity = (n: number, what: string) => {
      if (args.positional.length !== n || args.positional.some((a) => !a.trim())) throw new UsageError(`${cmd} needs ${what}`)
    }
    switch (cmd) {
      case "brief": {
        stray("--task", "--json")
        if (args.positional.length) throw new UsageError("brief takes no arguments (use --task \"<title>\")")
        return cmdBrief(resolveProject(args.values.get("--project")), args)
      }
      case "log":
        stray()
        arity(1, 'one text: cc-project log "<text>"')
        await cmdLog(resolveProject(args.values.get("--project")), args.positional[0])
        return 0
      case "report":
        stray("--severity")
        arity(1, 'one text: cc-project report "<text>" [--severity info|warn|attention]')
        return await cmdReport(resolveProject(args.values.get("--project")), args)
      case "tick":
      case "untick":
        stray()
        arity(1, `one step: cc-project ${cmd} "<step text or #n>"`)
        await cmdTick(resolveProject(args.values.get("--project")), args.positional[0], cmd === "tick")
        return 0
      case "need":
        stray()
        arity(1, 'one question: cc-project need "<question>"')
        await cmdNeed(resolveProject(args.values.get("--project")), args.positional[0])
        return 0
      case "resolve":
        stray()
        arity(2, 'a prefix and an answer: cc-project resolve "<prefix>" "<answer>"')
        await cmdResolve(resolveProject(args.values.get("--project")), args.positional[0], args.positional[1])
        return 0
      case "state": {
        stray("--all")
        arity(1, 'one paragraph, or "-" to read it from stdin')
        const text = args.positional[0] === "-" ? readFileSync(0, "utf8") : args.positional[0]
        await cmdState(resolveProject(args.values.get("--project")), text, args.bools.has("--all"))
        return 0
      }
      default:
        stray("--keep", "--dry-run")
        if (args.positional.length) throw new UsageError("archive-log takes no arguments")
        await cmdArchive(resolveProject(args.values.get("--project")), args)
        return 0
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`cc-project: ${err.message} (cc-project --help for usage)`)
      return 64
    }
    if (err instanceof Refuse) {
      console.error(err.message)
      return 1
    }
    if (err instanceof LockTimeout) {
      console.error(`cc-project: ${err.message}; nothing changed`)
      return 4
    }
    console.error(`cc-project: unexpected error: ${err instanceof Error ? err.message : String(err)}`)
    return 70
  }
}

process.exit(await main(process.argv.slice(2)))
