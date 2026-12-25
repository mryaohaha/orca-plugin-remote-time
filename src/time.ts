import {
  DEFAULT_SETTINGS,
  HOST_STATUS_BAR_ITEM_ID,
  STATUS_BAR_ITEM_ID,
  TIMEZONE_STATUS_BAR_ITEM_ID
} from './types.ts'
import type {
  ClockSnapshot,
  HourFormat,
  MappingEntry,
  PluginSettings,
  ResolvedHost,
  StatusBarItemPatch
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
const IANA_ZH_CITY_MAP: Record<string, string> = {
  // Americas
  'America/New_York': '纽约',
  'America/Los_Angeles': '洛杉矶',
  'America/Chicago': '芝加哥',
  'America/Denver': '丹佛',
  'America/Phoenix': '凤凰城',
  'America/Anchorage': '安克雷奇',
  'Pacific/Honolulu': '檀香山',
  'America/Toronto': '多伦多',
  'America/Vancouver': '温哥华',
  'America/Montreal': '蒙特利尔',
  'America/Sao_Paulo': '圣保罗',
  'America/Mexico_City': '墨西哥城',
  'America/Argentina/Buenos_Aires': '布宜诺斯艾利斯',
  'America/Bogota': '波哥大',
  'America/Lima': '利马',
  'America/Santiago': '圣地亚哥',
  'America/Detroit': '底特律',
  'America/Edmonton': '埃德蒙顿',
  'America/Halifax': '哈利法克斯',
  // Asia
  'Asia/Shanghai': '上海',
  'Asia/Chongqing': '重庆',
  'Asia/Harbin': '哈尔滨',
  'Asia/Urumqi': '乌鲁木齐',
  'Asia/Hong_Kong': '香港',
  'Asia/Macau': '澳门',
  'Asia/Taipei': '台北',
  'Asia/Tokyo': '东京',
  'Asia/Seoul': '首尔',
  'Asia/Singapore': '新加坡',
  'Asia/Bangkok': '曼谷',
  'Asia/Ho_Chi_Minh': '胡志明市',
  'Asia/Jakarta': '雅加达',
  'Asia/Manila': '马尼拉',
  'Asia/Kuala_Lumpur': '吉隆坡',
  'Asia/Kolkata': '加尔各答',
  'Asia/Calcutta': '加尔各答',
  'Asia/Dubai': '迪拜',
  'Asia/Riyadh': '利雅得',
  'Asia/Jerusalem': '耶路撒冷',
  'Asia/Tehran': '德黑兰',
  'Asia/Karachi': '卡拉奇',
  'Asia/Dhaka': '达卡',
  'Asia/Almaty': '阿拉木图',
  'Asia/Tashkent': '塔什干',
  'Asia/Vladivostok': '海参崴',
  'Asia/Novosibirsk': '新西伯利亚',
  'Asia/Yekaterinburg': '叶卡捷琳堡',
  // Europe
  'Europe/London': '伦敦',
  'Europe/Dublin': '都柏林',
  'Europe/Paris': '巴黎',
  'Europe/Berlin': '柏林',
  'Europe/Amsterdam': '阿姆斯特丹',
  'Europe/Brussels': '布鲁塞尔',
  'Europe/Zurich': '苏黎世',
  'Europe/Vienna': '维也纳',
  'Europe/Madrid': '马德里',
  'Europe/Rome': '罗马',
  'Europe/Stockholm': '斯德哥尔摩',
  'Europe/Oslo': '奥斯陆',
  'Europe/Copenhagen': '哥本哈根',
  'Europe/Helsinki': '赫尔辛基',
  'Europe/Warsaw': '华沙',
  'Europe/Prague': '布拉格',
  'Europe/Budapest': '布达佩斯',
  'Europe/Athens': '雅典',
  'Europe/Bucharest': '布加勒斯特',
  'Europe/Istanbul': '伊斯坦布尔',
  'Europe/Lisbon': '里斯本',
  'Europe/Moscow': '莫斯科',
  'Europe/Kyiv': '基辅',
  'Europe/Kiev': '基辅',
  // Oceania & Africa
  'Australia/Sydney': '悉尼',
  'Australia/Melbourne': '墨尔本',
  'Australia/Brisbane': '布里斯班',
  'Australia/Perth': '珀斯',
  'Australia/Adelaide': '阿德莱德',
  'Pacific/Auckland': '奥克兰',
  'Africa/Cairo': '开罗',
  'Africa/Johannesburg': '约翰内斯堡',
  'Africa/Lagos': '拉各斯',
  'Africa/Nairobi': '内罗毕',
  'Africa/Casablanca': '卡萨布兰卡',
  // Legacy aliases
  'US/Eastern': '美东',
  'US/Pacific': '美西',
  'US/Central': '美中',
  'US/Mountain': '美山',
  PRC: '上海'
}
const UTC_ALIAS_RE = /^(?:UTC|Etc\/UTC|GMT|Etc\/GMT)$/i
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

export function resolveCityLabel(ianaTimeZone: string): string {
  const cleanZone = sanitizeDisplayText(ianaTimeZone)
  const mapped = IANA_ZH_CITY_MAP[cleanZone]
  if (mapped) {
    return mapped
  }
  const slashIdx = cleanZone.lastIndexOf('/')
  const rawCity = slashIdx >= 0 ? cleanZone.slice(slashIdx + 1) : cleanZone
  return rawCity.replace(/_/g, ' ').trim() || cleanZone
}

function buildDisplayTimezoneLabels(
  ianaTimeZone: string | null,
  tzAbbr: string | null,
  offsetMinutes: number,
  offsetLabel: string
): { fullTzLabel: string; shortRegionTzLabel: string } {
  const signedOffset = offsetMinutes === 0 ? 'UTC+0' : offsetLabel
  if (ianaTimeZone && isValidIanaTimeZone(ianaTimeZone)) {
    const cleanZone = sanitizeDisplayText(ianaTimeZone)
    if (UTC_ALIAS_RE.test(cleanZone) && offsetMinutes === 0) {
      return { fullTzLabel: 'UTC', shortRegionTzLabel: 'UTC' }
    }
    const cityLabel = resolveCityLabel(cleanZone)
    const display = `${cityLabel} ${signedOffset}`
    return { fullTzLabel: display, shortRegionTzLabel: display }
  }
  const cleanAbbr = tzAbbr ? sanitizeDisplayText(tzAbbr) : ''
  if (cleanAbbr && cleanAbbr !== offsetLabel && cleanAbbr !== signedOffset) {
    const label = `${cleanAbbr} ${signedOffset}`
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
    offsetMinutes,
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
      offsetMinutes,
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

export const HOST_STATUS_BAR_TEXT_MAX = 24

export interface FormatClockPatchInput {
  host: ResolvedHost
  snapshot: ClockSnapshot
  nowMs: number
  settings: PluginSettings
  staleWarning?: string | null
  cached?: boolean
}

function makeHiddenTriplet(tooltip: string): StatusBarItemPatch[] {
  return [
    {
      id: HOST_STATUS_BAR_ITEM_ID,
      text: '',
      icon: 'cloud',
      tone: 'neutral',
      tooltip,
      visible: false
    },
    {
      id: STATUS_BAR_ITEM_ID,
      text: '--:--',
      icon: 'calendar',
      tone: 'neutral',
      tooltip,
      visible: false
    },
    {
      id: TIMEZONE_STATUS_BAR_ITEM_ID,
      text: '',
      icon: 'globe',
      tone: 'neutral',
      tooltip,
      visible: false
    }
  ]
}

export function formatClockStatusBarPatches(input: FormatClockPatchInput): StatusBarItemPatch[] {
  const { host, snapshot, nowMs, settings, staleWarning, cached } = input
  if (host.kind === 'local' && settings.hideOnLocal) {
    return makeHiddenTriplet('Remote Server Time (hidden on local workspace)')
  }

  const remoteEpochMs = nowMs + snapshot.clockOffsetMs
  const formatted = formatClockParts(
    remoteEpochMs,
    snapshot,
    settings.hourFormat,
    settings.showSeconds
  )

  const cleanHost = clampDisplayText(
    host.kind === 'local' ? 'local' : host.displayLabel,
    HOST_STATUS_BAR_TEXT_MAX
  )
  const dateTimeText = clampDisplayText(
    formatted.dateText && formatted.timeText
      ? `${formatted.dateText} ${formatted.timeText}`
      : formatted.timeText || formatted.dateText,
    STATUS_BAR_TEXT_MAX
  )
  const tzText = clampDisplayText(formatted.fullTzLabel, STATUS_BAR_TEXT_MAX)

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

  const tooltip = clampDisplayText(segments.join(' · '), STATUS_BAR_TOOLTIP_MAX)
  const isWarning = Boolean(staleWarning)

  return [
    {
      id: HOST_STATUS_BAR_ITEM_ID,
      text: cleanHost,
      icon: host.kind === 'local' ? 'terminal' : 'cloud',
      tone: 'neutral',
      tooltip,
      visible: settings.showHostLabel && cleanHost.length > 0
    },
    {
      id: STATUS_BAR_ITEM_ID,
      text: dateTimeText,
      icon: isWarning ? 'warning' : 'calendar',
      tone: isWarning ? 'warning' : host.kind === 'local' ? 'neutral' : 'accent',
      tooltip,
      visible: true
    },
    {
      id: TIMEZONE_STATUS_BAR_ITEM_ID,
      text: tzText,
      icon: 'globe',
      tone: 'neutral',
      tooltip,
      visible: settings.showTimezone && tzText.length > 0
    }
  ]
}

export function formatErrorStatusBarPatches(
  host: ResolvedHost | null,
  settings: PluginSettings,
  message: string,
  kind: 'idle' | 'unconfigured' | 'error'
): StatusBarItemPatch[] {
  if (!host) {
    const tooltip = clampDisplayText(`${message} · click to refresh`, STATUS_BAR_TOOLTIP_MAX)
    return [
      {
        id: HOST_STATUS_BAR_ITEM_ID,
        text: '',
        icon: 'cloud',
        tone: 'neutral',
        tooltip,
        visible: false
      },
      {
        id: STATUS_BAR_ITEM_ID,
        text: '--:--',
        icon: 'calendar',
        tone: 'neutral',
        tooltip,
        visible: true
      },
      {
        id: TIMEZONE_STATUS_BAR_ITEM_ID,
        text: '',
        icon: 'globe',
        tone: 'neutral',
        tooltip,
        visible: false
      }
    ]
  }
  if (host.kind === 'local' && settings.hideOnLocal) {
    return makeHiddenTriplet('Remote Server Time (hidden on local workspace)')
  }

  const cleanHost = clampDisplayText(
    host.kind === 'local' ? 'local' : host.displayLabel,
    HOST_STATUS_BAR_TEXT_MAX
  )
  const tooltip = clampDisplayText(
    `${host.displayLabel}: ${message} · click to refresh`,
    STATUS_BAR_TOOLTIP_MAX
  )
  const isError = kind !== 'idle'
  return [
    {
      id: HOST_STATUS_BAR_ITEM_ID,
      text: cleanHost,
      icon: host.kind === 'local' ? 'terminal' : 'cloud',
      tone: isError ? 'warning' : 'neutral',
      tooltip,
      visible: settings.showHostLabel && cleanHost.length > 0
    },
    {
      id: STATUS_BAR_ITEM_ID,
      text: '--:--',
      icon: isError ? 'warning' : 'calendar',
      tone: isError ? 'warning' : 'neutral',
      tooltip,
      visible: true
    },
    {
      id: TIMEZONE_STATUS_BAR_ITEM_ID,
      text: '',
      icon: 'globe',
      tone: 'neutral',
      tooltip,
      visible: false
    }
  ]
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
