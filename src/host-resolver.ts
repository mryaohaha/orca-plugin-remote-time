import { execFile } from 'node:child_process'
import { accessSync, closeSync, constants, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type {
  EnvironmentMetadata,
  HostCatalog,
  HostKind,
  HostMetadata,
  ProjectRow,
  ResolvedHost,
  WorkspaceContext,
  WorkspaceRow
} from './types.ts'

export const HOST_CATALOG_TTL_MS = 60_000
const CLI_TIMEOUT_MS = 4_000
const CLI_MAX_BUFFER_BYTES = 512 * 1024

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
  // Orca SSH target IDs generated from ~/.ssh/config look like ssh-<ts>-<rand>.
  if (/^ssh-\d{10,}-[a-z0-9]+$/i.test(trimmed)) {
    return true
  }
  // Standard UUIDv4 / generic UUID.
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
        (h) =>
          h.kind === 'ssh' && (h.id === parsed.hostSlug || h.id === parsed.hostId)
      ) ??
      catalog.hosts.find(
        (h) => h.id === parsed.hostSlug || h.id === parsed.hostId
      ) ??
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
      catalog.hosts.find(
        (h) => h.id === parsed.hostSlug || h.id === parsed.hostId
      ) ??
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

export interface ResolveActiveHostInput {
  context: WorkspaceContext
  workspaces: readonly WorkspaceRow[]
  projects: readonly ProjectRow[]
  catalog?: HostCatalog | null
}

export function resolveActiveHost(input: ResolveActiveHostInput): ResolvedHost | null {
  const { context, workspaces, projects, catalog = null } = input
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

  // If workspaceId is present but missing from workspace.list(), avoid falsely labeling it local.
  if (!workspace && context.workspaceId) {
    const label = context.displayName?.trim() || context.workspaceId
    return {
      kind: 'unknown',
      hostId: `unresolved:${context.workspaceId}`,
      hostSlug: context.workspaceId,
      displayLabel: label,
      matchKeys: [context.workspaceId, label].filter(Boolean),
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

  const hostMetaName = envMeta?.name?.trim() || hostMeta?.name?.trim() || null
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
  pushUniqueKey(matchKeys, project?.name)
  pushUniqueKey(matchKeys, displayLabel)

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
    accessSync(candidatePath, constants.X_OK)
  } catch {
    return false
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

let cachedCliPath: string | null | undefined

export function discoverOrcaCliPath(refresh = false): string | null {
  if (!refresh && cachedCliPath !== undefined) {
    return cachedCliPath
  }
  const home = homedir()
  const candidates: string[] = []
  if (process.env.ORCA_CLI_COMMAND) {
    candidates.push(process.env.ORCA_CLI_COMMAND)
  }
  candidates.push(
    join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
    join(home, '.config', 'orca', 'cli', 'bin', 'orca'),
    join(home, '.orca', 'cli', 'bin', 'orca')
  )
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    candidates.push(join(dir, 'orca'))
  }
  for (const candidate of candidates) {
    if (isUsableOrcaCliBinary(candidate)) {
      cachedCliPath = candidate
      return candidate
    }
  }
  cachedCliPath = null
  return null
}

function buildSanitizedCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // `orca host list` and `orca environment list` reject pairing/environment overrides.
  delete env.ORCA_PAIRING_CODE
  delete env.ORCA_REMOTE_PAIRING
  delete env.ORCA_ENVIRONMENT
  return env
}

function runCliCommand(
  cliPath: string,
  args: string[],
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cliPath,
      args,
      {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
        shell: false,
        windowsHide: true,
        env: buildSanitizedCliEnv(),
        signal
      },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        resolve(String(stdout))
      }
    )
  })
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
    runCliCommand(cliPath, ['host', 'list', '--json'], options?.signal),
    runCliCommand(cliPath, ['environment', 'list', '--json'], options?.signal)
  ])
  if (hostsOut.status === 'rejected' && envsOut.status === 'rejected') {
    return null
  }
  const hosts =
    hostsOut.status === 'fulfilled'
      ? (() => {
          try {
            return parseHostListJson(hostsOut.value)
          } catch {
            return []
          }
        })()
      : []
  const environments =
    envsOut.status === 'fulfilled'
      ? (() => {
          try {
            return parseEnvironmentListJson(envsOut.value)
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
