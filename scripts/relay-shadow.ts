/**
 * relay-shadow: compare what the relay router would have done with each event
 * line against what the specialist did with the digest that carried it.
 *
 *   bun scripts/relay-shadow.ts [--since <ISO date | Nd>] [--all-llm] [--json]
 *
 * Reads relay-shadow.jsonl from the config dir ($CC_CONFIG_DIR). A digest
 * batches several lines into one specialist run, so the specialist's reports
 * cannot be pinned on one line: every comparison from a digest of more than one
 * line is marked "~" (approximate). "Nothing reported" is exact either way.
 */
import { readShadowLog, relayShadowPath, type ShadowLine, type ShadowRun } from "../src/data/relayShadow.ts"

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const value = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

if (flag("-h") || flag("--help")) {
  console.log("usage: bun scripts/relay-shadow.ts [--since <ISO date | Nd>] [--all-llm] [--json]")
  process.exit(0)
}

function parseSince(v: string | undefined): number {
  if (!v) return 0
  const days = /^(\d+(?:\.\d+)?)d$/.exec(v)
  if (days) return Date.now() - Number(days[1]) * 86_400_000
  const t = Date.parse(v)
  if (Number.isNaN(t)) {
    console.error(`relay-shadow: cannot read --since "${v}" (use an ISO date or Nd)`)
    process.exit(2)
  }
  return t
}

const since = parseSince(value("--since"))
const records = readShadowLog().filter((r) => r.ts >= since)
const lines = new Map<string, ShadowLine>()
for (const r of records) if (r.type === "line") lines.set(r.id, r)
const runs = records.filter((r): r is ShadowRun => r.type === "run")

/** line id → the run that carried it (the newest if a line was somehow carried twice) */
interface Carried {
  run: ShadowRun
  /** lines of this run that we have a classification for */
  size: number
}
const carriedBy = new Map<string, Carried>()
for (const run of runs) {
  const known = run.lines.filter((id) => lines.has(id))
  for (const id of known) carriedBy.set(id, { run, size: known.length })
}

const RANK: Record<string, number> = { info: 0, warn: 1, attention: 2 }
const topSeverity = (run: ShadowRun): string => run.reports.reduce((best, r) => (RANK[r.severity] > RANK[best] ? r.severity : best), "info")
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const flat = (s: string) => s.replace(/\s+/g, " ").trim()

interface RuleStats {
  tab: string
  rule: string
  verdict: string
  lines: number
  applied: number
  /** lines whose digest we know the outcome of */
  seen: number
  reported: number
  /** reported counts by the specialist's top severity */
  bySeverity: Record<string, number>
  approx: number
}
const stats = new Map<string, RuleStats>()
const tabVerdicts = new Map<string, Record<string, number>>()
const misses: { line: ShadowLine; carried: Carried }[] = []
const ignored: { line: ShadowLine; carried: Carried }[] = []
const differs: { line: ShadowLine; carried: Carried; chose: string }[] = []

for (const line of lines.values()) {
  const key = `${line.tab}\t${line.rule}`
  let s = stats.get(key)
  if (!s) {
    s = { tab: line.tab, rule: line.rule, verdict: line.verdict, lines: 0, applied: 0, seen: 0, reported: 0, bySeverity: {}, approx: 0 }
    stats.set(key, s)
  }
  s.lines++
  const tv = tabVerdicts.get(line.tab) ?? {}
  tv[line.verdict] = (tv[line.verdict] ?? 0) + 1
  tabVerdicts.set(line.tab, tv)
  if (line.applied && line.verdict !== "llm") {
    s.applied++
    continue // acted on: no specialist run to compare with
  }
  const carried = carriedBy.get(line.id)
  if (!carried) continue
  s.seen++
  if (carried.size > 1) s.approx++
  if (carried.run.reported) {
    s.reported++
    const top = topSeverity(carried.run)
    s.bySeverity[top] = (s.bySeverity[top] ?? 0) + 1
  }
  if (line.verdict === "drop" && carried.run.reports.some((r) => r.severity === "warn" || r.severity === "attention")) {
    misses.push({ line, carried })
  }
  if (line.verdict === "forward") {
    if (!carried.run.reported) ignored.push({ line, carried })
    else {
      const top = topSeverity(carried.run)
      if (top !== line.ruleSeverity) differs.push({ line, carried, chose: top })
    }
  }
}

// shapes of llm lines: numbers, keys, names collapsed so similar lines group
function shape(line: string): string {
  return flat(line)
    .replace(/^\[\d{2}:\d{2}\] /, "")
    .replace(/last said: ".*?"(?= \||$)/g, 'last said: "…"')
    .replace(/(agent in )\S+( is now)/g, "$1<dir>$2")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/(?:\/[\w.@-]+){2,}/g, "<path>")
    .replace(/\b[A-Z][A-Z0-9]+-\d+\b/g, "KEY")
    .replace(/![0-9]+/g, "!N")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\b\d{8}T\d{6}-\w+\b/g, "<run>")
    .replace(/"[^"]{3,}"/g, '"…"')
    .replace(/\d+/g, "N")
    .slice(0, 110)
}

interface Shape {
  tab: string
  rule: string
  shape: string
  count: number
  seen: number
  reported: number
  approx: number
  sample: string
}
const shapes = new Map<string, Shape>()
for (const line of lines.values()) {
  if (line.verdict !== "llm" || (!flag("--all-llm") && line.rule !== "unmatched")) continue
  const sh = shape(line.line)
  const key = `${line.tab}\t${line.rule}\t${sh}`
  let s = shapes.get(key)
  if (!s) {
    s = { tab: line.tab, rule: line.rule, shape: sh, count: 0, seen: 0, reported: 0, approx: 0, sample: flat(line.line) }
    shapes.set(key, s)
  }
  s.count++
  const carried = carriedBy.get(line.id)
  if (carried) {
    s.seen++
    if (carried.run.reported) s.reported++
    if (carried.size > 1) s.approx++
  }
}
const topShapes = [...shapes.values()].sort((a, b) => b.count - a.count).slice(0, 25)

const ruleRows = [...stats.values()].sort((a, b) => a.tab.localeCompare(b.tab) || b.lines - a.lines)

if (flag("--json")) {
  console.log(
    JSON.stringify(
      {
        since: since ? new Date(since).toISOString() : null,
        lines: lines.size,
        runs: runs.length,
        rules: ruleRows,
        tabs: Object.fromEntries(tabVerdicts),
        misses: misses.map(({ line, carried }) => ({ id: line.id, tab: line.tab, rule: line.rule, line: line.line, digestLines: carried.size, reports: carried.run.reports })),
        forwardsIgnored: ignored.map(({ line, carried }) => ({ id: line.id, tab: line.tab, rule: line.rule, line: line.line, digestLines: carried.size })),
        severityDiffers: differs.map(({ line, carried, chose }) => ({ id: line.id, tab: line.tab, rule: line.rule, line: line.line, ruleSeverity: line.ruleSeverity, specialistSeverity: chose, digestLines: carried.size, reports: carried.run.reports })),
        unmatchedShapes: topShapes,
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

const when = (ts: number) => new Date(ts).toISOString().slice(5, 16).replace("T", " ")
const tag = (c: Carried) => (c.size > 1 ? ` ~ digest of ${c.size} lines` : "")

console.log(`relay shadow log ${relayShadowPath()}${since ? ` since ${new Date(since).toISOString()}` : ""}`)
console.log(`${lines.size} lines, ${runs.length} specialist runs. "~" = the run carried several lines, so what it reported cannot be pinned on one of them.`)
if (lines.size === 0) process.exit(0)

console.log("\nper tab and rule  (verdict, lines; of those with a known run: how many the specialist reported, by its top severity; ~n = n of them from multi-line digests)")
let tab = ""
for (const s of ruleRows) {
  if (s.tab !== tab) {
    tab = s.tab
    const tv = tabVerdicts.get(tab) ?? {}
    console.log(`\n${tab}: ${Object.values(tv).reduce((a, b) => a + b, 0)} lines  forward ${tv.forward ?? 0}  drop ${tv.drop ?? 0}  llm ${tv.llm ?? 0}`)
  }
  const sev = Object.entries(s.bySeverity)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ")
  const specialist = s.seen ? `reported ${s.reported}/${s.seen}${sev ? ` (${sev})` : ""}${s.approx ? ` ~${s.approx}` : ""}` : "no specialist run recorded"
  console.log(`  ${s.rule.padEnd(18)} ${s.verdict.padEnd(7)} ${String(s.lines).padStart(5)}  ${s.applied ? `applied ${s.applied}` : specialist}`)
}

// one entry per run: a digest with several dropped lines is one miss, not several
const missRuns = new Map<ShadowRun, { lines: ShadowLine[]; carried: Carried }>()
for (const m of misses) {
  const entry = missRuns.get(m.carried.run) ?? { lines: [], carried: m.carried }
  entry.lines.push(m.line)
  missRuns.set(m.carried.run, entry)
}
console.log(`\nMISSES: drops where the specialist reported warn/attention (${misses.length} lines in ${missRuns.size} runs)`)
for (const { lines: dropped, carried } of missRuns.values()) {
  console.log(`  ${when(dropped[0].ts)} ${dropped[0].tab}${tag(carried)}`)
  for (const line of dropped) console.log(`    dropped (${line.rule}): ${clip(flat(line.line), 200)}`)
  for (const r of carried.run.reports) console.log(`    reported (${r.severity}): ${clip(r.summary, 160)}`)
}

console.log(`\nFORWARDS the specialist did not report (${ignored.length})`)
for (const { line, carried } of ignored) console.log(`  ${when(line.ts)} ${line.tab}/${line.rule}${tag(carried)}: ${clip(flat(line.line), 160)}`)

console.log(`\nFORWARDS where the specialist chose another severity (${differs.length})`)
for (const { line, carried, chose } of differs) {
  console.log(`  ${when(line.ts)} ${line.tab}/${line.rule}${tag(carried)}: rule ${line.ruleSeverity}, specialist ${chose}: ${clip(flat(line.line), 130)}`)
}

console.log(`\nMOST COMMON ${flag("--all-llm") ? "llm" : "unmatched"} SHAPES (${shapes.size} distinct; top ${topShapes.length})`)
for (const s of topShapes) {
  const said = s.seen ? `reported ${s.reported}/${s.seen}${s.approx ? ` ~${s.approx}` : ""}` : "no run recorded"
  console.log(`  ${String(s.count).padStart(4)}x ${s.tab}${flag("--all-llm") ? `/${s.rule}` : ""}  ${said}  ${s.shape}`)
}
