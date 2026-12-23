# yt Keil

用于编译、烧录和调试 F429 / H750 Keil 工程，并通过 MCP 提供构建与调试工具。

## 编译与烧录

| 机型 | 工程 | 烧录范围 |
| --- | --- | --- |
| F429 | `Project/MDK-ARM(uV4)` | 只写应用区，不修改 Boot |
| H750 | `H750/Projects/MDK-ARM/H750_N.uvprojx` | 外部 QSPI，使用 J-Link 和 W25Q32 FLM |

启用 `yt-native` 时，编译前先同步 `.yt/keil-native/`，编译后把 HEX/AXF 复制回真源。未启用时直接编译真源。

输入快照和产物摘要没有变化时，增量构建直接复用上次成功结果，不启动 UV4。烧录前会检查构建产物是否属于当前源码和配置；旧产物默认拒绝，调试会话存在时会先确认是否断开。

## Git 子模块

产品仓存在 `.gitmodules` 时，构建输入快照会记录各子模块的 Gitlink、实际提交、初始化和脏状态。子模块中的源文件使用子模块仓库索引里的 blob 标识，干净文件只改时间戳不会触发重建；子模块提交、工作区修改或产品固定的 Gitlink 变化会改变快照并阻止复用旧构建结果。

每次写入构建状态时还会生成 `.yt/run/keil-dependency-report.json`，记录产品提交、机型、Target、工程摘要、编码树开关、Keil 扩展版本，以及每个组件的已提交/暂存/实际 SHA、声明分支和产品组合矩阵。`yt_keil_status.dependencies` 返回当前依赖身份和受影响产品；`yt-gitmodules delivery --require-build` 会核对最近一次成功构建是否对应当前完整依赖。

## 调试

“配置调试”会写入 `.vscode/launch.json`，复用 Cortex-Debug 和当前机型的 J-Link GDB Server。

调试 MCP 复用编辑器中的调试会话：

| 工具 | 用途 |
| --- | --- |
| `yt_debug_status` | 查看调试会话、产物状态和写入策略 |
| `yt_debug_control` | 准备、启动、停止、暂停、继续、单步或重启调试 |
| `yt_debug_inspect` | 读取线程、调用栈、变量、寄存器、内存和断点 |
| `yt_debug_breakpoints` | 设置、移除或清除 MCP 创建的断点 |
| `yt_debug_write` | 经用户确认后写变量、寄存器或内存 |

写入默认全部关闭，并可在 `.yt/settings.jsonc` 的 `keil.debugWrites` 中配置允许的内存范围。每次写入都需要确认：

```jsonc
{
  "keil": {
    "debugWrites": {
      "enabled": false,
      "memoryRanges": ["0x20000000-0x2001FFFF"]
    }
  }
}
```

## 命令

| 命令 | 用途 |
| --- | --- |
| `yt-keil.keilBuild` | 增量编译 |
| `yt-keil.keilRebuild` | 全量重建 |
| `yt-keil.keilFlash` | 校验并烧录当前产物 |
| `yt-keil.prepareCortexDebug` | 准备 AXF 和源路径映射 |
| `yt-keil.configureLaunch` | 生成或更新调试配置 |
| `yt-keil.switchFlavor` | 切换 F429 / H750 |

## 构建 MCP

扩展提供 `yt-keil` MCP：

| 工具 | 用途 |
| --- | --- |
| `yt_keil_status` | 查看当前工程、上次构建、输入变化和产物状态 |
| `yt_build_plan` | 估算受影响单元和构建耗时 |
| `yt_build` / `yt_rebuild` | 编译、重建或执行 ARMCC 子集检查 |
| `yt_flash` | 校验后烧录 |

`yt_build` 可传 `force=true` 强制执行 UV4，或用 `file`、`files`、`overrides` 执行不生成固件的 ARMCC 校验。后台任务可通过 `yt-code` 的 `yt_job` 查询或取消。

MCP 状态默认返回摘要，`detail=full` 才返回完整变化文件、诊断和依赖列表；构建工具默认省略 `logTail`，传 `includeLog=true` 才附带。

## 设置

设置位于 `.yt/settings.jsonc`：

- 顶层 `flavor`：当前机型，`f429` 或 `h750`。
- `keil.uv4Path`、`armccPath`、`gdbPath`、`packRoot`：工具路径。
- 机型下的 `jlinkPath`、`jlinkGdbServerPath`、`device`、`svdFile`、`target`：调试和烧录配置。
- `keil.buildTimeoutMs`：构建超时，默认 10 分钟。
- `keil.debugWrites`：调试写入开关和内存范围。

## 限制

- 烧录始终执行地址范围检查，旧产物需要显式允许才能烧录。
- 调试 MCP 只控制由它启动的会话；不会抢占用户手动启动的调试。
- 依赖调试适配器支持的操作以 Cortex-Debug 和目标设备返回结果为准。

## 共享状态字段

`yt_keil_status` 等只读状态结果统一携带 `workspaceRevision`、`generatedAt`、`cached` 和 `partial`。传 `detail=full` 时增加 `gitRevision`、`encodingRevision`、`codeRevision` 和 `buildRevision`。缓存命中保持首次生成时间；构建、读取或快照不完整时保留原结果并标记 `partial=true`。
