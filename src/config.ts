import { existsSync, readFileSync } from "node:fs"
import { DEFAULT_EMAIL_FILTERS, mergeEmailFilters, type EmailFilter } from "./data/emailFilters.ts"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

/**
 * Machine/user-specific settings. Everything that used to be implicit (home
 * paths, which agent CLI to type into tmux panes, who the user is, which Jira
 * site) lives in one non-versioned JSON file, with sane defaults so a fresh
 * checkout still starts.
 *
 * Resolution order (first wins):
 *   1. environment variables (CC_CONFIG_DIR, CC_PROJECTS_DIR, CC_AGENT_CMD, CC_MODEL, …)
 *   2. $CC_CONFIG_DIR/config.json  (default ~/.config/command-center/config.json)
 *   3. defaults below
 *
 * `config.example.json` at the repo root documents every key. Secrets
 * (CURSOR_API_KEY, JIRA_EMAIL, JIRA_API_TOKEN) stay in the environment —
 * Bun loads a `.env` in the repo root automatically; see `.env.example`.
 */

export interface Config {
  user: {
    /** first name the agents address; used in prompts ("report to Daniel") */
    name: string
    /** work email (Jira account, git author); optional */
    email: string
    /** Atlassian account id; optional, used by skills that assign tickets */
    jiraAccountId: string
  }
  dirs: {
    /** state dir: agents.jsonl, inbox.jsonl, todos.json, tui.log, config.json */
    config: string
    /** where ~/projects-style project directories live */
    projects: string
    /** roots whose immediate children are skill folders (for /skill in chats) */
    skills: string[]
  }
  commands: {
    /** typed into tmux panes to start an agent; a shell alias is fine */
    agent: string
    /** Cursor CLI model slug for a project's central agent (start-project --model); "" = CLI default */
    projectModel: string
    /** path to the mkpanes script (worktree launcher, repo alias registry) */
    mkpanes: string
    /** editor started in the left pane of project/task windows; "" or "none" = leave it a shell */
    editor: string
    /** how start-project shows a project: switch = one terminal window, switch the tmux client to the project's session (two-row status line); alacritty | terminal = a new OS window per project; none = leave it detached */
    terminal: "switch" | "alacritty" | "terminal" | "none"
    /** tmux session that gets new ticket windows; null = the session we run in / first */
    tmuxSession: string | null
  }
  jira: {
    baseUrl: string
    /** Atlassian cloud id (MCP tools need it); optional */
    cloudId: string
    /** custom field id holding the sprint */
    sprintField: string
    /** custom field id of the Test Lead user picker (cc-jira qa-start) */
    testLeadField: string
    /** Jira project whose active sprint is the active sprint of the board below (cc-jira); other projects use their own open sprint */
    sprintBoardProject: string
    /** board id whose active sprint tickets of sprintBoardProject join (595 = the LW board) */
    sprintBoardId: number
  }
  /** Cursor SDK model for the hub specialists and cloud agents */
  model: string
  central: {
    /**
     * tmux = the central manager is `commands.agent` (cursor-cli) running in a pane of the
     * Command Center tmux window, started by cc-central; specialists reach it through cc-mail
     * and tab 1 is a read-only view of its conversation. embedded = a Cursor SDK agent inside
     * the TUI with a chat on tab 1 (the original design).
     */
    mode: "tmux" | "embedded"
    /** cwd + mailbox of the tmux central agent; its prompt and LOG.md live here. Nothing else should. */
    dir: string
    /** Cursor CLI model slug for the tmux central agent; "" = commands.projectModel */
    model: string
  }
  projects: {
    /** directory names under dirs.projects that are not projects */
    exclude: string[]
    /** task tabs a project's central agent keeps running at once under an approved plan */
    maxParallelTasks: number
    /** minutes an active project with an approved plan and open steps may sit with no task tabs and an idle central agent before the projects specialist nudges it (0 = off) */
    idleMinutes: number
  }
  mrs: {
    /** cc-mrs / list_my_mrs hide the user's open MRs with no GitLab activity for this many days (0 = show all) */
    sinceDays: number
  }
  review: {
    /** gitignore-style patterns cc-review seeds into a repo's .tuicrignore: files the user never wants in a review diff */
    hideFiles: string[]
  }
  /**
   * Standing hub projects: directories under dirs.projects whose tmux session holds every
   * code-review (hubs.review) or QA (hubs.qa) window, run by their own central agent that
   * reports to the matching Command Center specialist. cc-hub ensure creates them; their
   * tabs sit right after COMMAND CENTER. "" disables a hub (windows open in the work session).
   */
  hubs: {
    review: string
    qa: string
  }
  mail: {
    /** seconds the recipient's tmux *window* must have been quiet before cc-mail types into an on-screen idle agent's pane */
    quietSeconds: number
    /** how often cc-mail's detached retrier re-attempts idle delivery of queued mail */
    retrySeconds: number
    /** how long the retrier keeps trying before giving up (hooks still deliver after that) */
    retryMinutes: number
    /** pending mail older than this is "stuck": header badge, red ✉ on projects, one warn event to the owning tab */
    staleMinutes: number
  }
  email: {
    /** how many days back the inbox tab reads */
    days: number
    /** noise filters; see src/data/emailFilters.ts for the shipped defaults and suggestions */
    filters: EmailFilter[]
  }
  todos: {
    /** minutes a focus todo may go without a progress note before the todos specialist pings central */
    focusCadenceMinutes: number
    /** soft cap on simultaneous focus todos (the TUI warns past it) */
    focusMax: number
    /** local time window "HH:MM-HH:MM" in which focus checks run (weekdays only) */
    focusHours: string
  }
  relay: {
    /** off = every event line goes to its specialist, nothing is classified or logged; shadow = classify and log each line (relay-shadow.jsonl) but still deliver everything to the specialist; on = for the tabs listed below, forward/drop verdicts are acted on */
    mode: "off" | "shadow" | "on"
    /** tab ids whose forward/drop verdicts are applied when mode is "on" (others behave as in shadow) */
    tabs: string[]
  }
  /**
   * Repo alias → path. When empty, the alias list is parsed from the mkpanes
   * script's `case` block (the original source of truth).
   */
  repos: Record<string, string>
}

const HOME = homedir()
const DEFAULT_CONFIG_DIR = join(HOME, ".config", "command-center")

export const DEFAULTS: Config = {
  user: { name: "the user", email: "", jiraAccountId: "" },
  dirs: {
    config: DEFAULT_CONFIG_DIR,
    projects: join(HOME, "projects"),
    skills: [
      join(HOME, ".cursor", "skills"),
      join(HOME, ".cursor", "skills-cursor"),
      join(HOME, ".claude", "skills"),
      join(HOME, ".agents", "skills"),
    ],
  },
  commands: {
    agent: "cursor-cli",
    projectModel: "claude-opus-5-5-high",
    mkpanes: join(HOME, ".local", "bin", "mkpanes"),
    editor: "",
    terminal: "switch",
    tmuxSession: null,
  },
  // No Jira site by default: browse links and REST transitions are disabled until set.
  jira: { baseUrl: "", cloudId: "", sprintField: "customfield_10007", testLeadField: "customfield_11800", sprintBoardProject: "LW", sprintBoardId: 595 },
  model: "composer-2.5",
  central: { mode: "tmux", dir: join(DEFAULT_CONFIG_DIR, "central"), model: "" },
  projects: { exclude: ["command-center", "node_modules"], maxParallelTasks: 2, idleMinutes: 20 },
  mrs: { sinceDays: 60 },
  hubs: { review: "reviews", qa: "qa" },
  review: { hideFiles: ["*.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "**/__snapshots__/", "*.snap", "*.generated.*", "dist/", "coverage/"] },
  mail: { quietSeconds: 30, retrySeconds: 20, retryMinutes: 180, staleMinutes: 10 },
  email: { days: 7, filters: DEFAULT_EMAIL_FILTERS },
  todos: { focusCadenceMinutes: 30, focusMax: 3, focusHours: "09:00-17:30" },
  relay: { mode: "shadow", tabs: [] },
  repos: {},
}

/** `~/x` and `$HOME/x` → absolute. */
export function expandHome(p: string): string {
  if (!p) return p
  if (p === "~") return HOME
  if (p.startsWith("~/")) return join(HOME, p.slice(2))
  if (p.startsWith("$HOME/")) return join(HOME, p.slice(6))
  return isAbsolute(p) ? p : resolve(p)
}

export function configDir(): string {
  return expandHome(process.env.CC_CONFIG_DIR || DEFAULT_CONFIG_DIR)
}

export function configPath(): string {
  return join(configDir(), "config.json")
}

type Partialish = { [K in keyof Config]?: Partial<Config[K]> } & { model?: string }

function readFile(): Partialish {
  const path = configPath()
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Partialish
  } catch (err) {
    console.warn(`command-center: could not parse ${path}: ${(err as Error).message}`)
    return {}
  }
}

function relayMode(v: unknown): Config["relay"]["mode"] {
  return v === "off" || v === "on" || v === "shadow" ? v : DEFAULTS.relay.mode
}

/** Tab ids from a JSON array or a comma-separated env value. */
function relayTabs(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []
  return list.map((t) => String(t).trim()).filter(Boolean)
}

let cached: Config | null = null

/** Merged config (defaults ← config.json ← env). Cached for the process. */
export function config(): Config {
  if (cached) return cached
  const file = readFile()
  const env = process.env
  const merged: Config = {
    user: { ...DEFAULTS.user, ...file.user },
    dirs: {
      config: configDir(),
      projects: expandHome(env.CC_PROJECTS_DIR || file.dirs?.projects || DEFAULTS.dirs.projects),
      skills: (file.dirs?.skills ?? DEFAULTS.dirs.skills).map(expandHome),
    },
    commands: {
      ...DEFAULTS.commands,
      ...file.commands,
      agent: env.CC_AGENT_CMD || file.commands?.agent || DEFAULTS.commands.agent,
      projectModel: env.CC_PROJECT_MODEL ?? file.commands?.projectModel ?? DEFAULTS.commands.projectModel,
      mkpanes: expandHome(env.MKPANES_BIN || file.commands?.mkpanes || DEFAULTS.commands.mkpanes),
    },
    jira: {
      ...DEFAULTS.jira,
      ...file.jira,
      baseUrl: (env.JIRA_BASE_URL || file.jira?.baseUrl || DEFAULTS.jira.baseUrl).replace(/\/+$/, ""),
      testLeadField: String(file.jira?.testLeadField || DEFAULTS.jira.testLeadField),
      sprintBoardProject: String(file.jira?.sprintBoardProject || DEFAULTS.jira.sprintBoardProject),
      sprintBoardId: Number(env.JIRA_SPRINT_BOARD_ID || file.jira?.sprintBoardId) || DEFAULTS.jira.sprintBoardId,
    },
    model: env.CC_MODEL || file.model || DEFAULTS.model,
    central: {
      mode: (env.CC_CENTRAL_MODE || file.central?.mode) === "embedded" ? "embedded" : "tmux",
      dir: expandHome(env.CC_CENTRAL_DIR || file.central?.dir || join(configDir(), "central")),
      model: env.CC_CENTRAL_MODEL ?? file.central?.model ?? DEFAULTS.central.model,
    },
    projects: {
      exclude: file.projects?.exclude ?? DEFAULTS.projects.exclude,
      maxParallelTasks: Number(file.projects?.maxParallelTasks) || DEFAULTS.projects.maxParallelTasks,
      idleMinutes: file.projects?.idleMinutes === 0 ? 0 : Number(file.projects?.idleMinutes) || DEFAULTS.projects.idleMinutes,
    },
    mrs: {
      sinceDays: file.mrs?.sinceDays === 0 ? 0 : Number(file.mrs?.sinceDays) || DEFAULTS.mrs.sinceDays,
    },
    review: {
      hideFiles: Array.isArray(file.review?.hideFiles) ? file.review.hideFiles.map(String) : DEFAULTS.review.hideFiles,
    },
    hubs: {
      review: file.hubs?.review === "" ? "" : String(file.hubs?.review ?? DEFAULTS.hubs.review),
      qa: file.hubs?.qa === "" ? "" : String(file.hubs?.qa ?? DEFAULTS.hubs.qa),
    },
    mail: {
      quietSeconds: Number(file.mail?.quietSeconds) || DEFAULTS.mail.quietSeconds,
      retrySeconds: Number(file.mail?.retrySeconds) || DEFAULTS.mail.retrySeconds,
      retryMinutes: Number(file.mail?.retryMinutes) || DEFAULTS.mail.retryMinutes,
      staleMinutes: Number(file.mail?.staleMinutes) || DEFAULTS.mail.staleMinutes,
    },
    email: {
      days: Number(file.email?.days) || DEFAULTS.email.days,
      filters: mergeEmailFilters(file.email?.filters),
    },
    todos: {
      focusCadenceMinutes: Number(file.todos?.focusCadenceMinutes) || DEFAULTS.todos.focusCadenceMinutes,
      focusMax: Number(file.todos?.focusMax) || DEFAULTS.todos.focusMax,
      focusHours: /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(String(file.todos?.focusHours ?? ""))
        ? String(file.todos?.focusHours)
        : DEFAULTS.todos.focusHours,
    },
    relay: {
      mode: relayMode(env.CC_RELAY_MODE || file.relay?.mode),
      tabs: relayTabs(env.CC_RELAY_TABS ?? file.relay?.tabs),
    },
    repos: Object.fromEntries(
      Object.entries(file.repos ?? {})
        .filter(([k, v]) => !k.startsWith("$") && typeof v === "string")
        .map(([k, v]) => [k, expandHome(v as string)]),
    ),
  }
  cached = merged
  return merged
}

/** Path inside the state dir. */
export function statePath(...parts: string[]): string {
  return join(config().dirs.config, ...parts)
}

/** Reset the cache (tests). */
export function resetConfigCache(): void {
  cached = null
}
