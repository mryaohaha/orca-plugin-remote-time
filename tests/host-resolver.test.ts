import { assert, describe, test } from 'orca/testing'
import {
  buildOrcaCliCandidates,
  isOpaqueInternalHostId,
  parseEnvironmentListJson,
  parseHostId,
  parseHostListJson,
  parseSshConfigAliases,
  resolveActiveHost
} from '../src/host-resolver.ts'
import type { HostCatalog, ProfileState, ProjectRow, WorkspaceRow } from '../src/types.ts'

const catalog: HostCatalog = {
  fetchedAtMs: 1_000,
  hosts: [
    { kind: 'local', id: 'local', name: 'this machine', machineName: 'dev-laptop' },
    { kind: 'ssh', id: 'ssh-1735000000-ab12cd', name: 'prod-eu', platform: 'linux' },
    { kind: 'environment', id: 'env-123', name: 'staging-box', platform: 'linux' }
  ],
  environments: [
    {
      id: 'env-123',
      name: 'staging-box',
      runtimeId: 'rt-abc',
      sshAccess: { sshTargetId: 'ssh-1735000000-ab12cd' }
    },
    {
      id: 'env-no-ssh',
      name: 'paired-mac',
      runtimeId: 'rt-mac',
      sshAccess: null,
      orcadDeployment: null
    }
  ]
}

const projects: ProjectRow[] = [
  { id: 'proj-local', name: 'local-app', kind: 'git', hostId: 'local', path: '/repo' },
  {
    id: 'proj-ssh',
    name: 'eu-api',
    kind: 'git',
    hostId: 'ssh:ssh-1735000000-ab12cd',
    path: '/srv/eu-api'
  },
  { id: 'proj-rt', name: 'stage-app', kind: 'folder', hostId: 'runtime:env-123', path: '/srv/stage' }
]

const workspaces: WorkspaceRow[] = [
  {
    id: 'ws-local',
    kind: 'worktree',
    name: 'main',
    projectId: 'proj-local',
    path: '/repo',
    branch: 'main',
    hostId: 'local'
  },
  {
    id: 'ws-ssh',
    kind: 'worktree',
    name: 'eu-main',
    projectId: 'proj-ssh',
    path: '/srv/eu-api',
    branch: 'main',
    hostId: 'ssh:ssh-1735000000-ab12cd'
  },
  {
    id: 'ws-folder-fallback',
    kind: 'folder',
    name: 'stage-folder',
    projectId: 'proj-rt',
    path: '/srv/stage',
    branch: null,
    hostId: null
  },
  {
    id: 'ws-folder-local',
    kind: 'folder',
    name: 'group-folder',
    projectId: null,
    path: '/tmp/group',
    branch: null,
    hostId: null
  },
  {
    id: 'ws-rt-direct',
    kind: 'worktree',
    name: 'mac-ws',
    projectId: null,
    path: '/Users/dev/app',
    branch: 'dev',
    hostId: 'runtime:env-no-ssh'
  }
]

describe('parseHostId', () => {
  test('parses local, null, ssh, runtime, legacy env prefixes, and unknown', () => {
    assert.deepEqual(parseHostId(null), { kind: 'local', hostId: 'local', hostSlug: 'local' })
    assert.deepEqual(parseHostId('local'), { kind: 'local', hostId: 'local', hostSlug: 'local' })
    assert.deepEqual(parseHostId('ssh:prod%2Deu'), {
      kind: 'ssh',
      hostId: 'ssh:prod%2Deu',
      hostSlug: 'prod-eu'
    })
    assert.deepEqual(parseHostId('runtime:env-123'), {
      kind: 'runtime',
      hostId: 'runtime:env-123',
      hostSlug: 'env-123'
    })
    assert.deepEqual(parseHostId('environment:legacy-1'), {
      kind: 'runtime',
      hostId: 'environment:legacy-1',
      hostSlug: 'legacy-1'
    })
    assert.deepEqual(parseHostId('custom:abc'), {
      kind: 'unknown',
      hostId: 'custom:abc',
      hostSlug: 'custom:abc'
    })
  })

  test('detects opaque internal Orca SSH target IDs and UUIDs', () => {
    assert.equal(isOpaqueInternalHostId('ssh-1735000000-ab12cd'), true)
    assert.equal(isOpaqueInternalHostId('550e8400-e29b-41d4-a716-446655440000'), true)
    assert.equal(isOpaqueInternalHostId('prod-eu'), false)
    assert.equal(isOpaqueInternalHostId('ubuntu@10.0.0.2'), false)
  })
})

describe('resolveActiveHost', () => {
  test('returns null when context is null', () => {
    assert.equal(
      resolveActiveHost({ context: null, workspaces, projects, catalog }),
      null
    )
  })

  test('resolves local workspace and unattached local folder workspace', () => {
    const local = resolveActiveHost({
      context: { workspaceId: 'ws-local', branch: 'main', displayName: 'main', terminals: [] },
      workspaces,
      projects,
      catalog
    })
    assert.equal(local?.kind, 'local')
    assert.equal(local?.displayLabel, 'local')

    const folderLocal = resolveActiveHost({
      context: { workspaceId: 'ws-folder-local', branch: '', displayName: 'group-folder', terminals: [] },
      workspaces,
      projects,
      catalog
    })
    assert.equal(folderLocal?.kind, 'local')
    assert.equal(folderLocal?.workspaceKind, 'folder')
  })

  test('resolves opaque ssh hostId via host catalog label', () => {
    const resolved = resolveActiveHost({
      context: { workspaceId: 'ws-ssh', branch: 'main', displayName: 'eu-main', terminals: [] },
      workspaces,
      projects,
      catalog
    })
    assert.equal(resolved?.kind, 'ssh')
    assert.equal(resolved?.displayLabel, 'prod-eu')
    assert.equal(resolved?.linkedSshTargetId, 'ssh-1735000000-ab12cd')
    assert.equal(resolved?.linkedSshName, 'prod-eu')
    assert.ok(resolved?.matchKeys.includes('ssh:ssh-1735000000-ab12cd'))
    assert.ok(resolved?.matchKeys.includes('prod-eu'))
  })

  test('falls back to project.list hostId for folder workspace with null hostId and links sshAccess', () => {
    const resolved = resolveActiveHost({
      context: {
        workspaceId: 'ws-folder-fallback',
        branch: '',
        displayName: 'stage-folder',
        terminals: []
      },
      workspaces,
      projects,
      catalog
    })
    assert.equal(resolved?.kind, 'runtime')
    assert.equal(resolved?.hostId, 'runtime:env-123')
    assert.equal(resolved?.displayLabel, 'staging-box')
    assert.equal(resolved?.linkedSshTargetId, 'ssh-1735000000-ab12cd')
    assert.equal(resolved?.linkedSshName, 'prod-eu')
    assert.ok(resolved?.matchKeys.includes('runtime:staging-box'))
    assert.ok(resolved?.matchKeys.includes('rt-abc'))
  })

  test('handles runtime workspace without SSH linkage', () => {
    const resolved = resolveActiveHost({
      context: { workspaceId: 'ws-rt-direct', branch: 'dev', displayName: 'mac-ws', terminals: [] },
      workspaces,
      projects,
      catalog
    })
    assert.equal(resolved?.kind, 'runtime')
    assert.equal(resolved?.displayLabel, 'paired-mac')
    assert.equal(resolved?.linkedSshTargetId, null)
    assert.equal(resolved?.linkedSshName, null)
  })

  test('avoids mislabeling missing workspaceId as local', () => {
    const resolved = resolveActiveHost({
      context: { workspaceId: 'ws-missing', branch: 'x', displayName: 'mystery', terminals: [] },
      workspaces,
      projects,
      catalog
    })
    assert.equal(resolved?.kind, 'unknown')
    assert.equal(resolved?.displayLabel, 'mystery')
  })

  test('uses workspace name instead of raw opaque ssh id when CLI catalog is absent', () => {
    const resolved = resolveActiveHost({
      context: { workspaceId: 'ws-ssh', branch: 'main', displayName: 'eu-main', terminals: [] },
      workspaces,
      projects,
      catalog: null
    })
    assert.equal(resolved?.kind, 'ssh')
    assert.equal(resolved?.displayLabel, 'eu-main')
    assert.equal(resolved?.linkedSshName, null)
  })

  test('resolves paired runtime workspace missing from workspace.list via profileState', () => {
    const profileState: ProfileState = {
      profileId: 'default',
      activeWorkspaceExecutionHostId: 'runtime:env-no-ssh',
      activeWorktreeId: 'identity:paired-wt',
      activeWorkspaceKey: null,
      sshTargets: []
    }
    const resolved = resolveActiveHost({
      context: {
        workspaceId: 'identity:paired-wt',
        branch: 'main',
        displayName: 'Orca remote time statusbar',
        terminals: []
      },
      workspaces, // does NOT contain identity:paired-wt
      projects,
      catalog,
      profileState,
      sshConfigAliases: ['paired-mac', 'other-box']
    })
    assert.equal(resolved?.kind, 'runtime')
    assert.equal(resolved?.hostId, 'runtime:env-no-ssh')
    assert.equal(resolved?.displayLabel, 'paired-mac')
    assert.equal(resolved?.envSelector, 'env-no-ssh')
    assert.equal(resolved?.sshConfigAlias, 'paired-mac')
  })

  test('uses profileState when context.workspaceId is undefined and attaches full sshTargets record', () => {
    const profileState: ProfileState = {
      profileId: 'default',
      activeWorkspaceExecutionHostId: 'ssh:ssh-1735000000-ab12cd',
      activeWorktreeId: null,
      activeWorkspaceKey: null,
      sshTargets: [
        {
          id: 'ssh-1735000000-ab12cd',
          label: 'Prod EU (Spaced)',
          host: '203.0.113.10',
          port: 2222,
          username: 'ubuntu'
        }
      ]
    }
    const resolved = resolveActiveHost({
      context: { branch: 'main', displayName: 'long-id-ws', terminals: [] },
      workspaces,
      projects,
      catalog: null,
      profileState
    })
    assert.equal(resolved?.kind, 'ssh')
    assert.equal(resolved?.displayLabel, 'Prod EU (Spaced)')
    assert.equal(resolved?.sshHost, '203.0.113.10')
    assert.equal(resolved?.sshPort, 2222)
    assert.equal(resolved?.sshUsername, 'ubuntu')

    const missingBoth = resolveActiveHost({
      context: { branch: 'main', displayName: 'no-id', terminals: [] },
      workspaces,
      projects,
      catalog: null,
      profileState: null
    })
    assert.equal(missingBoth?.kind, 'unknown')
  })
})

describe('SSH config aliases & cross-platform Orca CLI candidates', () => {
  test('parses non-wildcard Host aliases and skips comments, negations, and globs', () => {
    const content = `
      # comment
      Host * *.internal !bastion
      Host prod-eu prod-eu-v2 # inline comment
        HostName 203.0.113.10
      Host db?
      Host good_host.01
    `
    assert.deepEqual(parseSshConfigAliases(content), ['prod-eu', 'prod-eu-v2', 'good_host.01'])
  })

  test('includes macOS app-bundle and execPath-derived CLI paths', () => {
    const macCandidates = buildOrcaCliCandidates({
      platform: 'darwin',
      home: '/Users/alice',
      execPath: '/Applications/CustomOrca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
      env: { PATH: '/usr/bin' }
    })
    assert.ok(macCandidates.includes('/Applications/Orca.app/Contents/Resources/bin/orca'))
    assert.ok(macCandidates.includes('/Applications/Orca.app/Contents/Resources/bin/orca-ide'))
    assert.ok(macCandidates.includes('/Applications/CustomOrca.app/Contents/Resources/bin/orca'))
    assert.ok(macCandidates.includes('/opt/homebrew/bin/orca'))

    const winCandidates = buildOrcaCliCandidates({
      platform: 'win32',
      home: 'C:\\Users\\alice',
      execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\Orca\\Orca.exe',
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local', PATH: '' }
    })
    assert.ok(winCandidates.some((p) => p.includes('orca.exe')))
    assert.ok(winCandidates.some((p) => p.includes('orca.cmd')))
  })
})

describe('CLI JSON envelope parsing', () => {
  test('parses orca host list --json even with stray preamble text', () => {
    const stdout = `notice: loading\n${JSON.stringify({
      ok: true,
      result: {
        hosts: [
          {
            kind: 'ssh',
            id: 'ssh-1735000000-ab12cd',
            name: 'prod-eu',
            selector: '--host ssh:ssh-1735000000-ab12cd',
            connected: true
          }
        ]
      }
    })}`
    const parsed = parseHostListJson(stdout)
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].id, 'ssh-1735000000-ab12cd')
    assert.equal(parsed[0].name, 'prod-eu')
    assert.equal(parsed[0].connected, true)
  })

  test('parses orca environment list --json including sshAccess and orcadDeployment', () => {
    const stdout = JSON.stringify({
      ok: true,
      result: {
        environments: [
          {
            id: 'env-1',
            name: 'dev-box',
            runtimeId: 'rt-1',
            sshAccess: { sshTargetId: 'ssh-123' },
            orcadDeployment: { kind: 'ssh', sshTargetId: 'ssh-123' }
          }
        ]
      }
    })
    const parsed = parseEnvironmentListJson(stdout)
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].sshAccess?.sshTargetId, 'ssh-123')
    assert.equal(parsed[0].orcadDeployment?.kind, 'ssh')
  })
})
