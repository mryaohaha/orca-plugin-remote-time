import { assert, describe, test } from 'orca/testing'
import {
  REMOTE_PROBE_COMMAND,
  buildSshArgs,
  parseRemoteProbeOutput,
  probeHostClock,
  resolveSshTarget,
  validateSshTarget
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

  test('buildSshArgs always uses BatchMode, LogLevel=ERROR, -T, and -- before target', () => {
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
    assert.throws(() => buildSshArgs('-oProxyCommand=touch /tmp/pwn', 5))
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
      source: 'none'
    })
  })

  test('prefers hostSshMap override over catalog SSH label', () => {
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
      { target: 'deploy@prod.internal', source: 'map' }
    )
    assert.deepEqual(resolveSshTarget(host, DEFAULT_SETTINGS), {
      target: 'catalog-alias',
      source: 'catalog'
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

  test('returns unconfigured for unmapped runtime host and invalid_target for unsafe hostSshMap', async () => {
    const runtimeHost: ResolvedHost = {
      kind: 'runtime',
      hostId: 'runtime:box',
      hostSlug: 'box',
      displayLabel: 'box',
      matchKeys: ['runtime:box', 'box']
    }
    const unconfigured = await probeHostClock({ host: runtimeHost, settings: DEFAULT_SETTINGS })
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
