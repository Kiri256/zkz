# zkz Code

`yt_version.h` 宏、未激活 `#if` 折叠、宏组合编译覆盖、FreeRTOS 共享状态地图、clangd 索引，以及供 Agent 查询和校验的代码上下文。源码全在本包，也不调 `zkz\scripts`。

真源启用 `zkz-native` 后工作区 `.c/.h` 已是 UTF-8，clangd 和折叠直接用当前工作区即可。未转码的真源仍按内容探测编码。没装另外两个扩展时，宏表、折叠和 `compile_commands` 仍然可用。

MCP 协议在 `extensions/shared/agent_mcp.js`。本扩展启动时单独注册服务 `zkz-code`。Cursor 写在该工程的 `.cursor/mcp.json`。VS Code 写在 `.vscode/mcp.json`。同一地址同步写入项目 `.codex/config.toml` 的 `[mcp_servers.zkz-code]` 托管块，端口变化重写，停用删除。每个窗口按工作区听自己的端口，多个窗口可以同时用。

## Agent 工具

返回给 Agent 的工具结果是紧凑 JSON，查询和结果都带当前 `revision`。`revision` 包含分支、机型、Keil 目标、宏值及来源和 `compile_commands.json` 内容；任一变化都会换版本。

| 工具 | 用途 | 是否改工作区 |
| --- | --- | --- |
| `zkz_code_context` | 查询当前分支、机型、目标和编译数据库状态；默认摘要带 `lists.macroKeys` 常用宏，可按宏名覆盖或返回完整结果 | 否 |
| `zkz_list_configurations` | 列出 F429、H750 的工程、全部 Target、源文件数、原始宏和未转换选项 | 否 |
| `zkz_file_context` | 按文件返回编译上下文；默认摘要，可按宏名取值和来源，或返回完整参数 | 否 |
| `zkz_explain_preprocessor` | 按当前或指定机型、Target 解释行范围的 `active` / `inactive` / `unknown`、条件路径、宏依据和未知宏提示 | 否 |
| `zkz_refresh_compile_commands` | 按当前配置重建编译数据库，返回实际分支、机型、目标和版本 | 会写 `compile_commands.json` |
| `zkz_code_switch_flavor` | 切换 F429 / H750，等待编译数据库同步；失败时回滚原机型 | 会写设置和 `compile_commands.json` |
| `zkz_check_cpp` | 默认用 clangd 检查；传 `overrides` 或 `compiler=armcc` 时用真实 ARMCC 直编 C 源文件，可在临时预包含头中覆盖版本宏 | 当前模式的 clangd 数据库落后时会写它；虚拟和 ARMCC 模式不写 |
| `zkz_check_impact` | 找头文件影响的翻译单元；默认摘要和诊断增量，也可只发现不检查 | 否 |
| `zkz_symbol_context` | 用 clangd 查询定义、引用、调用层次和头文件链接 | 否 |
| `zkz_macro_impact` | 模拟修改 `yt_version.h` 宏，查找条件分支状态变化的文件和行 | 否 |
| `zkz_symbol_impact` | 根据 Git 改动行定位函数，查询引用、调用者和受影响文件 | 否 |
| `zkz_branch_matrix` | 对一组虚拟配置计算改动行的条件编译覆盖矩阵，并报告目标归属、未知宏和被后续代码覆盖的宏请求 | 否 |
| `zkz_feature_atlas` | 扫描整个工程生成配置功能地图，返回文件 Target 归属、分支激活矩阵、独占功能和任务激活情况 | 否 |
| `zkz_config_sandbox` | 只读比较虚拟基线配置和候选配置，返回宏、任务、编译单元、分支激活和并发风险候选差异 | 否 |
| `zkz_rtos_state_map` | 静态建立任务、中断、共享状态访问和保护区间地图，返回风险候选与源码证据 | 否 |
| `zkz_job` | `action=status` 查询进度并默认返回结果摘要；`cancel` 取消任务；`list` 列出后台任务。`detail=full` 才返回完整结果 | 取消会写任务状态 |
| `zkz_cache_status` | 查看缓存、任务和调用指标 | 只读 |
| `zkz_report_get` | 读取自动落盘的大型结果索引，按 section、offset、limit 分页取回所需字段 | 只读 |
| `zkz_context_brief` | 生成紧凑的会话交接摘要并保存到 `.zkz/run/reports`，供新会话继续任务 | 写报告文件 |

配置枚举和虚拟校验只在内存里解析工程，不修改 `settings.jsonc` 或 `compile_commands.json`。文件和目标分析按以下顺序建立初始宏：Keil Target 的取消定义/定义，再追加文件级取消定义/定义，再应用 `.clangd` 的 `CompileFlags.Add`，最后解析 `yt_version.h`。来源、覆盖和同名不同值会单独列出；没有收录的宏仍是 `unknown`。

`zkz_code_context`、`zkz_file_context` 默认返回 `detail=summary` 的精简结果。代码上下文摘要自动带 `lists.macroKeys` 中的常用宏；`macroNames` 可覆盖或指定要取回值、来源和冲突的宏，未命中的名字列在 `missingMacros`，需要完整宏表时传 `detail=full`。`zkz_check_impact` 用当前 Target 的编译参数建立宏表，跳过确定未激活条件里的 include；标准头和库目录里未解析的 include 单独计入 `ignoredUnresolved`，不阻断覆盖，阻断项按名字聚合。宏 include、项目内缺失的引号 include 等无法确定的项仍会使覆盖不完整。默认摘要只带错误单元和截断诊断，并用计数字段保留警告数量；传 `includeWarnings=true` 才把警告单元和警告诊断放进摘要。发现截断或未解析项时生成 `followup.nextArgs`；`checkDiagnostics=false` 只做发现。`detail=full` 返回全部结果，同一文件再次检查或修改后复查会在 `delta` 返回新增、原有和消失数量。受影响的翻译单元在一个独立 clangd 进程中批量检查；头文件按这些翻译单元里不同的编译参数分别检查，最多 8 组，诊断去重。默认检查 64 个翻译单元、最多 256 个，截断、未确认或检查期间变化都返回 `verified=false`。

`zkz_check_cpp` 启动独立的 clangd，用当前文件字节发出 `didOpen(version=1)`，只接受同一版本的 `publishDiagnostics`。文件或工程配置、宏、编译数据库在检查期间变化，结果标成 `source-changed` 或 `configuration-changed`；超时、clangd 不可用或没有当前版本诊断时都返回 `verified=false`，不会把空结果当成通过。摘要模式会去掉被其他诊断 note 重复表达的 information 项，默认只返回 warning 及以上并限制 20 条；可用 `detail=full`、`minSeverity`、`maxDiagnostics` 调整。clangd 命令优先读 `clangd.path`，默认名 `clangd` 还会查找 VS Code / Cursor 的托管安装。

`zkz_check_cpp` 传非空 `overrides` 时会自动改用真实 ARMCC，也可显式传 `compiler=armcc`。该路径只接受当前 Target 会编译的 C 源文件，经 `zkz-keil` 公共命令调用 `armcc.exe`。覆盖沿用分支矩阵的规则，只改 `yt_version.h` 每个宏的首个定义；扩展要求版本头带标准 include guard，把改写后的头写到系统临时目录并用 `--preinclude` 设置 guard，使原版本头随后被跳过。风险分析会先去掉外层 guard，再检查内部条件；编译器自带或目标芯片的 `__*`、`STM32*xx` 宏不当作缺失。临时头和目标文件在编译后删除，编译器工作目录也是该临时目录，工作区版本头、设置、`compile_commands.json`、构建状态和固件产物都不改。会写依赖、列表、汇编、PCH 和 via 文件的 Misc 选项从直达 ARMCC 参数中省略并列入 `fidelity.omittedOptions`。如果内部条件依赖提前预包含时尚不可知的普通宏，默认返回 `preinclude-risk`；确认原 include 时点等价后可传 `allowPreincludeRisk=true`。编译前后计划摘要不同会返回 `verified=false`。ARMCC 结果不套用 clangd 基线，避免不同配置间把诊断误报成新增或原有；摘要仍按 `detail`、`minSeverity` 和 `maxDiagnostics` 整理。

影响面缓存、影响面基线和 `check_cpp` 基线保存在工程 `.zkz/run/`，重载窗口后仍可复用。`check_cpp` 摘要一旦有基线，默认只返回相对上次新增的诊断；`showAll=true` 返回当前全部诊断。`zkz_check_impact` 的 `modules` 可按目录或子模块筛选，截断时按模块轮转选择而不是只取路径最前面的单元；`background=true` 立即返回 `jobId`，用 `zkz_job action=status` 查询 `discovered / checking-header / checking / complete` 进度和最终结果。`zkz_symbol_context` 用同一份编译参数启动独立 clangd，返回定义、引用、头文件链接和调用层次，不读取或写入 clangd 后台索引。

单文件 `zkz_check_cpp` 的 clangd 路径按工程、clangd 启动参数和编译参数复用只读诊断进程。每次检查仍以新的版本打开当前文本，只接受该版本诊断；配置变化时另建会话，超时、进程退出或扩展停用时销毁会话。

影响面按翻译单元持久化 clangd 结果，键包含该单元的传递依赖摘要、编译参数、Target、宏表和 clangd 可执行文件版本信息；整次调用失效时，依赖未变化的单元仍可复用。`check_cpp` 首次没有基线且文件相对 Git HEAD 已修改时，会读取 `git.path` 指向的 Git 从 HEAD 旧文本建立基线，再只返回新增诊断；`seedBaseline=false` 可关闭。`zkz_macro_impact` 修改拟改宏的 `yt_version.h` 文本并重新解析依赖宏，比较修改前后各文件条件分支的 `active / inactive / unknown` 状态，返回变化文件、行号和条件。

`zkz_branch_matrix` 默认读取 Git 改动行，也可以用 `changes` 显式指定文件和行范围。`scenarios` 中的每个场景可指定 F429/H750、Target 和 `overrides`；省略 `scenarios` 时读取 `.zkz/settings.jsonc` 的 `code.branchMatrix.scenarios`，没有预设时分析当前配置，`includeCurrent=true` 可在预设前补当前配置。覆盖只改写 `yt_version.h` 中每个宏的首个定义，后续客户块和组合机型块的 `#undef/#define` 仍按源码执行。结果逐个场景返回 `requested / effective / overriddenLater` 和常用宏最终值；源文件先判断是否属于该场景的 Keil Target，再计算 `active / inactive / unknown / not-in-target`。默认把状态相同的连续行合并成 `ranges`，并给出每个场景的生效行数和文件级中文结论；`detail=full` 额外返回逐行 `lines` 和条件帧。头文件只判断自身条件状态，不推导完整包含它的翻译单元。`maxFiles`、`maxLines` 限制扫描规模，截断时返回 `truncated=true`。

`zkz_feature_atlas` 使用与分支矩阵相同的场景来源和虚拟宏规则，扫描全部项目文件。结果包含每个源文件进入哪些场景的 Target、`exclusive-target / partial-target / all-targets / never-target` 分类、条件分支在各场景下的 `active / inactive / unknown / not-in-target` 状态、只在单一配置生效的独占分支，以及各配置活动分支中直接创建的任务。`exclusiveByScenario` 汇总每个配置独占的文件、分支和任务；`query` 可按文件、条件、任务或场景过滤，`detail=full` 返回全部条件分支。首版按文件和条件分支建模，不解析函数指针回调、间接调用和宏展开后的动态任务。

`zkz_config_sandbox` 比较一个基线场景和一个候选场景，默认基线为当前配置。基线或候选可传完整场景对象，也可传 `code.branchMatrix.scenarios` 中的预设名。结果返回常用宏变化、任务新增/移除、Target 翻译单元变化、条件分支激活与停用明细及按模块统计；默认还会用两套虚拟宏表和 Target 清单运行状态地图，比较新增、消失以及等级或归属发生变化的并发风险候选。`includeRisks=false` 可只做配置、任务和分支差异；`modules` 可限制风险扫描范围，`maxChanges` 控制列表长度。整个过程只读，不修改 `yt_version.h`、设置、编译数据库或固件产物。

大型工具结果采用“完整报告落盘、上下文只保留摘要”的方式。序列化结果超过 50,000 字符，或工具参数传 `saveReport=true` 时，完整 JSON 写入 `.zkz/run/reports`，MCP 返回 `compressed=true`、`report.id`、顶层字段索引和按工具类型压紧的预览。报告默认保留最近 20 份；`zkz_report_get` 不传 `section` 只返回索引，传 `section` 后按 `offset/limit` 返回数组分页，避免一次把完整证据送入对话。分支矩阵、功能地图、配置沙盘、FreeRTOS 状态地图、宏影响和影响面检查都支持主动传 `saveReport`。

`zkz_context_brief` 用于会话交接：先调用 `zkz_code_context` 确认当前状态；`notes` 传入本次任务的关键结论和下一步；`reportIds` 传入后续需要继续读取的报告号；`includeMarkdown=false` 时只返回摘要文件路径和计数。摘要写入 `.zkz/run/reports/context-brief-*.md`，默认保留最近 10 份。新会话只需读取这份 Markdown 和指定报告，不必携带完整工具 JSON。该工具不能直接改写 Codex 的聊天历史；它提供下一会话可用的语义压缩上下文，实际清空历史仍需客户端的新会话或内置上下文压缩。

`zkz_rtos_state_map` 按当前机型、Target、宏表和 Target 源文件清单过滤确定未激活的代码，再扫描直接 `xTaskCreate/xTaskCreateStatic` 任务入口和以 `_IRQHandler` / `_Handler` 结尾的中断函数。中断入口分 `peripheral` 和 `system` 两类；同名 `static` 函数按文件隔离，同名静态变量分开建模。工具用函数调用文本近似建立任务和中断可达关系，收集 `volatile`、`e_` 前缀和常见状态命名变量，记录直接读写、临界区、中断屏蔽和互斥量覆盖区间。输出优先展示带 ISR、任务或写访问归属的源码证据，并把“中断累计、任务清零或重置”的计时器模式降为低等级 `expected-timer-counter` 提示。

`.zkz/settings.jsonc` 的 `code.rtosStateMap.callbackOwners` 可为函数指针回调补充任务或中断归属，结构为 `callbackOwners.tasks.<任务名> = [函数名...]`、`callbackOwners.isrs.<中断名> = [函数名...]`；`ignoreStates` 可填状态名字符串或 `{ name, reason }`，命中的状态不进入结果并在 `ignoredStates` 中列明。`query` 可按变量、函数或文件过滤，`detail=full` 返回更多声明和访问点。静态结果会报告中断路径中的阻塞 FreeRTOS API、同一状态被任务和中断访问，以及多任务共享写入缺少共同保护等候选。函数指针未配置时、宏展开、汇编、间接写入和路径敏感的锁生命周期仍不在分析范围内，风险项需要人工或运行时复核。

后台任务索引写入工程 `.zkz/run/jobs/`，完整结果分层写入 `.zkz/run/job-results/`；索引只保留状态、进度和结果摘要，`detail=full` 时再按任务号读取完整结果。任务接口统一由本扩展的 `zkz_job action=status`、`zkz_job action=cancel`、`zkz_job action=list` 提供，Keil 构建和 native 操作共享同一套任务记录；任务失去拥有者进程后标为 `interrupted`，支持合作式取消并自动清理超量、过期任务及其完整结果。每次 MCP 调用记录到 `.zkz/run/performance.jsonl` 的 `mcp.call`，同时保留 `.zkz/run/mcp-metrics.json` 聚合指标；`zkz_cache_status` 汇总缓存条目、文件大小、任务和完整结果大小以及命中率；缓存裁剪通过 VS Code 命令 `zkz-code.pruneCaches` 执行。`zkz_symbol_impact` 从 Git diff 改动行匹配 `documentSymbol` 中的函数，再查询引用和调用层次，区分直接受影响文件并报告调用图可能漏报的置信限制。

## 宏表

只有一张表，留在内存里：`.clangd` 的 `-D/-U` 先入，再解析整个 `yt_version.h`（含表达式宏、芯片宏）。

Agent 的指定机型分析和虚拟校验另建临时表，不替换这张表，也不改折叠状态。

- 状态栏预览按 `macroKeys` 的顺序显示，`=0` 仍隐藏。点宏名跳到定义。清空 `index` 的确认仍认 `MALL_*` / `MLS_*` 等前缀。
- 折叠直接读这张表。条件里出现表里没有的宏时不折（不当成 0）。
- `.clangd` 与 `yt_version.h` 都由宏表统一收。

打开 `.c` **不会**重算宏表。

### 还会触发的

| 触发 | 效果 |
| --- | --- |
| 启动 | 刷徽章、对齐基线；约 600ms 后折已打开的源文件（宏未齐最多再试 4 次） |
| 保存 `yt_version.h` | 同步表；宏变了在右下角询问是否清空 clangd 索引（连续保存合并成一次），点「清空索引」后整份删除并重启，预编译头保留；全量有变则重折 |
| 磁盘上 `yt_version.h` 变了 | 400ms 防抖同步；宏变了同样在右下角询问是否清空索引；有变才重折 |
| `.clangd` 保存/监视 | 失效宏表，重折，刷徽章 |
| 换分支（`.git/HEAD` 指向变了） | 同步宏，宏变了在右下角询问是否清空 clangd 索引；刷新 `compile_commands` 时弹出通知。失败时 zkz-code 状态栏变黄，重载窗口后仍变黄，直到这次分支的编译数据库写成功。同分支提交、撤回不触发，也不把状态栏标黄 |
| `.zkz/settings.jsonc` 顶层 `flavor` 或当前机型的 target 变了 | 按新机型重写 `compile_commands`，弹出通知。折叠开关等其它设置不触发。标记里还没有机型时，下次成功生成之后才开始比较 |
| 工作区文件夹变化 | 刷徽章 |
| 打开或切到 `.c/.cpp` | 只套折叠，不刷表 |

## 命令

| 命令 | 说明 |
| --- | --- |
| `zkz-code.refreshIfdefFolds` | 清缓存并重折当前编辑器 |
| `zkz-code.toggleIfdefFolds` | 切换 `code.ifdefFold.enabled`。关闭时展开当前文件已折的死分支 |
| `zkz-code.refreshCompileCommands` | 刷新 `compile_commands.json` |
| `zkz-code.switchFlavor` | 切换到 F429 或 H750，并等待 `compile_commands.json` 跟到新机型；失败时回滚 |
| `zkz-code.restartClangd` | 软重启 clangd，不删索引 |
| `zkz-code.invalidateMacroImpactIndex` | 点了就清空 `.cache/clangd/index` 并重启；预编译头保留 |
| `zkz-code.restoreCmsisInclude` | 从固定基线恢复 CMSIS Include 到工作区；不暂存、不提交，目录已有文件时跳过 |
| `zkz-code.pruneCaches` | 按默认上限裁剪运行时缓存和过期任务，并提示删除数量 |

`zkz-code` 自己监视 `HEAD`，换分支后刷新宏和 `compile_commands`。

折叠开关在 `.zkz/settings.jsonc` 的 `code.ifdefFold.enabled`、`code.ifdefFold.minLines`。`enabled` 默认关闭。只折 `.c/.cpp`，不折头文件。块注释和行注释里的 `#` 不当成指令。第一次打开折上未激活分支，之后只动从活变死或从死变活的行。编辑会平移已折的行号。点「刷新折叠」把当前文件的死分支重新折上。

状态栏只有 zkz-code 一条。菜单里是打开或关闭折叠、刷新折叠、恢复 CMSIS Include、刷新 `compile_commands`、切换到另一机型、重启 clangd、清空 `index` 目录，以及当前启用的宏。点宏名直接跳到定义。编译数据库没跟上当前分支或机型时这条变黄，提示里会写明是分支、机型，还是还没有文件。重载窗口后也还在。找不到 Keil 工程时刷新会报错，不当成已经刷新。都不出现在编辑器标题栏或右键菜单。

`macroKeys` 读真源 `.zkz/settings.jsonc` 的 `lists`。同一节的 `libraryDirNames` 给 zkz-native 决定编烧树里哪些目录做成链接。

`compile_commands` 使用 `fast-xml-parser` 校验并解析工程 XML，支持属性、注释、CDATA、自闭合节点和数字实体；只从 `Project/Targets/Target` 选择编译目标，忽略调试选项中的嵌套 Target。Cads 支持实际工程的 `TargetArmAds` 层级。格式损坏时报告行号，避免生成部分数据库。每个工程按最近使用保留最多 4 个槽位；索引在 `.zkz/run/compile-commands-cache.json`，数据在 `.zkz/run/compile-commands-cache/<key>.json`。工程 XML、目录、机型和目标不变时，先在内存槽位查找，没有再查磁盘对应槽位；都没有才解析，并写回内存与磁盘。内容和现有 `compile_commands.json` 相同时不改写。

`MiscControls` 中能确定的 `-D`、`-U`、`-I`、预包含、C 标准和诊断类参数会转换或标记为仅诊断；`uC99/uGnu` 会转成 clang 语言标准。不能可靠映射的参数、CPU 预定义宏和 ARMCC/ARMCLANG 完整内置宏差异会写入 `unsupported`，不会静默当成完全等价。编译数据库标记已升级到 v2，旧标记会触发一次重建。

自动刷新、手动刷新和 MCP 刷新共用一条串行队列。正在执行的一版完成后，队列只保留期间收到的最后一次请求；同一工程的其他等待调用共用这一版结果。文件先写同目录临时文件再替换，避免并发入口同时写入，或较旧结果晚完成覆盖新配置。

切换机型先在内存里确认目标的 Keil 工程存在，再改 `.zkz/settings.jsonc` 顶层 `flavor`，经同一个队列刷新编译数据库，并核对生成结果的机型、目标、工程摘要和文件摘要。任一步失败时把 `flavor` 改回原机型并恢复旧数据库；Agent 只有在整个流程完成后才收到成功结果。
