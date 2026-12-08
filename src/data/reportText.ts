/**
 * Report text: how long a stored report may be, and how to shorten one for a
 * fixed-width display. Pure, so the hub, the router and the CLIs share it.
 *
 * Lengths count characters (code points), like the jq cut in skills/cc-report,
 * and a cut never splits an emoji or other multi-unit character.
 */

/**
 * Longest report kept in a stored record: the project inbox, the agent feed
 * (cc-report) and the central inbox. A report is still meant to be one line;
 * this is only the bound. skills/cc-report/cc-report has the same number.
 */
export const REPORT_STORE_MAX = 1000

/** The first `max` characters of `text`, never splitting a surrogate pair. */
export function cutChars(text: string, max: number): string {
  if (text.length <= max) return text // code units ≥ code points, so it fits
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, Math.max(0, max)).join("")
}

/** Whitespace collapsed to single spaces, then cut to `max` characters with the last one an ellipsis. For drawing, not storing. */
export function ellipsize(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  const chars = Array.from(flat)
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join("")}…` : flat
}
