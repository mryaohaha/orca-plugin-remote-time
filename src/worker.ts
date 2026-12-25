import type { JsonValue } from 'orca/host'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import {
  HOST_CATALOG_TTL_MS,
  loadHostCatalogFromCli,
  resolveActiveHost
} from './host-resolver.ts'
import { createLocalClockSnapshot, probeHostClock } from './probe.ts'
import type { SshRunner } from './probe.ts'
import {
  findMappingEntry,
  formatClockStatusBarPatch,
  formatErrorStatusBarPatch,
  normalizeSettings,
  parseTimezoneSpec
} from './time.ts'
import {
  DEFAULT_SETTINGS,
  REFRESH_COMMAND_ID,
  STATUS_BAR_ITEM_ID,
  STORAGE_CACHE_KEY
} from './types.ts'
import type {
  ClockSnapshot,
  HostCatalog,
  PluginSettings,
  ProbeResult,
  ResolvedHost,
  StatusBarPatch,
  WorkspaceContext
} from './types.ts'

const MAX_CACHED_SNAPSHOTS = 64

export interface WorkerDeps {
  nowMs?: () => number
  probeHost?: (options: {
    host: ResolvedHost
    settings: PluginSettings
    signal?: AbortSignal
    nowMs?: () => number
    runSsh?: SshRunner
  }) => Promise<ProbeResult>
  loadHostCatalog?: (options?: {
    signal?: AbortSignal
    nowMs?: number
  }) => Promise<HostCatalog | null>
  runSsh?: SshRunner
  tickIntervalMs?: number
}

function isValidClockSnapshot(value: unknown): value is ClockSnapshot {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  if (typeof row.hostId !== 'string' || !row.hostId) return false
  if (row.ianaTimeZone !== null && typeof row.ianaTimeZone !== 'string') return false
  if (
    row.utcOffsetMinutes !== null &&
    (typeof row.utcOffsetMinutes !== 'number' || !Number.isFinite(row.utcOffsetMinutes))
  ) {
    return false
  }
  if (row.tzAbbr !== null && typeof row.tzAbbr !== 'string') return false
  if (typeof row.clockOffsetMs !== 'number' || !Number.isFinite(row.clockOffsetMs)) return false
  if (typeof row.syncedAtMs !== 'number' || !Number.isFinite(row.syncedAtMs)) return false
  if (
    row.source !== 'local' &&
    row.source !== 'ssh' &&
    row.source !== 'override' &&
    row.source !== 'cached'
  ) {
    return false
  }
  return true
}

function parseSnapshotCache(raw: unknown): Map<string, ClockSnapshot> {
  const map = new Map<string, ClockSnapshot>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return map
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isValidClockSnapshot(value)) {
      map.set(key, value)
    }
  }
  return map
}

function serializeSnapshotCache(map: Map<string, ClockSnapshot>): JsonValue {
  const entries = [...map.entries()]
    .filter(([, snapshot]) => snapshot.source === 'ssh')
    .sort((a, b) => b[1].syncedAtMs - a[1].syncedAtMs)
    .slice(0, MAX_CACHED_SNAPSHOTS)

  const out: Record<string, JsonValue> = {}
  for (const [key, snapshot] of entries) {
    out[key] = {
      hostId: snapshot.hostId,
      ianaTimeZone: snapshot.ianaTimeZone,
      utcOffsetMinutes: snapshot.utcOffsetMinutes,
      tzAbbr: snapshot.tzAbbr,
      clockOffsetMs: snapshot.clockOffsetMs,
      syncedAtMs: snapshot.syncedAtMs,
      source: 'ssh'
    }
  }
  return out
}

export interface RemoteTimeController {
  activate(orca: OrcaWorkerApi): Promise<void>
  deactivate(): void
}

export function createRemoteTimeController(deps?: WorkerDeps): RemoteTimeController {
  const now = deps?.nowMs ?? (() => Date.now())
  const probeHost = deps?.probeHost ?? probeHostClock
  const loadCatalog = deps?.loadHostCatalog ?? loadHostCatalogFromCli
  const runSsh = deps?.runSsh
  const tickIntervalMs = deps?.tickIntervalMs ?? 1000

  let orcaApi: OrcaWorkerApi | null = null
  let disposed = false
  let settings: PluginSettings = { ...DEFAULT_SETTINGS }
  let hostCatalog: HostCatalog | null = null
  let lastContext: WorkspaceContext = null
  let hasReceivedContextEvent = false
  let activeHost: ResolvedHost | null = null
  let activeSnapshot: ClockSnapshot | null = null
  let activeSnapshotIsCached = false
  let activeError: { kind: 'idle' | 'unconfigured' | 'error'; message: string } | null = null
  let lastRenderedKey: string | null = null
  let activeSeq = 0
  let currentAbort: AbortController | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let resyncTimer: ReturnType<typeof setInterval> | null = null
  let resyncIntervalMinutesLoaded = DEFAULT_SETTINGS.resyncIntervalMinutes
  const cachedSnapshots = new Map<string, ClockSnapshot>()
  const disposables: Disposable[] = []

  function log(message: string): void {
    orcaApi?.log(message)
  }

  async function applyPatch(patch: StatusBarPatch): Promise<void> {
    if (disposed || !orcaApi) return
    const key = JSON.stringify([patch.visible, patch.text, patch.icon, patch.tone, patch.tooltip])
    if (key === lastRenderedKey) {
      return
    }
    lastRenderedKey = key
    try {
      await orcaApi.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: patch.text,
        icon: patch.icon,
        tone: patch.tone,
        tooltip: patch.tooltip,
        visible: patch.visible
      })
    } catch (err) {
      // Allow a retry on next render if the IPC call failed.
      if (lastRenderedKey === key) {
        lastRenderedKey = null
      }
      log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function renderCurrent(): void {
    if (disposed || !orcaApi) return
    const currentNow = now()
    if (!activeHost) {
      void applyPatch(
        formatErrorStatusBarPatch(null, settings, 'No active workspace', 'idle')
      )
      return
    }
    if (activeSnapshot) {
      void applyPatch(
        formatClockStatusBarPatch({
          host: activeHost,
          snapshot: activeSnapshot,
          nowMs: currentNow,
          settings,
          cached: activeSnapshotIsCached,
          staleWarning: activeError?.kind === 'error' ? activeError.message : null
        })
      )
      return
    }
    const err = activeError ?? { kind: 'idle' as const, message: 'Checking remote clock...' }
    void applyPatch(formatErrorStatusBarPatch(activeHost, settings, err.message, err.kind))
  }

  function restartResyncTimer(): void {
    if (resyncTimer !== null) {
      clearInterval(resyncTimer)
      resyncTimer = null
    }
    if (disposed) return
    resyncIntervalMinutesLoaded = settings.resyncIntervalMinutes
    const intervalMs = Math.max(1, Math.min(1440, settings.resyncIntervalMinutes)) * 60_000
    resyncTimer = setInterval(() => {
      if (disposed || !activeHost) return
      void refreshForContext(lastContext, { forceProbe: true, forceCatalog: false })
    }, intervalMs)
    if (typeof resyncTimer === 'object' && 'unref' in resyncTimer) {
      resyncTimer.unref()
    }
  }

  function startTimers(): void {
    if (tickTimer === null) {
      tickTimer = setInterval(() => {
        renderCurrent()
      }, tickIntervalMs)
      if (typeof tickTimer === 'object' && 'unref' in tickTimer) {
        tickTimer.unref()
      }
    }
    restartResyncTimer()
  }

  async function ensureCatalog(options: {
    force: boolean
    signal: AbortSignal
  }): Promise<HostCatalog | null> {
    const stale = !hostCatalog || now() - hostCatalog.fetchedAtMs >= HOST_CATALOG_TTL_MS
    if (!options.force && !stale) {
      return hostCatalog
    }
    try {
      const loaded = await loadCatalog({ signal: options.signal, nowMs: now() })
      if (options.signal.aborted || disposed) {
        return hostCatalog
      }
      if (loaded) {
        hostCatalog = loaded
      }
    } catch (err) {
      if (!options.signal.aborted) {
        log(`host catalog lookup failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return hostCatalog
  }

  function getImmediateSnapshot(host: ResolvedHost): ClockSnapshot | null {
    const override = findMappingEntry(settings.hostTimezones, host.matchKeys)
    if (override) {
      const parsed = parseTimezoneSpec(override.value)
      if (parsed) {
        return {
          hostId: host.hostId,
          ianaTimeZone: parsed.ianaTimeZone,
          utcOffsetMinutes: parsed.utcOffsetMinutes,
          tzAbbr: parsed.tzAbbr,
          clockOffsetMs: 0,
          syncedAtMs: Math.round(now()),
          source: 'override'
        }
      }
      return null
    }
    if (host.kind === 'local') {
      return createLocalClockSnapshot(now(), host.hostId)
    }
    return null
  }

  async function persistSnapshots(): Promise<void> {
    if (disposed || !orcaApi) return
    try {
      await orcaApi.storage.set(STORAGE_CACHE_KEY, serializeSnapshotCache(cachedSnapshots))
    } catch (err) {
      log(`storage.set failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function refreshForContext(
    context: WorkspaceContext,
    options: { forceProbe: boolean; forceCatalog: boolean }
  ): Promise<void> {
    if (disposed || !orcaApi) return
    lastContext = context
    activeSeq += 1
    const seq = activeSeq
    currentAbort?.abort()
    const controller = new AbortController()
    currentAbort = controller

    const isStale = () => disposed || seq !== activeSeq || controller.signal.aborted

    if (!context) {
      activeHost = null
      activeSnapshot = null
      activeSnapshotIsCached = false
      activeError = null
      renderCurrent()
      return
    }

    const [workspacesRes, projectsRes] = await Promise.all([
      orcaApi.host.call('workspace.list').catch((err) => {
        log(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`)
        return { workspaces: [], truncated: false }
      }),
      orcaApi.host.call('project.list').catch((err) => {
        log(`project.list failed: ${err instanceof Error ? err.message : String(err)}`)
        return { projects: [], truncated: false }
      })
    ])

    if (isStale()) return

    let resolved = resolveActiveHost({
      context,
      workspaces: workspacesRes.workspaces,
      projects: projectsRes.projects,
      catalog: hostCatalog
    })

    if (resolved && (resolved.kind === 'ssh' || resolved.kind === 'runtime')) {
      const catalog = await ensureCatalog({
        force: options.forceCatalog,
        signal: controller.signal
      })
      if (isStale()) return
      resolved = resolveActiveHost({
        context,
        workspaces: workspacesRes.workspaces,
        projects: projectsRes.projects,
        catalog
      })
    }

    if (!resolved) {
      activeHost = null
      activeSnapshot = null
      activeSnapshotIsCached = false
      activeError = null
      renderCurrent()
      return
    }

    const previousHostId = activeHost?.hostId ?? null
    const hostChanged = previousHostId !== resolved.hostId
    activeHost = resolved

    // Instant path: valid manual override or local host.
    const immediate = getImmediateSnapshot(resolved)
    if (immediate) {
      activeSnapshot = immediate
      activeSnapshotIsCached = false
      activeError = null
      renderCurrent()
      return
    }

    // Avoid re-probing remote hosts on unrelated workspace.changed events (e.g. terminal rename).
    const maxAgeMs = Math.max(1, settings.resyncIntervalMinutes) * 60_000
    if (
      !options.forceProbe &&
      !hostChanged &&
      activeSnapshot &&
      !activeSnapshotIsCached &&
      !activeError &&
      now() - activeSnapshot.syncedAtMs < maxAgeMs
    ) {
      renderCurrent()
      return
    }

    // Hydrate from cached snapshot immediately so switching hosts shows time while refreshing.
    const cached = cachedSnapshots.get(resolved.hostId) ?? null
    if (cached) {
      activeSnapshot = cached
      activeSnapshotIsCached = true
      activeError = null
      renderCurrent()
    } else if (hostChanged || !activeSnapshot) {
      activeSnapshot = null
      activeSnapshotIsCached = false
      activeError = { kind: 'idle', message: 'Syncing remote clock...' }
      renderCurrent()
    }

    const result = await probeHost({
      host: resolved,
      settings,
      signal: controller.signal,
      nowMs: now,
      runSsh
    })

    if (isStale()) return

    if (result.ok) {
      activeSnapshot = result.snapshot
      activeSnapshotIsCached = false
      activeError = null
      if (result.snapshot.source === 'ssh') {
        cachedSnapshots.set(resolved.hostId, result.snapshot)
        renderCurrent()
        await persistSnapshots()
        return
      }
      renderCurrent()
      return
    }

    if (result.reason === 'aborted') {
      return
    }

    if (cached) {
      activeSnapshot = cached
      activeSnapshotIsCached = true
      activeError = { kind: 'error', message: result.message }
    } else {
      activeSnapshot = null
      activeSnapshotIsCached = false
      activeError = {
        kind: result.reason === 'unconfigured' ? 'unconfigured' : 'error',
        message: result.message
      }
    }
    renderCurrent()
  }

  async function loadSettings(): Promise<PluginSettings> {
    if (!orcaApi) return { ...DEFAULT_SETTINGS }
    try {
      const raw = await orcaApi.settings.get()
      return normalizeSettings(raw)
    } catch (err) {
      log(`settings.get failed: ${err instanceof Error ? err.message : String(err)}`)
      return { ...DEFAULT_SETTINGS }
    }
  }

  async function hydrateStorage(): Promise<void> {
    if (!orcaApi) return
    try {
      const stored = await orcaApi.storage.get(STORAGE_CACHE_KEY)
      const hydrated = parseSnapshotCache(stored)
      for (const [key, value] of hydrated.entries()) {
        if (!cachedSnapshots.has(key)) {
          cachedSnapshots.set(key, value)
        }
      }
    } catch (err) {
      log(`storage.get failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function handleSettingsChange(): Promise<void> {
    if (disposed || !orcaApi) return
    const prev = settings
    settings = await loadSettings()
    if (disposed) return

    if (resyncIntervalMinutesLoaded !== settings.resyncIntervalMinutes) {
      restartResyncTimer()
    }

    const probeConfigChanged =
      prev.hostTimezones !== settings.hostTimezones ||
      prev.hostSshMap !== settings.hostSshMap ||
      prev.sshTimeoutSeconds !== settings.sshTimeoutSeconds

    if (probeConfigChanged) {
      await refreshForContext(lastContext, { forceProbe: true, forceCatalog: false })
      return
    }
    renderCurrent()
  }

  return {
    async activate(orca: OrcaWorkerApi): Promise<void> {
      orcaApi = orca
      disposed = false
      hostCatalog = null
      lastContext = null
      activeHost = null
      activeSnapshot = null
      activeSnapshotIsCached = false
      activeError = null
      lastRenderedKey = null
      hasReceivedContextEvent = false
      cachedSnapshots.clear()

      const [loadedSettings] = await Promise.all([loadSettings(), hydrateStorage()])
      if (disposed) return
      settings = loadedSettings

      disposables.push(
        orca.events.on('workspace.changed', (payload) => {
          hasReceivedContextEvent = true
          void refreshForContext(payload.context, { forceProbe: false, forceCatalog: false })
        }),
        orca.settings.onDidChange(() => {
          void handleSettingsChange()
        }),
        orca.commands.register(REFRESH_COMMAND_ID, async () => {
          if (disposed) return 'Plugin is stopping.'
          await refreshForContext(lastContext, { forceProbe: true, forceCatalog: true })
          return activeHost
            ? `Refreshed clock for ${activeHost.displayLabel}`
            : 'No active workspace to refresh'
        })
      )

      startTimers()

      if (!hasReceivedContextEvent) {
        try {
          const context = await orca.host.call('workspace.readContext')
          if (!disposed && !hasReceivedContextEvent) {
            await refreshForContext(context, { forceProbe: false, forceCatalog: false })
          }
        } catch (err) {
          log(`workspace.readContext failed: ${err instanceof Error ? err.message : String(err)}`)
          renderCurrent()
        }
      }
    },

    deactivate(): void {
      disposed = true
      activeSeq += 1
      currentAbort?.abort()
      currentAbort = null
      if (tickTimer !== null) {
        clearInterval(tickTimer)
        tickTimer = null
      }
      if (resyncTimer !== null) {
        clearInterval(resyncTimer)
        resyncTimer = null
      }
      while (disposables.length > 0) {
        const d = disposables.pop()
        try {
          d?.dispose()
        } catch {
          // ignore dispose errors on shutdown
        }
      }
      orcaApi = null
    }
  }
}

const defaultController = createRemoteTimeController()

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await defaultController.activate(orca)
}

export function deactivate(): void {
  defaultController.deactivate()
}
