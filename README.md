# Remote Server Time (`remote-time`)

在 Orca 桌面端右侧状态栏以 3 个配色分明的独立状态栏项展示当前活跃工作区所属远程服务器的信息：
`☁ GCP` | `📅 2026-12-25 周五 03:47` | `🌐 纽约 UTC-5`

Displays the active remote server across 3 color-coded right-aligned status bar items using Orca's native spacing and hierarchy (`☁ GCP` neutral, `📅 2026-12-25 周五 03:47` accent, `🌐 纽约 UTC-5` neutral), with zero-config support for both `ssh:` and paired `runtime:` hosts.

## 功能 / Features

- **多源主机识别**：监听 `workspace.changed` 并结合 `workspace.list()`、`project.list()`、本地只读 `profile-state.db`（`workspaceSession.activeWorkspaceExecutionHostId` 与 `sshTargets`）、`orca host list` / `orca environment list` 与 `~/.ssh/config` 精确别名，准确识别 `local`、`ssh:...` 与配对 `runtime:...` 工作区（包括 `workspace.list()` 省略的配对工作区与带空格/自定义端口的 SSH 目标）。
- **四层校时策略**：
  1. `hostTimezones` 手动覆盖（零子进程）；
  2. `local` 工作区直接读取本机时钟；
  3. 非交互 SSH 单次探针（`BatchMode=yes`、`-p <port>`、无 shell 拼接、`--` 分隔、严格目标校验、防回显 `ORCA_RT_BEGIN`/`ORCA_RT_END` 标记、分离 `ENV_TZ` 与 `SYS_TZ` 防止异常 `$TZ` 掩盖系统时区、RTT 中点计算时钟偏移）；
  4. 无 SSH 的配对 `runtime:` 主机（`allowPairedTerminalProbe: true`）通过 Orca CLI 执行一次性自动关闭终端探针（`<512` 字节命令，轮询 `terminal read` 直至 `ORCA_RT_END`，并在 `finally` 中 `close --tab`，结果缓存至少 6 小时且失败冷却 60 秒；手动点击状态栏可立即重采）。
- **自动夏令时与去重**：优先使用 `Intl.DateTimeFormat` 按 IANA 时区渲染，缺失时回退至固定 UTC 偏移（如 `UTC+8`、`UTC-5:30`）；按 Unicode 码点安全截断（`text <= 64`、`tooltip <= 256`）并对 `statusBar.update` IPC 去重。
- **跨平台 CLI 发现**：自动探测 macOS（`.app/Contents/Resources/bin/orca`、Homebrew 等）、Linux（shim / `/opt/Orca/resources/bin/orca-ide`，避开 GNOME Python `orca`）与 Windows Orca CLI 路径。
- **最小权限**：仅声明 `workspace:read`、`settings:own`、`storage:own`（不请求 `terminal:send` / `terminal:read`）。

## 设置项 / Settings

| Key | Default | Description |
| --- | --- | --- |
| `hourFormat` | `24h` | `24h` (`14:35`) or `12h` (`2:35 PM`) |
| `showSeconds` | `false` | Show seconds in status bar |
| `showHostLabel` | `true` | Show the `remote-host` item (`☁ GCP` / `local`) |
| `showTimezone` | `true` | Show the `remote-timezone` item (`🌐 纽约 UTC-5`) |
| `hideOnLocal` | `false` | Hide item when active workspace is local |
| `allowPairedTerminalProbe` | `true` | Zero-config one-shot auto-closing terminal probe for paired `runtime:` hosts without SSH (cached >= 6h) |
| `resyncIntervalMinutes` | `10` | Background re-probe interval for SSH hosts (`1`–`1440`) |
| `sshTimeoutSeconds` | `5` | SSH connect/probe timeout (`2`–`30`) |
| `hostTimezones` | `""` | Manual overrides, one `hostIdOrName=America/Los_Angeles` or `=UTC+8` per line |
| `hostSshMap` | `""` | Manual SSH targets for `runtime:` or aliased `ssh:` hosts, one `hostIdOrName=user@host` (or SSH alias) per line |

Clicking the status bar item invokes `remote-time.refresh` to refresh host metadata and re-probe immediately. Diagnostics are logged via `orca plugin logs <pluginKey>`.

## 开发与加载 / Dev & Load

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
- **`runtime:` 一次性终端探针**：仅在无 `hostTimezones` / SSH 目标时触发，且默认至少缓存 6 小时以减少终端标签页闪烁；如需完全静默，可配置 `hostTimezones`、`hostSshMap` 或关闭 `allowPairedTerminalProbe`。
- **`hostSshMap` 端口**：请使用 SSH config 别名（并在 `~/.ssh/config` 中配置 `Port`）或标准 `user@host`。
