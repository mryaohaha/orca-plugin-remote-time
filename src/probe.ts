import { execFile } from 'node:child_process'
import { isOpaqueInternalHostId } from './host-resolver.ts'
import { findMappingEntry, isValidIanaTimeZone, parseTimezoneSpec, parseUtcOffsetMinutes } from './time.ts'
import type {
  ClockSnapshot,
  PluginSettings,
  ProbeResult,
  ResolvedHost
} from './types.ts'

// Single-line POSIX probe command with zero nested single quotes so it runs cleanly under
// sh, dash, bash, zsh, and fish login shells on Linux (GNU/BusyBox) and macOS (BSD).
export const REMOTE_PROBE_COMMAND =
  'sh -c \'e=$(date +%s%3N 2>/dev/null); m=1; case "$e" in ""|*[!0-9]*) e="$(date +%s)000"; m=0 ;; esac; z=$(date +%z 2>/dev/null || true); Z=$(date +%Z 2>/dev/null || true); tz=""; if [ -n "${TZ:-}" ]; then c="${TZ#:}"; case "$c" in /*) ;; *) tz="$c" ;; esac; fi; if [ -z "$tz" ] && [ -L /etc/localtime ]; then l=$(readlink /etc/localtime 2>/dev/null || true); case "$l" in */zoneinfo/*) tz="${l#*/zoneinfo/}" ;; esac; fi; if [ -z "$tz" ] && [ -f /etc/timezone ]; then tz=$(head -n 1 /etc/timezone 2>/dev/null || true); fi; if [ -z "$tz" ] && command -v timedatectl >/dev/null 2>&1; then tz=$(timedatectl show -p Timezone --value 2>/dev/null || true); fi; printf "EPOCH=%s\\nMS=%s\\nOFFSET=%s\\nABBR=%s\\nTZ=%s\\n" "$e" "$m" "$z" "$Z" "$tz"\''

// Strict SSH destination allowlist: optional user@ prefix plus hostname/alias or bracketed IPv6.
// Rejects leading '-', whitespace, control chars, shell metacharacters, slashes, and '='.
const SSH_TARGET_RE =
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]*@)?(?:[A-Za-z0-9][A-Za-z0-9._-]*|\[[0-9A-Fa-f:]+\])$/
const SSH_TARGET_MAX_LENGTH = 255
const SSH_MAX_BUFFER_BYTES = 16 * 1024
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1)
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1)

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

export function buildSshArgs(target: string, sshTimeoutSeconds: number): string[] {
  const safeTarget = validateSshTarget(target)
  if (!safeTarget) {
    throw new Error(`Refusing unsafe SSH target: ${JSON.stringify(target)}`)
  }
  const timeout = Math.max(2, Math.min(30, Math.round(sshTimeoutSeconds)))
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${timeout}`,
    '-o',
    'LogLevel=ERROR',
    '-T',
    '--',
    safeTarget,
    REMOTE_PROBE_COMMAND
  ]
}

export function resolveSshTarget(
  host: ResolvedHost,
  settings: PluginSettings
): { target: string | null; invalidRaw?: string; source: 'map' | 'catalog' | 'slug' | 'none' } {
  const mapped = findMappingEntry(settings.hostSshMap, host.matchKeys)
  if (mapped) {
    const valid = validateSshTarget(mapped.value)
    if (!valid) {
      return { target: null, invalidRaw: mapped.value, source: 'map' }
    }
    return { target: valid, source: 'map' }
  }

  // Only attempt SSH automatically for ssh:... hosts or runtime:... hosts with a linked SSH target.
  if (host.kind !== 'ssh' && !host.linkedSshTargetId) {
    return { target: null, source: 'none' }
  }

  // Prefer the SSH label/alias from `orca host list` (since ssh:<targetId> is often an opaque ID).
  if (host.linkedSshName) {
    const valid = validateSshTarget(host.linkedSshName)
    if (valid) {
      return { target: valid, source: 'catalog' }
    }
  }

  if (host.kind === 'ssh' && !isOpaqueInternalHostId(host.hostSlug)) {
    const valid = validateSshTarget(host.hostSlug)
    if (valid) {
      return { target: valid, source: 'slug' }
    }
    return { target: null, invalidRaw: host.hostSlug, source: 'slug' }
  }

  return { target: null, source: 'none' }
}

export function parseRemoteProbeOutput(
  stdout: string,
  hostId: string,
  startedAtMs: number,
  finishedAtMs: number
): ProbeResult {
  const fields: Record<string, string> = {}
  for (const line of stdout.split(/\r?\n/)) {
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim().toUpperCase()
    const value = line.slice(eqIndex + 1).trim()
    fields[key] = value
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

  // Center second-resolution timestamps (+500ms) so rounding bias averages to 0ms.
  const centeredRemoteMs = isMilliseconds ? remoteEpochMs : remoteEpochMs + 500
  const midpointLocalMs = (startedAtMs + finishedAtMs) / 2
  const clockOffsetMs = Math.round(centeredRemoteMs - midpointLocalMs)

  const utcOffsetMinutes = fields.OFFSET ? parseUtcOffsetMinutes(fields.OFFSET) : null
  const rawTz = fields.TZ ? fields.TZ.replace(/^:/, '').trim() : ''
  const ianaTimeZone = rawTz && isValidIanaTimeZone(rawTz) ? rawTz : null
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
      source: 'ssh'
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

export interface ExecSshResult {
  stdout: string
  stderr: string
}

export type SshRunner = (
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal }
) => Promise<ExecSshResult>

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

export interface ProbeHostOptions {
  host: ResolvedHost
  settings: PluginSettings
  signal?: AbortSignal
  nowMs?: () => number
  runSsh?: SshRunner
}

export async function probeHostClock(options: ProbeHostOptions): Promise<ProbeResult> {
  const { host, settings, signal } = options
  const now = options.nowMs ?? (() => Date.now())
  const runSsh = options.runSsh ?? defaultSshRunner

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

  // Layer 3: SSH probe for ssh:... hosts or runtime:... hosts mapped via hostSshMap / linked SSH target.
  const sshResolution = resolveSshTarget(host, settings)
  if (!sshResolution.target) {
    if (sshResolution.invalidRaw) {
      return {
        ok: false,
        reason: 'invalid_target',
        message: `Unsafe SSH target "${sshResolution.invalidRaw}". Set a valid alias or user@host in hostSshMap.`
      }
    }
    return {
      ok: false,
      reason: 'unconfigured',
      message:
        host.kind === 'runtime'
          ? 'No SSH mapping configured. Set hostTimezones or hostSshMap in Settings.'
          : 'Unable to resolve SSH destination. Set hostTimezones or hostSshMap in Settings.'
    }
  }

  const args = buildSshArgs(sshResolution.target, settings.sshTimeoutSeconds)
  const timeoutMs = (Math.max(2, Math.min(30, Math.round(settings.sshTimeoutSeconds))) + 2) * 1000
  const startedAtMs = now()
  try {
    const { stdout } = await runSsh(args, { timeoutMs, signal })
    const finishedAtMs = now()
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', message: 'Probe aborted.' }
    }
    return parseRemoteProbeOutput(stdout, host.hostId, startedAtMs, finishedAtMs)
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
