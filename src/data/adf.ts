/**
 * Atlassian Document Format → readable markdown, and the description split into
 * its `##` sections. Lists keep their nesting, task items their checkboxes;
 * links, code, tables and panels survive as markdown. Read-only: nothing here
 * produces ADF.
 */

export interface AdfNode {
  type?: string
  text?: string
  content?: AdfNode[]
  marks?: { type: string; attrs?: Record<string, unknown> }[]
  attrs?: Record<string, unknown>
}

const asNode = (n: unknown): AdfNode => (n && typeof n === "object" ? (n as AdfNode) : {})

/** Plain text of the inline content of a node, no markup (used for headings and section titles). */
export function plainText(node: AdfNode): string {
  if (node.type === "text") return node.text ?? ""
  if (node.type === "hardBreak") return " "
  if (node.type === "mention") return String(node.attrs?.text ?? "")
  if (node.type === "emoji") return String(node.attrs?.text ?? node.attrs?.shortName ?? "")
  if (node.type === "inlineCard") return String(node.attrs?.url ?? "")
  return (node.content ?? []).map(plainText).join("")
}

function inline(node: AdfNode): string {
  switch (node.type) {
    case "text": {
      let out = node.text ?? ""
      const marks = (node.marks ?? []).map((m) => m.type)
      if (marks.includes("code")) out = `\`${out}\``
      else if (out.trim()) {
        // markdown emphasis must hug the text: leading and trailing spaces stay outside it
        const [, lead, body, trail] = out.match(/^(\s*)([\s\S]*?)(\s*)$/) as RegExpMatchArray
        let marked = body
        if (marks.includes("strong")) marked = `**${marked}**`
        if (marks.includes("em")) marked = `_${marked}_`
        if (marks.includes("strike")) marked = `~~${marked}~~`
        out = `${lead}${marked}${trail}`
      }
      const link = (node.marks ?? []).find((m) => m.type === "link")
      const href = link ? String(link.attrs?.href ?? "") : ""
      if (href) out = node.text === href ? href : `[${out}](${href})`
      return out
    }
    case "hardBreak":
      return "\n"
    case "mention":
      return String(node.attrs?.text ?? "@someone")
    case "emoji":
      return String(node.attrs?.text ?? node.attrs?.shortName ?? "")
    case "inlineCard":
      return String(node.attrs?.url ?? "")
    case "status":
      return `[${String(node.attrs?.text ?? "")}]`
    case "date": {
      const ts = Number(node.attrs?.timestamp)
      return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : ""
    }
    case "mediaInline":
    case "media":
      return `[attachment: ${String(node.attrs?.alt ?? node.attrs?.id ?? "file")}]`
    default:
      return (node.content ?? []).map(inline).join("")
  }
}

const indentLines = (text: string, first: string, rest: string): string =>
  text
    .split("\n")
    .map((l, i) => (i === 0 ? first : l ? rest : "") + l)
    .join("\n")

function listItem(node: AdfNode, marker: string): string {
  const parts = (node.content ?? []).map(block).filter((p) => p !== "")
  return indentLines(parts.join("\n"), marker, " ".repeat(marker.length))
}

function block(node: AdfNode): string {
  const kids = node.content ?? []
  switch (node.type) {
    case "paragraph":
      return kids.map(inline).join("")
    case "heading":
      return `${"#".repeat(Math.min(6, Math.max(1, Number(node.attrs?.level) || 2)))} ${kids.map(inline).join("").trim()}`
    case "bulletList":
      return kids.map((k) => listItem(k, "- ")).join("\n")
    case "orderedList": {
      const start = Number(node.attrs?.order) || 1
      return kids.map((k, i) => listItem(k, `${start + i}. `)).join("\n")
    }
    case "taskList":
    case "decisionList":
      return kids.map((k) => (k.type === "taskItem" || k.type === "decisionItem" ? taskItem(k) : block(k))).join("\n")
    case "codeBlock": {
      const lang = String(node.attrs?.language ?? "")
      return `\`\`\`${lang}\n${kids.map((k) => k.text ?? "").join("")}\n\`\`\``
    }
    case "blockquote":
      return indentLines(kids.map(block).join("\n"), "> ", "> ")
    case "panel":
      return indentLines(kids.map(block).join("\n"), `> [${String(node.attrs?.panelType ?? "note")}] `, "> ")
    case "rule":
      return "---"
    case "table":
      return kids
        .flatMap((row, i) => {
          const line = tableRow(row)
          const header = i === 0 && (row.content ?? []).every((c) => c.type === "tableHeader")
          return header ? [line, `|${(row.content ?? []).map(() => " --- |").join("")}`] : [line]
        })
        .join("\n")
    case "expand":
    case "nestedExpand":
      return [`▸ ${String(node.attrs?.title ?? "")}`.trimEnd(), ...kids.map(block)].filter((p) => p !== "").join("\n")
    case "mediaSingle":
    case "mediaGroup":
      return kids.map(inline).join(" ")
    case "listItem":
      return listItem(node, "- ")
    default:
      // an unknown block: its children, or its inline text
      return kids.some((k) => k.content || k.type === "paragraph") ? kids.map(block).join("\n") : kids.map(inline).join("")
  }
}

function taskItem(node: AdfNode): string {
  const done = node.attrs?.state === "DONE"
  const kids = node.content ?? []
  const nested = kids.filter((k) => k.type === "taskList")
  const text = kids.filter((k) => k.type !== "taskList").map(inline).join("")
  const own = indentLines(text, `- [${done ? "x" : " "}] `, "      ")
  return nested.length ? `${own}\n${indentLines(nested.map(block).join("\n"), "  ", "  ")}` : own
}

function tableRow(row: AdfNode): string {
  const cells = (row.content ?? []).map((cell) =>
    (cell.content ?? [])
      .map(block)
      .join(" ")
      .replace(/\s*\n\s*/g, " ")
      .replace(/\|/g, "\\|")
      .trim(),
  )
  return `| ${cells.join(" | ")} |`
}

/** Markdown of an ADF document or node (empty string for null). */
export function adfMarkdown(doc: unknown): string {
  const node = asNode(doc)
  if (node.type === "doc") return blocksToText(node.content ?? [])
  return block(node)
}

function blocksToText(nodes: AdfNode[]): string {
  let out = ""
  let prev: AdfNode | null = null
  for (const n of nodes) {
    const text = block(n)
    if (text === "") continue
    // a heading, a code block or a table is set off by a blank line from what precedes it
    const apart = prev && (n.type === "heading" || n.type === "codeBlock" || (n.type === "table" && prev.type !== "table"))
    out += out ? (apart ? "\n\n" : "\n") + text : text
    prev = n
  }
  return out.replace(/[ \t]+$/gm, "")
}

// ---------------------------------------------------------------------------
// sections

export interface Section {
  /** the heading text as written, `:` and spaces trimmed */
  title: string
  level: number
  /** the section's body as markdown, without the heading line */
  body: string
}

/** Titles written as a bold line or `Title:` paragraph instead of a heading, for the sections the CLIs look for. */
const PSEUDO_HEADING = /^(acceptance criteria|acceptance criterion|ac|qa steps|qa testing steps|qa test steps|test cases|testing steps|test plan)$/i

function headingOf(node: AdfNode): { title: string; level: number } | null {
  if (node.type === "heading") return { title: plainText(node).replace(/:\s*$/, "").trim(), level: Number(node.attrs?.level) || 2 }
  if (node.type === "expand") return { title: String(node.attrs?.title ?? "").replace(/:\s*$/, "").trim(), level: 2 }
  if (node.type === "paragraph") {
    const t = plainText(node).trim().replace(/:\s*$/, "").trim()
    if (t.length > 0 && t.length < 40 && PSEUDO_HEADING.test(t)) return { title: t, level: 2 }
  }
  return null
}

/**
 * Every heading of the description with the text under it. A section runs to
 * the next heading of the same or a higher level, so `###` sub-headings stay
 * inside it, and a ticket whose title is an `#` heading with `##` sections
 * under it still yields each `##` section on its own (the `#` section then
 * holds them all). Text before the first heading comes back as a section with
 * an empty title. A top-level `expand` (how the Implementation Details block is
 * written through ACLI) counts as a section; its children are the body.
 */
export function adfSections(doc: unknown): Section[] {
  const nodes = asNode(doc).content ?? []
  const heads = nodes.map(headingOf)
  const out: Section[] = []
  const first = heads.findIndex((h) => h !== null)
  const lead = nodes.slice(0, first < 0 ? nodes.length : first)
  if (lead.length) out.push({ title: "", level: 0, body: blocksToText(lead) })
  heads.forEach((h, i) => {
    if (!h) return
    let end = nodes.length
    for (let j = i + 1; j < nodes.length; j++) {
      const next = heads[j]
      if (next && next.level <= h.level) {
        end = j
        break
      }
    }
    const body = nodes[i].type === "expand" ? (nodes[i].content ?? []) : nodes.slice(i + 1, end)
    out.push({ title: h.title, level: h.level, body: blocksToText(body) })
  })
  return out.filter((s) => s.title !== "" || s.body !== "")
}
