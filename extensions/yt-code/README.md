# yt Code

为 Keil C/C++ 工程提供宏表、条件编译折叠、编译数据库、C/C++ 校验和配置分析。

## 功能

- **宏表**：合并 `.clangd` 和 `yt_version.h`，显示当前机型的宏值与来源。
- **条件编译折叠**：折叠未激活的 `#if` 分支。
- **编译数据库**：为 F429、H750 和不同 Keil Target 生成 `compile_commands.json`。
- **代码校验**：使用 clangd 检查诊断，或使用真实 ARMCC 校验虚拟宏配置。
- **配置分析**：比较宏、Target、任务、条件分支和 RTOS 共享状态风险。
- **Agent 上下文**：提供当前配置、文件条件、符号、影响面和工程功能的只读查询。

## 常用操作

打开 Keil 工程后，状态栏显示当前宏和编译数据库状态。

| 命令 | 用途 |
| --- | --- |
| `yt-code.toggleIfdefFolds` | 开关条件编译折叠 |
| `yt-code.refreshIfdefFolds` | 重新计算当前文件的折叠 |
| `yt-code.refreshCompileCommands` | 刷新 `compile_commands.json` |
| `yt-code.switchFlavor` | 切换 F429 / H750 并同步编译数据库 |
| `yt-code.restartClangd` | 重启 clangd，不删除索引 |
| `yt-code.invalidateMacroImpactIndex` | 清空 clangd 索引并重启，保留预编译头 |
| `yt-code.restoreCmsisInclude` | 恢复工作区的 CMSIS Include |
| `yt-code.pruneCaches` | 清理缓存和过期任务 |

## MCP 工具

扩展提供 `yt-code` MCP，主要工具如下：

| 工具 | 用途 |
| --- | --- |
| `yt_code_context` / `yt_file_context` | 查询工程或文件的机型、Target、宏、编译参数和版本；`action=configurations` 列出全部配置 |
| `yt_explain_preprocessor` | 解释指定行的条件编译结果和宏依据 |
| `yt_check_cpp` | 用 clangd 或真实 ARMCC 检查源文件 |
| `yt_check_impact` | `action=file` 检查头文件影响的翻译单元；`action=symbols` 分析 Git 改动函数的影响 |
| `yt_symbol_context` | 查询符号定义、引用和调用层次 |
| `yt_config_analysis` | 通过 `action` 执行宏影响、分支矩阵、功能地图、配置沙盘或 RTOS 状态分析 |
| `yt_job` / `yt_report_get` | 查询后台任务和完整分析报告 |
| `yt_context_brief` | 生成会话交接摘要 |

`yt_check_cpp` 默认用 clangd 检查；传入 `compiler=armcc` 或版本宏 `overrides` 时使用真实 ARMCC。检查期间源码或配置发生变化、结果超时或无法确认时，返回 `verified=false`。

`yt_config_analysis action=component-boundary` 使用共享组件模型扫描产品仓和子模块源码的 include 关系，列出组件依赖边，并检查 `platform` 不得依赖上层、`process_*` 只能依赖 `platform`、`product_common` 不得依赖具体产品等分层规则。可用 `from`、`to`、`files` 缩小到指定组件或改动文件。

## Git 子模块

产品仓存在 `.gitmodules` 时，代码上下文的 `workspace.submodules` 会列出各子模块的 Gitlink、实际提交、分支和状态。代码上下文 revision 包含这些子模块提交，切换或更新子模块后不会错误复用旧上下文或缓存。文件上下文会返回文件所属的真实仓库根和仓库内相对路径。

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

## 共享状态字段

`yt_code_context` 等只读状态结果统一携带 `workspaceRevision`、`generatedAt`、`cached` 和 `partial`。传 `detail=full` 时增加 `gitRevision`、`encodingRevision`、`codeRevision` 和 `buildRevision`。缓存命中保持首次生成时间；构建、读取或快照不完整时保留原结果并标记 `partial=true`。
