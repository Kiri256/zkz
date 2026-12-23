# Gitmodules Assistant

用于管理产品仓 `.gitmodules` 中的全部子模块：查看状态、检查环境、开始开发分支和固定版本。每个子模块的版本始终以产品仓 gitlink 为准。

扩展命令前缀为 `gitmodules.*`，MCP 服务名为 `gitmodules-assistant`，工具名使用 `gitmodules_*` 前缀。

已安装旧扩展 `process-assistant` 时，请先卸载再安装本扩展；产品仓配置、编辑器设置和旧 MCP 托管项会在需要时兼容读取或清理。

## 功能

- **状态视图**：显示组件提交、分支、标签、gitlink、上游关系和未提交修改。
- **开始开发**：从已获取的远端分支或标签建立本地开发分支，不自动提交或推送。
- **固定版本**：把子模块切换到指定标签或提交，只暂存产品仓 gitlink。
- **环境检查**：检查缺失 gitlink、未初始化子模块、脏工作区、分支规则、标签规则和未推送提交。
- **打开位置**：可打开组件目录、改动差异或在组件目录打开终端。

开始开发和固定版本要求子模块工作区干净，不执行 stash、reset 或 clean。

## 子模块识别

组件从产品仓根目录的 `.gitmodules` 读取。全部条目都会自动纳入管理，包括非 `process_*` 名称和嵌套路径。

- 路径末段为 `process_<name>` 时，沿用工艺约定：组件名为 `<name>`，分支前缀为 `<name>`，标签前缀为 `<name>-v`。
- 其他条目使用 `.gitmodules` 的子模块名作为组件名，默认不限制分支或标签。
- 多个条目得到相同组件名时，使用子模块路径区分；路径仍重复时追加序号。

例如 `process_coat` 自动识别为组件 `coat`；`vendor/third_party` 自动识别为 `.gitmodules` 中对应的子模块名，并列出该仓库的全部分支和标签，不套用工艺前缀。

可在产品仓根目录提交 `.gitmodules-assistant.json` 覆盖自动发现项，或加入额外组件：

```json
{
  "components": [
    {
      "name": "coat",
      "path": "process_coat",
      "branchPattern": "^coat(?:/|$)",
      "tagPattern": "^coat-release-\\d+"
    },
    {
      "name": "third_party",
      "path": "vendor/third_party",
      "branchPattern": "^(main|release/.*)$",
      "tagPattern": "^v\\d+\\."
    }
  ]
}
```

`branchPrefix`、`tagPrefix` 和对应的 `*Pattern` 均可省略；规则为空表示不限制该引用，前缀与正则同时存在时优先使用正则。清单只允许名称、路径、前缀和正则，不允许记录 `commit`、`ref` 或 `version`。

没有新清单时仍会读取旧文件名 `.process-submodules.json`；两个文件同时存在时以新文件为准。

多根工作区无法唯一识别产品仓时，可在设置中指定 `gitmodules.productRepository`。未设置新配置时会回退读取旧设置 `processSubmodule.productRepository`。

## 操作

源代码管理侧栏的“子模块”视图提供刷新、开始开发、固定版本、检查环境和打开位置等操作。

也可使用命令行：

```powershell
node .\extensions\gitmodules-assistant\src\cli.js status --repo E:\work\b_01
node .\extensions\gitmodules-assistant\src\cli.js check --repo E:\work\b_01
node .\extensions\gitmodules-assistant\src\cli.js config --repo E:\work\b_01
node .\extensions\gitmodules-assistant\src\cli.js start --repo E:\work\b_01 --component screw --base origin/screw --branch screw-feature-x
node .\extensions\gitmodules-assistant\src\cli.js pin --repo E:\work\b_01 --component screw --tag screw-v1.2.3
```

所有命令支持 `--json`。`check` 发现错误时返回非零退出码。

## MCP

扩展识别出产品仓后启动 `gitmodules-assistant` MCP，并写入当前编辑器和项目的 MCP 配置。启动时会清理旧服务名 `process-assistant` 和 `process-submodule-assistant` 的托管项。

| 工具 | 用途 |
| --- | --- |
| `gitmodules_status` | 返回产品仓 gitlink、子模块提交、分支、标签和工作区状态 |
| `gitmodules_check` | 返回环境检查结果 |
| `gitmodules_config` | 返回组件来源、自动发现数量、覆盖项和最终组件列表 |
| `gitmodules_start_development` | 获取指定基础版本并建立本地开发分支 |
| `gitmodules_pin_version` | 核对远端后切换子模块并暂存对应 gitlink |

写操作不会自动提交产品仓、推送子模块、移动标签或自动选择最新版本。固定版本前会重新核对 `origin`。
