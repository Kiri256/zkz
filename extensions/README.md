# 独立扩展

当前目录中的包是构建来源。版本号见各包 `package.json`。

| 包 | 命令前缀 | 做什么 |
| --- | --- | --- |
| [`process-assistant`](process-assistant/README.md) | `processSubmodule.*` | 工艺子模块状态、开始开发、固定版本和环境检查 |
| [`zkz-native`](zkz-native/README.md) | `zkz-native.*` | 真源 clean/smudge、编码审计、本地配置恢复、编烧树 |
| [`zkz-code`](zkz-code/README.md) | `zkz-code.*` | 全量宏表、`#if` 折叠、clangd/ARMCC 校验、多配置 Agent 上下文 |
| [`zkz-keil`](zkz-keil/README.md) | `zkz-keil.*` | UV4 构建与 ARMCC 子集检查、状态与诊断、J-Link 烧录、Cortex-Debug 准备与完整调试 MCP |

`process-assistant` 是独立于 `zkz` 命名的流程助手，不依赖三个 `zkz-*` 扩展；它只复用 `extensions/shared/agent_mcp.js` 注册自己的 MCP。运行时均不调用本工具箱的 `scripts/`。

`zkz-*` 完整检查流程见 [三扩展验收指南](validation.md)，包含自动测试、所有公开命令、自动触发事件、缓存性能及编译/烧录/调试联动；`process-assistant` 的流程测试见其包内 README。

## 互相怎么调

工程根目录、Keil 布局、工程根解析、过滤器是否启用、设置读写都在 `extensions/shared/`。扩展源码用 `loadShared('模块名')` 加载，源码树和装进扩展后走同一条向上查找。打包按 `loadShared` 的名字把共享文件拷进 vsix 的 `src/shared/`，不再改写 require。`src/` 里直接 `require` shared 路径时打包失败。

四个扩展启动代理 MCP 后，除了写 Cursor 的 `.cursor/mcp.json` 或 VS Code 的 `.vscode/mcp.json`，还会同步更新项目 `.codex/config.toml` 中对应的 `[mcp_servers.<名称>]`。服务名分别为 `zkz-native`、`zkz-code`、`zkz-keil`、`process-assistant`。Codex 段用 `# >>> zkz mcp <名称>` / `# <<< zkz mcp <名称>` 标记；端口变化只替换托管块，其他配置和同名手写表不覆盖，扩展停用时删除自己的托管块。新建或重开 Codex 对话即可读到最新地址，当前已建立的 Codex 会话不保证热加载。

设置写在仓库 `.zkz/settings.jsonc`（顶层 `flavor`，以及 `native` / `keil` / `code` / `lists`）。文件按 JSONC 读，`//` 可以留下来切换 `flavor`。默认值在 `extensions/shared/zkz_settings.js`，首次生成默认 H750，并写入完整的 `native`、`keil`、`code`、`lists` 设置。工作区没有 `settings.jsonc` 时按这些默认值生成。已有文件只补缺的键、只改写入的那一项，不覆盖已有的键；缺少 `native.enabled` 或 `native.local` 时仍沿用当前 Git 开关。旧的 `settings.json` 不读取、不改名。空字符串按未设置处理。解析失败不改写。这份文件不进 git。

- `zkz-keil` 编烧前：过滤器已启用则调用 `zkz-native.syncKeilTree`，命令不在就失败；未启用则编真源
- `zkz-code` 的 ARMCC 校验通过 `zkz-keil.agentArmccCheck` 执行；`zkz-keil` 的版本宏编译计划通过 `zkz-code.agentArmccPlan` 生成，两侧都只走公共命令
- `zkz-keil` 判断删除路径是否影响当前构建时调用 `zkz-code.agentTargetInputs` 读取 Target 源文件和 include 目录；命令不可用时保守地继续要求构建
- `zkz-keil` 调试：按布局把 `output.axf` 拷到 `.zkz/output.axf`；gdb map 在过滤器启用时用 `substitute-path` 把编烧树指回真源
- `zkz-code` 自己监视 `HEAD`，刷新宏和 `compile_commands`
- 换分支后 `zkz-code` 自己刷宏徽章和 `compile_commands`。顶层 `flavor` 或当前机型的 target 变了也重写 `compile_commands`

切分支只刷编码表，不在 hook 里同步编烧树。

## 内存与缓存

三个 `zkz-*` 扩展的共享设置模块按 `settings.jsonc` 的 mtime、ctime、大小缓存解析结果，最多保留 8 个工程；每次读取仍检查文件状态，写入、删除或解析失败时失效。返回的对象是副本，避免修改设置对象污染缓存。各扩展宿主/打包模块拥有自己的缓存，不共享跨进程内存。

`zkz-code` 的宏表与折叠分析已有内存缓存。编译数据库按工程保留最多 4 个内存槽位；磁盘索引在 `.zkz/run/compile-commands-cache.json`，槽位数据在 `.zkz/run/compile-commands-cache/<key>.json`。在 F429、H750、Target 或工程配置之间切换时，摘要仍匹配的旧槽位直接复用；摘要对不上或文件坏了才重新解析。

`zkz-native` 的过滤进程编码表、库目录快照、协议缓冲区与编烧树增量缓存详见 [native 缓存说明](zkz-native/README.md#内存与缓存优化)。`zkz-keil` 复用共享设置缓存；编译结果、烧录结果与硬件状态不缓存，仍实时执行外部工具。

编译数据库生成后会比较目标文件的实际内容，相同时保留文件及时间戳，避免无效写入；缺失或被覆盖的文件仍会恢复。共享性能日志达到 5 MiB 后轮转为 `performance.jsonl.1`，只保留一份备份；多进程竞争或 I/O 失败时日志为尽力记录，不影响实际操作。

性能路径采用按证据优化：`zkz_check_cpp` 为相同工程和参数保留可复用 clangd 诊断会话，配置或参数变化就另建会话；工艺状态把产品仓 gitlink 查询合并为两条命令，并以最多 3 路并发读取组件；Keil 输入快照只对符号链接目录解析真实路径，普通目录由父路径推导；普通界面增量构建在输入快照和产物摘要都未变化时直接复用上次成功结果，`force=true` 仍强制运行 UV4。`localConfig` 保留解除 skip 位、检出、刷新的三步索引操作；省略刷新会在连续 `reset --hard` / `reset --merge` 后触发索引过期。

四个扩展的 MCP 调用都向性能日志写入 `mcp.call`，记录扩展名、工具名、`action` / `detail` 等调用类型、耗时、返回字节数和是否成功。`zkz-native.localConfig` 同时记录准备与恢复的索引、文件移动等分段耗时；`zkz-code.checkCpp.clangd` 和 `zkz-code.checkCpp.armcc` 分开记录两条校验路径；`process-submodule.buildStatus` 记录组件数与组件读取耗时；Keil 构建状态和最近 50 条构建历史记录 `timings`，包含输入快照、编烧准备、UV4 和结果分析耗时。

后台任务索引仍保存在 `.zkz/run/jobs/`，完整结果单独保存在 `.zkz/run/job-results/<任务号>.json`。索引保留状态、进度和结果摘要；默认 `zkz_job action=status` 只返回摘要，`detail=full` 按任务号读完整结果。任务过期或被裁剪时，对应完整结果一起删除。

性能日志新记录的 `at` 使用可读北京时间，例如 `2026-10-10 11:28:30.532 +0800`，保留毫秒精度；旧 UTC 记录保持原样。`ms` 是操作耗时（毫秒），不属于日期时间。

## 构建

```powershell
python .\extensions\package_zkz_code.py
python .\extensions\package_zkz_keil.py
python .\extensions\package_zkz_native.py
python .\extensions\package_process_assistant.py
```

打包按各包白名单拷 `src/`，写出 `extensions/dist/<包>-<版本>.vsix`。新 JS/JSON 必须写进对应 `package_*.py`。用编辑器安装 `.vsix` 后 **Reload Window**。

多个打包脚本同时运行时，通过系统临时目录中的跨进程锁串行调用 `vsce`，避免竞争 npm 缓存；`npx` 优先使用本地缓存，单次打包超过 180 秒会报告超时。

扩展验收、MCP 和性能基准脚本统一放在 `extensions/tools/`；打包脚本与打包器测试保留在 `extensions/` 根目录，生成的 VSIX 和基准结果放在 `extensions/dist/`。
