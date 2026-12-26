# 四扩展精简方案

本文记录 `yt-native`、`yt-code`、`yt-keil` 和 `yt-gitmodules` 的第一轮代码精简边界、优先级和验收标准。

## 目标

保留四个扩展的独立激活、依赖边界和故障隔离，在不改变现有 MCP 工具名与主要参数的前提下，减少重复实现、拆分超长模块并统一公共结果模型。

第一轮以内部重构为主，不根据单个项目的调用记录删除能力，也不把四个扩展合并成一个 MCP 服务。

## 当前基线

2026-12-26 的源码规模如下：

| 扩展 | 源码文件 | 源码行数 | MCP 工具 |
| --- | ---: | ---: | ---: |
| `yt-native` | 28 | 8798 | 3 |
| `yt-code` | 45 | 12756 | 12 |
| `yt-keil` | 12 | 4866 | 11 |
| `yt-gitmodules` | 14 | 2013 | 5 |
| 合计 | 99 | 28433 | 31 |

`yt-code` 占总源码约 45%，是主要精简对象。`yt-gitmodules` 规模较小，只做公共入口整理。

### 主要超长模块

- `yt-code/src/impact_tools.js`：约 600 行，负责影响面缓存和批量校验。
- `yt-code/src/verify_tools.js`：约 560 行，负责 clangd、ARMCC 和批量文件校验。
- `yt-code/src/agent_tools.js` 已从约 2000 行降到约 350 行，只保留公共上下文和工具装配。
- `yt-keil/src/debug_mcp.js`：约 1060 行。
- `yt-native/src/keil_tree.js`：约 960 行。
- `yt-code/src/rtos_state_map.js`：约 985 行。
- `yt-keil/src/keil.js`：约 860 行。
- `yt-code/src/clangd_check.js`：约 825 行。

## 必须保留的边界

- 四个扩展继续各自注册 MCP 服务和处理后台任务。
- 扩展之间不直接 `require`，跨扩展只调用公开命令。
- `yt-code` 和 `yt-keil` 的核心 MCP 能力继续不依赖 Git。
- `yt-native` 继续负责编码过滤器、本地配置保护和 Keil 编烧树。
- `yt-gitmodules` 继续独立负责子模块状态和写操作。
- 共享模块只承载两个以上扩展重复使用的通用机制，不存放某个扩展专用规则。

## 优先顺序

### 1. 公共运行时去重

- 提供统一的有界 TTL/LRU 缓存实现，覆盖状态快照、调试 readiness、文件上下文分页和其他短时缓存。
- 统一 MCP 结果中的 `success`、`status`、`reason`、`cacheKind` 和任务 `outcome` 构造方式。
- 保留现有 `agent_mcp`、`agent_jobs`、`project_operation`、`workspace_model`、`settings` 和工程根解析模块。
- 新共享模块必须有明确调用边界和独立测试，避免继续扩张成无边界的工具集合。

### 2. 拆分 `yt-code`

- 将 `agent_tools.js` 按领域拆分为上下文、校验、影响分析和配置分析模块。
- 保留 `yt_config_analysis` 单一工具入口，内部改成 action 注册表。
- 统一工具分发和结果转换，减少重复的分支与返回对象拼装。
- 保留 `yt_version.h` 动态发现、文件上下文分页缓存、批量检查和持久 clangd 会话行为。
- 拆分后单个工具实现文件目标控制在约 500–800 行。

### 3. 整理 `yt-keil`

- 统一同步构建、后台任务和任务查询的业务结果视图。
- 构建预检与 `runBuild` 在时间窗口较短时复用输入快照，减少重复扫描。
- 对 `detail=full` 的构建结果提供紧凑诊断和日志读取方式，避免反复返回数百 KB 的完整响应。
- 保留增量构建、重建、烧录、调试、后台任务和强制绕过复用保护的语义差异。

### 4. 整理 `yt-native`

- 合并路径、目录枚举、reparse 判断和仓库状态视图中的重复实现。
- 检查迁移分支和旧版本兼容代码；只有在确认没有仍在使用旧安装版本的窗口后再删除。
- 保留编码转换、skip-worktree、本地配置恢复和编烧树链接的安全约束。
- `yt_native_file_status` 已合并到 `yt_native_check_files`：传 `file` 保持单文件结果，传 `files` 返回批量检查结果。

### 5. 轻量整理 `yt-gitmodules`

- 统一 CLI、MCP、状态和动作入口的工作区解析与结果构造。
- 避免在 `status.js`、`mcp.js` 和 `cli.js` 中重复组合相同状态。
- 第一轮不重写配置解析、组件模型和 Git 操作。

## MCP 工具兼容策略

第一轮保持现有 31 个 MCP 工具名和主要输入字段；安全合并的 `yt_native_file_status` 改由 `yt_native_check_files.file` 提供。

后续是否删除工具，应以多个项目的持续调用指标为依据。当前少量项目日志只能作为候选清单，不能直接判定工具无用。优先审核范围：

- `yt_context_brief`
- `yt_report_get`

`yt_build` 与 `yt_rebuild`、`yt_code_context` 与 `yt_file_context` 语义不同，继续保留为独立工具。

## 实施阶段

1. 公共缓存和结果构造统一，不改变任何工具行为。
2. 拆分 `yt-code` 大模块，MCP schema 和返回值保持不变。
3. 统一 `yt-keil` 构建结果与输入快照复用。
4. 合并 `yt-native` 路径和状态重复实现。
5. 轻量整理 `yt-gitmodules`。
6. 汇总调用指标和代码规模，再决定是否需要删除或合并公开工具。

### 本轮已完成

- 新增 `extensions/shared/bounded_cache.js`，文件上下文、Keil 状态和调试 readiness 共用有界 TTL/LRU 淘汰逻辑。
- `yt-code` 工具拆分为 `verify_tools`、`impact_tools`、`symbol_tools`、`analysis_tools` 和 `report_tools`，原 `agent_tools.js` 保留兼容导出。
- `yt-keil` 把预检输入快照传给实际构建，在 2 秒有效期内避免重复扫描；后台任务完整结果支持限制诊断数和日志行数。
- `yt_native_file_status` 已安全合并到 `yt_native_check_files`。
- `yt-native` 增加共享 `directoryEntries` 和 `walkFiles`，本地配置副本、编烧树和项目目录枚举共用排序与遍历规则。
- `yt-gitmodules` 增加 `reports.js`，CLI、MCP 和扩展命令共用状态摘要及环境检查结果层。

### 后续评估

- 基于持续调用指标评估是否删除或合并公开工具。

每一步独立提交，避免公共抽象、行为调整和工具废弃混在同一个提交中。

## 验收标准

- 四个扩展现有 MCP 工具名和主要参数不变。
- 现有行为测试全部通过，并增加公共缓存与结果构造的共享测试。
- 公共 TTL/LRU 缓存、业务结果封装和任务结果提取只保留一套实现。
- 超长工具模块完成领域拆分，避免单个文件继续超过约 800 行。
- 跨扩展边界检查继续通过，不新增直接模块引用。
- `yt-code`、`yt-keil` 的无 Git 核心能力保持不变。
- 文档、扩展版本和打包验证随实现同步更新。
