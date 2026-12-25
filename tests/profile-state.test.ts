import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  loadProfileState,
  readProfileStateFromDb,
  resolveProfileDbCandidates
} from '../src/profile-state.ts'

async function createTempProfileDir(options: {
  profileId?: string
  indexProfileId?: string
  usePartsTable?: boolean
  wsDoc?: Record<string, unknown>
  wsParts?: Record<string, unknown>
  sshTargets?: unknown[]
  extraSecretDomain?: boolean
}): Promise<{ dir: string; dbPath: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'orca-rt-profile-'))
  const profileId = options.profileId ?? 'custom-profile'
  const profileDir = join(dir, 'profiles', profileId)
  mkdirSync(profileDir, { recursive: true })
  const dbPath = join(profileDir, 'profile-state.db')

  if (options.indexProfileId !== undefined) {
    writeFileSync(
      join(dir, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: options.indexProfileId }),
      'utf8'
    )
  }

  const sqlite = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void
      prepare(sql: string): { run(...params: unknown[]): void }
      close(): void
    }
  }
  const db = new sqlite.DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE profile_state_documents (
        domain TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
    `)
    if (options.usePartsTable !== false) {
      db.exec(`
        CREATE TABLE profile_state_document_parts (
          domain TEXT NOT NULL,
          part_key TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (domain, part_key)
        );
      `)
    }
    const insertDoc = db.prepare(
      'INSERT INTO profile_state_documents (domain, payload) VALUES (?, ?)'
    )
    if (options.wsDoc) {
      insertDoc.run('workspaceSession', JSON.stringify(options.wsDoc))
    }
    if (options.sshTargets) {
      insertDoc.run('sshTargets', JSON.stringify(options.sshTargets))
    }
    if (options.extraSecretDomain) {
      insertDoc.run('secrets', JSON.stringify({ apiToken: 'should-never-be-read' }))
    }
    if (options.usePartsTable !== false && options.wsParts) {
      const insertPart = db.prepare(
        'INSERT INTO profile_state_document_parts (domain, part_key, payload) VALUES (?, ?, ?)'
      )
      for (const [k, v] of Object.entries(options.wsParts)) {
        insertPart.run('workspaceSession', JSON.stringify([k]), JSON.stringify(v))
      }
    }
  } finally {
    db.close()
  }

  return { dir, dbPath }
}

describe('profile-state read-only SQLite reader', () => {
  test('prefers profile_state_document_parts over documents and sanitizes sshTargets fields', async () => {
    const { dir, dbPath } = await createTempProfileDir({
      profileId: 'work',
      indexProfileId: 'work',
      wsDoc: {
        activeWorkspaceExecutionHostId: 'local',
        activeWorktreeId: 'old-wt'
      },
      wsParts: {
        activeWorkspaceExecutionHostId: 'runtime:env-prod',
        activeWorktreeId: 'identity:abc',
        activeWorkspaceKey: 'ws-key-1'
      },
      sshTargets: [
        {
          id: 'ssh-1735000000-ab12cd',
          label: 'Prod EU Box',
          host: '203.0.113.10',
          port: 2222,
          username: 'deploy',
          configHost: 'prod-eu-alias',
          privateKey: 'MUST_NOT_BE_RETAINED'
        }
      ],
      extraSecretDomain: true
    })
    try {
      const state = await loadProfileState({ userDataDir: dir })
      assert.ok(state)
      assert.equal(state.profileId, 'work')
      assert.equal(state.activeWorkspaceExecutionHostId, 'runtime:env-prod')
      assert.equal(state.activeWorktreeId, 'identity:abc')
      assert.equal(state.activeWorkspaceKey, 'ws-key-1')
      assert.equal(state.sshTargets.length, 1)
      assert.deepEqual(state.sshTargets[0], {
        id: 'ssh-1735000000-ab12cd',
        label: 'Prod EU Box',
        host: '203.0.113.10',
        port: 2222,
        username: 'deploy',
        configHost: 'prod-eu-alias'
      })
      assert.equal('privateKey' in (state.sshTargets[0] as unknown as Record<string, unknown>), false)

      // Direct DB call works identically.
      const direct = await readProfileStateFromDb(dbPath, 'work')
      assert.equal(direct?.activeWorkspaceExecutionHostId, 'runtime:env-prod')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('falls back to profile_state_documents when document_parts table is absent', async () => {
    const { dir } = await createTempProfileDir({
      profileId: 'local-default',
      usePartsTable: false,
      wsDoc: {
        activeWorkspaceExecutionHostId: 'ssh:ssh-1735000000-zz9999',
        activeWorktreeId: 'wt-1'
      },
      sshTargets: [{ id: 'ssh-1735000000-zz9999', host: 'example.com', port: '2200' }]
    })
    try {
      const state = await loadProfileState({ userDataDir: dir })
      assert.equal(state?.profileId, 'local-default')
      assert.equal(state?.activeWorkspaceExecutionHostId, 'ssh:ssh-1735000000-zz9999')
      assert.equal(state?.sshTargets[0]?.port, 2200)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rejects path-traversal activeProfileId and returns null for missing directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-rt-profile-bad-'))
    try {
      writeFileSync(
        join(dir, 'orca-profile-index.json'),
        JSON.stringify({ activeProfileId: '../evil' }),
        'utf8'
      )
      assert.deepEqual(resolveProfileDbCandidates(dir), [])
      assert.equal(await loadProfileState({ userDataDir: dir }), null)
      assert.equal(await loadProfileState({ userDataDir: join(dir, 'missing') }), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
