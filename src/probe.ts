import { execFile } from 'node:child_process'
import { isOpaqueInternalHostId, runOrcaCliJson } from './host-resolver.ts'
import { findMappingEntry, isValidIanaTimeZone, parseTimezoneSpec, parseUtcOffsetMinutes } from './time.ts'
import type {
  ClockSnapshot,
  PluginSettings,
  ProbeResult,
  ResolvedHost
} from './types.ts'

export const REMOTE_PROBE_MARKER_BEGIN = 'ORCA_RT_BEGIN'
export const REMOTE_PROBE_MARKER_END = 'ORCA_RT_END'

// Single-line POSIX probe command with zero nested single quotes and split markers so PTY
// command echo never matches ORCA_RT_BEGIN/ORCA_RT_END. Emits ENV_TZ and SYS_TZ separately so
// a bogus $TZ cannot mask a valid system IANA timezone.
export const REMOTE_PROBE_COMMAND =
  'sh -c \'e=$(date +%s%3N 2>/dev/null); m=1; case "$e" in ""|*[!0-9]*) e="$(date +%s)000"; m=0 ;; esac; z=$(date +%z 2>/dev/null || true); Z=$(date +%Z 2>/dev/null || true); env_tz=""; if [ -n "${TZ:-}" ]; then c="${TZ#:}"; case "$c" in /*) ;; *) env_tz="$c" ;; esac; fi; sys_tz=""; if [ -L /etc/localtime ]; then l=$(readlink /etc/localtime 2>/dev/null || true); case "$l" in */zoneinfo/*) sys_tz="${l#*/zoneinfo/}" ;; esac; fi; if [ -z "$sys_tz" ] && [ -f /etc/timezone ]; then sys_tz=$(head -n 1 /etc/timezone 2>/dev/null || true); fi; if [ -z "$sys_tz" ] && command -v timedatectl >/dev/null 2>&1; then sys_tz=$(timedatectl show -p Timezone --value 2>/dev/null || true); fi; printf "%s%s\\n" "ORCA_RT" "_BEGIN"; printf "EPOCH=%s\\nMS=%s\\nOFFSET=%s\\nABBR=%s\\nENV_TZ=%s\\nSYS_TZ=%s\\n" "$e" "$m" "$z" "$Z" "$env_tz" "$sys_tz"; printf "%s%s\\n" "ORCA_RT" "_END"\''

export const WINDOWS_PROBE_COMMAND =
  'powershell -NoProfile -NonInteractive -Command "$n=[DateTimeOffset]::Now; $o=$n.Offset; $s=if($o -lt [TimeSpan]::Zero){\x27-\x27}else{\x27+\x27}; $a=$o.Duration(); $z=\x27{0}{1:00}{2:00}\x27 -f $s,[math]::Floor($a.TotalHours),$a.Minutes; Write-Output (\x27ORCA_RT\x27+\x27_BEGIN\x27); Write-Output (\x27EPOCH=\x27+$n.ToUnixTimeMilliseconds()); Write-Output \x27MS=1\x27; Write-Output (\x27OFFSET=\x27+$z); Write-Output (\x27ABBR=\x27+$z); Write-Output (\x27SYS_TZ=\x27+[TimeZoneInfo]::Local.Id); Write-Output (\x27ORCA_RT\x27+\x27_END\x27)"'

// Strict SSH destination allowlist: optional user@ prefix plus hostname/alias or bracketed IPv6.
const SSH_TARGET_RE =
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]*@)?(?:[A-Za-z0-9][A-Za-z0-9._-]*|\[[0-9A-Fa-f:]+\])$/
const SSH_USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SSH_HOST_ONLY_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|\[[0-9A-Fa-f:]+\])$/
const SSH_TARGET_MAX_LENGTH = 255
const SSH_MAX_BUFFER_BYTES = 16 * 1024
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1)
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1)
const TERMINAL_CLOSE_TIMEOUT_MS = 3_000

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g

export function stripAnsiAndCr(input: string): string {
  return input
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r/g, '')
}

export function validateSshTarget(target: string): string | null {
  if (!target || target !== target.trim() || target.length > SSH_TARGET_MAX_LENGTH) {
    return null
  }
  if (target.startsWith('-')) {
    return null
  }
  if (/[\s\x00-\x1f\x7f]/.test(target)) {
    return null
  }
  if (!SSH_TARGET_RE.test(target)) {
    return null
  }
  return target
}

export function validateSshPort(port: number | null | undefined): number | null {
  if (port === null || port === undefined) {
    return null
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Refusing invalid SSH port: ${String(port)}`)
  }
  return port
}

export function buildSshArgs(
  target: string,
  sshTimeoutSeconds: number,
  port?: number | null
): string[] {
  const safeTarget = validateSshTarget(target)
  if (!safeTarget) {
    throw new Error(`Refusing unsafe SSH target: ${JSON.stringify(target)}`)
  }
  const safePort = validateSshPort(port)
  const timeout = Math.max(2, Math.min(30, Math.round(sshTimeoutSeconds)))
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${timeout}`,
    '-o',
    'LogLevel=ERROR',
    '-T'
  ]
  if (safePort !== null && safePort !== 22) {
    args.push('-p', String(safePort))
  }
  args.push('--', safeTarget, REMOTE_PROBE_COMMAND)
  return args
}

function buildTargetFromProfileRecord(host: ResolvedHost): {
  target: string | null
  port: number | null
  invalidRaw?: string
} {
  let safePort: number | null = null
  if (host.sshPort !== null && host.sshPort !== undefined) {
    try {
      safePort = validateSshPort(host.sshPort)
    } catch {
      return { target: null, port: null, invalidRaw: String(host.sshPort) }
    }
  }

  if (host.sshConfigHost) {
    const valid = validateSshTarget(host.sshConfigHost)
    if (valid) {
      return { target: valid, port: safePort !== null && safePort !== 22 ? safePort : null }
    }
  }

  if (host.sshHost) {
    const rawHost = host.sshHost.trim()
    if (!rawHost || rawHost.startsWith('-') || !SSH_HOST_ONLY_RE.test(rawHost)) {
      return { target: null, port: null, invalidRaw: rawHost }
    }
    if (host.sshUsername) {
      const rawUser = host.sshUsername.trim()
      if (!SSH_USER_RE.test(rawUser)) {
        return { target: null, port: null, invalidRaw: `${rawUser}@${rawHost}` }
      }
      const combined = `${rawUser}@${rawHost}`
      const valid = validateSshTarget(combined)
      if (valid) {
        return { target: valid, port: safePort !== null && safePort !== 22 ? safePort : null }
      }
      return { target: null, port: null, invalidRaw: combined }
    }
    const valid = validateSshTarget(rawHost)
    if (valid) {
      return { target: valid, port: safePort !== null && safePort !== 22 ? safePort : null }
    }
    return { target: null, port: null, invalidRaw: rawHost }
  }

  return { target: null, port: null }
}

export interface SshTargetResolution {
  target: string | null
  port: number | null
  invalidRaw?: string
  source: 'map' | 'profile' | 'catalog' | 'ssh-config' | 'slug' | 'none'
}

export function resolveSshTarget(
  host: ResolvedHost,
  settings: PluginSettings
): SshTargetResolution {
  const mapped = findMappingEntry(settings.hostSshMap, host.matchKeys)
  if (mapped) {
    const valid = validateSshTarget(mapped.value)
    if (!valid) {
      return { target: null, port: null, invalidRaw: mapped.value, source: 'map' }
    }
    return { target: valid, port: null, source: 'map' }
  }

  if (host.kind === 'ssh' || host.linkedSshTargetId) {
    const fromProfile = buildTargetFromProfileRecord(host)
    if (fromProfile.target) {
      return { target: fromProfile.target, port: fromProfile.port, source: 'profile' }
    }
    if (fromProfile.invalidRaw) {
      return { target: null, port: null, invalidRaw: fromProfile.invalidRaw, source: 'profile' }
    }
    if (host.linkedSshName) {
      const valid = validateSshTarget(host.linkedSshName)
      if (valid && !isOpaqueInternalHostId(valid)) {
        return { target: valid, port: null, source: 'catalog' }
      }
    }
  }

  if (host.kind === 'runtime' && host.sshConfigAlias) {
    const valid = validateSshTarget(host.sshConfigAlias)
    if (valid) {
      return { target: valid, port: null, source: 'ssh-config' }
    }
  }

  if (host.kind === 'ssh' && !isOpaqueInternalHostId(host.hostSlug)) {
    const valid = validateSshTarget(host.hostSlug)
    if (valid) {
      return { target: valid, port: null, source: 'slug' }
    }
    return { target: null, port: null, invalidRaw: host.hostSlug, source: 'slug' }
  }

  return { target: null, port: null, source: 'none' }
}

function extractMarkedBlock(cleaned: string): string {
  const endIdx = cleaned.lastIndexOf(REMOTE_PROBE_MARKER_END)
  if (endIdx < 0) {
    return cleaned
  }
  const beginIdx = cleaned.lastIndexOf(REMOTE_PROBE_MARKER_BEGIN, endIdx)
  if (beginIdx < 0) {
    return cleaned
  }
  return cleaned.slice(beginIdx + REMOTE_PROBE_MARKER_BEGIN.length, endIdx)
}

export function parseRemoteProbeOutput(
  stdout: string,
  hostId: string,
  startedAtMs: number,
  finishedAtMs: number,
  source: 'ssh' | 'terminal' = 'ssh'
): ProbeResult {
  const cleaned = stripAnsiAndCr(stdout)
  const block = extractMarkedBlock(cleaned)
  const fields: Record<string, string> = {}
  for (const line of block.split('\n')) {
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim().toUpperCase()
    const value = line.slice(eqIndex + 1).trim()
    if (key) {
      fields[key] = value
    }
  }

  const epochRaw = fields.EPOCH ?? ''
  if (!/^\d{10,16}$/.test(epochRaw)) {
    return {
      ok: false,
      reason: 'parse_error',
      message: 'Remote probe returned no valid epoch timestamp.'
    }
  }

  const rawNum = Number(epochRaw)
  const isMilliseconds =
    fields.MS === '1' || (fields.MS === undefined && epochRaw.length >= 13)
  const remoteEpochMs = epochRaw.length <= 10 ? rawNum * 1000 : rawNum

  if (
    !Number.isFinite(remoteEpochMs) ||
    remoteEpochMs < MIN_VALID_EPOCH_MS ||
    remoteEpochMs > MAX_VALID_EPOCH_MS
  ) {
    return {
      ok: false,
      reason: 'parse_error',
      message: 'Remote probe epoch timestamp is out of expected range.'
    }
  }

  const centeredRemoteMs = isMilliseconds ? remoteEpochMs : remoteEpochMs + 500
  const midpointLocalMs = (startedAtMs + finishedAtMs) / 2
  const clockOffsetMs = Math.round(centeredRemoteMs - midpointLocalMs)

  const utcOffsetMinutes = fields.OFFSET ? parseUtcOffsetMinutes(fields.OFFSET) : null

  // Pick the first valid IANA timezone from ENV_TZ, SYS_TZ, or legacy TZ.
  let ianaTimeZone: string | null = null
  for (const candidateKey of ['ENV_TZ', 'SYS_TZ', 'TZ'] as const) {
    const rawCandidate = fields[candidateKey]?.replace(/^:/, '').trim() ?? ''
    if (rawCandidate && isValidIanaTimeZone(rawCandidate)) {
      ianaTimeZone = rawCandidate
      break
    }
  }

  const tzAbbr = fields.ABBR ? fields.ABBR.trim() || null : null

  if (!ianaTimeZone && utcOffsetMinutes === null) {
    return {
      ok: false,
      reason: 'parse_error',
      message: 'Remote probe returned neither a valid IANA timezone nor UTC offset.'
    }
  }

  return {
    ok: true,
    snapshot: {
      hostId,
      ianaTimeZone,
      utcOffsetMinutes,
      tzAbbr,
      clockOffsetMs,
      syncedAtMs: Math.round(finishedAtMs),
      source
    }
  }
}

export function createLocalClockSnapshot(nowMs: number, hostId = 'local'): ClockSnapshot {
  let ianaTimeZone: string | null = null
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (resolved && isValidIanaTimeZone(resolved)) {
      ianaTimeZone = resolved
    }
  } catch {
    ianaTimeZone = null
  }
  const utcOffsetMinutes = -new Date(nowMs).getTimezoneOffset()
  return {
    hostId,
    ianaTimeZone,
    utcOffsetMinutes: utcOffsetMinutes === 0 ? 0 : utcOffsetMinutes,
    tzAbbr: null,
    clockOffsetMs: 0,
    syncedAtMs: Math.round(nowMs),
    source: 'local'
  }
}

export function selectWorktreeSelector(workspaceId: string | undefined): string {
  if (!workspaceId) return 'active'
  const trimmed = workspaceId.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return 'active'
  }
  if (trimmed.startsWith('identity:') || trimmed.startsWith('folder:')) {
    return trimmed
  }
  if (trimmed.includes('::')) {
    return `id:${trimmed}`
  }
  return 'active'
}

function validateEnvSelector(selector: string | null | undefined): string | null {
  if (!selector) return null
  const trimmed = selector.trim()
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith('-')) {
    return null
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return null
  }
  return trimmed
}

export interface ExecSshResult {
  stdout: string
  stderr: string
}

export type SshRunner = (
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal }
) => Promise<ExecSshResult>

export type CliJsonRunner = (
  args: string[],
  options?: { signal?: AbortSignal; timeoutMs?: number }
) => Promise<unknown>

export const defaultSshRunner: SshRunner = (args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      'ssh',
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: SSH_MAX_BUFFER_BYTES,
        shell: false,
        windowsHide: true,
        signal: options.signal
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean }
          enriched.stderr = String(stderr ?? '')
          reject(enriched)
          return
        }
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '')
        })
      }
    )
  })

function isSelectorNotFoundError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err)
  const stderr =
    err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: unknown }).stderr ?? '') : ''
  const stdout =
    err && typeof err === 'object' && 'stdout' in err ? String((err as { stdout?: unknown }).stdout ?? '') : ''
  const combined = `${text} ${stderr} ${stdout}`.toLowerCase()
  return combined.includes('selector_not_found') || combined.includes('worktree not found')
}

export async function probePairedTerminalClock(options: {
  host: ResolvedHost
  timeoutMs: number
  signal?: AbortSignal
  nowMs: () => number
  runCliJson: CliJsonRunner
}): Promise<ProbeResult> {
  const { host, timeoutMs, signal, nowMs, runCliJson } = options
  const envSelector = validateEnvSelector(host.envSelector ?? host.hostSlug)
  if (!envSelector) {
    return {
      ok: false,
      reason: 'invalid_target',
      message: 'Unsafe or missing paired environment selector.'
    }
  }

  const probeCommand =
    host.envPlatform === 'win32'
      ? `${WINDOWS_PROBE_COMMAND}; exit`
      : `${REMOTE_PROBE_COMMAND}; exit`
  const wtSelector = selectWorktreeSelector(host.workspaceId)
  const createArgs = (selector: string): string[] => [
    'terminal',
    'create',
    '--environment',
    envSelector,
    '--worktree',
    selector,
    '--title',
    'Remote Time Sync',
    '--command',
    probeCommand,
    '--json'
  ]

  const startedAtMs = nowMs()
  let createResp: unknown
  try {
    createResp = await runCliJson(createArgs(wtSelector), { signal, timeoutMs })
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
    }
    if (wtSelector !== 'active' && isSelectorNotFoundError(err)) {
      try {
        createResp = await runCliJson(createArgs('active'), { signal, timeoutMs })
      } catch (retryErr) {
        if (signal?.aborted || (retryErr instanceof Error && retryErr.name === 'AbortError')) {
          return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
        }
        return {
          ok: false,
          reason: 'terminal_failed',
          message: `Paired terminal probe failed to start: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`
        }
      }
    } else {
      return {
        ok: false,
        reason: 'terminal_failed',
        message: `Paired terminal probe failed to start: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  const terminalObj = (createResp as { result?: { terminal?: { handle?: unknown } } } | null)
    ?.result?.terminal
  const handle = typeof terminalObj?.handle === 'string' ? terminalObj.handle.trim() : ''
  if (!handle) {
    return {
      ok: false,
      reason: 'terminal_failed',
      message: 'Paired terminal probe did not return a terminal handle.'
    }
  }

  try {
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
    }
    const waitMs = Math.max(2_000, Math.min(30_000, timeoutMs))
    try {
      await runCliJson(
        [
          'terminal',
          'wait',
          '--environment',
          envSelector,
          '--terminal',
          handle,
          '--for',
          'exit',
          '--timeout-ms',
          String(waitMs),
          '--json'
        ],
        { signal, timeoutMs: waitMs + 2_000 }
      )
    } catch {
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
      }
      // Continue to read once in case the probe printed its markers before wait timed out.
    }

    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
    }

    const readResp = await runCliJson(
      [
        'terminal',
        'read',
        '--environment',
        envSelector,
        '--terminal',
        handle,
        '--limit',
        '80',
        '--json'
      ],
      { signal, timeoutMs: 5_000 }
    )
    const finishedAtMs = nowMs()
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
    }

    const tail = (readResp as { result?: { terminal?: { tail?: unknown } } } | null)?.result
      ?.terminal?.tail
    const output = Array.isArray(tail)
      ? tail.filter((line): line is string => typeof line === 'string').join('\n')
      : ''
    if (!output.trim()) {
      return {
        ok: false,
        reason: 'parse_error',
        message: 'Paired terminal probe returned empty output.'
      }
    }
    return parseRemoteProbeOutput(output, host.hostId, startedAtMs, finishedAtMs, 'terminal')
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
    }
    return {
      ok: false,
      reason: 'terminal_failed',
      message: `Paired terminal probe failed: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    // ALWAYS close the probe tab without inheriting the cancelled outer signal.
    try {
      await runCliJson(
        [
          'terminal',
          'close',
          '--environment',
          envSelector,
          '--terminal',
          handle,
          '--tab',
          '--json'
        ],
        { timeoutMs: TERMINAL_CLOSE_TIMEOUT_MS }
      )
    } catch {
      // Best-effort cleanup; never hide the primary probe result.
    }
  }
}

export interface ProbeHostOptions {
  host: ResolvedHost
  settings: PluginSettings
  signal?: AbortSignal
  nowMs?: () => number
  runSsh?: SshRunner
  runCliJson?: CliJsonRunner
}

export async function probeHostClock(options: ProbeHostOptions): Promise<ProbeResult> {
  const { host, settings, signal } = options
  const now = options.nowMs ?? (() => Date.now())
  const runSsh = options.runSsh ?? defaultSshRunner
  const runCliJson = options.runCliJson ?? runOrcaCliJson

  // Layer 1: Manual hostTimezones override.
  const tzOverride = findMappingEntry(settings.hostTimezones, host.matchKeys)
  if (tzOverride) {
    const parsed = parseTimezoneSpec(tzOverride.value)
    if (!parsed) {
      return {
        ok: false,
        reason: 'parse_error',
        message: `Invalid timezone override "${tzOverride.value}" for ${tzOverride.key}.`
      }
    }
    return {
      ok: true,
      snapshot: {
        hostId: host.hostId,
        ianaTimeZone: parsed.ianaTimeZone,
        utcOffsetMinutes: parsed.utcOffsetMinutes,
        tzAbbr: parsed.tzAbbr,
        clockOffsetMs: 0,
        syncedAtMs: Math.round(now()),
        source: 'override'
      }
    }
  }

  // Layer 2: Local workspace.
  if (host.kind === 'local') {
    return {
      ok: true,
      snapshot: createLocalClockSnapshot(now(), host.hostId)
    }
  }

  // Layer 3: SSH probe (hostSshMap, profile-state sshTargets, host catalog, ~/.ssh/config alias, non-opaque slug).
  const sshResolution = resolveSshTarget(host, settings)
  const boundedTimeoutSec = Math.max(2, Math.min(30, Math.round(settings.sshTimeoutSeconds)))
  if (sshResolution.target) {
    const args = buildSshArgs(sshResolution.target, boundedTimeoutSec, sshResolution.port)
    const timeoutMs = (boundedTimeoutSec + 2) * 1000
    const startedAtMs = now()
    try {
      const { stdout } = await runSsh(args, { timeoutMs, signal })
      const finishedAtMs = now()
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
      }
      return parseRemoteProbeOutput(stdout, host.hostId, startedAtMs, finishedAtMs, 'ssh')
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
      }
      const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean }
      if (e.name === 'AbortError') {
        return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
      }
      if (e.killed || e.code === 'ETIMEDOUT') {
        return {
          ok: false,
          reason: 'timeout',
          message: `SSH probe to ${sshResolution.target} timed out.`
        }
      }
      const detail = e.stderr?.trim() || e.message || 'SSH command failed'
      return {
        ok: false,
        reason: 'ssh_failed',
        message: `SSH probe to ${sshResolution.target} failed: ${detail}`
      }
    }
  }

  if (sshResolution.invalidRaw) {
    return {
      ok: false,
      reason: 'invalid_target',
      message: `Unsafe SSH target "${sshResolution.invalidRaw}". Set a valid alias or user@host in hostSshMap.`
    }
  }

  // Layer 4: Zero-config one-shot auto-closing terminal probe for paired runtime:... hosts.
  if (host.kind === 'runtime' && settings.allowPairedTerminalProbe) {
    return await probePairedTerminalClock({
      host,
      timeoutMs: Math.max(8_000, boundedTimeoutSec * 1_000 + 3_000),
      signal,
      nowMs: now,
      runCliJson
    })
  }

  return {
    ok: false,
    reason: 'unconfigured',
    message:
      host.kind === 'runtime'
        ? 'No SSH mapping configured (enable allowPairedTerminalProbe, or set hostTimezones / hostSshMap).'
        : 'Unable to resolve SSH destination. Set hostTimezones or hostSshMap in Settings.'
  }
}
