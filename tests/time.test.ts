import { assert, describe, test } from 'orca/testing'
import {
  STATUS_BAR_TEXT_MAX,
  STATUS_BAR_TOOLTIP_MAX,
  clampDisplayText,
  computeOffsetMinutesForIana,
  findMappingEntry,
  formatClockSkew,
  formatClockStatusBarPatch,
  formatErrorStatusBarPatch,
  formatUtcOffset,
  isValidIanaTimeZone,
  normalizeSettings,
  parseMappingLines,
  parseTimezoneSpec,
  parseUtcOffsetMinutes,
  sanitizeDisplayText
} from '../src/time.ts'
import { DEFAULT_SETTINGS } from '../src/types.ts'
import type { ClockSnapshot, ResolvedHost } from '../src/types.ts'

const remoteHost: ResolvedHost = {
  kind: 'ssh',
  hostId: 'ssh:prod-eu',
  hostSlug: 'prod-eu',
  displayLabel: 'prod-eu',
  matchKeys: ['ssh:prod-eu', 'prod-eu']
}

const localHost: ResolvedHost = {
  kind: 'local',
  hostId: 'local',
  hostSlug: 'local',
  displayLabel: 'local',
  matchKeys: ['local']
}

describe('time & timezone parsing', () => {
  test('validates IANA timezones and rejects bogus names', () => {
    assert.equal(isValidIanaTimeZone('America/Los_Angeles'), true)
    assert.equal(isValidIanaTimeZone('Asia/Shanghai'), true)
    assert.equal(isValidIanaTimeZone('UTC'), true)
    assert.equal(isValidIanaTimeZone('Mars/Olympus_Mons'), false)
    assert.equal(isValidIanaTimeZone('America/Los Angeles'), false)
    assert.equal(isValidIanaTimeZone(''), false)
  })

  test('parses fixed UTC offsets and formats cleanly', () => {
    assert.equal(parseUtcOffsetMinutes('UTC'), 0)
    assert.equal(parseUtcOffsetMinutes('GMT'), 0)
    assert.equal(parseUtcOffsetMinutes('Z'), 0)
    assert.equal(parseUtcOffsetMinutes('UTC+8'), 480)
    assert.equal(parseUtcOffsetMinutes('UTC-05:30'), -330)
    assert.equal(parseUtcOffsetMinutes('GMT+0'), 0)
    assert.equal(parseUtcOffsetMinutes('+0530'), 330)
    assert.equal(parseUtcOffsetMinutes('-0400'), -240)
    assert.equal(parseUtcOffsetMinutes('+14:00'), 840)
    assert.equal(parseUtcOffsetMinutes('+15:00'), null)
    assert.equal(parseUtcOffsetMinutes('+08:60'), null)
    assert.equal(parseUtcOffsetMinutes('America/New_York'), null)

    assert.equal(formatUtcOffset(0), 'UTC')
    assert.equal(formatUtcOffset(480), 'UTC+8')
    assert.equal(formatUtcOffset(-330), 'UTC-5:30')
  })

  test('parseTimezoneSpec handles UTC, fixed offsets, and IANA zones', () => {
    assert.deepEqual(parseTimezoneSpec('UTC'), {
      ianaTimeZone: 'UTC',
      utcOffsetMinutes: 0,
      tzAbbr: 'UTC'
    })
    assert.deepEqual(parseTimezoneSpec('UTC+8'), {
      ianaTimeZone: null,
      utcOffsetMinutes: 480,
      tzAbbr: 'UTC+8'
    })
    assert.deepEqual(parseTimezoneSpec('UTC-05:30'), {
      ianaTimeZone: null,
      utcOffsetMinutes: -330,
      tzAbbr: 'UTC-5:30'
    })
    assert.deepEqual(parseTimezoneSpec('America/Los_Angeles'), {
      ianaTimeZone: 'America/Los_Angeles',
      utcOffsetMinutes: null,
      tzAbbr: null
    })
    assert.equal(parseTimezoneSpec('Not/AZone'), null)
  })

  test('computes DST-aware offset for IANA timezone', () => {
    const winterMs = Date.UTC(2026, 0, 15, 12, 0, 0)
    const summerMs = Date.UTC(2026, 6, 15, 12, 0, 0)
    assert.equal(computeOffsetMinutesForIana(winterMs, 'America/Los_Angeles'), -480)
    assert.equal(computeOffsetMinutesForIana(summerMs, 'America/Los_Angeles'), -420)
    assert.equal(computeOffsetMinutesForIana(winterMs, 'Asia/Shanghai'), 480)
    assert.equal(computeOffsetMinutesForIana(summerMs, 'Asia/Shanghai'), 480)
  })
})

describe('status bar formatting & bounds', () => {
  const fixedNowMs = Date.UTC(2026, 0, 15, 22, 35, 9) // Thu Jan 15 2026 22:35:09 UTC

  test('formats full GCP example with Chinese weekday, 24h time, and IANA region (UTC offset)', () => {
    const gcpNowMs = Date.UTC(2026, 11, 25, 7, 38, 0) // Fri Dec 25 2026 02:38 EST (UTC-5)
    const gcpSnapshot: ClockSnapshot = {
      hostId: 'runtime:gcp',
      ianaTimeZone: 'America/New_York',
      utcOffsetMinutes: -300,
      tzAbbr: 'EST',
      clockOffsetMs: 0,
      syncedAtMs: gcpNowMs,
      source: 'terminal'
    }
    const patch = formatClockStatusBarPatch({
      host: { ...remoteHost, kind: 'runtime', displayLabel: 'GCP' },
      snapshot: gcpSnapshot,
      nowMs: gcpNowMs,
      settings: DEFAULT_SETTINGS
    })
    assert.equal(patch.text, 'GCP 2026-12-25 周五 02:38 America/New_York (UTC-5)')
    assert.ok(patch.text.length <= STATUS_BAR_TEXT_MAX)
    assert.equal(patch.icon, 'globe')
    assert.equal(patch.tone, 'accent')

    const shSnapshot: ClockSnapshot = {
      ...gcpSnapshot,
      ianaTimeZone: 'Asia/Shanghai',
      utcOffsetMinutes: 480,
      tzAbbr: 'CST'
    }
    const shPatch = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'SH' },
      snapshot: shSnapshot,
      nowMs: gcpNowMs,
      settings: { ...DEFAULT_SETTINGS, showSeconds: true }
    })
    assert.equal(shPatch.text, 'SH 2026-12-25 周五 15:38:00 Asia/Shanghai (UTC+8)')
  })

  test('formats 24h and 12h with automatic DST for IANA zones', () => {
    const laSnapshot: ClockSnapshot = {
      hostId: 'ssh:la',
      ianaTimeZone: 'America/Los_Angeles',
      utcOffsetMinutes: -480,
      tzAbbr: 'PST',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'ssh'
    }
    const patch24 = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'la' },
      snapshot: laSnapshot,
      nowMs: fixedNowMs,
      settings: { ...DEFAULT_SETTINGS, hourFormat: '24h', showSeconds: false }
    })
    assert.equal(patch24.text, 'la 2026-01-15 周四 14:35 America/Los_Angeles (UTC-8)')
    assert.equal(patch24.tone, 'accent')
    assert.equal(patch24.icon, 'globe')
    assert.equal(patch24.visible, true)

    const patch12Sec = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'la' },
      snapshot: laSnapshot,
      nowMs: fixedNowMs,
      settings: { ...DEFAULT_SETTINGS, hourFormat: '12h', showSeconds: true }
    })
    assert.equal(patch12Sec.text, 'la 2026-01-15 周四 2:35:09 PM America/Los_Angeles (UTC-8)')

    // Summer instant automatically flips to UTC-7 (15:35).
    const summerNowMs = Date.UTC(2026, 6, 15, 22, 35, 9) // Wed Jul 15 2026
    const patchSummer = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'la' },
      snapshot: laSnapshot,
      nowMs: summerNowMs,
      settings: { ...DEFAULT_SETTINGS, hourFormat: '24h', showSeconds: false }
    })
    assert.equal(patchSummer.text, 'la 2026-07-15 周三 15:35 America/Los_Angeles (UTC-7)')
  })

  test('formats fixed offset fallback and applies remote clockOffsetMs', () => {
    const snapshot: ClockSnapshot = {
      hostId: 'ssh:sg',
      ianaTimeZone: null,
      utcOffsetMinutes: 480,
      tzAbbr: null,
      clockOffsetMs: 120_000, // remote clock is 2m ahead
      syncedAtMs: fixedNowMs,
      source: 'ssh'
    }
    const patch = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'sg' },
      snapshot,
      nowMs: fixedNowMs,
      settings: { ...DEFAULT_SETTINGS, showSeconds: true }
    })
    // 2026-01-15 22:35:09 UTC + 2m + 8h = 2026-01-16 Fri 06:37:09
    assert.equal(patch.text, 'sg 2026-01-16 周五 06:37:09 UTC+8')
    assert.match(patch.tooltip, /skew \+120s/)

    const withAbbr = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'in' },
      snapshot: { ...snapshot, utcOffsetMinutes: 330, tzAbbr: 'IST' },
      nowMs: fixedNowMs,
      settings: DEFAULT_SETTINGS
    })
    assert.equal(withAbbr.text, 'in 2026-01-16 周五 04:07 IST (UTC+5:30)')
  })

  test('healthy cached snapshot keeps globe/accent icon, while staleWarning shows warning', () => {
    const snapshot: ClockSnapshot = {
      hostId: 'ssh:la',
      ianaTimeZone: 'America/New_York',
      utcOffsetMinutes: -300,
      tzAbbr: 'EST',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'ssh'
    }
    const healthyCached = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'GCP' },
      snapshot,
      nowMs: fixedNowMs,
      settings: DEFAULT_SETTINGS,
      cached: true
    })
    assert.equal(healthyCached.icon, 'globe')
    assert.equal(healthyCached.tone, 'accent')
    assert.match(healthyCached.tooltip, /source: cached/)

    const failedRefresh = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: 'GCP' },
      snapshot,
      nowMs: fixedNowMs,
      settings: DEFAULT_SETTINGS,
      cached: true,
      staleWarning: 'SSH timed out'
    })
    assert.equal(failedRefresh.icon, 'warning')
    assert.equal(failedRefresh.tone, 'warning')
    assert.match(failedRefresh.tooltip, /SSH timed out/)
  })

  test('respects showHostLabel, showTimezone, and hideOnLocal settings', () => {
    const snapshot: ClockSnapshot = {
      hostId: 'local',
      ianaTimeZone: 'UTC',
      utcOffsetMinutes: 0,
      tzAbbr: 'UTC',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'local'
    }
    const hidden = formatClockStatusBarPatch({
      host: localHost,
      snapshot,
      nowMs: fixedNowMs,
      settings: { ...DEFAULT_SETTINGS, hideOnLocal: true }
    })
    assert.equal(hidden.visible, false)

    const noHost = formatClockStatusBarPatch({
      host: localHost,
      snapshot,
      nowMs: fixedNowMs,
      settings: { ...DEFAULT_SETTINGS, showHostLabel: false, showTimezone: true }
    })
    assert.equal(noHost.text, '2026-01-15 周四 22:35 UTC')

    const minimal = formatClockStatusBarPatch({
      host: localHost,
      snapshot,
      nowMs: fixedNowMs,
      settings: {
        ...DEFAULT_SETTINGS,
        showHostLabel: false,
        showTimezone: false
      }
    })
    assert.equal(minimal.text, '2026-01-15 周四 22:35')
    assert.equal(minimal.tone, 'neutral')
    assert.equal(minimal.visible, true)
  })

  test('clamps long host and long IANA region <= 64 while preserving date, weekday, time, and TZ', () => {
    const veryLongLabel = 'super-long-production-kubernetes-worker-hostname-'.repeat(3)
    const snapshot: ClockSnapshot = {
      hostId: `ssh:${veryLongLabel}`,
      ianaTimeZone: 'America/Argentina/Buenos_Aires',
      utcOffsetMinutes: -180,
      tzAbbr: 'ART',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'ssh'
    }
    const patch = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: veryLongLabel },
      snapshot,
      nowMs: fixedNowMs,
      settings: { ...DEFAULT_SETTINGS, hourFormat: '12h', showSeconds: true },
      staleWarning: 'refresh failed: '.repeat(20)
    })
    assert.ok(patch.text.length <= STATUS_BAR_TEXT_MAX, `text length ${patch.text.length}`)
    assert.ok(patch.tooltip.length <= STATUS_BAR_TOOLTIP_MAX, `tooltip length ${patch.tooltip.length}`)
    assert.match(patch.text, /2026-01-15 周四 7:35:09 PM Buenos_Aires \(UTC-3\)$/)
    assert.equal(patch.tone, 'warning')
    assert.equal(patch.icon, 'warning')

    // Shorter 24h time leaves budget to shrink host and retain the full multi-segment IANA region.
    const patch24 = formatClockStatusBarPatch({
      host: { ...remoteHost, displayLabel: veryLongLabel },
      snapshot,
      nowMs: fixedNowMs,
      settings: DEFAULT_SETTINGS
    })
    assert.ok(patch24.text.length <= STATUS_BAR_TEXT_MAX)
    assert.match(patch24.text, /2026-01-15 周四 19:35 America\/Argentina\/Buenos_Aires \(UTC-3\)$/)

    const errPatch = formatErrorStatusBarPatch(
      { ...remoteHost, displayLabel: veryLongLabel },
      DEFAULT_SETTINGS,
      'x'.repeat(400),
      'unconfigured'
    )
    assert.ok(errPatch.text.length <= STATUS_BAR_TEXT_MAX)
    assert.ok(errPatch.tooltip.length <= STATUS_BAR_TOOLTIP_MAX)
    assert.match(errPatch.text, /--:--$/)
    assert.equal(errPatch.tone, 'warning')
  })

  test('sanitizes control, newline, bidi, and zero-width characters', () => {
    const dirty = 'prod\n\t\u202e\u200bhost\x07\ufeffname'
    assert.equal(sanitizeDisplayText(dirty), 'prod host name')
    assert.equal(clampDisplayText('abcdef', 4), 'abc…')
    assert.equal(formatClockSkew(12), '0ms')
    assert.equal(formatClockSkew(-2500), '-2.5s')
  })

  test('clamps emoji strings without splitting UTF-16 surrogate pairs', () => {
    const clamped = clampDisplayText('ab🚀cd', 4) // 'ab' (2) + '…' (1) = 3 <= 4, no lone surrogate
    assert.equal(clamped, 'ab…')
    assert.ok(clamped.length <= 4)
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clamped), false)
    const exactEmoji = clampDisplayText('🚀🔥🎉', 5) // '🚀' (2) + '🔥' (2) + '…' (1) = 5
    assert.equal(exactEmoji, '🚀🔥…')
    assert.equal(exactEmoji.length, 5)
  })
})

describe('mapping lines & settings normalization', () => {
  test('parses key=value lines and matches keys in priority order', () => {
    const raw = `
      # comment
      invalid-line
      empty=
      =no-key
      prod-eu=Europe/Berlin
      ssh:prod-eu=Europe/Paris
      Runtime:Box=UTC+9
    `
    assert.equal(parseMappingLines(raw).length, 3)
    assert.deepEqual(findMappingEntry(raw, ['ssh:prod-eu', 'prod-eu']), {
      key: 'ssh:prod-eu',
      value: 'Europe/Paris'
    })
    assert.deepEqual(findMappingEntry(raw, ['prod-eu']), {
      key: 'prod-eu',
      value: 'Europe/Berlin'
    })
    assert.deepEqual(findMappingEntry(raw, ['runtime:box']), {
      key: 'Runtime:Box',
      value: 'UTC+9'
    })
    assert.equal(findMappingEntry(raw, ['unknown']), null)
  })

  test('normalizes out-of-range or invalid settings safely', () => {
    const normalized = normalizeSettings({
      hourFormat: 'bogus',
      showSeconds: 'yes',
      resyncIntervalMinutes: 9999,
      sshTimeoutSeconds: 0,
      hostTimezones: 'a=UTC'
    })
    assert.equal(normalized.hourFormat, '24h')
    assert.equal(normalized.showSeconds, false)
    assert.equal(normalized.resyncIntervalMinutes, 1440)
    assert.equal(normalized.sshTimeoutSeconds, 2)
    assert.equal(normalized.hostTimezones, 'a=UTC')
  })
})
