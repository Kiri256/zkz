# zkz Keil

UV4 编译 / 重建、J-Link 烧录、Cortex-Debug 准备。只开真源。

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

## 命令

| 命令 | 说明 |
| --- | --- |
| `zkz-keil.keilBuild` | 增量编译，跑任务 Keil Build |
| `zkz-keil.keilRebuild` | 重新编译 |
| `zkz-keil.keilFlash` | 烧录。状态栏直接开始，不确认机型。调试还开着时在右下角问是否断开 |
| `zkz-keil.prepareCortexDebug` | 准备 axf / gdb map，跑任务 Prepare Cortex Debug |
| `zkz-keil.configureLaunch` | 配置调试，写入 `.vscode/launch.json` |

MCP 协议在 `extensions/shared/agent_mcp.js`。本扩展启动时单独注册服务 `zkz-keil`。工具是查机型、按名称切换机型、编译、重新编译、烧录。状态会说明这次编译走真源，还是先同步编烧树。烧录走原来的 J-Link 路径：F429 只烧应用区，不整片擦除；调试还开着时先问是否断开。Cursor 写在该工程的 `.cursor/mcp.json`。VS Code 写在 `.vscode/mcp.json`。同一地址同步写入项目 `.codex/config.toml` 的 `[mcp_servers.zkz-keil]` 托管块，端口变化重写，停用删除。没有 Keil 工程时不启动。每个窗口按工作区听自己的端口，多个窗口可以同时用。过滤器开着时，编译会调用已安装的 `zkz-native` 去同步编烧树；没装那个扩展就直接报错，不会把真源当编烧树来编。过滤器关着时，只编真源，不需要另外两个扩展。

打开真源工程时，状态栏显示 `zkz-keil F429` 或 `zkz-keil H750`，机型来自 `.zkz/settings.jsonc` 顶层 `flavor`。点击可选编译、重新编译、烧录、准备调试、配置调试、切换机型。切换机型只对调顶层那一行和注释掉的另一行。日志在任务终端。过滤器已启用时，编译通知先是「同步编烧树」，同步完才是「Keil 编译」；重新编译的第二段是「Keil 重新编译」。

`配置调试` 写入「编译调试」和「调试」两条。已有的其它配置和 `compounds` 保留，带尾逗号的 `launch.json` 也能读。`device`、`svdFile`、`serverpath`、`gdbPath`、调试速度使用命令变量，在启动调试时从 `.zkz/settings.jsonc` 读取；`device` 与 `svdFile` 按当前顶层 `flavor` 选择，`gdbPath` 用 `keil.gdbPath`，速度用 `keil.debugSpeedKHz`（默认 4000，命令 `zkz-keil.debugSpeed`）。`svdFile` 为空时，只在 `keil.packRoot` 下找 `STM32F429x.svd` / `STM32F429.svd` 或 `STM32H750.svd` / `STM32H750x.svd`。切换机型或速度后无需重新生成 `launch.json`。已经写死速度或 `serverpath` 的旧文件，重新执行一次「配置调试」。

路径写在 `.zkz/settings.jsonc`：`keil.uv4Path`、`keil.gdbPath`、`keil.packRoot`，以及当前机型的 `jlinkPath`、`jlinkGdbServerPath`、`svdFile`（H750 另有 `flmPath`）。执行 `zkz-keil.configureLaunch` 只生成或更新 `launch.json`，不会写入设置文件。

`zkz-keil.resolveLayout` 返回当前工程布局，不出现在命令面板。`zkz-code` 使用同一布局模块，不调用此命令。

任务列表里有 `Keil Build`（默认生成）、`Build + Flash + Prepare Debug`（编译调试）、`Prepare Cortex Debug`（调试）。重新编译和烧录从状态栏进，不出现在任务列表。工作区 `.vscode/tasks.json` 若还有同名 shell 任务会抢走名字，删掉即可。

调试用工程目录 `.zkz/gdb_source_map.gdb`。
