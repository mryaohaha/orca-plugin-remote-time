# Remote Server Time (`remote-time`)

在 Orca 桌面端右侧状态栏实时显示当前活跃工作区所属远程服务器的时间与时区。
Shows the current time and timezone of the remote server hosting the active Orca workspace in the desktop status bar.

## 功能 / Features

- **跟随活跃工作区**：监听 `workspace.changed` 并结合 `workspace.list()` / `project.list()` 识别 `local`、`ssh:...`、`runtime:...` 主机（含文件夹工作区回退与不透明 SSH target ID 解析）。
- **低开销精准校时**：通过单次非交互 SSH 探针（`BatchMode=yes`、无 shell 拼接、严格目标校验、RTT 中点估算偏移量）读取远程时间戳、UTC 偏移与 IANA 时区，本地 `1s` 定时刷新并在非秒级模式下对 `statusBar.update` IPC 去重。
- **自动夏令时**：优先使用 `Intl.DateTimeFormat` 按 IANA 时区渲染，缺失时回退至固定 UTC 偏移（如 `UTC+8`、`UTC-5:30`）。
- **缓存与容错**：使用 `storage:own` 持久化远程快照，切换主机或重启时立即显示缓存时间并在后台刷新；未配置或离线时以 `warning` 状态与提示说明引导配置 `hostTimezones` / `hostSshMap`。
- **最小权限**：仅声明 `workspace:read`、`settings:own`、`storage:own`（不请求 `terminal:send` / `terminal:read`）。

## 设置项 / Settings

| Key | Default | Description |
| --- | --- | --- |
| `hourFormat` | `24h` | `24h` (`14:35`) or `12h` (`2:35 PM`) |
| `showSeconds` | `false` | Show seconds in status bar |
| `showHostLabel` | `true` | Prefix time with host short name |
| `showTimezone` | `true` | Append timezone label / UTC offset |
| `hideOnLocal` | `false` | Hide item when active workspace is local |
| `resyncIntervalMinutes` | `10` | Background re-probe interval (`1`–`1440`) |
| `sshTimeoutSeconds` | `5` | SSH connect/probe timeout (`2`–`30`) |
| `hostTimezones` | `""` | Manual overrides, one `hostIdOrName=America/Los_Angeles` or `=UTC+8` per line |
| `hostSshMap` | `""` | Manual SSH targets for `runtime:` or opaque `ssh:` IDs, one `hostIdOrName=user@host` (or SSH alias) per line |

Clicking the status bar item invokes `remote-time.refresh` to refresh host metadata and re-probe immediately.

## 开发与加载 / Dev & Load

Install directly from GitHub on Orca Desktop (review requested capabilities before approving):

```bash
orca plugin install mryaohaha/orca-plugin-remote-time
# Approve with the fingerprint printed by Orca:
# orca plugin install mryaohaha/orca-plugin-remote-time --approve <fingerprint>
```

```bash
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

Load locally as a development plugin (review requested capabilities before approving):

```bash
orca plugin dev load .
# Approve with the fingerprint printed by Orca:
# orca plugin dev load . --approve <fingerprint>
```

## 已知限制 / Known Limitations

- **仅支持 Orca Desktop**：Orca 的 `statusBar.update` 契约仅在桌面端渲染；Web 客户端与 Mobile 客户端暂不显示插件状态栏项。
- **桌面多窗口共享同一状态栏值**：Orca 当前按插件与 `itemId` 全局存储状态栏文本并广播给所有窗口。
- **无 SSH 的 `runtime:` 主机**：Orca 插件 Host API 不提供直接查询配对主机时钟的 RPC；若 `runtime:...` 主机未关联 SSH 目标，请通过 `hostTimezones` 指定时区或通过 `hostSshMap` 映射 SSH 目标。
- **`hostSshMap` 端口**：请使用 SSH config 别名（并在 `~/.ssh/config` 中配置 `Port`）或标准 `user@host`。
