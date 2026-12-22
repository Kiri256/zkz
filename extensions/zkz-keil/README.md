# zkz Keil

用于编译、烧录和调试 F429 / H750 Keil 工程，并通过 MCP 提供构建与调试工具。

## 编译与烧录

| 机型 | 工程 | 烧录范围 |
| --- | --- | --- |
| F429 | `Project/MDK-ARM(uV4)` | 只写应用区，不修改 Boot |
| H750 | `H750/Projects/MDK-ARM/H750_N.uvprojx` | 外部 QSPI，使用 J-Link 和 W25Q32 FLM |

启用 `zkz-native` 时，编译前先同步 `.zkz/keil-native/`，编译后把 HEX/AXF 复制回真源。未启用时直接编译真源。

输入快照和产物摘要没有变化时，增量构建直接复用上次成功结果，不启动 UV4。烧录前会检查构建产物是否属于当前源码和配置；旧产物默认拒绝，调试会话存在时会先确认是否断开。

## 调试

“配置调试”会写入 `.vscode/launch.json`，复用 Cortex-Debug 和当前机型的 J-Link GDB Server。

调试 MCP 复用编辑器中的调试会话：

| 工具 | 用途 |
| --- | --- |
| `zkz_debug_status` | 查看调试会话、产物状态和写入策略 |
| `zkz_debug_control` | 准备、启动、停止、暂停、继续、单步或重启调试 |
| `zkz_debug_inspect` | 读取线程、调用栈、变量、寄存器、内存和断点 |
| `zkz_debug_breakpoints` | 设置、移除或清除 MCP 创建的断点 |
| `zkz_debug_write` | 经用户确认后写变量、寄存器或内存 |

写入默认全部关闭，并可在 `.zkz/settings.jsonc` 的 `keil.debugWrites` 中配置允许的内存范围。每次写入都需要确认：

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
| `zkz-keil.keilBuild` | 增量编译 |
| `zkz-keil.keilRebuild` | 全量重建 |
| `zkz-keil.keilFlash` | 校验并烧录当前产物 |
| `zkz-keil.prepareCortexDebug` | 准备 AXF 和源路径映射 |
| `zkz-keil.configureLaunch` | 生成或更新调试配置 |
| `zkz-keil.switchFlavor` | 切换 F429 / H750 |

## 构建 MCP

扩展提供 `zkz-keil` MCP：

| 工具 | 用途 |
| --- | --- |
| `zkz_keil_status` | 查看当前工程、上次构建、输入变化和产物状态 |
| `zkz_build_plan` | 估算受影响单元和构建耗时 |
| `zkz_build` / `zkz_rebuild` | 编译、重建或执行 ARMCC 子集检查 |
| `zkz_flash` | 校验后烧录 |

`zkz_build` 可传 `force=true` 强制执行 UV4，或用 `file`、`files`、`overrides` 执行不生成固件的 ARMCC 校验。后台任务可通过 `zkz-code` 的 `zkz_job` 查询或取消。

## 设置

设置位于 `.zkz/settings.jsonc`：

- 顶层 `flavor`：当前机型，`f429` 或 `h750`。
- `keil.uv4Path`、`armccPath`、`gdbPath`、`packRoot`：工具路径。
- 机型下的 `jlinkPath`、`jlinkGdbServerPath`、`device`、`svdFile`、`target`：调试和烧录配置。
- `keil.buildTimeoutMs`：构建超时，默认 10 分钟。
- `keil.debugWrites`：调试写入开关和内存范围。

## 限制

- 烧录始终执行地址范围检查，旧产物需要显式允许才能烧录。
- 调试 MCP 只控制由它启动的会话；不会抢占用户手动启动的调试。
- 依赖调试适配器支持的操作以 Cortex-Debug 和目标设备返回结果为准。
