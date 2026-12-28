# 扩展验收指南

自动测试用于检查源码行为；实际 UV4、J-Link、Cortex-Debug、clangd 和编辑器界面仍需在真实工程中验证。

## 自动测试

在仓库根目录执行：

```powershell
node .\extensions\tools\test_all.js
python .\extensions\test_package_extension.py
git diff --check
```

## 统一状态与交付

共享快照使用内容修订 `workspaceRevision`，完整模式增加 `gitRevision`、`encodingRevision`、`codeRevision` 和 `buildRevision`。缓存命中保留原 `generatedAt`；失败回退标记 `partial=true`。`yt_preflight` 支持 `before-edit`、`after-edit`、`pre-delivery` 和 `diagnose`。

```powershell
python .\extensions\tools\verify_delivery.py E:\work\b_01_4
node .\extensions\tools\benchmark_snapshot.js --workspace E:\work\b_01_4 --baseline .\extensions\dist\benchmark-results\snapshot-old.json
```

交付探针把四个实际 VSIX 安装到临时扩展目录，检查元数据、命令、工具名、共享闭包、MCP 初始化、代表性只读调用和稳定错误码，并确认工作区 Git 状态不变。性能工具按冷启动、预热、摘要和完整结果统计 P50、P95、失败数与返回体积，用相对倍率判断回归。

`test_all.js` 会依次运行四个扩展的测试：

- `yt-gitmodules`
- `yt-native`
- `yt-code`
- `yt-keil`

## 安装检查

1. 使用 `extensions/package_*.py` 生成 VSIX。
2. 在目标编辑器安装并执行 **Developer: Reload Window**。
3. 确认四个扩展出现在扩展列表，命令和 MCP 服务名正确。
4. 打开产品仓，确认 `.vscode/mcp.json` 或 `.cursor/mcp.json` 以及 `.codex/config.toml` 已生成四个服务。

## yt Gitmodules

- 在根目录 `.gitmodules` 添加 `process_<name>` 后，组件名、分支前缀和标签前缀都使用完整路径约定。
- 组件在视图、命令行、MCP 和配置结果中始终使用完整相对路径，例如 `process_screw`。
- `.yt-gitmodules.json` 可覆盖默认规则或加入非约定路径；旧清单不再读取。
- `.yt-gitmodules.json` 的 `products` 声明各产品分支需要的组件，四个扩展和 CI 使用同一份模型。
- 自动发现但当前产品版本未使用的子模块不报缺失 gitlink；产品清单中的必选组件仍严格检查。
- 状态视图显示 gitlink、实际提交、分支、标签、上游和未提交修改。
- 环境检查区分开发与交付模式，识别未初始化子模块、脏工作区、错误前缀和未推送提交；不访问远端。
- 开始开发基于指定远端分支或标签创建本地分支，不推送。
- 固定版本核对 `origin`，切换子模块并只暂存产品仓 gitlink。
- 固定版本进入 detached HEAD 后，可以切回已有本地开发分支。
- 本地没有符合规则的开发分支时，恢复开发会获取 `origin`，从同名远端分支自动创建本地跟踪分支。
- 子模块不干净时写操作直接停止。
- 产品仓没有 `.gitmodules` 和 `.yt-gitmodules.json` 时，MCP 工具直接返回跳过结果。
- 子模块 `HEAD`、`refs`、`packed-refs` 或 Gitlink 变化后，VS Code 内置 Git 多仓库页面和 `yt-gitmodules` 状态树自动刷新，连续事件合并为一次刷新；`index` 变化不会触发自刷新循环。
- 状态树和流程命令使用轻量 Git 状态路径，不构建跨扩展完整快照；Windows 下脏状态检测关闭 `core.fscache`，避免刚修改文件时被误判为干净。
- Windows 下刷新桥为扩展宿主内置 Git 子进程注入 `core.fscache=false`，避免子模块切换后源代码管理页面读到陈旧状态；未初始化仓库自动重试刷新。
- 分支建立、恢复、固定版本、刷新完成和检查通过等无需操作的信息提示自动消失，错误和警告保留。
- 主仓 HEAD/ref 变化后自动对账：移除旧树中的干净子模块、保留 `.git/modules`、恢复新增/变更的 Gitlink；仅当符合组件规则的本地分支或 `origin` 真实最新分支提交与 Gitlink 完全相等时自动切换，缺少匹配、存在歧义、远端更新不一致、本地同名冲突或脏模块均保留目标提交并报告。
- 不安装 Git hook；VS Code 关闭期间的分支变化在下次激活或执行“同步/修复子模块”命令时补齐。
- `.gitmodules` 的 `branch` 自动推导组件分支和标签前缀，自动发现组件默认必需；无 JSON 时按当前产品分支动态生成产品组合。
- `delivery --fetch` 显式抓取每个子模块声明的远端分支，不依赖子模块默认 fetch refspec。
- `delivery` 命令可作为 CI 入口，核对清洁状态、Gitlink、提交所属远端分支、产品必需组件并输出受影响产品矩阵；`--require-build` 同时核对 Keil 构建状态。

## yt Native

- 在干净真源启用过滤器后，GBK、UTF-8 和 ASCII 文件在工作区均为 UTF-8，提交后 blob 编码不变。
- 停用过滤器后工作区恢复原编码，未提交修改保留。
- 停用过滤器后，MCP 工具直接返回跳过结果。
- 切换分支、重命名或修改编码规则后，刷新编码表结果正确。
- 同步编烧树后，业务源为仓库编码，库目录为链接和预期编码。
- 本地配置保护开启时，`native.paths` 文件不影响普通 Git 差异，且检出、拉取和 reset 后本地内容保留。
- 批量文件检查复用单次仓库状态，摘要限制展开文件数和告警数但仍返回完整计数。
- 编码不一致或含不可表示字符的文件在提交前被阻止或报告。

## yt Code

- `yt-code` 的 MCP 核心能力在没有 `.git` 的源码目录中仍可运行。
- `yt_check_impact action=symbols` 和分支矩阵只消费调用方提供的 `changes` 或统一 `diff`，不自行执行 Git。
- `yt_config_analysis action=component-boundary` 按工程目录扫描源码，输出组件依赖边和分层违规。
- `platform` 依赖上层、工艺依赖其他工艺或产品、`product_common` 依赖具体产品时报告违规。

## yt Keil

- 构建状态同时写入 `.yt/run/keil-dependency-report.json`，记录工程、配置、内容摘要和变化文件，不依赖 Git。
- `yt_keil_status.dependencies` 返回当前内容快照；分支和子模块状态由 `yt-gitmodules` 查询。

## yt Code

- F429、H750 和不同 Target 均能生成正确的 `compile_commands.json`。
- 缓存命中、缓存失效、重新生成和并发刷新后，数据库与当前配置一致。
- `yt_version.h` 与 `.clangd` 修改后，宏、状态栏和条件编译折叠更新。
- `yt_version.h` 移到工程内任意普通目录后仍可动态发现；缓存、库和构建输出中的副本不会覆盖当前有效版本。
- clangd 检查只在收到当前文本版本诊断时返回 `verified=true`。
- ARMCC 校验使用真实编译器，不修改版本头、设置、编译数据库或固件产物。
- `yt_config_analysis` 的宏影响、分支矩阵、功能地图、配置沙盘和 RTOS 状态动作能返回预期差异与风险候选。
- 大型报告可分页读取，后台任务可查询、取消并在结束后读取完整结果。
- `yt_file_context detail=full` 大结果按段分页，旧版本 cursor 被拒绝；`yt_check_cpp files` 共享总超时预算，截断或超时批次不会报告完整验证。
- 文件上下文按对象键或数组项批量打包；批量检查默认两个隔离 clangd 会话并发，单个 lane 内仍保持串行。
- 文件上下文后续分页优先复用内存中的分段计划；缓存同时受 16 条和 4MB 限制，超限项不缓存，淘汰后可按原 cursor 重新生成，配置版本变化时 cursor 仍会失效。
- 共享 `bounded_cache` 统一执行条目数、总字节和 TTL 限制；状态快照、调试 readiness 与文件分页不再维护各自的淘汰循环。

## yt Keil

- 增量编译、全量重建、烧录、准备调试和配置调试均使用当前机型。
- 输入快照和产物未变化时，普通构建与 MCP 构建直接复用成功结果；`force=true` 会实际运行 UV4。
- `yt_build_plan` 对慢构建或粗略估计建议后台执行；强制构建记录原因、绕过复用标记和分阶段耗时。
- `yt_keil_status`、`yt_debug_status` 的快照缓存不超过 5 秒，同时工程锁和调试会话字段保持实时。
- 输入摘要缓存跨扩展进程复用；扩展重载后未变文件不再重新读取，内容变化的文件会重新计算摘要。
- 异步构建预检使用 `fs.promises`、目录批次和 16 个文件 worker，生成与同步扫描一致的摘要；后台 worker 不阻塞 MCP 任务号返回。
- 可复用结果遇到未确认的 `force=true` 时返回 `reuse-available`，不会启动 UV4。
- 实际构建复用 2 秒内的预检输入快照；后台任务 `detail=full` 可通过 `maxDiagnostics` 和 `logLines` 限制返回体积。
- MCP 指标区分业务成功、业务失败、跳过、后台调用、分页调用和缓存类型。
- `cacheHits` 只统计完整命中，旧部分复用信号进入 `legacyCacheHits`；取消的后台任务同样带业务 `outcome`。
- 构建失败、超时、产物变化或源码变化时不会报告为可烧录产物。
- F429 烧录不修改 Boot；H750 只允许预期 QSPI 地址范围。
- 调试配置能正确映射回真源，J-Link GDB Server 随当前机型变化。
- 调试 MCP 可查看线程、调用栈、变量、寄存器、内存和断点；写入工具默认关闭，并在每次写入前确认。

## 通用检查

- 四个扩展的每次 MCP 工具调用都会写入 `.yt/run/mcp-metrics.json`，失败调用也计数；统计失败不影响工具返回。
- 同一个工程上的编译、烧录、切机型和编烧树同步不会并发修改构建目录。
- 任务、报告、缓存和性能日志不会无限增长。
- 扩展升级后能干净处理旧 MCP 服务名和旧数据格式。
- 自动化检查通过后，再在真实开发板和编辑器界面完成硬件相关验收。
