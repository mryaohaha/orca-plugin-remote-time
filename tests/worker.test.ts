import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { createRemoteTimeController, getEffectiveResyncIntervalMs } from '../src/worker.ts'
import type { WorkerDeps } from '../src/worker.ts'
import { DEFAULT_SETTINGS, REFRESH_COMMAND_ID, STATUS_BAR_ITEM_ID, STORAGE_CACHE_KEY } from '../src/types.ts'
import type { HostCatalog, ProbeResult, ProfileState, WorkspaceRow } from '../src/types.ts'

function waitTicks(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeHarness(options?: {
  nowMs?: number
  workspaces?: WorkspaceRow[]
  context?: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string }[] } | null
  settings?: Record<string, string | number | boolean>
  storage?: Record<string, unknown>
  catalog?: HostCatalog | null
  profileState?: ProfileState | null
  probeHost?: WorkerDeps['probeHost']
  tickIntervalMs?: number
}) {
  let currentNow = options?.nowMs ?? Date.UTC(2026, 0, 15, 22, 35, 0)
  const workspaces: WorkspaceRow[] = options?.workspaces ?? [
    {
      id: 'ws-local',
      kind: 'worktree',
      name: 'local-ws',
      projectId: null,
      path: '/repo',
      branch: 'main',
      hostId: 'local'
    },
    {
      id: 'ws-eu',
      kind: 'worktree',
      name: 'eu-ws',
      projectId: null,
      path: '/srv/eu',
      branch: 'main',
      hostId: 'ssh:ssh-1735000000-eu1111'
    },
    {
      id: 'ws-jp',
      kind: 'worktree',
      name: 'jp-ws',
      projectId: null,
      path: '/srv/jp',
      branch: 'main',
      hostId: 'ssh:ssh-1735000000-jp2222'
    },
    {
      id: 'ws-rt',
      kind: 'worktree',
      name: 'rt-ws',
      projectId: null,
      path: '/srv/rt',
      branch: 'main',
      hostId: 'runtime:unmapped-env'
    }
  ]

  const defaultCatalog: HostCatalog = {
    fetchedAtMs: currentNow,
    hosts: [
      { kind: 'local', id: 'local', name: 'this machine' },
      { kind: 'ssh', id: 'ssh-1735000000-eu1111', name: 'prod-eu' },
      { kind: 'ssh', id: 'ssh-1735000000-jp2222', name: 'prod-jp' },
      { kind: 'environment', id: 'unmapped-env', name: 'paired-node' }
    ],
    environments: [{ id: 'unmapped-env', name: 'paired-node' }]
  }

  const host = mockHost({
    results: {
      'workspace.readContext': options?.context === undefined ? null : options.context,
      'workspace.list': { workspaces, truncated: false },
      'project.list': { projects: [], truncated: false },
      'statusBar.update': { ok: true }
    },
    settings: (options?.settings ?? {}) as Record<string, never>,
    storage: (options?.storage ?? {}) as Record<string, never>
  })

  const controller = createRemoteTimeController({
    nowMs: () => currentNow,
    loadHostCatalog: async () => (options?.catalog === undefined ? defaultCatalog : options.catalog),
    loadProfileState: async () => options?.profileState ?? null,
    loadSshConfigAliases: () => [],
    probeHost: options?.probeHost,
    tickIntervalMs: options?.tickIntervalMs ?? 60_000
  })

  return {
    host,
    controller,
    setNow(next: number) {
      currentNow = next
    },
    lastStatusUpdate(): Record<string, unknown> | undefined {
      const updates = host.callsOf('statusBar.update') as Record<string, unknown>[]
      return updates[updates.length - 1]
    }
  }
}

describe('worker lifecycle with mountWorker', () => {
  test('handles null startup context, workspace switching, and zero refusals', async () => {
    const h = makeHarness({
      probeHost: async ({ host }): Promise<ProbeResult> => ({
        ok: true,
        snapshot: {
          hostId: host.hostId,
          ianaTimeZone: 'Europe/Berlin',
          utcOffsetMinutes: 60,
          tzAbbr: 'CET',
          clockOffsetMs: 0,
          syncedAtMs: Date.UTC(2026, 0, 15, 22, 35, 0),
          source: 'ssh'
        }
      })
    })
    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.text, '--:--')
    assert.equal(h.lastStatusUpdate()?.tone, 'neutral')

    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] }
    })
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.id, STATUS_BAR_ITEM_ID)
    assert.equal(h.lastStatusUpdate()?.text, 'prod-eu 2026-01-15 周四 23:35 Europe/Berlin (UTC+1)')
    assert.equal(h.lastStatusUpdate()?.tone, 'accent')
    assert.equal(worker.refusals.length, 0)

    // Verify SSH snapshot was persisted to storage:own.
    const stored = h.host.data().storage[STORAGE_CACHE_KEY] as Record<string, unknown>
    assert.ok(stored['ssh:ssh-1735000000-eu1111'])

    await worker.deactivate()
  })

  test('hydrates cached snapshot from storage immediately while refresh fails with warning', async () => {
    const now = Date.UTC(2026, 0, 15, 22, 35, 0)
    const h = makeHarness({
      nowMs: now,
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] },
      storage: {
        [STORAGE_CACHE_KEY]: {
          'ssh:ssh-1735000000-eu1111': {
            hostId: 'ssh:ssh-1735000000-eu1111',
            ianaTimeZone: 'Europe/Berlin',
            utcOffsetMinutes: 60,
            tzAbbr: 'CET',
            clockOffsetMs: 0,
            syncedAtMs: now - 120_000,
            source: 'ssh'
          }
        }
      },
      probeHost: async () => ({
        ok: false,
        reason: 'ssh_failed',
        message: 'Connection refused'
      })
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks()

    const last = h.lastStatusUpdate()
    assert.equal(last?.text, 'prod-eu 2026-01-15 周四 23:35 Europe/Berlin (UTC+1)')
    assert.equal(last?.tone, 'warning')
    assert.equal(last?.icon, 'warning')
    assert.match(String(last?.tooltip), /Connection refused/)
    assert.equal(worker.refusals.length, 0)

    await worker.deactivate()
  })

  test('cancels stale probe on rapid workspace switch so older host never wins', async () => {
    const abortedHosts: string[] = []
    let resolveEu: ((v: ProbeResult) => void) | null = null

    const h = makeHarness({
      probeHost: async ({ host, signal }): Promise<ProbeResult> => {
        signal?.addEventListener('abort', () => {
          abortedHosts.push(host.hostId)
        })
        if (host.hostId.includes('eu1111')) {
          return await new Promise<ProbeResult>((resolve) => {
            resolveEu = resolve
          })
        }
        return {
          ok: true,
          snapshot: {
            hostId: host.hostId,
            ianaTimeZone: 'Asia/Tokyo',
            utcOffsetMinutes: 540,
            tzAbbr: 'JST',
            clockOffsetMs: 0,
            syncedAtMs: Date.UTC(2026, 0, 15, 22, 35, 0),
            source: 'ssh'
          }
        }
      }
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )

    // Switch to EU (slow), then immediately switch to JP (fast).
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] }
    })
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-jp', branch: 'main', displayName: 'jp-ws', terminals: [] }
    })
    await waitTicks()

    assert.ok(abortedHosts.includes('ssh:ssh-1735000000-eu1111'))
    assert.equal(h.lastStatusUpdate()?.text, 'prod-jp 2026-01-16 周五 07:35 Asia/Tokyo (UTC+9)')

    // Late resolution from EU must be completely ignored.
    resolveEu?.({
      ok: true,
      snapshot: {
        hostId: 'ssh:ssh-1735000000-eu1111',
        ianaTimeZone: 'Europe/Berlin',
        utcOffsetMinutes: 60,
        tzAbbr: 'CET',
        clockOffsetMs: 0,
        syncedAtMs: Date.UTC(2026, 0, 15, 22, 35, 0),
        source: 'ssh'
      }
    })
    await waitTicks()

    assert.equal(h.lastStatusUpdate()?.text, 'prod-jp 2026-01-16 周五 07:35 Asia/Tokyo (UTC+9)')
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  })

  test('reacts live to settings changes (hideOnLocal, hourFormat, hostTimezones, hostSshMap) and refresh command', async () => {
    let capturedOrca: Parameters<typeof h.controller.activate>[0] | null = null
    let probeCount = 0
    const seenHosts: string[] = []
    const h = makeHarness({
      nowMs: Date.UTC(2026, 0, 15, 22, 35, 0),
      context: { workspaceId: 'ws-local', branch: 'main', displayName: 'local-ws', terminals: [] },
      probeHost: async ({ host, settings }) => {
        probeCount += 1
        seenHosts.push(`${host.hostId}|${settings.hostSshMap}`)
        if (host.kind === 'runtime' && !settings.hostSshMap && !settings.hostTimezones) {
          return {
            ok: false,
            reason: 'unconfigured',
            message: 'No SSH mapping configured. Set hostTimezones or hostSshMap in Settings.'
          }
        }
        return {
          ok: true,
          snapshot: {
            hostId: host.hostId,
            ianaTimeZone: 'America/Los_Angeles',
            utcOffsetMinutes: -480,
            tzAbbr: 'PST',
            clockOffsetMs: 0,
            syncedAtMs: Date.UTC(2026, 0, 15, 22, 35, 0),
            source: settings.hostTimezones ? 'override' : 'ssh'
          }
        }
      }
    })

    const worker = await mountWorker(
      {
        default: async (orca) => {
          capturedOrca = orca
          await h.controller.activate(orca)
        },
        deactivate: () => h.controller.deactivate()
      },
      { host: h.host }
    )
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.visible, true)

    // Toggle hideOnLocal live via Settings API (fires orca.settings.onDidChange).
    await capturedOrca!.settings.set('hideOnLocal', true)
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.visible, false)

    // Switch to unmapped runtime host -> warning status with --:--.
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-rt', branch: 'main', displayName: 'rt-ws', terminals: [] }
    })
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.visible, true)
    assert.equal(h.lastStatusUpdate()?.text, 'paired-node --:--')
    assert.equal(h.lastStatusUpdate()?.tone, 'warning')
    assert.equal(h.lastStatusUpdate()?.icon, 'warning')
    assert.equal(probeCount, 1)

    // Set hostSshMap live -> re-probes runtime host immediately.
    await capturedOrca!.settings.set('hostSshMap', 'runtime:unmapped-env=ubuntu@paired.example.com')
    await waitTicks()
    assert.equal(probeCount, 2)
    assert.equal(h.lastStatusUpdate()?.text, 'paired-node 2026-01-15 周四 14:35 America/Los_Angeles (UTC-8)')
    assert.equal(h.lastStatusUpdate()?.tone, 'accent')
    assert.ok(seenHosts[1]?.includes('ubuntu@paired.example.com'))

    // Toggle hourFormat live -> re-renders immediately without re-probing.
    await capturedOrca!.settings.set('hourFormat', '12h')
    await waitTicks()
    assert.equal(probeCount, 2)
    assert.equal(h.lastStatusUpdate()?.text, 'paired-node 2026-01-15 周四 2:35 PM America/Los_Angeles (UTC-8)')

    // Set hostTimezones override live -> switches immediately to Tokyo time.
    await capturedOrca!.settings.set('hostTimezones', 'paired-node=Asia/Tokyo')
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.text, 'paired-node 2026-01-16 周五 7:35 AM Asia/Tokyo (UTC+9)')
    assert.match(String(h.lastStatusUpdate()?.tooltip), /manual override/)

    // Refresh command re-runs resolution and probe/override path cleanly.
    const cmdRes = await worker.command(REFRESH_COMMAND_ID)
    await waitTicks()
    assert.match(String(cmdRes), /paired-node/)
    assert.equal(worker.refusals.length, 0)

    await worker.deactivate()
  })

  test('default exported module activates cleanly and cleans up on deactivate', async () => {
    const mod = await import('../src/worker.ts')
    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'project.list': { projects: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(mod, { host })
    await waitTicks()
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  })

  test('deduplicates statusBar.update calls across 1s ticks when showSeconds is false', async () => {
    const h = makeHarness({
      nowMs: Date.UTC(2026, 0, 15, 22, 35, 0),
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] },
      settings: { showSeconds: false, hostTimezones: 'prod-eu=Europe/Berlin' },
      tickIntervalMs: 20
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks(100)
    const countAfterTicks = h.host.callsOf('statusBar.update').length
    assert.equal(countAfterTicks, 1)

    // Advancing within the same minute must not emit extra IPC updates.
    h.setNow(Date.UTC(2026, 0, 15, 22, 35, 45))
    await waitTicks(60)
    assert.equal(h.host.callsOf('statusBar.update').length, 1)

    // Crossing the minute boundary emits exactly one more update.
    h.setNow(Date.UTC(2026, 0, 15, 22, 36, 0))
    await waitTicks(60)
    assert.equal(h.host.callsOf('statusBar.update').length, 2)
    assert.equal(h.lastStatusUpdate()?.text, 'prod-eu 2026-01-15 周四 23:36 Europe/Berlin (UTC+1)')

    await worker.deactivate()
    const countAfterDeactivate = h.host.callsOf('statusBar.update').length
    h.setNow(Date.UTC(2026, 0, 15, 22, 37, 0))
    await waitTicks(60)
    assert.equal(h.host.callsOf('statusBar.update').length, countAfterDeactivate)
  })

  test('persists terminal snapshot with 6h auto-resync TTL, skips re-probe after 10m, and forces on click', async () => {
    const startNow = Date.UTC(2026, 0, 15, 22, 35, 0)
    let probeCount = 0
    const h = makeHarness({
      nowMs: startNow,
      context: { workspaceId: 'identity:paired-missing', branch: 'main', displayName: 'Paired WS', terminals: [] },
      profileState: {
        profileId: 'default',
        activeWorkspaceExecutionHostId: 'runtime:unmapped-env',
        activeWorktreeId: 'identity:paired-missing',
        activeWorkspaceKey: null,
        sshTargets: []
      },
      probeHost: async ({ host }) => {
        probeCount += 1
        return {
          ok: true,
          snapshot: {
            hostId: host.hostId,
            ianaTimeZone: 'Asia/Tokyo',
            utcOffsetMinutes: 540,
            tzAbbr: 'JST',
            clockOffsetMs: 0,
            syncedAtMs: startNow,
            source: 'terminal'
          }
        }
      }
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks()
    assert.equal(probeCount, 1)
    assert.equal(h.lastStatusUpdate()?.text, 'paired-node 2026-01-16 周五 07:35 Asia/Tokyo (UTC+9)')
    assert.equal(h.lastStatusUpdate()?.tone, 'accent')
    assert.match(String(h.lastStatusUpdate()?.tooltip), /paired terminal/)
    assert.ok(worker.logs.some((line) => line.includes('transport=terminal')))

    const stored = h.host.data().storage[STORAGE_CACHE_KEY] as Record<string, { source: string }>
    assert.equal(stored['runtime:unmapped-env']?.source, 'terminal')

    assert.equal(
      getEffectiveResyncIntervalMs(DEFAULT_SETTINGS, {
        hostId: 'runtime:unmapped-env',
        ianaTimeZone: 'Asia/Tokyo',
        utcOffsetMinutes: 540,
        tzAbbr: 'JST',
        clockOffsetMs: 0,
        syncedAtMs: startNow,
        source: 'terminal'
      }),
      360 * 60_000
    )

    // 10 minutes later, an event must NOT re-probe a fresh (<6h) terminal snapshot.
    h.setNow(startNow + 10 * 60_000)
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'identity:paired-missing', branch: 'main', displayName: 'Paired WS', terminals: [] }
    })
    await waitTicks()
    assert.equal(probeCount, 1)
    assert.equal(h.lastStatusUpdate()?.tone, 'accent')

    // Manual refresh click forces immediate re-probe.
    await worker.command(REFRESH_COMMAND_ID)
    await waitTicks()
    assert.equal(probeCount, 2)
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  })

  test('ignores same-workspace terminal churn during in-flight probe (no self-abort loop)', async () => {
    const startNow = Date.UTC(2026, 0, 15, 22, 35, 0)
    let probeCalls = 0
    let aborted = false
    let releaseProbe: ((v: ProbeResult) => void) | null = null

    const h = makeHarness({
      nowMs: startNow,
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] },
      probeHost: async ({ host, signal }) => {
        probeCalls += 1
        signal?.addEventListener('abort', () => {
          aborted = true
        })
        return await new Promise<ProbeResult>((resolve) => {
          releaseProbe = resolve
          void host
        })
      }
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks()
    assert.equal(probeCalls, 1)

    // Probe terminal opening fires workspace.changed for the SAME workspace with a new terminal.
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-eu',
        branch: 'main',
        displayName: 'eu-ws',
        terminals: [{ id: 'term-probe-1', title: 'Remote Time Sync' }]
      }
    })
    await waitTicks()
    assert.equal(aborted, false)
    assert.equal(probeCalls, 1)

    releaseProbe?.({
      ok: true,
      snapshot: {
        hostId: 'ssh:ssh-1735000000-eu1111',
        ianaTimeZone: 'Europe/Berlin',
        utcOffsetMinutes: 60,
        tzAbbr: 'CET',
        clockOffsetMs: 0,
        syncedAtMs: startNow,
        source: 'ssh'
      }
    })
    await waitTicks()
    assert.equal(h.lastStatusUpdate()?.text, 'prod-eu 2026-01-15 周四 23:35 Europe/Berlin (UTC+1)')
    assert.equal(h.lastStatusUpdate()?.tone, 'accent')
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  })

  test('applies 60s failure cooldown for auto-probes while manual refresh bypasses it', async () => {
    const startNow = Date.UTC(2026, 0, 15, 22, 35, 0)
    let probeCalls = 0
    const h = makeHarness({
      nowMs: startNow,
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] },
      probeHost: async () => {
        probeCalls += 1
        return {
          ok: false,
          reason: 'terminal_failed',
          message: 'temporary failure'
        }
      }
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks()
    assert.equal(probeCalls, 1)

    // Switch away to local and back to EU within 60s -> cooldown blocks auto-retry.
    h.setNow(startNow + 15_000)
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-local', branch: 'main', displayName: 'local-ws', terminals: [] }
    })
    await waitTicks()
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] }
    })
    await waitTicks()
    assert.equal(probeCalls, 1)
    assert.equal(h.lastStatusUpdate()?.tone, 'warning')

    // Manual refresh click bypasses cooldown immediately.
    await worker.command(REFRESH_COMMAND_ID)
    await waitTicks()
    assert.equal(probeCalls, 2)
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  })

  test('switching from an errored host to a runtime host with fresh terminal cache skips re-probe', async () => {
    const startNow = Date.UTC(2026, 0, 15, 22, 35, 0)
    const probedHosts: string[] = []
    const h = makeHarness({
      nowMs: startNow,
      context: { workspaceId: 'ws-eu', branch: 'main', displayName: 'eu-ws', terminals: [] },
      storage: {
        [STORAGE_CACHE_KEY]: {
          'runtime:unmapped-env': {
            hostId: 'runtime:unmapped-env',
            ianaTimeZone: 'Asia/Tokyo',
            utcOffsetMinutes: 540,
            tzAbbr: 'JST',
            clockOffsetMs: 0,
            syncedAtMs: startNow - 5 * 60_000, // 5m old (< 6h)
            source: 'terminal'
          }
        }
      },
      probeHost: async ({ host }) => {
        probedHosts.push(host.hostId)
        return {
          ok: false,
          reason: 'ssh_failed',
          message: 'eu down'
        }
      }
    })

    const worker = await mountWorker(
      { default: (orca) => h.controller.activate(orca), deactivate: () => h.controller.deactivate() },
      { host: h.host }
    )
    await waitTicks()
    assert.deepEqual(probedHosts, ['ssh:ssh-1735000000-eu1111'])
    assert.equal(h.lastStatusUpdate()?.tone, 'warning')

    // Switch directly to runtime host with fresh (<6h) cached terminal snapshot.
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-rt', branch: 'main', displayName: 'rt-ws', terminals: [] }
    })
    await waitTicks()
    assert.deepEqual(probedHosts, ['ssh:ssh-1735000000-eu1111'])
    assert.equal(h.lastStatusUpdate()?.text, 'paired-node 2026-01-16 周五 07:35 Asia/Tokyo (UTC+9)')
    assert.equal(h.lastStatusUpdate()?.tone, 'accent')
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  })
})
