import type { HostMethods } from 'orca/host'

export type HourFormat = '24h' | '12h'
export type ClockSource = 'local' | 'ssh' | 'terminal' | 'override' | 'cached'
export type HostKind = 'local' | 'ssh' | 'runtime' | 'unknown'
export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type StatusBarIcon =
  | 'globe'
  | 'cloud'
  | 'calendar'
  | 'terminal'
  | 'warning'
  | 'info'
  | 'refresh'

export interface PluginSettings {
  hourFormat: HourFormat
  showSeconds: boolean
  showHostLabel: boolean
  showTimezone: boolean
  hideOnLocal: boolean
  allowPairedTerminalProbe: boolean
  resyncIntervalMinutes: number
  sshTimeoutSeconds: number
  hostTimezones: string
  hostSshMap: string
}

export const DEFAULT_SETTINGS: PluginSettings = {
  hourFormat: '24h',
  showSeconds: false,
  showHostLabel: true,
  showTimezone: true,
  hideOnLocal: false,
  allowPairedTerminalProbe: true,
  resyncIntervalMinutes: 10,
  sshTimeoutSeconds: 5,
  hostTimezones: '',
  hostSshMap: ''
}

export const HOST_STATUS_BAR_ITEM_ID = 'remote-host'
export const STATUS_BAR_ITEM_ID = 'remote-clock'
export const TIMEZONE_STATUS_BAR_ITEM_ID = 'remote-timezone'
export type StatusBarItemId =
  | typeof HOST_STATUS_BAR_ITEM_ID
  | typeof STATUS_BAR_ITEM_ID
  | typeof TIMEZONE_STATUS_BAR_ITEM_ID
export const REFRESH_COMMAND_ID = 'remote-time.refresh'
export const STORAGE_CACHE_KEY = 'clockSnapshots.v1'

export type WorkspaceContext = HostMethods['workspace.readContext']['result']
export type WorkspaceRow = HostMethods['workspace.list']['result']['workspaces'][number]
export type ProjectRow = HostMethods['project.list']['result']['projects'][number]

export interface HostMetadata {
  id: string
  kind?: string
  name?: string
  machineName?: string
  selector?: string
  platform?: string
  connected?: boolean
  connectionStatus?: string
}

export interface EnvironmentMetadata {
  id: string
  name?: string
  runtimeId?: string | null
  hostPlatform?: string
  source?: string
  connectionDependency?: string
  sshAccess?: { sshTargetId?: string } | null
  orcadDeployment?: { kind?: string; sshTargetId?: string } | null
}

export interface HostCatalog {
  hosts: HostMetadata[]
  environments: EnvironmentMetadata[]
  fetchedAtMs: number
}

export interface SshTargetRecord {
  id: string
  label?: string
  host?: string
  port?: number
  username?: string
  configHost?: string
}

export interface ProfileState {
  profileId: string
  activeWorkspaceExecutionHostId: string | null
  activeWorktreeId: string | null
  activeWorkspaceKey: string | null
  sshTargets: SshTargetRecord[]
}

export interface ResolvedHost {
  kind: HostKind
  hostId: string
  hostSlug: string
  displayLabel: string
  matchKeys: string[]
  workspaceId?: string
  workspaceKind?: 'worktree' | 'folder'
  workspaceName?: string
  projectId?: string | null
  /** SSH target ID when hostId is ssh:... or linked from runtime:... via sshAccess/orcadDeployment. */
  linkedSshTargetId?: string | null
  /** SSH alias/label from `orca host list` (host.name), only populated when matching an SSH target. */
  linkedSshName?: string | null
  /** Full SSH target details from local read-only profile-state.db when available. */
  sshConfigHost?: string | null
  sshHost?: string | null
  sshPort?: number | null
  sshUsername?: string | null
  sshLabel?: string | null
  /** Exact non-wildcard ~/.ssh/config Host alias matched for a runtime:... host. */
  sshConfigAlias?: string | null
  /** Selector passed to `orca --environment` for paired runtime:... hosts. */
  envSelector?: string | null
  /** Platform reported for paired runtime:... host (e.g. linux, darwin, win32). */
  envPlatform?: string | null
  hostMetaName?: string | null
}

export interface ClockSnapshot {
  hostId: string
  ianaTimeZone: string | null
  utcOffsetMinutes: number | null
  tzAbbr: string | null
  clockOffsetMs: number
  syncedAtMs: number
  source: ClockSource
}

export type ProbeFailureReason =
  | 'unconfigured'
  | 'ssh_failed'
  | 'terminal_failed'
  | 'timeout'
  | 'invalid_target'
  | 'parse_error'
  | 'aborted'

export type ProbeResult =
  | { ok: true; snapshot: ClockSnapshot }
  | { ok: false; reason: ProbeFailureReason; message: string }

export interface StatusBarPatch {
  text: string
  icon: StatusBarIcon
  tone: StatusBarTone
  tooltip: string
  visible: boolean
}

export interface StatusBarItemPatch extends StatusBarPatch {
  id: StatusBarItemId
}

export interface MappingEntry {
  key: string
  value: string
}
