# Process Assistant

用于管理产品仓中的工艺子模块：查看状态、检查环境、开始开发分支和固定版本。每个工艺的版本始终以产品仓 gitlink 为准。

## 功能

- **状态视图**：显示组件提交、分支、标签、gitlink、上游关系和未提交修改。
- **开始开发**：从指定的远端分支或标签建立本地开发分支，不自动提交或推送。
- **固定版本**：把子模块切换到指定标签或提交，只暂存产品仓 gitlink。
- **环境检查**：检查缺失 gitlink、未初始化子模块、脏工作区、分支前缀、标签和未推送提交。
- **打开位置**：可打开组件目录、改动差异或在组件目录打开终端。

开始开发和固定版本要求子模块工作区干净，不执行 stash、reset 或 clean。

## 组件识别

组件从产品仓根目录的 `.gitmodules` 读取。路径符合 `process_<name>` 时自动识别为：

| 字段 | 默认值 |
| --- | --- |
| 名称 | `<name>` |
| 目录 | `process_<name>` |
| 分支前缀 | `<name>` |
| 标签前缀 | `<name>-v` |

例如 `process_coat` 会自动识别为工艺 `coat`。非 `process_*` 子模块和嵌套路径不会自动计入。

可在产品仓根目录提交 `.process-submodules.json` 覆盖默认值或加入非约定组件：

```json
{
  "components": [
    {
      "name": "coat",
      "path": "other/coat",
      "branchPrefix": "coat",
      "branchPattern": "^coat(?:/|$)",
      "tagPrefix": "coat-release-",
      "tagPattern": "^coat-release-\\d+"
    }
  ]
}
```

`branchPattern` 和 `tagPattern` 是可选正则，配置后优先于前缀。清单只允许名称、路径、前缀和正则，不允许记录 `commit`、`ref` 或 `version`。

多根工作区无法唯一识别产品仓时，可在设置中指定 `processSubmodule.productRepository`。

## 操作

源代码管理侧栏的“工艺子模块”视图提供刷新、开始开发、固定版本、检查环境和打开位置等操作。

也可使用命令行：

```powershell
node .\extensions\process-assistant\src\cli.js status --repo E:\work\b_01
node .\extensions\process-assistant\src\cli.js check --repo E:\work\b_01
node .\extensions\process-assistant\src\cli.js config --repo E:\work\b_01
node .\extensions\process-assistant\src\cli.js start --repo E:\work\b_01 --component screw --base origin/screw --branch screw-feature-x
node .\extensions\process-assistant\src\cli.js pin --repo E:\work\b_01 --component screw --tag screw-v1.2.3
```

所有命令支持 `--json`。`check` 发现错误时返回非零退出码。

## MCP

扩展识别出产品仓后启动 `process-assistant` MCP，并写入当前编辑器和项目的 MCP 配置。

| 工具 | 用途 |
| --- | --- |
| `process_submodule_status` | 返回产品仓 gitlink、子模块提交、分支、标签和工作区状态 |
| `process_submodule_check` | 返回环境检查结果 |
| `process_submodule_config` | 返回组件来源、自动发现数量、覆盖项和最终组件列表 |
| `process_submodule_start_development` | 获取指定基础版本并建立本地开发分支 |
| `process_submodule_pin_version` | 核对远端后切换子模块并暂存对应 gitlink |

写操作不会自动提交产品仓、推送子模块、移动标签或自动选择最新版本。固定版本前会重新核对 `origin`。
