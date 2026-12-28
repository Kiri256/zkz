# yt Keil

用于编译、烧录和调试 F429 / H750 Keil 工程，并通过 MCP 提供构建与调试工具。

## 编译与烧录

| 机型 | 工程 | 烧录范围 |
| --- | --- | --- |
| F429 | `Project/MDK-ARM(uV4)` | 只写应用区，不修改 Boot |
| H750 | `H750/Projects/MDK-ARM/H750_N.uvprojx` | 外部 QSPI，使用 J-Link 和 W25Q32 FLM |

启用 `yt-native` 时，编译前先同步 `.yt/keil-native/`，编译后把 HEX/AXF 复制回真源。未启用时直接编译真源。ARMCC 单文件和子集校验也遵循同一规则：通过 `yt-native.syncKeilTree` 同步后，源码、`-I`/`-J` 头文件目录、preinclude 和版本头覆盖都使用编烧树中的原编码文件，诊断路径再还原到工作区真源；无法同步或编烧树缺少对应路径时拒绝校验，不对 UTF-8 工作区直接调用 ARMCC。

输入快照和产物摘要没有变化时，增量构建直接复用上次成功结果，不启动 UV4。输入快照由工程文件、配置和目标源码的 SHA-256 内容摘要组成，不读取 Git 状态。活动调试会话期间仍可编译或重建；调试使用 `.yt/output.axf` 快照，新构建不会替换当前调试映像。烧录前会检查构建产物是否属于当前源码和配置；旧产物默认拒绝，调试会话存在时会先确认是否断开。

`yt_build_plan` 在预计构建超过 10 秒、缺少可靠历史或存在全量重建风险时，会把下一步建议设为 `background=true`。强制构建应只用于恢复异常构建状态；调用 `force=true` 时记录 `forceReason`，MCP 指标会统计缺少原因的强制调用以及明明可以复用却绕过复用的调用。当结果已经可以直接复用时，强制构建会返回 `status=reuse-available`，只有同时传 `confirmBypassReuse=true` 才会执行。每次实际构建还会记录输入快照、编烧树准备、UV4 执行和结果分析阶段耗时。

## 内容快照与依赖报告

构建输入遍历工程目录中的源码、头文件、库、链接脚本和工程文件，并为每个文件记录内容摘要。文件只改时间戳、内容不变时不会触发重建；内容变化、文件增删或配置变化会阻止复用旧构建结果。子模块目录按普通目录处理，分支、提交、Gitlink 和脏状态不参与构建判断。

每次写入构建状态时还会生成 `.yt/run/keil-dependency-report.json`，记录工程根、机型、Target、工程摘要、源码内容摘要和变化文件。`yt_keil_status.dependencies` 返回这一份内容快照报告；Git 分支和子模块状态由 `yt-gitmodules` 负责查询。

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
| `yt_keil_job` | 查询、取消或列出 `yt-keil` 自己的后台任务 |

`yt_build` 可传 `force=true` 和 `forceReason` 强制执行 UV4，或用 `file`、`files`、`overrides` 执行不生成固件的 ARMCC 校验。ARMCC 校验结果中的 `fidelity.sourceTree` 标明输入来自 `keil-native` 还是 `workspace`；启用文本过滤但同步命令不可用时返回 `native-sync-unavailable`，编烧树缺路径时返回 `native-tree-incomplete`，两种情况都不会生成源码编码诊断。预计较慢或强制构建优先传 `background=true`；后台 worker 延迟到 MCP 响应发出后的下一轮事件循环启动，后台任务通过本服务的 `yt_keil_job` 查询或取消，完成和取消状态都带有业务 `outcome`。`detail=full` 查询可用 `maxDiagnostics` 和 `logLines` 限制诊断及日志行数。2 秒内取得的预检输入快照会直接复用给实际构建，避免重复扫描。MCP 指标中的 `cacheHits` 只统计完整结果命中，旧的部分复用信号单列为 `legacyCacheHits`。`yt-keil` 不依赖 `yt-code` 查询任务。

MCP 状态默认返回摘要，`detail=full` 才返回完整变化文件、诊断和依赖列表。`yt_keil_status` 与 `yt_debug_status` 的源码和产物时效快照最多复用 5 秒，工程锁、操作状态和调试会话始终实时读取；返回中的 `cache` 或 `artifactCache` 给出缓存年龄和有效时间。输入文件的 SHA-256 摘要还会写入 `.yt/run/keil-input-digest-cache.json`，扩展重载后只重新读取大小、时间戳或 inode 变化的文件；异步扫描使用目录批次和 16 个文件 worker，避免为大工程一次创建数万个并行任务。构建工具默认省略 `logTail`，传 `includeLog=true` 才附带。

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
