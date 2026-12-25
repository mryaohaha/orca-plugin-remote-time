import { assert, describe, test } from 'orca/testing'
import {
  HOST_STATUS_BAR_TEXT_MAX,
  STATUS_BAR_TEXT_MAX,
  STATUS_BAR_TOOLTIP_MAX,
  clampDisplayText,
  computeOffsetMinutesForIana,
  findMappingEntry,
  formatClockSkew,
  formatClockStatusBarPatches,
  formatErrorStatusBarPatches,
  formatUtcOffset,
  isValidIanaTimeZone,
  normalizeSettings,
  parseMappingLines,
  parseTimezoneSpec,
  parseUtcOffsetMinutes,
  sanitizeDisplayText
} from '../src/time.ts'
import {
  DEFAULT_SETTINGS,
  HOST_STATUS_BAR_ITEM_ID,
  STATUS_BAR_ITEM_ID,
  TIMEZONE_STATUS_BAR_ITEM_ID
} from '../src/types.ts'
import type { ClockSnapshot, ResolvedHost, StatusBarItemPatch } from '../src/types.ts'

function byId(patches: StatusBarItemPatch[]) {
  return {
    host: patches.find((p) => p.id === HOST_STATUS_BAR_ITEM_ID)!,
    clock: patches.find((p) => p.id === STATUS_BAR_ITEM_ID)!,
    tz: patches.find((p) => p.id === TIMEZONE_STATUS_BAR_ITEM_ID)!
  }
}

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

describe('status bar formatting & bounds (3-item layout)', () => {
  const fixedNowMs = Date.UTC(2026, 0, 15, 22, 35, 9) // Thu Jan 15 2026 22:35:09 UTC

  test('formats 3 color-coded items with Chinese weekday, Chinese city, and shared rich tooltip', () => {
    const gcpNowMs = Date.UTC(2026, 11, 25, 8, 47, 0) // Fri Dec 25 2026 03:47 EST (UTC-5)
    const gcpSnapshot: ClockSnapshot = {
      hostId: 'runtime:gcp',
      ianaTimeZone: 'America/New_York',
      utcOffsetMinutes: -300,
      tzAbbr: 'EST',
      clockOffsetMs: 0,
      syncedAtMs: gcpNowMs,
      source: 'terminal'
    }
    assert.equal(DEFAULT_SETTINGS.showHostLabel, true)
    assert.equal(DEFAULT_SETTINGS.showTimezone, true)

    const patches = formatClockStatusBarPatches({
      host: { ...remoteHost, kind: 'runtime', displayLabel: 'GCP' },
      snapshot: gcpSnapshot,
      nowMs: gcpNowMs,
      settings: DEFAULT_SETTINGS
    })
    assert.deepEqual(
      patches.map((p) => p.id),
      [HOST_STATUS_BAR_ITEM_ID, STATUS_BAR_ITEM_ID, TIMEZONE_STATUS_BAR_ITEM_ID]
    )
    const items = byId(patches)
    assert.equal(items.host.text, 'GCP')
    assert.equal(items.host.icon, 'cloud')
    assert.equal(items.host.tone, 'neutral')
    assert.equal(items.host.visible, true)

    assert.equal(items.clock.text, '2026-12-25 周五 03:47')
    assert.equal(items.clock.icon, 'calendar')
    assert.equal(items.clock.tone, 'accent')
    assert.equal(items.clock.visible, true)

    assert.equal(items.tz.text, '纽约 UTC-5')
    assert.equal(items.tz.icon, 'globe')
    assert.equal(items.tz.tone, 'neutral')
    assert.equal(items.tz.visible, true)

    assert.equal(items.host.tooltip, items.clock.tooltip)
    assert.equal(items.tz.tooltip, items.clock.tooltip)
    assert.match(items.clock.tooltip, /GCP: 2026-12-25 周五 03:47 · America\/New_York \(UTC-5\)/)

    const cases: Array<[string, string, string]> = [
      ['Asia/Shanghai', '2026-12-25 周五 16:47', '上海 UTC+8'],
      ['America/Los_Angeles', '2026-12-25 周五 00:47', '洛杉矶 UTC-8'],
      ['Asia/Tokyo', '2026-12-25 周五 17:47', '东京 UTC+9'],
      ['Europe/London', '2026-12-25 周五 08:47', '伦敦 UTC+0'],
      ['UTC', '2026-12-25 周五 08:47', 'UTC'],
      ['Atlantic/Reykjavik', '2026-12-25 周五 08:47', 'Reykjavik UTC+0'],
      ['America/Costa_Rica', '2026-12-25 周五 02:47', 'Costa Rica UTC-6']
    ]
    for (const [tz, expectedClock, expectedTz] of cases) {
      const p = byId(
        formatClockStatusBarPatches({
          host: { ...remoteHost, kind: 'runtime', displayLabel: 'GCP' },
          snapshot: { ...gcpSnapshot, ianaTimeZone: tz },
          nowMs: gcpNowMs,
          settings: DEFAULT_SETTINGS
        })
      )
      assert.equal(p.clock.text, expectedClock, `clock ${tz}`)
      assert.equal(p.tz.text, expectedTz, `tz ${tz}`)
    }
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
    const items24 = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'la' },
        snapshot: laSnapshot,
        nowMs: fixedNowMs,
        settings: { ...DEFAULT_SETTINGS, hourFormat: '24h', showSeconds: false }
      })
    )
    assert.equal(items24.host.text, 'la')
    assert.equal(items24.clock.text, '2026-01-15 周四 14:35')
    assert.equal(items24.tz.text, '洛杉矶 UTC-8')

    const items12Sec = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'la' },
        snapshot: laSnapshot,
        nowMs: fixedNowMs,
        settings: { ...DEFAULT_SETTINGS, hourFormat: '12h', showSeconds: true }
      })
    )
    assert.equal(items12Sec.clock.text, '2026-01-15 周四 2:35:09 PM')
    assert.equal(items12Sec.tz.text, '洛杉矶 UTC-8')

    // Summer instant automatically flips to UTC-7 (15:35).
    const summerNowMs = Date.UTC(2026, 6, 15, 22, 35, 9) // Wed Jul 15 2026
    const itemsSummer = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'la' },
        snapshot: laSnapshot,
        nowMs: summerNowMs,
        settings: { ...DEFAULT_SETTINGS, hourFormat: '24h', showSeconds: false }
      })
    )
    assert.equal(itemsSummer.clock.text, '2026-07-15 周三 15:35')
    assert.equal(itemsSummer.tz.text, '洛杉矶 UTC-7')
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
    const items = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'sg' },
        snapshot,
        nowMs: fixedNowMs,
        settings: { ...DEFAULT_SETTINGS, showSeconds: true }
      })
    )
    // 2026-01-15 22:35:09 UTC + 2m + 8h = 2026-01-16 Fri 06:37:09
    assert.equal(items.clock.text, '2026-01-16 周五 06:37:09')
    assert.equal(items.tz.text, 'UTC+8')
    assert.match(items.clock.tooltip, /skew \+120s/)

    const withAbbr = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'in' },
        snapshot: { ...snapshot, utcOffsetMinutes: 330, tzAbbr: 'IST' },
        nowMs: fixedNowMs,
        settings: DEFAULT_SETTINGS
      })
    )
    assert.equal(withAbbr.clock.text, '2026-01-16 周五 04:07')
    assert.equal(withAbbr.tz.text, 'IST UTC+5:30')
  })

  test('healthy cached keeps calendar/accent; staleWarning sets warning only on clock', () => {
    const snapshot: ClockSnapshot = {
      hostId: 'ssh:la',
      ianaTimeZone: 'America/New_York',
      utcOffsetMinutes: -300,
      tzAbbr: 'EST',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'ssh'
    }
    const healthy = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'GCP' },
        snapshot,
        nowMs: fixedNowMs,
        settings: DEFAULT_SETTINGS,
        cached: true
      })
    )
    assert.equal(healthy.host.icon, 'cloud')
    assert.equal(healthy.host.tone, 'neutral')
    assert.equal(healthy.clock.icon, 'calendar')
    assert.equal(healthy.clock.tone, 'accent')
    assert.equal(healthy.tz.icon, 'globe')
    assert.equal(healthy.tz.tone, 'neutral')
    assert.match(healthy.clock.tooltip, /source: cached/)

    const stale = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'GCP' },
        snapshot,
        nowMs: fixedNowMs,
        settings: DEFAULT_SETTINGS,
        cached: true,
        staleWarning: 'SSH timed out'
      })
    )
    assert.equal(stale.host.icon, 'cloud')
    assert.equal(stale.host.tone, 'neutral')
    assert.equal(stale.clock.icon, 'warning')
    assert.equal(stale.clock.tone, 'warning')
    assert.equal(stale.tz.icon, 'globe')
    assert.equal(stale.tz.tone, 'neutral')
    assert.match(stale.clock.tooltip, /SSH timed out/)
  })

  test('handles local, hideOnLocal, showHostLabel/showTimezone, no-workspace, idle, and error states', () => {
    const localSnapshot: ClockSnapshot = {
      hostId: 'local',
      ianaTimeZone: 'UTC',
      utcOffsetMinutes: 0,
      tzAbbr: 'UTC',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'local'
    }
    const localItems = byId(
      formatClockStatusBarPatches({
        host: localHost,
        snapshot: localSnapshot,
        nowMs: fixedNowMs,
        settings: DEFAULT_SETTINGS
      })
    )
    assert.equal(localItems.host.text, 'local')
    assert.equal(localItems.host.icon, 'terminal')
    assert.equal(localItems.host.tone, 'neutral')
    assert.equal(localItems.clock.icon, 'calendar')
    assert.equal(localItems.clock.tone, 'neutral')
    assert.equal(localItems.tz.text, 'UTC')
    assert.equal(localItems.tz.visible, true)

    const hidden = byId(
      formatClockStatusBarPatches({
        host: localHost,
        snapshot: localSnapshot,
        nowMs: fixedNowMs,
        settings: { ...DEFAULT_SETTINGS, hideOnLocal: true }
      })
    )
    assert.equal(hidden.host.visible, false)
    assert.equal(hidden.clock.visible, false)
    assert.equal(hidden.tz.visible, false)

    const noHostNoTz = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: 'GCP' },
        snapshot: localSnapshot,
        nowMs: fixedNowMs,
        settings: { ...DEFAULT_SETTINGS, showHostLabel: false, showTimezone: false }
      })
    )
    assert.equal(noHostNoTz.host.visible, false)
    assert.equal(noHostNoTz.clock.visible, true)
    assert.equal(noHostNoTz.tz.visible, false)

    const noWs = byId(formatErrorStatusBarPatches(null, DEFAULT_SETTINGS, 'No active workspace', 'idle'))
    assert.equal(noWs.host.visible, false)
    assert.equal(noWs.clock.text, '--:--')
    assert.equal(noWs.clock.icon, 'calendar')
    assert.equal(noWs.clock.tone, 'neutral')
    assert.equal(noWs.clock.visible, true)
    assert.equal(noWs.tz.visible, false)

    const idle = byId(
      formatErrorStatusBarPatches(
        { ...remoteHost, displayLabel: 'GCP' },
        DEFAULT_SETTINGS,
        'Syncing...',
        'idle'
      )
    )
    assert.equal(idle.host.text, 'GCP')
    assert.equal(idle.host.tone, 'neutral')
    assert.equal(idle.host.visible, true)
    assert.equal(idle.clock.text, '--:--')
    assert.equal(idle.clock.icon, 'calendar')
    assert.equal(idle.clock.tone, 'neutral')
    assert.equal(idle.tz.visible, false)

    const err = byId(
      formatErrorStatusBarPatches(
        { ...remoteHost, displayLabel: 'GCP' },
        DEFAULT_SETTINGS,
        'offline',
        'error'
      )
    )
    assert.equal(err.host.text, 'GCP')
    assert.equal(err.host.tone, 'warning')
    assert.equal(err.host.visible, true)
    assert.equal(err.clock.text, '--:--')
    assert.equal(err.clock.icon, 'warning')
    assert.equal(err.clock.tone, 'warning')
    assert.equal(err.tz.visible, false)
  })

  test('clamps host <= 24, clock/tz <= 64, and tooltip <= 256', () => {
    const veryLongLabel = 'super-long-production-kubernetes-worker-hostname-'.repeat(3)
    const snapshot: ClockSnapshot = {
      hostId: `ssh:${veryLongLabel}`,
      ianaTimeZone: 'America/Argentina/ComodRivadavia',
      utcOffsetMinutes: -180,
      tzAbbr: 'ART',
      clockOffsetMs: 0,
      syncedAtMs: fixedNowMs,
      source: 'ssh'
    }
    const items = byId(
      formatClockStatusBarPatches({
        host: { ...remoteHost, displayLabel: veryLongLabel },
        snapshot,
        nowMs: fixedNowMs,
        settings: { ...DEFAULT_SETTINGS, hourFormat: '12h', showSeconds: true },
        staleWarning: 'refresh failed: '.repeat(20)
      })
    )
    assert.ok(items.host.text.length <= HOST_STATUS_BAR_TEXT_MAX, `host length ${items.host.text.length}`)
    assert.ok(items.clock.text.length <= STATUS_BAR_TEXT_MAX)
    assert.ok(items.tz.text.length <= STATUS_BAR_TEXT_MAX)
    assert.ok(items.clock.tooltip.length <= STATUS_BAR_TOOLTIP_MAX)
    assert.equal(items.tz.text, 'ComodRivadavia UTC-3')
    assert.equal(items.clock.tone, 'warning')
    assert.equal(items.clock.icon, 'warning')

    const errItems = byId(
      formatErrorStatusBarPatches(
        { ...remoteHost, displayLabel: veryLongLabel },
        DEFAULT_SETTINGS,
        'x'.repeat(400),
        'unconfigured'
      )
    )
    assert.ok(errItems.host.text.length <= HOST_STATUS_BAR_TEXT_MAX)
    assert.ok(errItems.clock.tooltip.length <= STATUS_BAR_TOOLTIP_MAX)
    assert.equal(errItems.clock.text, '--:--')
    assert.equal(errItems.clock.tone, 'warning')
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
