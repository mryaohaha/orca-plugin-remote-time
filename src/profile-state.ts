import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ProfileState, SshTargetRecord } from './types.ts'

interface ReadOnlySqliteStatement {
  get(...params: unknown[]): unknown
}

interface ReadOnlySqliteDb {
  prepare?(sql: string): ReadOnlySqliteStatement
  query?(sql: string): ReadOnlySqliteStatement
  close(): void
}

type SqliteOpener = (dbPath: string) => Promise<ReadOnlySqliteDb | null>

let cachedSqliteOpener: SqliteOpener | undefined

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
}

async function getSqliteOpener(): Promise<SqliteOpener> {
  if (cachedSqliteOpener) {
    return cachedSqliteOpener
  }
  if (isBunRuntime()) {
    cachedSqliteOpener = async (dbPath: string) => {
      try {
        const mod = (await import('bun:sqlite' as string)) as {
          Database?: new (path: string, opts: { readonly: boolean }) => ReadOnlySqliteDb
        }
        if (!mod.Database) return null
        return new mod.Database(dbPath, { readonly: true })
      } catch {
        return null
      }
    }
    return cachedSqliteOpener
  }
  cachedSqliteOpener = async (dbPath: string) => {
    try {
      const mod = (await import('node:sqlite' as string)) as {
        DatabaseSync?: new (path: string, opts: { readOnly: boolean }) => ReadOnlySqliteDb
      }
      if (!mod.DatabaseSync) return null
      return new mod.DatabaseSync(dbPath, { readOnly: true })
    } catch {
      return null
    }
  }
  return cachedSqliteOpener
}

function queryOne(db: ReadOnlySqliteDb, sql: string, params: unknown[]): Record<string, unknown> | null {
  try {
    const stmt = typeof db.query === 'function' ? db.query(sql) : db.prepare?.(sql)
    if (!stmt) return null
    const row = stmt.get(...params)
    if (!row || typeof row !== 'object') return null
    return row as Record<string, unknown>
  } catch {
    return null
  }
}

export function resolveOrcaUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ORCA_USER_DATA_PATH?.trim()
  if (fromEnv) {
    return fromEnv
  }
  const home = homedir()
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Orca')
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming')
    return join(appData, 'Orca')
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  return join(xdgConfig, 'orca')
}

function isSafeProfileId(profileId: string): boolean {
  if (!profileId || profileId.length > 128) return false
  if (profileId === '.' || profileId === '..') return false
  if (/[\\/\x00-\x1f\x7f]/.test(profileId)) return false
  return true
}

export function resolveProfileDbCandidates(
  userDataDir: string
): Array<{ profileId: string; dbPath: string }> {
  const candidates: Array<{ profileId: string; dbPath: string }> = []
  const seen = new Set<string>()

  const pushCandidate = (profileId: string): void => {
    if (!isSafeProfileId(profileId) || seen.has(profileId)) return
    const dbPath = join(userDataDir, 'profiles', profileId, 'profile-state.db')
    if (existsSync(dbPath)) {
      seen.add(profileId)
      candidates.push({ profileId, dbPath })
    }
  }

  try {
    const indexPath = join(userDataDir, 'orca-profile-index.json')
    if (existsSync(indexPath)) {
      const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as { activeProfileId?: unknown }
      if (typeof raw?.activeProfileId === 'string') {
        pushCandidate(raw.activeProfileId.trim())
      }
    }
  } catch {
    // Ignore unreadable or malformed profile index and try fallbacks.
  }

  pushCandidate('local-default')

  try {
    const profilesDir = join(userDataDir, 'profiles')
    if (existsSync(profilesDir)) {
      const entries = readdirSync(profilesDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory()) {
          pushCandidate(entry.name)
        }
      }
    }
  } catch {
    // Ignore directory scan failures.
  }

  return candidates
}

function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function readWorkspaceSessionString(
  db: ReadOnlySqliteDb,
  field: string,
  fullDoc: Record<string, unknown> | null
): string | null {
  const partRow = queryOne(
    db,
    'SELECT payload FROM profile_state_document_parts WHERE domain = ? AND part_key = ? LIMIT 1',
    ['workspaceSession', JSON.stringify([field])]
  )
  if (partRow && typeof partRow.payload === 'string') {
    const parsedPart = safeJsonParse(partRow.payload)
    if (typeof parsedPart === 'string' && parsedPart.trim()) {
      return parsedPart.trim()
    }
    if (parsedPart === null) {
      return null
    }
  }
  const docVal = fullDoc?.[field]
  if (typeof docVal === 'string' && docVal.trim()) {
    return docVal.trim()
  }
  return null
}

function sanitizeSshTargets(raw: unknown): SshTargetRecord[] {
  if (!Array.isArray(raw)) return []
  const out: SshTargetRecord[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || !row.id.trim()) continue
    const portNum =
      typeof row.port === 'number' && Number.isInteger(row.port) && row.port >= 1 && row.port <= 65535
        ? row.port
        : typeof row.port === 'string' && /^\d{1,5}$/.test(row.port.trim())
          ? (() => {
              const p = Number.parseInt(row.port.trim(), 10)
              return p >= 1 && p <= 65535 ? p : undefined
            })()
          : undefined
    // Copy ONLY connection-routing fields; never retain or expose unrelated properties.
    out.push({
      id: row.id.trim(),
      label: typeof row.label === 'string' ? row.label.trim() || undefined : undefined,
      host: typeof row.host === 'string' ? row.host.trim() || undefined : undefined,
      port: portNum,
      username: typeof row.username === 'string' ? row.username.trim() || undefined : undefined,
      configHost:
        typeof row.configHost === 'string' ? row.configHost.trim() || undefined : undefined
    })
  }
  return out
}

export async function readProfileStateFromDb(
  dbPath: string,
  profileId = 'unknown'
): Promise<ProfileState | null> {
  if (!existsSync(dbPath)) {
    return null
  }
  const openDb = await getSqliteOpener()
  let db: ReadOnlySqliteDb | null = null
  try {
    db = await openDb(dbPath)
    if (!db) {
      return null
    }
    const wsDocRow = queryOne(
      db,
      'SELECT payload FROM profile_state_documents WHERE domain = ? LIMIT 1',
      ['workspaceSession']
    )
    const wsDocRaw = wsDocRow ? safeJsonParse(wsDocRow.payload) : undefined
    const wsDoc =
      wsDocRaw && typeof wsDocRaw === 'object' && !Array.isArray(wsDocRaw)
        ? (wsDocRaw as Record<string, unknown>)
        : null

    const activeWorkspaceExecutionHostId = readWorkspaceSessionString(
      db,
      'activeWorkspaceExecutionHostId',
      wsDoc
    )
    const activeWorktreeId = readWorkspaceSessionString(db, 'activeWorktreeId', wsDoc)
    const activeWorkspaceKey = readWorkspaceSessionString(db, 'activeWorkspaceKey', wsDoc)

    const sshDocRow = queryOne(
      db,
      'SELECT payload FROM profile_state_documents WHERE domain = ? LIMIT 1',
      ['sshTargets']
    )
    const sshTargets = sshDocRow ? sanitizeSshTargets(safeJsonParse(sshDocRow.payload)) : []

    return {
      profileId,
      activeWorkspaceExecutionHostId,
      activeWorktreeId,
      activeWorkspaceKey,
      sshTargets
    }
  } catch {
    return null
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // ignore close errors
      }
    }
  }
}

export async function loadProfileState(options?: {
  userDataDir?: string
}): Promise<ProfileState | null> {
  const userDataDir = options?.userDataDir ?? resolveOrcaUserDataDir()
  const candidates = resolveProfileDbCandidates(userDataDir)
  for (const candidate of candidates) {
    const state = await readProfileStateFromDb(candidate.dbPath, candidate.profileId)
    if (state) {
      return state
    }
  }
  return null
}
