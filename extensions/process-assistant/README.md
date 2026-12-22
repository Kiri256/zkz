# 工艺子模块流程助手

用于检查并协助维护产品仓中的工艺子模块。扩展名称为 `process-assistant`，不要求 `zkz` 前缀。它不替代 Git：差异、暂存、提交、推送和冲突处理继续使用 VS Code 与 Cursor 的原生功能。

产品仓的 gitlink 是唯一版本依据。扩展不保存版本清单，不自动选择最新版本，不把新分支设置为跟随工艺分支，也不自动提交、推送或移动标签。

## 状态视图

安装 `extensions/dist/process-assistant-*.vsix` 后，源代码管理侧栏出现“工艺子模块”视图。每个组件展开后显示：

- 当前提交、当前分支或 detached HEAD、当前提交上的标签；
- 产品仓 `HEAD` 中的 gitlink、产品仓索引中的 gitlink，以及子模块实际提交；
- 子模块工作区的未提交修改和未跟踪文件；
- 当前分支的上游、领先和落后提交数；没有上游时，按已获取的远程分支引用统计未推送提交数；
- 分支和标签前缀是否匹配；
- 产品仓暂存了新的 gitlink 但尚未提交的状态。

状态视图只读取本地 Git 信息，不自动访问远程。组件节点提供打开目录、打开差异和在子模块目录打开终端三个动作。差异动作把已有改动文件交给 VS Code 原生 Git 差异功能；未跟踪文件直接打开。

产品仓所有组件的已提交、已暂存 gitlink 通过两条 Git 命令批量读取；组件仓库状态按最多 3 路并发收集，单组件仍只读本地引用，不获取远程。

## 首版操作

- **开始开发**：选择工艺，显式获取 `origin` 后选择基础分支或标签，再输入符合工艺分支前缀的新分支名。新分支基于所选提交建立，不设置指向工艺分支的上游，不推送。
- **固定版本**：选择工艺并获取 `origin`，选择符合工艺标签前缀的远端标签，或输入仍可由远端分支/标签到达的提交。子模块切换到该提交的 detached HEAD，只把产品仓对应 gitlink 加入暂存区。
- **检查环境**：报告缺少 gitlink 或子模块、子模块提交与固定值不一致、待提交的 gitlink、未提交修改、未跟踪文件、未推送提交、错误工艺分支和错误前缀标签。

开始开发和固定版本在子模块不干净时直接停止，不执行 stash、reset、clean 或强制切换。固定版本暂存 gitlink 后不会自动提交产品仓。

## 组件映射

组件默认从产品仓根目录 `.gitmodules` 读取。根目录路径符合 `process_<name>` 的 submodule 自动映射为：

- `name`：`<name>`
- `path`：`process_<name>`
- `branchPrefix`：`<name>`
- `tagPrefix`：`<name>-v`

例如新增 `process_coat` submodule 后，会自动识别工艺 `coat`、分支前缀 `coat`、标签前缀 `coat-v`，不需要修改扩展。`Libraries` 等非 `process_*` 子模块和嵌套路径不会自动计入。

产品仓还可以在根目录提交可选的 `.process-submodules.json` 覆盖约定结果或加入非约定组件：

```json
{
  "components": [
    { "name": "coat", "path": "process_coat", "branchPrefix": "coat", "tagPrefix": "coat-release" },
    { "name": "custom", "path": "modules/custom", "branchPrefix": "custom", "tagPrefix": "custom-v" }
  ]
}
```

同名或同路径条目覆盖 `.gitmodules` 的约定结果，其余 `process_*` 子模块仍自动保留。清单允许 `name`、`path`、`branchPrefix`、`tagPrefix`，以及可选的 `branchPattern`、`tagPattern` 正则；写入 `commit`、`version`、`ref` 等版本字段会直接报错。`.gitmodules` 和产品清单都不存在时组件列表为空，不再写死内置工艺。

分支前缀和标签前缀只检查命名约定，不能证明共享提交最初属于哪个工艺。固定版本时，标签对象必须与 `origin` 一致；输入提交必须能从已获取的远端分支或已核对标签到达。

多根工作区中，插件优先选择包含映射文件或工艺目录的 Git 仓。仍无法唯一识别时，可在设置 `processSubmodule.productRepository` 中填写产品仓根目录。

## 独立命令层

无需安装插件即可在工具仓运行同一流程：

```powershell
node .\extensions\process-assistant\src\cli.js status --repo E:\work\b_01
node .\extensions\process-assistant\src\cli.js check --repo E:\work\b_01
node .\extensions\process-assistant\src\cli.js config --repo E:\work\b_01
node .\extensions\process-assistant\src\cli.js start --repo E:\work\b_01 --component screw --base origin/screw --branch screw-feature-x
node .\extensions\process-assistant\src\cli.js pin --repo E:\work\b_01 --component screw --tag screw-v1.2.3
```

所有命令支持 `--json`。`check` 有错误时返回非零退出码；警告和提示仍返回零。`start` 的 `--base` 可使用已获取的远程分支名、`origin/<分支>` 或工艺标签名。`pin` 使用 `--tag <标签>` 或 `--commit <提交号>`。

## MCP

扩展识别出产品仓后启动本地 HTTP MCP，服务名为 `process-assistant`，不沿用 `zkz` 前缀。它与三个 `zkz-*` MCP 使用同一套本地 JSON-RPC 协议和配置托管方式，端口区间独立：

- Cursor 写入产品仓 `.cursor/mcp.json` 的 `mcpServers.process-assistant`；
- VS Code 写入产品仓 `.vscode/mcp.json` 的 `servers.process-assistant`；
- 同时写入产品仓 `.codex/config.toml` 的 `mcp_servers.process-assistant` 托管块。

提供五个工具：

| 工具 | 作用 |
| --- | --- |
| `process_submodule_status` | 只读返回产品仓 gitlink、子模块提交、分支、标签、远程关系和工作区状态 |
| `process_submodule_check` | 只读返回错误、警告和提示组成的检查报告 |
| `process_submodule_config` | 只读返回组件来源、约定发现数量、覆盖项、追加项和最终组件列表 |
| `process_submodule_start_development` | 显式提供工艺、基础版本和新分支后获取远程并建立本地开发分支 |
| `process_submodule_pin_version` | 显式提供工艺、标签或提交后获取核对远程、切子模块并暂存产品仓 gitlink |

写操作沿用插件和命令层的保护：不自动选择最新版本、不跟随工艺分支、不自动提交或推送、不移动标签；执行前重新检查工作区，固定版本前重新核对远端。产品仓无法唯一识别时，需要打开单独的产品仓或设置 `processSubmodule.productRepository` 后重新加载窗口。

## 构建与测试

```powershell
node .\extensions\process-assistant\test\run.js
python .\extensions\package_process_assistant.py
```

打包脚本在白名单中加入 `src/` 文件，使用共享的本地 VSIX 打包器生成 `extensions/dist/process-assistant-<版本>.vsix`。
