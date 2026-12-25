import { execFile } from 'node:child_process'
import { accessSync, closeSync, constants, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import type {
  EnvironmentMetadata,
  HostCatalog,
  HostKind,
  HostMetadata,
  ProfileState,
  ProjectRow,
  ResolvedHost,
  SshTargetRecord,
  WorkspaceContext,
  WorkspaceRow
} from './types.ts'

export const HOST_CATALOG_TTL_MS = 60_000
const CLI_TIMEOUT_MS = 4_000
const CLI_MAX_BUFFER_BYTES = 512 * 1024
const SSH_CONFIG_MAX_BYTES = 256 * 1024
const SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface ParsedHostId {
  kind: HostKind
  hostId: string
  hostSlug: string
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function parseHostId(rawHostId: string | null | undefined): ParsedHostId {
  if (rawHostId === null || rawHostId === undefined) {
    return { kind: 'local', hostId: 'local', hostSlug: 'local' }
  }
  const trimmed = rawHostId.trim()
  if (!trimmed || trimmed === 'local') {
    return { kind: 'local', hostId: 'local', hostSlug: 'local' }
  }
  if (trimmed.startsWith('ssh:')) {
    const encoded = trimmed.slice(4)
    const decoded = safeDecodeURIComponent(encoded).trim()
    return {
      kind: 'ssh',
      hostId: trimmed,
      hostSlug: decoded || trimmed
    }
  }
  if (trimmed.startsWith('runtime:')) {
    const encoded = trimmed.slice(8)
    const decoded = safeDecodeURIComponent(encoded).trim()
    return {
      kind: 'runtime',
      hostId: trimmed,
      hostSlug: decoded || trimmed
    }
  }
  if (trimmed.startsWith('environment:')) {
    const encoded = trimmed.slice('environment:'.length)
    const decoded = safeDecodeURIComponent(encoded).trim()
    return {
      kind: 'runtime',
      hostId: trimmed,
      hostSlug: decoded || trimmed
    }
  }
  if (trimmed.startsWith('env:')) {
    const encoded = trimmed.slice(4)
    const decoded = safeDecodeURIComponent(encoded).trim()
    return {
      kind: 'runtime',
      hostId: trimmed,
      hostSlug: decoded || trimmed
    }
  }
  return {
    kind: 'unknown',
    hostId: trimmed,
    hostSlug: trimmed
  }
}

export function isOpaqueInternalHostId(slug: string): boolean {
  const trimmed = slug.trim()
  if (/^ssh-\d{10,}-[a-z0-9]+$/i.test(trimmed)) {
    return true
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return true
  }
  return false
}

function pushUniqueKey(target: string[], value: string | null | undefined): void {
  if (!value) return
  const trimmed = value.trim()
  if (!trimmed) return
  if (!target.includes(trimmed)) {
    target.push(trimmed)
  }
}

function findHostMeta(
  catalog: HostCatalog | null,
  parsed: ParsedHostId
): HostMetadata | null {
  if (!catalog) return null
  if (parsed.kind === 'local') {
    return catalog.hosts.find((h) => h.kind === 'local' || h.id === 'local') ?? null
  }
  if (parsed.kind === 'ssh') {
    return (
      catalog.hosts.find(
        (h) => h.kind === 'ssh' && (h.id === parsed.hostSlug || h.id === parsed.hostId)
      ) ??
      catalog.hosts.find((h) => h.id === parsed.hostSlug || h.id === parsed.hostId) ??
      null
    )
  }
  if (parsed.kind === 'runtime') {
    return (
      catalog.hosts.find(
        (h) =>
          h.kind === 'environment' &&
          (h.id === parsed.hostSlug || h.id === parsed.hostId || h.name === parsed.hostSlug)
      ) ??
      catalog.hosts.find((h) => h.id === parsed.hostSlug || h.id === parsed.hostId) ??
      null
    )
  }
  return catalog.hosts.find((h) => h.id === parsed.hostId || h.id === parsed.hostSlug) ?? null
}

function findEnvMeta(
  catalog: HostCatalog | null,
  parsed: ParsedHostId
): EnvironmentMetadata | null {
  if (!catalog || parsed.kind !== 'runtime') return null
  return (
    catalog.environments.find(
      (env) =>
        env.id === parsed.hostSlug ||
        (env.runtimeId !== null &&
          env.runtimeId !== undefined &&
          env.runtimeId === parsed.hostSlug)
    ) ??
    catalog.environments.find(
      (env) =>
        typeof env.name === 'string' &&
        env.name.toLowerCase() === parsed.hostSlug.toLowerCase()
    ) ??
    null
  )
}

function findSshTargetRecord(
  profileState: ProfileState | null | undefined,
  targetId: string | null
): SshTargetRecord | null {
  if (!profileState || !targetId) return null
  return profileState.sshTargets.find((t) => t.id === targetId) ?? null
}

export function parseSshConfigAliases(content: string): string[] {
  const aliases: string[] = []
  const seen = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('#')
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim()
    if (!line) continue
    const match = /^Host\s+(.+)$/i.exec(line)
    if (!match) continue
    for (const token of match[1].trim().split(/\s+/)) {
      if (!token || token.includes('*') || token.includes('?') || token.startsWith('!')) {
        continue
      }
      if (!SSH_ALIAS_RE.test(token)) {
        continue
      }
      if (!seen.has(token)) {
        seen.add(token)
        aliases.push(token)
      }
    }
  }
  return aliases
}

export function readSshConfigAliases(
  configPath: string = join(homedir(), '.ssh', 'config')
): string[] {
  try {
    const stat = statSync(configPath)
    if (!stat.isFile() || stat.size > SSH_CONFIG_MAX_BYTES) {
      return []
    }
    return parseSshConfigAliases(readFileSync(configPath, 'utf8'))
  } catch {
    return []
  }
}

function matchExactSshConfigAlias(
  candidates: readonly string[],
  aliases: readonly string[] | undefined
): string | null {
  if (!aliases || aliases.length === 0) return null
  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed) continue
    const exact = aliases.find((alias) => alias === trimmed)
    if (exact) return exact
  }
  for (const candidate of candidates) {
    const lower = candidate.trim().toLowerCase()
    if (!lower) continue
    const ci = aliases.find((alias) => alias.toLowerCase() === lower)
    if (ci) return ci
  }
  return null
}

export interface ResolveActiveHostInput {
  context: WorkspaceContext
  workspaces: readonly WorkspaceRow[]
  projects: readonly ProjectRow[]
  catalog?: HostCatalog | null
  profileState?: ProfileState | null
  sshConfigAliases?: readonly string[]
}

export function resolveActiveHost(input: ResolveActiveHostInput): ResolvedHost | null {
  const {
    context,
    workspaces,
    projects,
    catalog = null,
    profileState = null,
    sshConfigAliases
  } = input
  if (!context) {
    return null
  }

  const workspace =
    context.workspaceId !== undefined
      ? workspaces.find((row) => row.id === context.workspaceId) ?? null
      : null

  let rawHostId: string | null | undefined = workspace?.hostId ?? null
  let project: ProjectRow | null = null
  if (rawHostId === null && workspace?.projectId) {
    project = projects.find((row) => row.id === workspace.projectId) ?? null
    if (project?.hostId) {
      rawHostId = project.hostId
    }
  } else if (workspace?.projectId) {
    project = projects.find((row) => row.id === workspace.projectId) ?? null
  }

  // Paired runtime:... workspaces are omitted from workspace.list(), and undefined workspaceId
  // can happen on very long IDs; consult local read-only profile-state.db as authoritative fallback.
  if (
    rawHostId === null &&
    (!workspace || context.workspaceId === undefined || !project?.hostId) &&
    profileState?.activeWorkspaceExecutionHostId
  ) {
    rawHostId = profileState.activeWorkspaceExecutionHostId
  }

  // If workspace wasn't found (or workspaceId is missing) and profile state has no hostId either,
  // avoid falsely labeling a potentially remote workspace as local.
  if ((!workspace || context.workspaceId === undefined) && !rawHostId) {
    const label = context.displayName?.trim() || context.workspaceId || 'workspace'
    const fallbackId = context.workspaceId ?? label
    return {
      kind: 'unknown',
      hostId: `unresolved:${fallbackId}`,
      hostSlug: fallbackId,
      displayLabel: label,
      matchKeys: [context.workspaceId ?? '', label].filter(Boolean),
      workspaceId: context.workspaceId,
      workspaceName: context.displayName || undefined
    }
  }

  const parsed = parseHostId(rawHostId)
  const hostMeta = findHostMeta(catalog, parsed)
  const envMeta = findEnvMeta(catalog, parsed)

  let linkedSshTargetId: string | null = null
  let linkedSshName: string | null = null
  if (parsed.kind === 'ssh') {
    linkedSshTargetId = hostMeta?.id ?? parsed.hostSlug
    linkedSshName = hostMeta?.name?.trim() || null
  } else if (parsed.kind === 'runtime') {
    const envSshId =
      envMeta?.sshAccess?.sshTargetId ??
      (envMeta?.orcadDeployment?.kind === 'ssh'
        ? envMeta.orcadDeployment.sshTargetId
        : undefined) ??
      null
    if (envSshId) {
      linkedSshTargetId = envSshId
      const linkedHost =
        catalog?.hosts.find((h) => h.kind === 'ssh' && h.id === envSshId) ??
        catalog?.hosts.find((h) => h.id === envSshId) ??
        null
      linkedSshName = linkedHost?.name?.trim() || null
    }
  }

  const sshRecord = findSshTargetRecord(profileState, linkedSshTargetId)
  const hostMetaName =
    envMeta?.name?.trim() || hostMeta?.name?.trim() || sshRecord?.label?.trim() || null

  let displayLabel: string
  if (parsed.kind === 'local') {
    displayLabel = 'local'
  } else if (hostMetaName) {
    displayLabel = hostMetaName
  } else if (parsed.kind === 'ssh' && isOpaqueInternalHostId(parsed.hostSlug)) {
    displayLabel = workspace?.name?.trim() || context.displayName?.trim() || parsed.hostSlug
  } else {
    displayLabel = parsed.hostSlug
  }

  const matchKeys: string[] = []
  pushUniqueKey(matchKeys, parsed.hostId)
  if (parsed.kind === 'ssh') {
    pushUniqueKey(matchKeys, `ssh:${parsed.hostSlug}`)
    pushUniqueKey(matchKeys, parsed.hostSlug)
  } else if (parsed.kind === 'runtime') {
    pushUniqueKey(matchKeys, `runtime:${parsed.hostSlug}`)
    pushUniqueKey(matchKeys, parsed.hostSlug)
    if (envMeta?.id) {
      pushUniqueKey(matchKeys, `runtime:${envMeta.id}`)
      pushUniqueKey(matchKeys, envMeta.id)
    }
    if (envMeta?.runtimeId) {
      pushUniqueKey(matchKeys, `runtime:${envMeta.runtimeId}`)
      pushUniqueKey(matchKeys, envMeta.runtimeId)
    }
    if (envMeta?.name) {
      pushUniqueKey(matchKeys, `runtime:${envMeta.name}`)
      pushUniqueKey(matchKeys, envMeta.name)
    }
  } else {
    pushUniqueKey(matchKeys, parsed.hostSlug)
  }

  pushUniqueKey(matchKeys, hostMeta?.name)
  pushUniqueKey(matchKeys, hostMeta?.machineName)
  if (linkedSshTargetId) {
    pushUniqueKey(matchKeys, `ssh:${linkedSshTargetId}`)
    pushUniqueKey(matchKeys, linkedSshTargetId)
  }
  pushUniqueKey(matchKeys, linkedSshName)
  pushUniqueKey(matchKeys, sshRecord?.label)
  pushUniqueKey(matchKeys, sshRecord?.configHost)
  pushUniqueKey(matchKeys, sshRecord?.host)
  pushUniqueKey(matchKeys, project?.name)
  pushUniqueKey(matchKeys, displayLabel)

  const sshConfigAlias =
    parsed.kind === 'runtime' && !linkedSshTargetId
      ? matchExactSshConfigAlias(
          [
            envMeta?.name ?? '',
            hostMeta?.name ?? '',
            hostMeta?.machineName ?? '',
            parsed.hostSlug
          ],
          sshConfigAliases
        )
      : null

  return {
    kind: parsed.kind,
    hostId: parsed.hostId,
    hostSlug: parsed.hostSlug,
    displayLabel,
    matchKeys,
    workspaceId: workspace?.id ?? context.workspaceId,
    workspaceKind: workspace?.kind,
    workspaceName: workspace?.name ?? context.displayName,
    projectId: workspace?.projectId ?? null,
    linkedSshTargetId,
    linkedSshName,
    sshConfigHost: sshRecord?.configHost ?? null,
    sshHost: sshRecord?.host ?? null,
    sshPort: sshRecord?.port ?? null,
    sshUsername: sshRecord?.username ?? null,
    sshLabel: sshRecord?.label ?? null,
    sshConfigAlias,
    envSelector:
      parsed.kind === 'runtime' ? envMeta?.id || hostMeta?.id || parsed.hostSlug : null,
    envPlatform:
      parsed.kind === 'runtime' ? envMeta?.hostPlatform || hostMeta?.platform || null : null,
    hostMetaName
  }
}

export function extractJsonEnvelope(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return null
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1))
    }
    throw new Error('CLI output did not contain valid JSON')
  }
}

export function parseHostListJson(stdout: string): HostMetadata[] {
  const parsed = extractJsonEnvelope(stdout)
  const record = parsed as Record<string, unknown> | null
  if (!record || typeof record !== 'object') {
    return []
  }
  const hostsRaw = Array.isArray(parsed)
    ? parsed
    : Array.isArray(record.hosts)
      ? record.hosts
      : record.ok === true &&
          record.result &&
          typeof record.result === 'object' &&
          Array.isArray((record.result as Record<string, unknown>).hosts)
        ? ((record.result as Record<string, unknown>).hosts as unknown[])
        : []

  const hosts: HostMetadata[] = []
  for (const item of hostsRaw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || !row.id.trim()) continue
    hosts.push({
      id: row.id,
      kind: typeof row.kind === 'string' ? row.kind : undefined,
      name: typeof row.name === 'string' ? row.name : undefined,
      machineName: typeof row.machineName === 'string' ? row.machineName : undefined,
      selector: typeof row.selector === 'string' ? row.selector : undefined,
      platform: typeof row.platform === 'string' ? row.platform : undefined,
      connected: typeof row.connected === 'boolean' ? row.connected : undefined,
      connectionStatus:
        typeof row.connectionStatus === 'string' ? row.connectionStatus : undefined
    })
  }
  return hosts
}

export function parseEnvironmentListJson(stdout: string): EnvironmentMetadata[] {
  const parsed = extractJsonEnvelope(stdout)
  const record = parsed as Record<string, unknown> | null
  if (!record || typeof record !== 'object') {
    return []
  }
  const envsRaw = Array.isArray(parsed)
    ? parsed
    : Array.isArray(record.environments)
      ? record.environments
      : record.ok === true &&
          record.result &&
          typeof record.result === 'object' &&
          Array.isArray((record.result as Record<string, unknown>).environments)
        ? ((record.result as Record<string, unknown>).environments as unknown[])
        : []

  const environments: EnvironmentMetadata[] = []
  for (const item of envsRaw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || !row.id.trim()) continue
    const sshAccessRaw = row.sshAccess as Record<string, unknown> | null | undefined
    const deploymentRaw = row.orcadDeployment as Record<string, unknown> | null | undefined
    environments.push({
      id: row.id,
      name: typeof row.name === 'string' ? row.name : undefined,
      runtimeId: typeof row.runtimeId === 'string' ? row.runtimeId : null,
      hostPlatform: typeof row.hostPlatform === 'string' ? row.hostPlatform : undefined,
      source: typeof row.source === 'string' ? row.source : undefined,
      connectionDependency:
        typeof row.connectionDependency === 'string' ? row.connectionDependency : undefined,
      sshAccess:
        sshAccessRaw && typeof sshAccessRaw === 'object'
          ? {
              sshTargetId:
                typeof sshAccessRaw.sshTargetId === 'string'
                  ? sshAccessRaw.sshTargetId
                  : undefined
            }
          : null,
      orcadDeployment:
        deploymentRaw && typeof deploymentRaw === 'object'
          ? {
              kind: typeof deploymentRaw.kind === 'string' ? deploymentRaw.kind : undefined,
              sshTargetId:
                typeof deploymentRaw.sshTargetId === 'string'
                  ? deploymentRaw.sshTargetId
                  : undefined
            }
          : null
    })
  }
  return environments
}

function isUsableOrcaCliBinary(candidatePath: string): boolean {
  if (!candidatePath) return false
  try {
    accessSync(candidatePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
  } catch {
    return false
  }
  if (process.platform === 'win32') {
    return true
  }
  // Guard against GNOME Orca screen reader (a Python script named `orca` on Linux PATH).
  let fd: number | null = null
  try {
    fd = openSync(candidatePath, 'r')
    const buf = Buffer.alloc(64)
    const bytesRead = readSync(fd, buf, 0, buf.length, 0)
    if (bytesRead > 0) {
      const head = buf.subarray(0, bytesRead).toString('utf8')
      if (head.startsWith('#!') && /python/i.test(head)) {
        return false
      }
    }
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore close errors
      }
    }
  }
}

export function buildOrcaCliCandidates(options?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  execPath?: string
}): string[] {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home = options?.home ?? homedir()
  const execPath = options?.execPath ?? process.execPath
  const candidates: string[] = []

  if (env.ORCA_CLI_COMMAND?.trim()) {
    candidates.push(env.ORCA_CLI_COMMAND.trim())
  }

  // Derive relative to the outermost running Orca .app bundle (handles Orca Helper.app paths).
  const appMatch = /^(.*?\.app)[\\/]Contents[\\/]/i.exec(execPath)
  if (appMatch) {
    candidates.push(
      join(appMatch[1], 'Contents', 'Resources', 'bin', 'orca'),
      join(appMatch[1], 'Contents', 'Resources', 'bin', 'orca-ide')
    )
  } else if (execPath) {
    const execDir = dirname(execPath)
    if (platform === 'win32') {
      candidates.push(
        join(execDir, 'resources', 'bin', 'orca.exe'),
        join(execDir, 'resources', 'bin', 'orca.cmd'),
        join(execDir, '..', 'resources', 'bin', 'orca.exe'),
        join(execDir, '..', 'resources', 'bin', 'orca.cmd')
      )
    } else {
      candidates.push(
        join(execDir, 'resources', 'bin', 'orca-ide'),
        join(execDir, '..', 'resources', 'bin', 'orca-ide'),
        join(execDir, 'resources', 'bin', 'orca'),
        join(execDir, '..', 'resources', 'bin', 'orca')
      )
    }
  }

  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca-ide',
      join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca-ide'),
      join(home, 'Library', 'Application Support', 'Orca', 'cli', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    )
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming')
    const userProfile = env.USERPROFILE?.trim() || home
    candidates.push(
      join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
      join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.cmd'),
      join(appData, 'Orca', 'cli', 'bin', 'orca.cmd'),
      join(userProfile, '.orca', 'cli', 'bin', 'orca.cmd')
    )
  } else {
    candidates.push(
      join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
      join(home, '.config', 'orca', 'cli', 'bin', 'orca'),
      join(home, '.orca', 'cli', 'bin', 'orca'),
      '/opt/Orca/resources/bin/orca-ide'
    )
  }

  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    if (platform === 'win32') {
      candidates.push(join(dir, 'orca.exe'), join(dir, 'orca.cmd'), join(dir, 'orca'))
    } else {
      candidates.push(join(dir, 'orca'))
    }
  }

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!seen.has(candidate)) {
      seen.add(candidate)
      deduped.push(candidate)
    }
  }
  return deduped
}

let cachedCliPath: string | null | undefined

export function discoverOrcaCliPath(refresh = false): string | null {
  if (!refresh && cachedCliPath !== undefined) {
    return cachedCliPath
  }
  for (const candidate of buildOrcaCliCandidates()) {
    if (isUsableOrcaCliBinary(candidate)) {
      cachedCliPath = candidate
      return candidate
    }
  }
  cachedCliPath = null
  return null
}

export function buildSanitizedCliEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_REMOTE_PAIRING
  delete env.ORCA_ENVIRONMENT
  return env
}

export function runOrcaCliCommand(
  cliPath: string,
  args: string[],
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      cliPath,
      args,
      {
        timeout: options?.timeoutMs ?? CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
        shell: false,
        windowsHide: true,
        env: buildSanitizedCliEnv(),
        signal: options?.signal
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string }
          enriched.stdout = String(stdout ?? '')
          enriched.stderr = String(stderr ?? '')
          reject(enriched)
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    )
  })
}

export async function runOrcaCliJson(
  args: string[],
  options?: { signal?: AbortSignal; timeoutMs?: number; cliPath?: string | null }
): Promise<unknown> {
  const cliPath = options?.cliPath === undefined ? discoverOrcaCliPath() : options.cliPath
  if (!cliPath) {
    throw new Error('Orca CLI executable not found.')
  }
  const { stdout } = await runOrcaCliCommand(cliPath, args, options)
  return extractJsonEnvelope(stdout)
}

export async function loadHostCatalogFromCli(options?: {
  signal?: AbortSignal
  nowMs?: number
  cliPath?: string | null
}): Promise<HostCatalog | null> {
  const cliPath = options?.cliPath === undefined ? discoverOrcaCliPath() : options.cliPath
  if (!cliPath) {
    return null
  }
  const [hostsOut, envsOut] = await Promise.allSettled([
    runOrcaCliCommand(cliPath, ['host', 'list', '--json'], { signal: options?.signal }),
    runOrcaCliCommand(cliPath, ['environment', 'list', '--json'], { signal: options?.signal })
  ])
  if (hostsOut.status === 'rejected' && envsOut.status === 'rejected') {
    return null
  }
  const hosts =
    hostsOut.status === 'fulfilled'
      ? (() => {
          try {
            return parseHostListJson(hostsOut.value.stdout)
          } catch {
            return []
          }
        })()
      : []
  const environments =
    envsOut.status === 'fulfilled'
      ? (() => {
          try {
            return parseEnvironmentListJson(envsOut.value.stdout)
          } catch {
            return []
          }
        })()
      : []
  return {
    hosts,
    environments,
    fetchedAtMs: options?.nowMs ?? Date.now()
  }
}
