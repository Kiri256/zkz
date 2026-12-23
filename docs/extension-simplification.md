# 扩展简化记录

## 目标

减少重复实现、无调用代码和过深的内部耦合，同时保持四个扩展的主要用户功能、公开 MCP 工具名和返回字段不变。

## 第一阶段结果

第一阶段四项均已完成。

### 1. 统一 Keil 构建复用判断

- `zkz-keil/src/build_state.js` 提供 `buildReuseReason()`，统一判断上次成功结果、输入变化、产物变化、强制构建和忙碌状态。
- 普通界面构建直接使用该函数；MCP 构建继续通过保留原签名的 `reuseBuildReason()` 调用同一核心。
- `force=true`、忙碌、上次失败、结果未确认、输入变化、产物变化或缺少 HEX 时继续运行 UV4。
- 构建状态和构建历史的对外结构未变。

### 2. 合并 clangd 进程管理

- `zkz-code/src/clangd_check.js` 以 `ClangdCheckSession` 统一进程启动、LSP 分帧、初始化、请求与通知、超时和退出清理。
- 单文件检查、持久会话、批量检查和导航都复用该会话核心。
- 单文件检查只接受当前文档版本的诊断；独立检查、批量检查和导航继续保留各自的超时结果或错误类型。
- 持久诊断会话仍按配置缓存复用，配置变化时创建新会话。

### 3. 抽取配置场景分析核心

- 新增 `zkz-code/src/scenario_context.js`，统一场景选择、宏覆盖校验、Target 解析、虚拟宏表构建和结果摘要。
- `branch_matrix`、`feature_atlas`、`config_sandbox`、`armcc_plan` 和宏影响分析使用共同实现，只保留各自的结果组织。
- 场景覆盖继续只改 `yt_version.h` 的首个定义；宏影响分析为保持原行为，仍模拟全部同名定义的修改。
- 宏覆盖、Target 归属、未知宏、后续 `#undef/#define` 和场景顺序的现有测试通过。

### 4. 收敛 Keil 命令面板

- `zkz-keil.jlinkGdbServerPath`、`zkz-keil.gdbPath` 和 `zkz-keil.debugSpeed` 不再出现在命令面板。
- 三个命令仍由扩展注册，`launch.json` 中的命令变量继续可用。

## 第二阶段

根据真实调用数据减少工具数量。

- 四个扩展的 MCP 调用统一写入工程 `.zkz/run/mcp-metrics.json`。
- 每个工具记录所属扩展、调用次数、成功/错误、耗时、响应大小、缓存命中、首次和最近调用时间。
- 有限参数按组合累计，用于判断多入口工具是否按 `action`、`detail` 等参数合并，不记录完整调用参数。
- 数据足够后优先移除零调用工具，再合并低频工具或低频分支；保留公开工具期间继续累计。

第一轮新数据在 `b_01_3` 上通过只读工作流收集，覆盖 27 个工具、58 次调用；构建、烧录、调试和工艺写操作未主动调用。据此先合并结构重叠的只读入口，写操作保持独立：

- `zkz_list_configurations` 并入 `zkz_code_context action=configurations`。
- `zkz_symbol_impact` 并入 `zkz_check_impact action=symbols`。
- `zkz_macro_impact`、`zkz_branch_matrix`、`zkz_feature_atlas`、`zkz_config_sandbox` 和 `zkz_rtos_state_map` 并入 `zkz_config_analysis` 的五个 `action`。
- `zkz-code` 对外工具从 19 个降到 13 个，四个扩展合计从 38 个降到 32 个。

补充操作采集：`b_01_3` 的强制构建、重建和 H750 烧录成功；调试会话完成了启动、断点、线程/栈/寄存器/变量/内存读取、恢复、暂停、单步和停止。`zkz_debug_write` 按默认配置被安全拒绝；两个测试工程都没有工艺子模块，工艺开发分支和固定版本写操作没有真实对象，继续由临时仓库自动测试覆盖。

工艺写采集说明：`b_01_3` 没有 `.gitmodules`，`b_01_4` 中的 `process_screw`、`process_dispense`、`process_weld` 等目录是产品仓普通目录，不是 Git 子模块；Gitmodules Assistant 对两处都返回空组件列表。写操作要求组件在产品仓 HEAD 或索引中具有 gitlink，并能检出为独立 Git 仓库。`.gitmodules` 和 `.gitmodules-assistant.json` 只负责发现或映射组件，不能把普通目录变成子模块。只读状态、检查和配置不受影响，写工具没有目标是工程结构限制，不是权限问题。

## 已完成的代码清理

- 删除四个扩展和共享模块中没有调用的内部函数、重复后台任务入口和废弃测试。
- 保留旧服务名清理、旧 hook 清理和旧编译缓存迁移等升级兼容代码。
- 四个扩展的 README、包描述和验收指南已按当前功能收敛。
- 新增的 `scenario_context.js` 已加入 `zkz-code` 打包白名单。

## 暂不处理

- 构建、烧录、调试写和工艺写入口保持独立。
- 不简化 `zkz-native` 的编码转换、Git 替身和本地配置保护逻辑。
- 不继续拆分 `Gitmodules Assistant`。

后续是否继续合并其余只读工具，依据累计调用数据再决定。

## 验证

- `node extensions/tools/test_all.js`
- `python extensions/test_package_extension.py`
- `git diff --check`

