import { assert, describe, test } from 'orca/testing'
import {
  REMOTE_PROBE_COMMAND,
  REMOTE_PROBE_MARKER_BEGIN,
  REMOTE_PROBE_MARKER_END,
  WINDOWS_PROBE_COMMAND,
  buildSshArgs,
  parseRemoteProbeOutput,
  probeHostClock,
  probePairedTerminalClock,
  resolveSshTarget,
  selectWorktreeSelector,
  validateSshPort,
  validateSshTarget,
  validateTerminalHandle
} from '../src/probe.ts'
import { DEFAULT_SETTINGS } from '../src/types.ts'
import type { ResolvedHost } from '../src/types.ts'

describe('SSH target validation & args builder', () => {
  test('accepts safe aliases, hostnames, user@host, and bracketed IPv6', () => {
    assert.equal(validateSshTarget('prod-eu'), 'prod-eu')
    assert.equal(validateSshTarget('ubuntu@prod.example.com'), 'ubuntu@prod.example.com')
    assert.equal(validateSshTarget('deploy_1@10.0.0.42'), 'deploy_1@10.0.0.42')
    assert.equal(validateSshTarget('[2001:db8::1]'), '[2001:db8::1]')
    assert.equal(validateSshTarget('root@[::1]'), 'root@[::1]')
  })

  test('rejects flag injection, whitespace, control chars, and shell metacharacters', () => {
    assert.equal(validateSshTarget('-oProxyCommand=id'), null)
    assert.equal(validateSshTarget('--help'), null)
    assert.equal(validateSshTarget('prod eu'), null)
    assert.equal(validateSshTarget(' prod'), null)
    assert.equal(validateSshTarget('prod\nwhoami'), null)
    assert.equal(validateSshTarget('prod;id'), null)
    assert.equal(validateSshTarget('prod$(id)'), null)
    assert.equal(validateSshTarget('user@host/path'), null)
    assert.equal(validateSshTarget(''), null)
  })

  test('buildSshArgs always uses BatchMode, LogLevel=ERROR, -T, optional -p, and -- before target', () => {
    const args = buildSshArgs('ubuntu@prod.example.com', 7)
    assert.deepEqual(args, [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=7',
      '-o',
      'LogLevel=ERROR',
      '-T',
      '--',
      'ubuntu@prod.example.com',
      REMOTE_PROBE_COMMAND
    ])
    const portArgs = buildSshArgs('deploy@203.0.113.10', 5, 2222)
    assert.deepEqual(portArgs, [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      '-o',
      'LogLevel=ERROR',
      '-T',
      '-p',
      '2222',
      '--',
      'deploy@203.0.113.10',
      REMOTE_PROBE_COMMAND
    ])
    assert.equal(buildSshArgs('deploy@203.0.113.10', 5, 22).includes('-p'), false)
    assert.throws(() => buildSshArgs('-oProxyCommand=touch /tmp/pwn', 5))
    assert.throws(() => validateSshPort(0))
    assert.throws(() => validateSshPort(70000))
    assert.throws(() => validateSshPort(22.5))
  })
})

describe('remote probe output parser', () => {
  test('computes RTT-midpoint clockOffsetMs with millisecond epoch', () => {
    const started = Date.UTC(2026, 0, 15, 12, 0, 0, 0)
    const finished = Date.UTC(2026, 0, 15, 12, 0, 0, 400) // midpoint = .200
    const remoteMs = Date.UTC(2026, 0, 15, 12, 0, 2, 700) // +2500ms ahead of midpoint
    const out = `EPOCH=${remoteMs}\nMS=1\nOFFSET=-0800\nABBR=PST\nTZ=America/Los_Angeles\n`
    const parsed = parseRemoteProbeOutput(out, 'ssh:la', started, finished)
    assert.equal(parsed.ok, true)
    if (parsed.ok) {
      assert.equal(parsed.snapshot.clockOffsetMs, 2500)
      assert.equal(parsed.snapshot.ianaTimeZone, 'America/Los_Angeles')
      assert.equal(parsed.snapshot.utcOffsetMinutes, -480)
      assert.equal(parsed.snapshot.tzAbbr, 'PST')
      assert.equal(parsed.snapshot.source, 'ssh')
    }
  })

  test('centers second-resolution epoch fallback (+500ms) and handles missing IANA zone', () => {
    const started = Date.UTC(2026, 0, 15, 12, 0, 0, 0)
    const finished = Date.UTC(2026, 0, 15, 12, 0, 0, 0)
    const secEpoch = Math.floor(started / 1000) * 1000
    const out = `EPOCH=${secEpoch}\nMS=0\nOFFSET=+0530\nABBR=IST\nTZ=Invalid/Zone\n`
    const parsed = parseRemoteProbeOutput(out, 'ssh:in', started, finished)
    assert.equal(parsed.ok, true)
    if (parsed.ok) {
      assert.equal(parsed.snapshot.clockOffsetMs, 500)
      assert.equal(parsed.snapshot.ianaTimeZone, null)
      assert.equal(parsed.snapshot.utcOffsetMinutes, 330)
      assert.equal(parsed.snapshot.tzAbbr, 'IST')
    }
  })

  test('fails cleanly when epoch or timezone/offset is missing', () => {
    const res1 = parseRemoteProbeOutput('OFFSET=+0000\nTZ=UTC\n', 'ssh:x', 0, 0)
    assert.equal(res1.ok, false)
    const res2 = parseRemoteProbeOutput(`EPOCH=${Date.UTC(2026, 0, 1)}\nMS=1\n`, 'ssh:x', 0, 0)
    assert.equal(res2.ok, false)
  })

  test('ignores PTY echo, ANSI escapes, CR, and falls back from bogus ENV_TZ to valid SYS_TZ', () => {
    // Confirm the command string itself does not contain literal begin/end markers.
    assert.equal(REMOTE_PROBE_COMMAND.includes(REMOTE_PROBE_MARKER_BEGIN), false)
    assert.equal(REMOTE_PROBE_COMMAND.includes(REMOTE_PROBE_MARKER_END), false)

    const started = Date.UTC(2026, 0, 15, 12, 0, 0, 0)
    const finished = Date.UTC(2026, 0, 15, 12, 0, 0, 200)
    const remoteMs = Date.UTC(2026, 0, 15, 12, 0, 1, 100)
    const ptyOutput = [
      `\x1b[32mdev@box:~$\x1b[0m ${REMOTE_PROBE_COMMAND}; exit\r`,
      `\x1b]0;Remote Time Sync\x07${REMOTE_PROBE_MARKER_BEGIN}\r`,
      `EPOCH=${remoteMs}\r`,
      `MS=1\r`,
      `OFFSET=-0500\r`,
      `ABBR=EST\r`,
      `ENV_TZ=bogus_tz_value\r`,
      `SYS_TZ=America/New_York\r`,
      `${REMOTE_PROBE_MARKER_END}\r`,
      `logout\r`
    ].join('\n')
    const parsed = parseRemoteProbeOutput(ptyOutput, 'runtime:box', started, finished, 'terminal')
    assert.equal(parsed.ok, true)
    if (parsed.ok) {
      assert.equal(parsed.snapshot.source, 'terminal')
      assert.equal(parsed.snapshot.ianaTimeZone, 'America/New_York')
      assert.equal(parsed.snapshot.utcOffsetMinutes, -300)
      assert.equal(parsed.snapshot.clockOffsetMs, 1000)
    }
  })
})

describe('layered probeHostClock & resolveSshTarget', () => {
  test('never passes opaque internal ssh target id directly to ssh', () => {
    const opaqueHost: ResolvedHost = {
      kind: 'ssh',
      hostId: 'ssh:ssh-1735000000-ab12cd',
      hostSlug: 'ssh-1735000000-ab12cd',
      displayLabel: 'eu-api',
      matchKeys: ['ssh:ssh-1735000000-ab12cd', 'ssh-1735000000-ab12cd', 'eu-api']
    }
    assert.deepEqual(resolveSshTarget(opaqueHost, DEFAULT_SETTINGS), {
      target: null,
      port: null,
      source: 'none'
    })
  })

  test('resolves spaced-label ssh target using profile-state user, host, and non-default port', () => {
    const host: ResolvedHost = {
      kind: 'ssh',
      hostId: 'ssh:ssh-1735000000-ab12cd',
      hostSlug: 'ssh-1735000000-ab12cd',
      displayLabel: 'My Prod Server',
      matchKeys: ['ssh:ssh-1735000000-ab12cd', 'My Prod Server'],
      linkedSshTargetId: 'ssh-1735000000-ab12cd',
      linkedSshName: 'My Prod Server',
      sshHost: '203.0.113.10',
      sshPort: 2222,
      sshUsername: 'deploy'
    }
    assert.deepEqual(resolveSshTarget(host, DEFAULT_SETTINGS), {
      target: 'deploy@203.0.113.10',
      port: 2222,
      source: 'profile'
    })
  })

  test('prefers hostSshMap override over catalog SSH label and supports ~/.ssh/config alias', () => {
    const host: ResolvedHost = {
      kind: 'runtime',
      hostId: 'runtime:env-1',
      hostSlug: 'env-1',
      displayLabel: 'prod',
      matchKeys: ['runtime:env-1', 'env-1', 'prod'],
      linkedSshTargetId: 'ssh-1',
      linkedSshName: 'catalog-alias'
    }
    assert.deepEqual(
      resolveSshTarget(host, {
        ...DEFAULT_SETTINGS,
        hostSshMap: 'runtime:env-1=deploy@prod.internal'
      }),
      { target: 'deploy@prod.internal', port: null, source: 'map' }
    )
    assert.deepEqual(resolveSshTarget(host, DEFAULT_SETTINGS), {
      target: 'catalog-alias',
      port: null,
      source: 'catalog'
    })

    const aliasOnly: ResolvedHost = {
      kind: 'runtime',
      hostId: 'runtime:env-2',
      hostSlug: 'env-2',
      displayLabel: 'eu-box',
      matchKeys: ['runtime:env-2', 'env-2', 'eu-box'],
      sshConfigAlias: 'eu-box'
    }
    assert.deepEqual(resolveSshTarget(aliasOnly, DEFAULT_SETTINGS), {
      target: 'eu-box',
      port: null,
      source: 'ssh-config'
    })
  })

  test('uses hostTimezones override without invoking ssh', async () => {
    let sshCalled = false
    const host: ResolvedHost = {
      kind: 'runtime',
      hostId: 'runtime:env-no-ssh',
      hostSlug: 'env-no-ssh',
      displayLabel: 'mac',
      matchKeys: ['runtime:env-no-ssh', 'env-no-ssh', 'mac']
    }
    const res = await probeHostClock({
      host,
      settings: { ...DEFAULT_SETTINGS, hostTimezones: 'runtime:env-no-ssh=Asia/Tokyo' },
      nowMs: () => Date.UTC(2026, 0, 15, 0, 0, 0),
      runSsh: async () => {
        sshCalled = true
        return { stdout: '', stderr: '' }
      }
    })
    assert.equal(sshCalled, false)
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.snapshot.source, 'override')
      assert.equal(res.snapshot.ianaTimeZone, 'Asia/Tokyo')
    }
  })

  test('returns unconfigured for unmapped runtime host when paired terminal probe is disabled', async () => {
    const runtimeHost: ResolvedHost = {
      kind: 'runtime',
      hostId: 'runtime:box',
      hostSlug: 'box',
      displayLabel: 'box',
      matchKeys: ['runtime:box', 'box']
    }
    const unconfigured = await probeHostClock({
      host: runtimeHost,
      settings: { ...DEFAULT_SETTINGS, allowPairedTerminalProbe: false }
    })
    assert.equal(unconfigured.ok, false)
    if (!unconfigured.ok) {
      assert.equal(unconfigured.reason, 'unconfigured')
    }

    const unsafe = await probeHostClock({
      host: runtimeHost,
      settings: { ...DEFAULT_SETTINGS, hostSshMap: 'runtime:box=-oProxyCommand=id' }
    })
    assert.equal(unsafe.ok, false)
    if (!unsafe.ok) {
      assert.equal(unsafe.reason, 'invalid_target')
    }
  })
})

describe('paired terminal probe lifecycle (Layer 4)', () => {
  test('keeps REMOTE_PROBE_COMMAND under 512 bytes and validates terminal handles', () => {
    assert.ok(
      Buffer.byteLength(REMOTE_PROBE_COMMAND, 'utf8') < 512,
      `command bytes: ${Buffer.byteLength(REMOTE_PROBE_COMMAND, 'utf8')}`
    )
    assert.equal(validateTerminalHandle('term_42'), 'term_42')
    assert.equal(validateTerminalHandle('-rf'), null)
    assert.equal(validateTerminalHandle('--help'), null)
    assert.equal(validateTerminalHandle('bad handle'), null)
    assert.equal(validateTerminalHandle(''), null)
  })

  test('selectWorktreeSelector formats identity, folder, raw id, and fallback safely', () => {
    assert.equal(selectWorktreeSelector('identity:abc'), 'identity:abc')
    assert.equal(selectWorktreeSelector('folder:f1'), 'folder:f1')
    assert.equal(selectWorktreeSelector('repo-1::/srv/app'), 'id:repo-1::/srv/app')
    assert.equal(selectWorktreeSelector('plain-id'), 'active')
    assert.equal(selectWorktreeSelector(undefined), 'active')
  })

  test('polls terminal read until ORCA_RT_END (no ; exit), retries active on selector_not_found, and closes --tab', async () => {
    const calls: string[][] = []
    const now = Date.UTC(2026, 0, 15, 12, 0, 0)
    let createAttempt = 0
    let readAttempt = 0
    const res = await probePairedTerminalClock({
      host: {
        kind: 'runtime',
        hostId: 'runtime:env-mac',
        hostSlug: 'env-mac',
        displayLabel: 'paired-mac',
        matchKeys: ['runtime:env-mac'],
        envSelector: 'env-mac',
        workspaceId: 'repo-1::/srv/app'
      },
      timeoutMs: 8000,
      nowMs: () => now,
      sleepMs: async () => {},
      runCliJson: async (args) => {
        calls.push(args)
        if (args[1] === 'create') {
          createAttempt += 1
          if (createAttempt === 1) {
            throw new Error('selector_not_found: worktree missing')
          }
          return { ok: true, result: { terminal: { handle: 'term_42' } } }
        }
        if (args[1] === 'read') {
          readAttempt += 1
          if (readAttempt === 1) {
            return { ok: true, result: { terminal: { tail: [] } } }
          }
          return {
            ok: true,
            result: {
              terminal: {
                tail: [
                  REMOTE_PROBE_MARKER_BEGIN,
                  `EPOCH=${now}`,
                  'MS=1',
                  'OFFSET=+0900',
                  'ABBR=JST',
                  'ENV_TZ=',
                  'SYS_TZ=Asia/Tokyo',
                  REMOTE_PROBE_MARKER_END
                ]
              }
            }
          }
        }
        return { ok: true }
      }
    })
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.snapshot.source, 'terminal')
      assert.equal(res.snapshot.ianaTimeZone, 'Asia/Tokyo')
    }
    assert.equal(calls.length, 5)
    assert.equal(calls[0][5], 'id:repo-1::/srv/app')
    assert.equal(calls[1][5], 'active')
    // Must NEVER append `; exit` (would kill PTY before output is read).
    const cmdIdx = calls[1].indexOf('--command')
    assert.equal(calls[1][cmdIdx + 1], REMOTE_PROBE_COMMAND)
    assert.equal(calls[2][1], 'read')
    assert.equal(calls[3][1], 'read')
    assert.deepEqual(calls[4], [
      'terminal',
      'close',
      '--environment',
      'env-mac',
      '--terminal',
      'term_42',
      '--tab',
      '--json'
    ])
  })

  test('rejects unsafe terminal handle starting with - without calling read/close', async () => {
    const calls: string[][] = []
    const res = await probePairedTerminalClock({
      host: {
        kind: 'runtime',
        hostId: 'runtime:env-bad',
        hostSlug: 'env-bad',
        displayLabel: 'env-bad',
        matchKeys: ['runtime:env-bad'],
        envSelector: 'env-bad'
      },
      timeoutMs: 8000,
      nowMs: () => Date.UTC(2026, 0, 15, 12, 0, 0),
      runCliJson: async (args) => {
        calls.push(args)
        return { ok: true, result: { terminal: { handle: '-oProxyCommand=id' } } }
      }
    })
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.reason, 'terminal_failed')
    }
    assert.equal(calls.length, 1)
  })

  test('falls back without --shell on win32 when host refuses --shell flag', async () => {
    const calls: string[][] = []
    const now = Date.UTC(2026, 0, 15, 12, 0, 0)
    const res = await probePairedTerminalClock({
      host: {
        kind: 'runtime',
        hostId: 'runtime:env-win',
        hostSlug: 'env-win',
        displayLabel: 'win-box',
        matchKeys: ['runtime:env-win'],
        envSelector: 'env-win',
        envPlatform: 'win32'
      },
      timeoutMs: 8000,
      nowMs: () => now,
      sleepMs: async () => {},
      runCliJson: async (args) => {
        calls.push(args)
        if (args[1] === 'create') {
          if (args.includes('--shell')) {
            throw new Error('unsupported --shell on older host')
          }
          return { ok: true, result: { terminal: { handle: 'term_win' } } }
        }
        if (args[1] === 'read') {
          return {
            ok: true,
            result: {
              terminal: {
                tail: [
                  REMOTE_PROBE_MARKER_BEGIN,
                  `EPOCH=${now}`,
                  'MS=1',
                  'OFFSET=-0800',
                  'ABBR=UTC-8',
                  'SYS_TZ=Pacific Standard Time',
                  REMOTE_PROBE_MARKER_END
                ]
              }
            }
          }
        }
        return { ok: true }
      }
    })
    assert.equal(res.ok, true)
    assert.ok(calls[0].includes('--shell'))
    assert.equal(calls[1].includes('--shell'), false)
    assert.equal(calls[1][calls[1].indexOf('--command') + 1], WINDOWS_PROBE_COMMAND)
  })

  test('always calls close --tab even when read throws or signal aborts', async () => {
    const calls: { args: string[]; aborted: boolean }[] = []
    const controller = new AbortController()
    const res = await probePairedTerminalClock({
      host: {
        kind: 'runtime',
        hostId: 'runtime:env-fail',
        hostSlug: 'env-fail',
        displayLabel: 'env-fail',
        matchKeys: ['runtime:env-fail'],
        envSelector: 'env-fail'
      },
      timeoutMs: 8000,
      signal: controller.signal,
      nowMs: () => Date.UTC(2026, 0, 15, 12, 0, 0),
      sleepMs: async () => {},
      runCliJson: async (args, opts) => {
        calls.push({ args, aborted: Boolean(opts?.signal?.aborted) })
        if (args[1] === 'create') {
          return { ok: true, result: { terminal: { handle: 'term_99' } } }
        }
        if (args[1] === 'read') {
          controller.abort()
          const abortErr = new Error('aborted')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        return { ok: true }
      }
    })
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.reason, 'aborted')
    }
    const closeCall = calls[calls.length - 1]
    assert.equal(closeCall.args[1], 'close')
    assert.ok(closeCall.args.includes('--tab'))
    assert.equal(closeCall.aborted, false)
  })
})
