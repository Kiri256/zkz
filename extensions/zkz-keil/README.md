# zkz Keil

UV4 编译 / 重建、J-Link 烧录、Cortex-Debug 准备、启动、控制和观察。只开真源。

打开真源且已启用 `zkz-native`：先同步 `.zkz/keil-native/`（工作区 UTF-8 经 clean 落成仓库编码），再编编烧树工程，hex/axf 拷回真源 `Project`。未启用 native 时就地编真源。

## 工程

| 机型 | 工程 | 烧录注意 |
| --- | --- | --- |
| F429 | `Project/MDK-ARM(uV4)` | 只擦应用扇区，不动 boot（`0x08000000`–`0x0800BFFF`） |
| H750 | `.zkz/settings.jsonc` 顶层 `flavor` 为 `h750` 时用 `H750/Projects/MDK-ARM/H750_N.uvprojx` | 核 QSPI hex；J-Link + W25Q32 FLM |

`flavor` 在设置文件顶层，不在 `keil` 里。可以留两行，用 `//` 注释掉不用的那行来切换。扩展按没被注释的那行读。补缺项或改其它设置时只改对应的键，注释和原来的键留在文件里，不把 `keil.flavor` 搬到顶层。文件解析失败时不改写。

UV4 / J-Link / FLM / GDB / SVD / 设备名 / 速度 / QSPI 窗口的默认值在 `extensions/shared/zkz_settings.js`。工作区第一次生成 `.zkz/settings.jsonc` 时写入 `keil`。之后只读工作区文件，路径为空就报错。

调试准备：按当前机型把真源 `output.axf` 拷到 `.zkz/output.axf`，并写 `gdb_source_map.gdb`（过滤器启用时 `substitute-path` 从编烧树指回真源）。没有 axf 则跳过 map，Prepare 仍成功。

`launch.json` 的 `serverpath` 写 `${command:zkz-keil.jlinkGdbServerPath}`。启动调试时按顶层 `flavor` 读取当前机型的 `jlinkGdbServerPath`。该项为空时，用同机型 `jlinkPath` 旁边的 `JLinkGDBServerCL.exe`；`jlinkPath` 本身若已是 `JLinkGDBServer*.exe` 则直接用。

## 构建状态与操作锁

构建、重建、烧录、准备调试、切换机型、`zkz-code` 切换机型和 `zkz-native` 同步编烧树共用 `.zkz/run/project-operation.lock`。同一调用内的嵌套步骤复用外层锁；其他窗口或操作排队等待。锁的 `owner.json` 记录进程、用途、开始时间和随机令牌；进程退出后的死锁会自动清理。

每次构建开始写 `.zkz/run/keil-build-state.json`，完成后更新为 `success`、`failed`、`inputs-changed`、`timeout` 或 `error`。状态包含机型、Target、工程、native 模式、Git HEAD、工程摘要、源码/头文件/库/链接脚本的元数据快照、退出码、诊断、诊断增量、HEX/AXF 大小、SHA-256，以及 `timings.beforeSnapshotMs`、`prepareMs`、`uv4Ms`、`analyzeMs` 分段耗时。构建历史保留 `timings`、`preBuildChangedCount`、`preBuildReasons` 和部分 `preBuildChanges`，用于区分正常增量编译与 UV4 意外全量编译。构建前后快照不一致或产物被替换时，不会把产物当成当前源码对应版本。

默认构建超时 10 分钟，可用 `.zkz/settings.jsonc` 的 `keil.buildTimeoutMs` 调整；Agent 调用还可单独传 `timeoutMs`。超时会终止 UV4 并写入 `timeout` 状态。MCP 调用会等待同工程的其他独占操作，锁等待和构建都受超时限制。

## 命令

| 命令 | 说明 |
| --- | --- |
| `zkz-keil.keilBuild` | 增量编译，跑任务 Keil Build；上次成功、输入快照和产物摘要均未变化时直接复用，不启动 UV4 |
| `zkz-keil.keilRebuild` | 重新编译 |
| `zkz-keil.keilFlash` | 烧录。先核对成功构建状态、源码/工程变化、HEX/AXF 摘要和地址范围；旧产物默认拒绝。调试还开着时在右下角问是否断开 |
| `zkz-keil.prepareCortexDebug` | 准备 axf / gdb map，跑任务 Prepare Cortex Debug |
| `zkz-keil.configureLaunch` | 配置调试，写入 `.vscode/launch.json` |

MCP 协议在 `extensions/shared/agent_mcp.js`。本扩展启动时单独注册服务 `zkz-keil`。MCP 除查状态、构建计划、增量编译、重新编译和烧录外，还提供完整调试工具；切换机型保留为扩展命令，后台任务统一通过 `zkz-code` 的 `zkz_job action=status`、`zkz_job action=cancel`、`zkz_job action=list` 管理。`zkz_keil_status` 返回 JSON：当前工程、锁、上次构建、源码变化和 HEX/AXF 状态，并给出 `needsBuild`。默认不启动 J-Link 探测，`flash.checked=false`、`flash.ready=null`；传 `includeFlash=true` 才检查地址范围和调试占用并计算 `flash.ready`。`zkz_build_plan` 按当前仍有效的源文件、头文件和工程配置估算受影响单元、模块和耗时。已删除的 `.c` 只有在仍是当前 Target 文件时才算有效变化；头文件只有位于当前源码目录或 include 搜索目录时才相关，链接脚本、汇编和库等固定输入始终保留。无关删除列在 `changes.removed.ignoredCount`，不再要求构建，也不会阻止已验证产物复用。置信度区分 up-to-date、estimated、high 和 rough。每次真实构建会写入 `.zkz/run/keil-build-history.json`，记录耗时、变化文件数，以及从日志解析的实际编译、汇编、链接数量；后续计划优先按实际编译单元估算耗时范围和置信度。`zkz_build` 和 `zkz_rebuild` 返回成败、输入是否变化、结构化诊断、`new / preexisting / resolved` 增量、产物和下一次建议动作；编译失败、超时和锁冲突也返回结构化结果。`zkz_build` 在源码、配置和产物均未变化时直接复用上次成功结果，返回 `skipped: "up-to-date"` 和 `requestDurationMs`，不启动 UV4；需要强制校验实际编译时传 `force=true`。`zkz_build` 传 `file`、`files` 或非空 `overrides` 时进入真实 ARMCC 子集检查，此模式需要 `zkz-code`：`file` / `files` 可指定单文件或子集，省略时覆盖当前 Target 全部 C 源文件；`overrides` 经 `zkz-code.agentArmccPlan` 生成临时预包含头文本，由本扩展写到系统临时目录，只覆盖版本头首个定义，编译后删除。子集检查共用一个总 `timeoutMs` 截止时间，每个文件只获得剩余时间；后台取消会直接终止当前 `armcc.exe`。编译器工作目录是临时目录，会写文件的依赖、列表、汇编、PCH 和 via 选项被省略并在 `fidelity.omittedOptions` 返回。结果包含真实 `armcc.exe` 路径和版本、逐文件退出码、结构化诊断、`verified`、宏覆盖应用结果与日志末尾；不生成固件，不改构建状态和版本头。找不到编译器时返回 `armcc-unavailable`，编译期间源码或配置变化时返回 `verified=false`。`background=true` 立即返回 `jobId`，通过 `zkz-code` 的 `zkz_job action=status` 查询同步编烧树、编译、链接、完成等阶段和最终结果；`zkz_job action=cancel` 请求取消，`zkz_job action=list` 列出 code、Keil 和其他扩展任务。诊断区分编译、汇编、链接阶段。烧录默认要求成功且未过期的构建产物；`allowStale=true` 才能强制烧旧产物，地址安全检查始终生效。Cursor 写在该工程的 `.cursor/mcp.json`。VS Code 写在 `.vscode/mcp.json`。同一地址同步写入项目 `.codex/config.toml` 的 `[mcp_servers.zkz-keil]` 托管块，端口变化重写，停用删除。没有 Keil 工程时不启动。每个窗口按工作区听自己的端口，多个窗口可以同时用。过滤器开着时，编译会调用已安装的 `zkz-native` 去同步编烧树；没装那个扩展就直接报错，不会把真源当编烧树来编。普通 UV4 编译在过滤器关着时只编真源，不需要另外两个扩展。

## 调试 MCP

调试工具复用 VS Code 原生 `vscode.debug`、原生 Cortex-Debug 会话和标准 DAP 请求，不另外启动第二套 J-Link GDB Server。只有 `zkz_debug_control action=start` 由 MCP 启动的会话可由 MCP 暂停、继续、单步、重启或停止；用户手动启动的会话允许只读查看线程、栈、变量和内存，但不会被 MCP 抢占或停止。

- `zkz_debug_status`：只读返回会话、产物时效和写入策略状态。
- `zkz_debug_control`：`action=prepare|start|stop|pause|resume|step|restart`。启动要求当前成功构建对应的 AXF，不隐式编译或烧录；已有调试会话或缺少新产物时拒绝，只有 `allowStale=true` 才允许调试旧产物。
- `zkz_debug_inspect`：`action=threads|stack|scopes|variables|registers|evaluate|read_memory|breakpoints`。依赖 stopped 状态的观察要求先暂停；变量和内存一次最多读取 200 项或 4096 字节。
- `zkz_debug_breakpoints`：`action=set|remove|clear`。支持条件、命中次数和日志断点；移除和清除只作用于本 MCP 创建的断点，不动用户手动断点。
- `zkz_debug_write`：`action=variable|memory|register`。默认全部关闭；只允许操作 MCP 启动且已暂停的会话，每次写入都弹出模态确认，确认后执行并记入 `.zkz/run/debug-writes.jsonl`。

`zkz_debug_inspect action=evaluate` 只读，只允许 `watch` / `hover` 下不含圆括号的简单表达式，拒绝赋值、自增、自减和函数调用，不提供 REPL 或副作用绕过参数。写入必须走 `zkz_debug_write`。变量写入使用 DAP `setVariable`；寄存器写入只接受十进制或 `0x` 十六进制 32 位整数字面量；内存写入单次最多 256 字节并使用 DAP `writeMemory`，写入后尽可能回读校验。不提供任意 J-Link/GDB `monitor` 命令。`readMemory`、`writeMemory`、`setVariable` 和 `restart` 依赖目标调试适配器实现，适配器拒绝时返回原始 DAP 错误。

调试返回值只投影下一步需要的字段：线程最多 100 项；调用栈默认 12 帧、上限 50；变量默认 100 项、上限 200，单项值超过 512 字符会截断并标记 `valueTruncated`；寄存器、单个表达式结果和会话事件文本也会限制长度并给出截断标记。完整的大型任务结果默认返回摘要，以 `detail=full` 单独读取。

写入开关和内存允许范围写在产品仓 `.zkz/settings.jsonc`：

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

默认 `enabled=false`，所有写变量、写寄存器和写内存工具直接拒绝。启用后，写内存仍要求目标起止地址完整落在 `memoryRanges` 的某个闭区间中；范围数组为空时拒绝任何内存写入。寄存器、变量和内存写入都没有免确认参数，每次确认都显示项目、会话、目标、当前值和写入值。

MCP 启动的调试会话在存续期间持有工程操作锁；MCP 的编译、重建和烧录在调试存在时直接返回 `debug-active`。用户手动停止调试或调用 `zkz_debug_control action=stop` 后释放锁。扩展停用时停止 MCP 自己启动的会话并移除本 MCP 创建的断点。

打开真源工程时，状态栏显示 `zkz-keil F429` 或 `zkz-keil H750`，机型来自 `.zkz/settings.jsonc` 顶层 `flavor`。点击可选编译、重新编译、烧录、准备调试、配置调试、切换机型。切换机型只对调顶层那一行和注释掉的另一行。日志在任务终端。过滤器已启用时，编译通知先是「同步编烧树」，同步完才是「Keil 编译」；重新编译的第二段是「Keil 重新编译」。

`配置调试` 写入「编译调试」和「调试」两条。已有的其它配置和 `compounds` 保留，带尾逗号的 `launch.json` 也能读。`device`、`svdFile`、`serverpath`、`gdbPath`、调试速度使用命令变量，在启动调试时从 `.zkz/settings.jsonc` 读取；`device` 与 `svdFile` 按当前顶层 `flavor` 选择，`gdbPath` 用 `keil.gdbPath`，速度用 `keil.debugSpeedKHz`（默认 4000，命令 `zkz-keil.debugSpeed`）。`svdFile` 为空时，只在 `keil.packRoot` 下找 `STM32F429x.svd` / `STM32F429.svd` 或 `STM32H750.svd` / `STM32H750x.svd`。切换机型或速度后无需重新生成 `launch.json`。已经写死速度或 `serverpath` 的旧文件，重新执行一次「配置调试」。

路径写在 `.zkz/settings.jsonc`：`keil.uv4Path`、`keil.armccPath`、`keil.gdbPath`、`keil.packRoot`，以及当前机型的 `jlinkPath`、`jlinkGdbServerPath`、`svdFile`（H750 另有 `flmPath`）。`keil.armccPath` 可指向 `armcc.exe` 或 ARMCC 目录；省略时按 UV4 安装目录查相邻的 `ARM/ARMCC/bin/armcc.exe`，再查 `PATH`。执行 `zkz-keil.configureLaunch` 只生成或更新 `launch.json`，不会写入设置文件。

`zkz-keil.resolveLayout` 返回当前工程布局，不出现在命令面板。`zkz-code` 使用同一布局模块，不调用此命令。

任务列表里有 `Keil Build`（默认生成）、`Build + Flash + Prepare Debug`（编译调试）、`Prepare Cortex Debug`（调试）。重新编译和烧录从状态栏进，不出现在任务列表。工作区 `.vscode/tasks.json` 若还有同名 shell 任务会抢走名字，删掉即可。

调试用工程目录 `.zkz/gdb_source_map.gdb`。
