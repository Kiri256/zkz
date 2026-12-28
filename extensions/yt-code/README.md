# yt Code

为 Keil C/C++ 工程提供宏表、条件编译折叠、编译数据库、C/C++ 校验和配置分析。

## 功能

- **宏表**：合并 `.clangd` 和 `yt_version.h`，显示当前机型的宏值与来源；`yt_version.h` 不在默认目录时会在当前工程内动态搜索。
- **条件编译折叠**：折叠未激活的 `#if` 分支。
- **编译数据库**：为 F429、H750 和不同 Keil Target 生成 `compile_commands.json`。
- **代码校验**：使用 clangd 检查诊断，或使用真实 ARMCC 校验虚拟宏配置。
- **配置分析**：比较宏、Target、任务、条件分支和 RTOS 共享状态风险。
- **Agent 上下文**：提供当前配置、文件条件、符号、影响面和工程功能的只读查询，不依赖 Git。

## 常用操作

打开 Keil 工程后，状态栏显示当前宏和编译数据库状态。

`yt_version.h` 优先使用 `core/core_common`、`User/common` 和 `core` 中的现有文件；这些位置都不存在时，会递归搜索当前工程，并排除 `.git`、`.yt`、缓存、库和构建输出目录。文件移动后，宏表、文件上下文、场景覆盖、ARMCC 覆盖和配置分析会一起使用新的实际路径。

| 命令 | 用途 |
| --- | --- |
| `yt-code.toggleIfdefFolds` | 开关条件编译折叠 |
| `yt-code.refreshIfdefFolds` | 重新计算当前文件的折叠 |
| `yt-code.refreshCompileCommands` | 刷新 `compile_commands.json` |
| `yt-code.switchFlavor` | 切换 F429 / H750 并同步编译数据库 |
| `yt-code.restartClangd` | 重启 clangd，不删除索引 |
| `yt-code.invalidateMacroImpactIndex` | 清空 clangd 索引并重启，保留预编译头 |
| `yt-code.restoreCmsisInclude` | 从固定 Git 基线恢复工作区 CMSIS Include |
| `yt-code.pruneCaches` | 清理缓存和过期任务 |

## MCP 工具

扩展提供 `yt-code` MCP，主要工具如下：

| 工具 | 用途 |
| --- | --- |
| `yt_code_context` / `yt_file_context` | 查询工程或文件的机型、Target、宏、编译参数和版本令牌；`action=configurations` 列出全部配置 |
| `yt_explain_preprocessor` | 解释指定行的条件编译结果和宏依据 |
| `yt_check_cpp` | 用 clangd 或真实 ARMCC 检查源文件 |
| `yt_check_impact` | `action=file` 检查头文件影响的翻译单元；`action=symbols` 根据调用方提供的 `changes` 或 `diff` 分析改动函数 |
| `yt_symbol_context` | 查询符号定义、引用和调用层次 |
| `yt_config_analysis` | 通过 `action` 执行宏影响、分支矩阵、功能地图、配置沙盘或 RTOS 状态分析 |
| `yt_job` / `yt_report_get` | 查询 `yt-code` 后台任务和完整分析报告 |
| `yt_context_brief` | 生成会话交接摘要，可带调用方提供的改动集 |

`yt_check_cpp` 默认用 clangd 检查，也可传 `files` 一次检查最多 50 个文件并返回逐文件结果与汇总。批量模式默认 `concurrency=2`，最多使用两个隔离的持久 clangd 会话；整批共享同一个 `timeoutMs` 总预算，因 `maxFiles` 截断时顶层返回 `verified=false` 和 `state=partial`。传入 `compiler=armcc` 或版本宏 `overrides` 时使用真实 ARMCC；启用 `yt-native` 时由 `yt-keil` 同步并编译 `.yt/keil-native` 中的原编码源码和头文件，不能同步时返回未验证错误。检查期间源码或配置发生变化、结果超时或无法确认时，返回 `verified=false`。

`revision` 和 `revisionInfo` 描述的是 `yt-code` 自己的分析上下文，不是 Git 提交。配置范围的令牌格式为 `yt-context-v1:configuration:<sha1>`，文件范围的令牌格式为 `yt-context-v1:file:<sha1>`；令牌带有用途前缀，`revisionInfo.sourceControl=false`。配置令牌随工程文件、机型、Target、宏表和编译数据库变化；文件令牌还包含源码摘要、所选配置和宏表，所以修改文件内容也会使旧 cursor 失效。它不表示整个仓库的版本，也不是内容可重建的唯一源码标识；单文件校验同时返回 `source.digest`。

`yt_file_context detail=full` 默认每页约 16KB，返回带 `path` 和 `value` 的 segment；对象键和数组项会按页面大小成批打包，减少段数，再用 `nextCursor` 读取下一页。分页计划在有界内存中复用 60 秒，最多保留 16 份且总段数据不超过 4MB，后续 cursor 会重新核对当前配置、宏、目标、文件内容和请求参数，命中时直接复用缓存，不再重复构建完整上下文。用 `sections` 可只取编译参数或宏来源。文件内容、配置版本、分段或页大小变化后旧 cursor 会失效，避免混用不同版本的上下文。

`yt_code_context`、`yt_file_context`、`yt_explain_preprocessor` 和 `yt_config_analysis` 属于静态查询或分析，返回的 `compileVerification.status` 为 `unverified`、`verified=false`，并明确表示没有调用编译器。配置分析还会返回 `compileCommands.status`（`current`、`stale` 或 `missing`）、`current` 和 `reasons`；标记为 `stale` 的结果必须按失效快照处理。只有 `yt_check_cpp` 或 `yt_check_impact` 的校验分支会调用 clangd 或真实 ARMCC 生成源码诊断；最终构建结论仍以对应 Keil 产品配置的实际构建为准。

`yt_job` 只查询和取消 `yt-code` 自己启动的任务，不代理其他扩展的后台任务。

`yt_config_analysis action=component-boundary` 按 `.yt-gitmodules.json` 组件配置和标准目录扫描源码 include 关系，列出组件依赖边，并检查 `platform` 不得依赖上层、`process_*` 只能依赖 `platform`、`product_common` 不得依赖具体产品等分层规则。可用 `from`、`to`、`files` 缩小到指定组件或改动文件。`action=sandbox` 只比较宏、条件分支、任务、翻译单元和风险候选，不处理头文件包含、类型、链接或 Keil 构建，不能把“源码分析未发现差异”理解为“可编译”。

## 无 Git 工作流

`yt-code` 的 MCP 核心能力不读取分支、HEAD、Git diff、Gitlink 或子模块提交。代码上下文只由工程、机型、Target、宏和编译数据库决定；删除 `.git` 后仍可生成编译数据库、查询文件和配置、校验源码并分析组件边界。

符号影响和分支矩阵需要改动信息时，由调用方通过 `changes` 传入文件和行号，或通过 `diff` 传入统一 diff。`yt-code` 的 MCP 分析链路不执行 Git。会话交接摘要只记录调用方提供的改动集。

`yt-code.restoreCmsisInclude` 是需要用户主动触发的 Git 恢复命令，不属于 MCP 查询或代码分析链路；它只恢复工作区，不暂存、不提交。

## 设置

设置位于 `.yt/settings.jsonc`：

- `flavor`：当前机型，`f429` 或 `h750`。
- `code.ifdefFold.enabled` / `minLines`：条件编译折叠设置。
- `code.branchMatrix.scenarios`：配置分析默认场景。
- `code.rtosStateMap.callbackOwners`：为回调函数补充任务或中断归属。
- `lists.macroKeys`：状态栏和摘要显示的重点宏。

## 限制

- 条件编译折叠只处理 `.c/.cpp`，不折叠头文件；未知宏不会当作 `0`。
- clangd 和 ARMCC 校验只保证检查期间配置未变化，不代表程序运行行为正确。
- RTOS 状态地图根据源码调用和条件分支做静态分析，不解析所有函数指针、间接调用和汇编。
- 风险结果是人工复核候选，不替代运行时验证。
