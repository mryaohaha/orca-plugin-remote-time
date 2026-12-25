import { DEFAULT_SETTINGS } from './types.ts'
import type {
  ClockSnapshot,
  HourFormat,
  MappingEntry,
  PluginSettings,
  ResolvedHost,
  StatusBarPatch
} from './types.ts'

export const STATUS_BAR_TEXT_MAX = 64
export const STATUS_BAR_TOOLTIP_MAX = 256

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const ENGLISH_WEEKDAY_TO_ZH: Record<string, string> = {
  Sun: '周日',
  Mon: '周一',
  Tue: '周二',
  Wed: '周三',
  Thu: '周四',
  Fri: '周五',
  Sat: '周六'
}
const FIXED_OFFSET_RE =
  /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i
const MIN_UTC_OFFSET_MINUTES = -14 * 60
const MAX_UTC_OFFSET_MINUTES = 14 * 60

export function sanitizeDisplayText(value: string): string {
  // Replace control characters, line breaks, and bidi formatting chars with spaces.
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x00ad ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      out += ' '
    } else {
      out += value[i]
    }
  }
  return out.replace(/\s+/g, ' ').trim()
}

export function clampDisplayText(value: string, maxLength: number): string {
  const clean = sanitizeDisplayText(value)
  if (clean.length <= maxLength) {
    return clean
  }
  if (maxLength <= 1) {
    const first = Array.from(clean)[0] ?? ''
    return first.length <= maxLength ? first : ''
  }
  const budget = maxLength - 1
  let out = ''
  for (const ch of clean) {
    if (out.length + ch.length > budget) {
      break
    }
    out += ch
  }
  return `${out.trimEnd()}…`
}

export function isValidIanaTimeZone(raw: string): boolean {
  const tz = raw.trim()
  if (!tz || tz.length > 128 || /\s/.test(tz)) {
    return false
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export function parseUtcOffsetMinutes(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (/^(?:Z|UTC|GMT)$/i.test(trimmed)) {
    return 0
  }
  const match = FIXED_OFFSET_RE.exec(trimmed)
  if (!match) {
    return null
  }
  const sign = match[1] === '-' ? -1 : 1
  const hours = Number.parseInt(match[2], 10)
  const minutes = match[3] ? Number.parseInt(match[3], 10) : 0
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || minutes >= 60) {
    return null
  }
  const total = sign * (hours * 60 + minutes)
  if (total < MIN_UTC_OFFSET_MINUTES || total > MAX_UTC_OFFSET_MINUTES) {
    return null
  }
  return total === 0 ? 0 : total
}

export function formatUtcOffset(offsetMinutes: number): string {
  if (offsetMinutes === 0) {
    return 'UTC'
  }
  const sign = offsetMinutes > 0 ? '+' : '-'
  const abs = Math.abs(Math.trunc(offsetMinutes))
  const hours = Math.floor(abs / 60)
  const minutes = abs % 60
  if (minutes === 0) {
    return `UTC${sign}${hours}`
  }
  return `UTC${sign}${hours}:${String(minutes).padStart(2, '0')}`
}

export interface ParsedTimezoneSpec {
  ianaTimeZone: string | null
  utcOffsetMinutes: number | null
  tzAbbr: string | null
}

export function parseTimezoneSpec(raw: string): ParsedTimezoneSpec | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (/^(?:Z|UTC|GMT|Etc\/UTC|Etc\/GMT)$/i.test(trimmed)) {
    return {
      ianaTimeZone: 'UTC',
      utcOffsetMinutes: 0,
      tzAbbr: 'UTC'
    }
  }
  const fixedOffset = parseUtcOffsetMinutes(trimmed)
  if (fixedOffset !== null) {
    return {
      ianaTimeZone: null,
      utcOffsetMinutes: fixedOffset,
      tzAbbr: formatUtcOffset(fixedOffset)
    }
  }
  if (isValidIanaTimeZone(trimmed)) {
    return {
      ianaTimeZone: trimmed,
      utcOffsetMinutes: null,
      tzAbbr: null
    }
  }
  return null
}

export function computeOffsetMinutesForIana(epochMs: number, ianaTimeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(epochMs))

  const map: Record<string, number> = {}
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number.parseInt(part.value, 10)
    }
  }
  const hour = map.hour === 24 ? 0 : map.hour
  const asUtcMs = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second)
  const truncatedEpochMs = Math.floor(epochMs / 1000) * 1000
  const offset = Math.round((asUtcMs - truncatedEpochMs) / 60_000)
  return offset === 0 ? 0 : offset
}

function normalizeIntlTzAbbr(raw: string): string {
  const trimmed = raw.trim()
  const gmtOffset = /^GMT([+-]\d+(?::\d{2})?)$/i.exec(trimmed)
  if (gmtOffset) {
    return `UTC${gmtOffset[1]}`
  }
  return trimmed
}

export interface FormattedClockParts {
  timeText: string
  dateText: string
  tzLabel: string
  fullTzLabel: string
  shortRegionTzLabel: string
  offsetMinutes: number
  offsetLabel: string
}

function buildDisplayTimezoneLabels(
  ianaTimeZone: string | null,
  tzAbbr: string | null,
  offsetLabel: string
): { fullTzLabel: string; shortRegionTzLabel: string } {
  if (ianaTimeZone && isValidIanaTimeZone(ianaTimeZone)) {
    const cleanZone = sanitizeDisplayText(ianaTimeZone)
    if (cleanZone === offsetLabel) {
      return { fullTzLabel: offsetLabel, shortRegionTzLabel: offsetLabel }
    }
    const fullTzLabel = `${cleanZone} (${offsetLabel})`
    const slashIdx = cleanZone.lastIndexOf('/')
    const shortRegion = slashIdx >= 0 ? cleanZone.slice(slashIdx + 1).trim() : cleanZone
    const shortRegionTzLabel =
      shortRegion && shortRegion !== cleanZone ? `${shortRegion} (${offsetLabel})` : fullTzLabel
    return { fullTzLabel, shortRegionTzLabel }
  }
  const cleanAbbr = tzAbbr ? sanitizeDisplayText(tzAbbr) : ''
  if (cleanAbbr && cleanAbbr !== offsetLabel) {
    const label = `${cleanAbbr} (${offsetLabel})`
    return { fullTzLabel: label, shortRegionTzLabel: label }
  }
  return { fullTzLabel: offsetLabel, shortRegionTzLabel: offsetLabel }
}

function formatFromFixedOffset(
  remoteEpochMs: number,
  offsetMinutes: number,
  hourFormat: HourFormat,
  showSeconds: boolean,
  explicitAbbr: string | null
): FormattedClockParts {
  const shifted = new Date(remoteEpochMs + offsetMinutes * 60_000)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  const weekday = WEEKDAYS[shifted.getUTCDay()] ?? ''
  const rawHour = shifted.getUTCHours()
  const minute = String(shifted.getUTCMinutes()).padStart(2, '0')
  const second = String(shifted.getUTCSeconds()).padStart(2, '0')

  let timeText: string
  if (hourFormat === '12h') {
    const suffix = rawHour >= 12 ? 'PM' : 'AM'
    const hour12 = rawHour % 12 === 0 ? 12 : rawHour % 12
    timeText = showSeconds
      ? `${hour12}:${minute}:${second} ${suffix}`
      : `${hour12}:${minute} ${suffix}`
  } else {
    const hour24 = String(rawHour).padStart(2, '0')
    timeText = showSeconds ? `${hour24}:${minute}:${second}` : `${hour24}:${minute}`
  }

  const offsetLabel = formatUtcOffset(offsetMinutes)
  const tzLabel = explicitAbbr ? sanitizeDisplayText(explicitAbbr) : offsetLabel
  const { fullTzLabel, shortRegionTzLabel } = buildDisplayTimezoneLabels(
    null,
    explicitAbbr,
    offsetLabel
  )
  return {
    timeText,
    dateText: `${year}-${month}-${day} ${weekday}`.trim(),
    tzLabel: tzLabel || offsetLabel,
    fullTzLabel,
    shortRegionTzLabel,
    offsetMinutes,
    offsetLabel
  }
}

export function formatClockParts(
  remoteEpochMs: number,
  snapshot: ClockSnapshot,
  hourFormat: HourFormat,
  showSeconds: boolean
): FormattedClockParts {
  if (snapshot.ianaTimeZone && isValidIanaTimeZone(snapshot.ianaTimeZone)) {
    const date = new Date(remoteEpochMs)
    const timeFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: snapshot.ianaTimeZone,
      hour: hourFormat === '24h' ? '2-digit' : 'numeric',
      minute: '2-digit',
      second: showSeconds ? '2-digit' : undefined,
      hourCycle: hourFormat === '24h' ? 'h23' : 'h12',
      timeZoneName: 'short'
    })
    const dateFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: snapshot.ianaTimeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short'
    })

    const tParts = timeFormatter.formatToParts(date)
    const tMap: Record<string, string> = {}
    for (const part of tParts) {
      if (part.type !== 'literal') {
        tMap[part.type] = part.value
      }
    }
    const hourRaw = tMap.hour ?? '00'
    const hour = hourFormat === '24h' && hourRaw === '24' ? '00' : hourRaw
    const minute = tMap.minute ?? '00'
    const second = tMap.second ?? '00'
    const dayPeriod = tMap.dayPeriod ? ` ${tMap.dayPeriod.toUpperCase()}` : ''
    const timeText =
      hourFormat === '12h'
        ? showSeconds
          ? `${Number.parseInt(hour, 10)}:${minute}:${second}${dayPeriod}`
          : `${Number.parseInt(hour, 10)}:${minute}${dayPeriod}`
        : showSeconds
          ? `${hour.padStart(2, '0')}:${minute}:${second}`
          : `${hour.padStart(2, '0')}:${minute}`

    const dParts = dateFormatter.formatToParts(date)
    const dMap: Record<string, string> = {}
    for (const part of dParts) {
      if (part.type !== 'literal') {
        dMap[part.type] = part.value
      }
    }
    const zhWeekday = dMap.weekday ? ENGLISH_WEEKDAY_TO_ZH[dMap.weekday] ?? dMap.weekday : ''
    const dateText = `${dMap.year ?? ''}-${dMap.month ?? ''}-${dMap.day ?? ''} ${zhWeekday}`.trim()
    const offsetMinutes = computeOffsetMinutesForIana(remoteEpochMs, snapshot.ianaTimeZone)
    const offsetLabel = formatUtcOffset(offsetMinutes)
    const tzLabel = tMap.timeZoneName ? normalizeIntlTzAbbr(tMap.timeZoneName) : offsetLabel
    const { fullTzLabel, shortRegionTzLabel } = buildDisplayTimezoneLabels(
      snapshot.ianaTimeZone,
      tzLabel,
      offsetLabel
    )

    return {
      timeText,
      dateText,
      tzLabel: tzLabel || offsetLabel,
      fullTzLabel,
      shortRegionTzLabel,
      offsetMinutes,
      offsetLabel
    }
  }

  const offsetMinutes =
    typeof snapshot.utcOffsetMinutes === 'number' && Number.isFinite(snapshot.utcOffsetMinutes)
      ? snapshot.utcOffsetMinutes
      : 0
  return formatFromFixedOffset(remoteEpochMs, offsetMinutes, hourFormat, showSeconds, snapshot.tzAbbr)
}

export function formatClockSkew(clockOffsetMs: number): string {
  const rounded = Math.round(clockOffsetMs)
  if (Math.abs(rounded) < 50) {
    return '0ms'
  }
  const sign = rounded > 0 ? '+' : '-'
  const abs = Math.abs(rounded)
  if (abs < 1000) {
    return `${sign}${abs}ms`
  }
  if (abs < 60_000) {
    return `${sign}${(abs / 1000).toFixed(1)}s`
  }
  return `${sign}${Math.round(abs / 1000)}s`
}

export function formatAge(ageMs: number): string {
  if (ageMs < 60_000) {
    return 'just now'
  }
  if (ageMs < 3_600_000) {
    return `${Math.floor(ageMs / 60_000)}m ago`
  }
  return `${Math.floor(ageMs / 3_600_000)}h ago`
}

function buildStatusBarText(
  hostLabel: string,
  dateText: string,
  timeText: string,
  fullTzLabel: string,
  shortRegionTzLabel: string,
  offsetLabel: string,
  showHostLabel: boolean,
  showTimezone: boolean
): string {
  const cleanHost = sanitizeDisplayText(hostLabel)
  const cleanDate = sanitizeDisplayText(dateText)
  const cleanTime = sanitizeDisplayText(timeText)
  const cleanFullTz = sanitizeDisplayText(fullTzLabel)
  const cleanShortTz = sanitizeDisplayText(shortRegionTzLabel)
  const cleanOffset = sanitizeDisplayText(offsetLabel)

  const compose = (h: string, d: string, tz: string): string => {
    const parts: string[] = []
    if (h) parts.push(h)
    if (d) parts.push(d)
    parts.push(cleanTime)
    if (tz) parts.push(tz)
    return parts.join(' ')
  }

  const hostPart = showHostLabel ? cleanHost : ''
  const tzFull = showTimezone ? cleanFullTz : ''
  const tzShort = showTimezone ? cleanShortTz : ''
  const tzOffset = showTimezone ? cleanOffset : ''

  const tryWithShrunkHost = (d: string, tz: string): string | null => {
    const full = compose(hostPart, d, tz)
    if (full.length <= STATUS_BAR_TEXT_MAX) {
      return full
    }
    if (!hostPart) {
      return null
    }
    const tailLen = compose('', d, tz).length + 1
    const hostBudget = STATUS_BAR_TEXT_MAX - tailLen
    if (hostBudget >= 4) {
      const candidate = compose(clampDisplayText(hostPart, hostBudget), d, tz)
      if (candidate.length <= STATUS_BAR_TEXT_MAX) {
        return candidate
      }
    }
    return null
  }

  // 1-2: Full region+offset TZ, shrinking host label first if needed.
  const fullAttempt = tryWithShrunkHost(cleanDate, tzFull)
  if (fullAttempt !== null) {
    return fullAttempt
  }

  // 3: Shorten multi-segment IANA region to its last segment (e.g. Buenos_Aires (UTC-3)).
  if (tzShort && tzShort !== tzFull) {
    const shortAttempt = tryWithShrunkHost(cleanDate, tzShort)
    if (shortAttempt !== null) {
      return shortAttempt
    }
  }

  // 4-6: Drop host before dropping date/weekday/time/timezone, then simplify TZ cleanly.
  const fallbacks = [
    compose('', cleanDate, tzFull),
    compose('', cleanDate, tzShort),
    compose('', cleanDate, tzOffset),
    compose('', cleanDate, '')
  ]
  for (const candidate of fallbacks) {
    if (candidate && candidate.length <= STATUS_BAR_TEXT_MAX) {
      return candidate
    }
  }

  return clampDisplayText(cleanTime, STATUS_BAR_TEXT_MAX)
}

export interface FormatClockPatchInput {
  host: ResolvedHost
  snapshot: ClockSnapshot
  nowMs: number
  settings: PluginSettings
  staleWarning?: string | null
  cached?: boolean
}

export function formatClockStatusBarPatch(input: FormatClockPatchInput): StatusBarPatch {
  const { host, snapshot, nowMs, settings, staleWarning, cached } = input
  if (host.kind === 'local' && settings.hideOnLocal) {
    return {
      text: '--:--',
      icon: 'globe',
      tone: 'neutral',
      tooltip: 'Remote Server Time (hidden on local workspace)',
      visible: false
    }
  }

  const remoteEpochMs = nowMs + snapshot.clockOffsetMs
  const formatted = formatClockParts(
    remoteEpochMs,
    snapshot,
    settings.hourFormat,
    settings.showSeconds
  )

  const text = buildStatusBarText(
    host.displayLabel,
    formatted.dateText,
    formatted.timeText,
    formatted.fullTzLabel,
    formatted.shortRegionTzLabel,
    formatted.offsetLabel,
    settings.showHostLabel,
    settings.showTimezone
  )

  const effectiveSource = cached ? 'cached' : snapshot.source
  const sourceLabel =
    effectiveSource === 'local'
      ? 'local clock'
      : effectiveSource === 'override'
        ? 'manual override'
        : effectiveSource === 'cached'
          ? 'cached'
          : effectiveSource === 'terminal'
            ? 'paired terminal'
            : 'ssh'

  const tzDetail = snapshot.ianaTimeZone
    ? `${snapshot.ianaTimeZone} (${formatted.offsetLabel})`
    : formatted.offsetLabel

  const segments: string[] = [
    `${host.displayLabel}: ${formatted.dateText} ${formatted.timeText}`,
    tzDetail,
    `source: ${sourceLabel}`
  ]
  if (
    snapshot.source === 'ssh' ||
    snapshot.source === 'terminal' ||
    effectiveSource === 'cached'
  ) {
    segments.push(`skew ${formatClockSkew(snapshot.clockOffsetMs)}`)
    segments.push(`synced ${formatAge(nowMs - snapshot.syncedAtMs)}`)
  }
  if (staleWarning) {
    segments.push(staleWarning)
  }
  segments.push('click to refresh')

  const isWarning = Boolean(staleWarning)
  return {
    text,
    icon: isWarning ? 'warning' : 'globe',
    tone: isWarning ? 'warning' : host.kind === 'local' ? 'neutral' : 'accent',
    tooltip: clampDisplayText(segments.join(' · '), STATUS_BAR_TOOLTIP_MAX),
    visible: true
  }
}

export function formatErrorStatusBarPatch(
  host: ResolvedHost | null,
  settings: PluginSettings,
  message: string,
  kind: 'idle' | 'unconfigured' | 'error'
): StatusBarPatch {
  if (!host) {
    return {
      text: '--:--',
      icon: 'globe',
      tone: 'neutral',
      tooltip: clampDisplayText(
        `${message} · click to refresh`,
        STATUS_BAR_TOOLTIP_MAX
      ),
      visible: true
    }
  }
  if (host.kind === 'local' && settings.hideOnLocal) {
    return {
      text: '--:--',
      icon: 'globe',
      tone: 'neutral',
      tooltip: 'Remote Server Time (hidden on local workspace)',
      visible: false
    }
  }

  const label = settings.showHostLabel ? sanitizeDisplayText(host.displayLabel) : ''
  const text = buildStatusBarText(label, '', '--:--', '', '', '', settings.showHostLabel, false)
  const tooltipPrefix = `${host.displayLabel}: ${message}`
  return {
    text,
    icon: kind === 'idle' ? 'globe' : 'warning',
    tone: kind === 'idle' ? 'neutral' : 'warning',
    tooltip: clampDisplayText(`${tooltipPrefix} · click to refresh`, STATUS_BAR_TOOLTIP_MAX),
    visible: true
  }
}

export function parseMappingLines(raw: string): MappingEntry[] {
  const entries: MappingEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    const eqIndex = trimmed.indexOf('=')
    if (eqIndex <= 0) {
      continue
    }
    const key = trimmed.slice(0, eqIndex).trim()
    const value = trimmed.slice(eqIndex + 1).trim()
    if (!key || !value) {
      continue
    }
    entries.push({ key, value })
  }
  return entries
}

export function findMappingEntry(
  raw: string,
  matchKeys: readonly string[]
): MappingEntry | null {
  const entries = parseMappingLines(raw)
  if (entries.length === 0 || matchKeys.length === 0) {
    return null
  }
  // Exact match pass (in priority order of matchKeys).
  for (const targetKey of matchKeys) {
    if (!targetKey) continue
    const hit = entries.find((entry) => entry.key === targetKey)
    if (hit) {
      return hit
    }
  }
  // Case-insensitive fallback pass.
  for (const targetKey of matchKeys) {
    if (!targetKey) continue
    const lower = targetKey.toLowerCase()
    const hit = entries.find((entry) => entry.key.toLowerCase() === lower)
    if (hit) {
      return hit
    }
  }
  return null
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const intVal = Math.round(value)
  if (intVal < min) return min
  if (intVal > max) return max
  return intVal
}

export function normalizeSettings(raw: Record<string, unknown> | null | undefined): PluginSettings {
  const src = raw ?? {}
  return {
    hourFormat: src.hourFormat === '12h' ? '12h' : DEFAULT_SETTINGS.hourFormat,
    showSeconds:
      typeof src.showSeconds === 'boolean' ? src.showSeconds : DEFAULT_SETTINGS.showSeconds,
    showHostLabel:
      typeof src.showHostLabel === 'boolean' ? src.showHostLabel : DEFAULT_SETTINGS.showHostLabel,
    showTimezone:
      typeof src.showTimezone === 'boolean' ? src.showTimezone : DEFAULT_SETTINGS.showTimezone,
    hideOnLocal:
      typeof src.hideOnLocal === 'boolean' ? src.hideOnLocal : DEFAULT_SETTINGS.hideOnLocal,
    allowPairedTerminalProbe:
      typeof src.allowPairedTerminalProbe === 'boolean'
        ? src.allowPairedTerminalProbe
        : DEFAULT_SETTINGS.allowPairedTerminalProbe,
    resyncIntervalMinutes: clampInteger(
      src.resyncIntervalMinutes,
      DEFAULT_SETTINGS.resyncIntervalMinutes,
      1,
      1440
    ),
    sshTimeoutSeconds: clampInteger(
      src.sshTimeoutSeconds,
      DEFAULT_SETTINGS.sshTimeoutSeconds,
      2,
      30
    ),
    hostTimezones:
      typeof src.hostTimezones === 'string' ? src.hostTimezones : DEFAULT_SETTINGS.hostTimezones,
    hostSshMap: typeof src.hostSshMap === 'string' ? src.hostSshMap : DEFAULT_SETTINGS.hostSshMap
  }
}
