import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

/**
 * Pure decision logic for opencode-letmework. No OpenCode imports, no side
 * effects beyond the injectable filesystem predicate, so it stays testable with
 * `node --test`.
 */

export type Config = {
  /** Seconds to wait before auto-approving, so a present user can intervene. */
  waitseconds: number
  /** Appended to the current folder's name to build the sibling work folder. */
  suffix: string
  /** Folders (and everything below them) that never need a prompt. */
  extraFolders: string[]
  /** Folders that may not be touched directly, but whose subfolders may. */
  createAndUse: string[]
  /** Permission actions eligible for auto-approval. */
  actions: string[]
  /** How an auto-approval is recorded: `always` saves it, `once` does not. */
  decision: Decision
  /** Whether to show the one-time onboarding notice in the session. */
  notice: NoticeMode
}

export type Decision = "always" | "once"

/** `once` shows the onboarding notice a single time, `always` every session. */
export type NoticeMode = "once" | "always" | "off"

export const DEFAULT_ACTIONS = ["read", "edit", "write", "external_directory"]

export const DEFAULT_CONFIG: Config = {
  waitseconds: 5,
  suffix: "-wt",
  extraFolders: [],
  createAndUse: [],
  actions: [...DEFAULT_ACTIONS],
  decision: "always",
  notice: "once",
}

export type PermissionRequest = {
  action: string
  resources: readonly string[]
}

export type Verdict = {
  allow: boolean
  reason: string
}

/* ------------------------------------------------------------------ yaml --- */

type YamlValue = string | string[]

/** Strip a trailing `# comment` that is outside quotes. */
function stripComment(line: string): string {
  let quote: string | undefined
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!
    if (quote) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "#" && (index === 0 || /\s/.test(line[index - 1]!))) return line.slice(0, index)
  }
  return line
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]!
    const last = trimmed.at(-1)!
    if ((first === '"' || first === "'") && first === last) return trimmed.slice(1, -1)
  }
  return trimmed
}

function inlineList(value: string): string[] | undefined {
  if (!value.startsWith("[") || !value.endsWith("]")) return undefined
  const inner = value.slice(1, -1).trim()
  if (!inner) return []
  return inner.split(",").map((item) => unquote(item))
}

/**
 * Minimal YAML subset: `key: scalar`, `key:` followed by `- item` lines, and
 * `key: [a, b]`. Enough for a flat config, and deliberately dependency-free so
 * the plugin loads without a local `node_modules`.
 */
export function parseYaml(text: string): Record<string, YamlValue> {
  const out: Record<string, YamlValue> = {}
  let current: string | undefined

  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw)
    const trimmed = line.trim()
    if (!trimmed) continue

    if (trimmed === "-" || trimmed.startsWith("- ")) {
      if (!current) continue
      const item = unquote(trimmed.slice(1))
      const previous = out[current]
      if (Array.isArray(previous)) previous.push(item)
      else out[current] = [item]
      continue
    }

    const match = /^([\w.-]+)\s*:\s*(.*)$/.exec(trimmed)
    if (!match) continue
    const key = match[1]!
    const rest = match[2]!.trim()
    current = key

    if (!rest) {
      out[key] = []
      continue
    }
    const list = inlineList(rest)
    out[key] = list ?? unquote(rest)
  }

  return out
}

function strings(value: YamlValue | undefined): string[] {
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter((item) => item.length > 0)
  if (typeof value === "string" && value.trim()) return [value.trim()]
  return []
}

export function parseConfig(text: string): Config {
  const raw = parseYaml(text)

  const waitValue = raw["waitseconds"]
  const waitText = (Array.isArray(waitValue) ? (waitValue[0] ?? "") : (waitValue ?? "")).trim()
  const wait = waitText === "" ? Number.NaN : Number(waitText)
  const waitseconds = Number.isFinite(wait) && wait >= 0 ? Math.min(wait, 600) : DEFAULT_CONFIG.waitseconds

  const suffixValue = raw["suffix"]
  const rawSuffix = (Array.isArray(suffixValue) ? (suffixValue[0] ?? "") : (suffixValue ?? "")).trim()
  const suffix = rawSuffix === "" ? DEFAULT_CONFIG.suffix : rawSuffix

  const actions = strings(raw["actions"]).map((action) => action.toLowerCase())

  const decisionValue = raw["decision"]
  const rawDecision = (Array.isArray(decisionValue) ? (decisionValue[0] ?? "") : (decisionValue ?? "")).trim().toLowerCase()
  const decision: Decision = rawDecision === "once" ? "once" : "always"

  const noticeValue = raw["notice"]
  const rawNotice = (Array.isArray(noticeValue) ? (noticeValue[0] ?? "") : (noticeValue ?? "")).trim().toLowerCase()
  const notice: NoticeMode = rawNotice === "off" || rawNotice === "never" ? "off" : rawNotice === "always" ? "always" : "once"

  return {
    waitseconds,
    suffix,
    extraFolders: strings(raw["extra-folders"]),
    createAndUse: strings(raw["create-and-use"]),
    actions: actions.length > 0 ? actions : [...DEFAULT_ACTIONS],
    decision,
    notice,
  }
}

/* ------------------------------------------------------------------ paths --- */

const WINDOWS = process.platform === "win32"
const GLOB_CHAR = /[*?[{]/

export function normalizePath(input: string): string {
  let path = resolve(input).replaceAll("\\", "/").replace(/\/+$/, "")
  if (/^[a-z]:$/i.test(path)) path = `${path}/`
  if (!path) path = "/"
  return WINDOWS ? path.toLowerCase() : path
}

export function isInside(child: string, parent: string, includeSelf: boolean): boolean {
  const target = normalizePath(child)
  const root = normalizePath(parent)
  if (target === root) return includeSelf
  if (root.endsWith("/")) return target.startsWith(root)
  return target.startsWith(`${root}/`)
}

/**
 * Path part of a resource before the first glob character. Rules in OpenCode are
 * glob patterns, so containment is judged on that literal prefix; a wildcard can
 * still only expand below an allowed folder.
 */
export function staticPrefix(resource: string): string {
  const match = GLOB_CHAR.exec(resource)
  return match ? resource.slice(0, match.index) : resource
}

function escapes(resource: string): boolean {
  return /(^|[\\/])\.\.([\\/]|$)/.test(resource)
}

/**
 * Real path of a target that may not exist yet: the deepest ancestor that does
 * exist is resolved (so a symlink or junction on the way is followed) and the
 * remaining segments are appended unchanged. They cannot be links, since they
 * are not there.
 */
export function realPath(input: string): string {
  const target = resolve(input)
  const tail: string[] = []
  let current = target
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return target
      tail.push(basename(current))
      current = parent
    }
  }
}

/* ---------------------------------------------------------------- checks --- */

export type Root = {
  path: string
  includeSelf: boolean
  label: string
}

/**
 * Folders whose contents may be touched: the project itself, its sibling work
 * folder, then the configured extras. Anchored to the project (git) root when
 * one is known, so a session that already lives inside the work folder still
 * sees the whole project instead of an imaginary work folder of its own.
 */
export function allowedRoots(cwd: string, config: Config, root?: string): Root[] {
  const anchor = resolve(root ?? cwd)
  const roots: Root[] = [{ path: anchor, includeSelf: true, label: `project folder ${anchor}` }]

  if (config.suffix.length > 0) {
    const sibling = join(dirname(anchor), `${basename(anchor)}${config.suffix}`)
    roots.push({ path: sibling, includeSelf: true, label: `work folder ${sibling}` })
  }

  for (const folder of config.extraFolders) {
    roots.push({ path: resolve(anchor, folder), includeSelf: true, label: `extra folder ${folder}` })
  }

  // Direct access to the configured folder itself stays denied; the agent may
  // create subfolders inside it and work there.
  for (const folder of config.createAndUse) {
    roots.push({ path: resolve(anchor, folder), includeSelf: false, label: `create-and-use folder ${folder}` })
  }

  return roots
}

/** Filesystem reads the repository walk needs; injectable so tests stay pure. */
export type RepoProbe = {
  exists: (path: string) => boolean
  read: (path: string) => string
}

const REAL_PROBE: RepoProbe = {
  exists: (path) => existsSync(path),
  read: (path) => readFileSync(path, "utf8"),
}

/** Nearest ancestor (or `cwd` itself) that holds a `.git` file or folder. */
export function gitEntry(cwd: string, probe: RepoProbe = REAL_PROBE): string | undefined {
  let directory = resolve(cwd)
  for (;;) {
    const candidate = join(directory, ".git")
    if (probe.exists(candidate)) return candidate
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

const GITDIR_POINTER = /^gitdir:\s*(.+)$/i

/**
 * Root of the project a session folder belongs to. A plain repository is the
 * folder holding `.git`. A linked worktree (`.git` is a file pointing at
 * `<repo>/.git/worktrees/<name>`) reports the main repository instead, so a
 * session started inside one of its worktrees still recognises the project.
 */
export function projectRoot(cwd: string, probe: RepoProbe = REAL_PROBE): string | undefined {
  const entry = gitEntry(cwd, probe)
  if (!entry) return undefined
  const checkout = dirname(entry)

  let text: string
  try {
    text = probe.read(entry)
  } catch {
    return checkout // a `.git` folder, so this checkout is the project
  }

  const match = GITDIR_POINTER.exec(text.trim())
  if (!match) return checkout

  // Walk out of `<repo>/.git/worktrees/<name>` to the repository it belongs to.
  let admin = resolve(checkout, match[1]!.trim())
  for (;;) {
    if (basename(admin).toLowerCase() === ".git") return dirname(admin)
    const parent = dirname(admin)
    if (parent === admin) return checkout
    admin = parent
  }
}

export function isGitRepository(cwd: string, probe: RepoProbe = REAL_PROBE): boolean {
  return projectRoot(cwd, probe) !== undefined
}

/**
 * All checks must pass: the session folder is a git repository, the action is
 * eligible, and every resource lives inside an allowed folder.
 */
export function evaluate(input: {
  cwd: string
  isGitRepo: boolean
  /** Project root, when known; allowed folders are anchored to it. */
  projectRoot?: string
  config: Config
  request: PermissionRequest
}): Verdict {
  const { cwd, isGitRepo, config, request } = input
  const action = request.action.toLowerCase()

  if (!config.actions.includes(action)) {
    return { allow: false, reason: `action "${request.action}" is not in actions` }
  }
  if (request.resources.length === 0) {
    return { allow: false, reason: "no resources" }
  }
  if (!isGitRepo) {
    return { allow: false, reason: `${cwd} is not a git repository` }
  }

  const roots = allowedRoots(cwd, config, input.projectRoot)
  if (roots.length === 0) {
    return { allow: false, reason: "no folders are allowlisted" }
  }

  const outside: string[] = []
  for (const resource of request.resources) {
    if (escapes(resource)) {
      outside.push(resource)
      continue
    }
    // A resource with no literal prefix (`*`, `**`, `{a,b}`) carries no path of
    // its own, so it is judged against the session folder. Inside the project
    // that is covered by the project root; outside it stays with the user.
    const prefix = staticPrefix(resource)
    const target = isAbsolute(prefix) ? prefix : join(cwd, prefix)
    const root = roots.find((candidate) => isInside(target, candidate.path, candidate.includeSelf))
    if (!root) {
      outside.push(resource)
      continue
    }
    // A link inside an allowed folder can still point out of it, so the
    // lexical match above is only a fast pre-filter.
    if (!isInside(realPath(target), realPath(root.path), root.includeSelf)) outside.push(resource)
  }

  if (outside.length > 0) {
    return { allow: false, reason: `outside the allowed folders: ${outside.join(", ")}` }
  }

  return { allow: true, reason: "all targets are inside the allowed folders" }
}

/* --------------------------------------------------------------- notices --- */

const INDENT = "  "
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
/** Longest slice of untrusted text shown for one target. */
const TARGET_LIMIT = 200

/**
 * Untrusted request text flattened to a single bounded line: control characters
 * become spaces, runs of whitespace collapse, and long values are truncated, so
 * a resource name cannot forge a line of its own in the notice.
 */
export function oneLine(value: string, limit = TARGET_LIMIT): string {
  const flat = value.replace(CONTROL, " ").replace(/\s+/g, " ").trim()
  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat
}

/**
 * Shown once inside the session the first time the plugin answers a prompt, so
 * an unaware user learns why a prompt vanished and where the rules live.
 */
export function activeNotice(input: {
  action: string
  resources: readonly string[]
  reason: string
  config: Config
  configPath: string
}): string {
  const { action, resources, reason, config, configPath } = input
  const targets = resources.map((resource) => `\`${oneLine(resource)}\``).join(", ")
  const label = targets ? `${oneLine(action, 40)} ${targets}` : oneLine(action, 40)
  const lines = [
    `letmework answered a permission prompt for you: ${label}`,
    `${INDENT}rule:   ${oneLine(reason)}`,
    `${INDENT}grace:  ${config.waitseconds}s - the prompt is left up that long first`,
    `${INDENT}record: ${config.decision === "always" ? "saved, so this target stops prompting" : "this one request only"}`,
    "",
    "This is a limited YOLO mode. It only answers prompts whose every target is",
    "inside an allowed folder and whose action is listed below; everything else",
    `still waits for you. Actions: ${config.actions.join(", ")}.`,
    "",
    `Config: ${oneLine(configPath)}`,
    `${INDENT}extra-folders:   folders (and everything below) that may be touched`,
    `${INDENT}create-and-use:  folders whose subfolders may be created and used`,
    `${INDENT}actions:         narrow it (e.g. only "read") to be asked more often`,
    `${INDENT}decision: once   answer each request without saving it`,
    `${INDENT}notice: off      stop showing this notice`,
  ]
  return lines.join("\n")
}

/** Shown when the plugin is installed but has no config, so it stays inert. */
export function inactiveNotice(input: {
  configPath: string
  examplePath: string
  platform: NodeJS.Platform
  reason: string
}): string {
  const { configPath, examplePath, platform, reason } = input
  const copy =
    platform === "win32"
      ? `Copy-Item "${examplePath}" "${configPath}"`
      : `cp "${examplePath}" "${configPath}"`

  return [
    "letmework is installed but idle - nothing is being auto-approved.",
    `${INDENT}reason: ${reason}`,
    `${INDENT}config: ${configPath} (not found)`,
    "",
    "To turn it on, copy the example config and edit it:",
    `${INDENT}${copy}`,
    "",
    "The stock config only allows the project and its sibling work folder",
    "(`<project>` and `../<project>-wt`) in git repositories, and leaves every",
    "other prompt alone. Read the comments in the file before adding folders.",
  ].join("\n")
}
