# 扩展开发

四个扩展相互独立，共享工程根解析、设置读写、操作锁和 MCP 基础协议。

| 扩展 | 命令前缀 | 职责 |
| --- | --- | --- |
| `zkz-gitmodules` | `zkz-gitmodules.*` | `.gitmodules` 中全部子模块的状态、开发分支、固定版本和环境检查 |
| `zkz-native` | `zkz-native.*` | UTF-8 真源、编码表、本地配置保护、Keil 编烧树 |
| `zkz-code` | `zkz-code.*` | 宏表、条件编译折叠、编译数据库、代码校验和配置分析 |
| `zkz-keil` | `zkz-keil.*` | Keil 编译、J-Link 烧录、Cortex-Debug 和调试 MCP |

## 共享模块

公共代码位于 `extensions/shared/`。扩展通过同目录的 `loadShared('模块名')` 加载共享模块，源码和打包后的扩展使用相同入口。

共享能力包括：

- `.zkz/settings.jsonc` 读取与写入
- Keil 工程布局和工程根解析
- Git 子模块仓库根、Gitlink 和实际提交状态
- 跨扩展工程操作锁
- MCP 服务、配置托管、调用计时和工具调用统计
- 后台任务与结果存储

设置文件位于工程 `.zkz/settings.jsonc`，不进入 Git。

## MCP

四个扩展启动后分别注册本地 MCP 服务：

- `zkz-native`
- `zkz-code`
- `zkz-keil`
- `zkz-gitmodules`

服务地址会写入当前编辑器的 `.cursor/mcp.json` 或 `.vscode/mcp.json`，并同步到 `.codex/config.toml` 的托管块。

## 构建

在仓库根目录执行：

```powershell
python .\extensions\package_zkz_gitmodules.py
python .\extensions\package_zkz_native.py
python .\extensions\package_zkz_code.py
python .\extensions\package_zkz_keil.py
```

VSIX 输出到 `extensions/dist/`。安装后执行 **Developer: Reload Window**。

新增 JS 或 JSON 文件时，同步更新对应 `package_*.py` 白名单。

## 验收工具

验收、MCP 和性能基准脚本位于 `extensions/tools/`：

```powershell
node .\extensions\tools\test_all.js
node .\extensions\tools\test_mcp_e2e.js E:\work\b_01_3
```

完整人工验收流程见 [validation.md](validation.md)。
