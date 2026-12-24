# 扩展开发

四个扩展相互独立，共享工程根解析、设置读写、操作锁和 MCP 基础协议。`yt-code` 与 `yt-keil` 的核心 MCP 功能不读取 Git；`yt-native` 和 `yt-gitmodules` 负责 Git 编码集成及仓库工作流。

| 扩展 | 命令前缀 | 职责 |
| --- | --- | --- |
| `yt-gitmodules` | `yt-gitmodules.*` | `.gitmodules` 中全部子模块的状态、开发分支、固定版本和环境检查 |
| `yt-native` | `yt-native.*` | UTF-8 真源、编码表、本地配置保护、Keil 编烧树 |
| `yt-code` | `yt-code.*` | 宏表、条件编译折叠、编译数据库、代码校验和配置分析 |
| `yt-keil` | `yt-keil.*` | Keil 编译、J-Link 烧录、Cortex-Debug 和调试 MCP |

## 共享模块

公共代码位于 `extensions/shared/`。扩展通过同目录的 `loadShared('模块名')` 加载共享模块，源码和打包后的扩展使用相同入口。

共享能力包括：

- `.yt/settings.jsonc` 读取与写入
- Keil 工程布局和工程根解析
- Git 子模块仓库根、Gitlink 和实际提交状态（供 `yt-native`、`yt-gitmodules` 使用）
- 跨扩展工程操作锁
- MCP 服务、配置托管、调用计时和工具调用统计
- 后台任务存储和按扩展隔离的查询工具

设置文件位于工程 `.yt/settings.jsonc`，不进入 Git。

## MCP

四个扩展启动后分别注册本地 MCP 服务：

- `yt-native`
- `yt-code`
- `yt-keil`
- `yt-gitmodules`

服务地址会写入当前编辑器的 `.cursor/mcp.json` 或 `.vscode/mcp.json`，并同步到 `.codex/config.toml` 的托管块。

## 构建

在仓库根目录执行：

```powershell
推荐执行统一打包命令。它一次增加四个包的 patch 版本并更新 `extensions/dist/`；任一包失败时回滚版本和本次产物：

```powershell
python .\extensions\package_all.py
```

逐包打包命令：

python .\extensions\package_yt_gitmodules.py
python .\extensions\package_yt_native.py
python .\extensions\package_yt_code.py
python .\extensions\package_yt_keil.py
```

VSIX 输出到 `extensions/dist/`。安装后执行 **Developer: Reload Window**。

打包器自动收集对应包的 `src/` 文件，并按 `loadShared` 依赖复制共享模块，不再维护源码白名单。

## 验收工具

验收、MCP 和性能基准脚本位于 `extensions/tools/`：

```powershell
node .\extensions\tools\test_all.js
node .\extensions\tools\test_mcp_e2e.js E:\work\b_01_3
```

完整人工验收流程见 [validation.md](validation.md)。
