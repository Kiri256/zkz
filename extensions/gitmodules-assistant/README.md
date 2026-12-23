# Gitmodules Assistant

用于管理产品仓 `.gitmodules` 中的全部子模块：查看状态、检查环境、开始或恢复开发分支、固定版本。每个子模块的版本始终以产品仓 gitlink 为准。

扩展命令前缀为 `gitmodules.*`，MCP 服务名为 `gitmodules-assistant`，工具名使用 `gitmodules_*` 前缀。

已安装旧扩展 `process-assistant` 时，请先卸载再安装本扩展；产品仓配置、编辑器设置和旧 MCP 托管项会在需要时兼容读取或清理。

## 功能

- **状态视图**：显示组件提交、分支、标签、gitlink、上游关系和未提交修改。
- **开始开发**：从已获取的远端分支或标签建立本地开发分支，不自动提交或推送。
- **恢复开发**：从固定版本的 detached HEAD 切回已有本地开发分支，不获取或推送。
- **固定版本**：把子模块切换到指定标签或提交，只暂存产品仓 gitlink。
- **环境检查**：支持开发与交付模式；检查未初始化子模块、脏工作区、分支规则、标签规则和未推送提交。
- **打开位置**：可打开组件目录、改动差异或在组件目录打开终端。

开始开发和固定版本要求子模块工作区干净，不执行 stash、reset 或 clean。

## 子模块识别

组件从产品仓根目录的 `.gitmodules` 读取。全部条目都会自动纳入管理，包括非 `process_*` 名称和嵌套路径。

- 组件名始终是 `.gitmodules` 中规范化后的完整相对路径，例如 `process_screw` 或 `vendor/third_party`。视图、命令行、MCP 结果和配置覆盖使用同一个名称，不生成短名。
- 路径末段为 `process_<name>` 时，组件名、分支前缀都使用完整路径 `process_<name>`，标签前缀使用 `process_<name>-v`。嵌套路径也使用完整相对路径。
- 其他条目默认不限制分支或标签。
- 自动发现的条目默认不要求当前产品版本必须使用；明确计入产品清单的条目默认要求产品仓存在 gitlink。

例如 `process_coat` 的组件名和分支前缀都是 `process_coat`，标签前缀是 `process_coat-v`。
默认分支匹配接受完整名称本身，或以 `-`、`_`、`/` 分隔的后缀；`process_coat2` 不会误匹配 `process_coat`。

可在产品仓根目录提交 `.gitmodules-assistant.json` 覆盖自动发现项，或加入额外组件：

```json
{
  "components": [
    {
      "path": "process_coat",
      "branchPattern": "^process_coat(?:/|$)",
      "tagPattern": "^process_coat-release-\\d+"
    },
    {
      "path": "vendor/third_party",
      "branchPattern": "^vendor/third_party(?:/|$)",
      "tagPattern": "^vendor/third_party-v\\d+\\."
    }
  ]
}
```

`branchPrefix`、`tagPrefix` 和对应的 `*Pattern` 均可省略；规则为空表示不限制该引用，前缀与正则同时存在时优先使用正则。清单项可用 `"required": false` 声明为可选。旧清单中的 `name` 字段会被忽略，组件名统一取 `path`。清单不允许记录 `commit`、`ref` 或 `version`。

没有新清单时仍会读取旧文件名 `.process-submodules.json`；两个文件同时存在时以新文件为准。

多根工作区无法唯一识别产品仓时，可在设置中指定 `gitmodules.productRepository`。未设置新配置时会回退读取旧设置 `processSubmodule.productRepository`。

## 操作

源代码管理侧栏的“子模块”视图提供刷新、开始开发、固定版本、检查环境和打开位置等操作。

也可使用命令行：

```powershell
node .\extensions\gitmodules-assistant\src\cli.js status --repo E:\work\b_01
node .\extensions\gitmodules-assistant\src\cli.js check --repo E:\work\b_01 --mode development
node .\extensions\gitmodules-assistant\src\cli.js config --repo E:\work\b_01
node .\extensions\gitmodules-assistant\src\cli.js start --repo E:\work\b_01 --component process_screw --base origin/process_screw --branch process_screw-feature-x
node .\extensions\gitmodules-assistant\src\cli.js resume --repo E:\work\b_01 --component process_screw --branch process_screw-feature-x
node .\extensions\gitmodules-assistant\src\cli.js pin --repo E:\work\b_01 --component process_screw --tag process_screw-v1.2.3
```

所有命令支持 `--json`。`check` 默认使用 `delivery` 模式，要求子模块提交与产品仓固定值一致；`development` 模式把尚未固定的开发提交降为提示。检查不访问远端，报告中的 `remoteChecked` 始终为 `false`。

## MCP

扩展识别出产品仓后启动 `gitmodules-assistant` MCP，并写入当前编辑器和项目的 MCP 配置。启动时会清理旧服务名 `process-assistant` 和 `process-submodule-assistant` 的托管项。

| 工具 | 用途 |
| --- | --- |
| `gitmodules_status` | 返回产品仓 gitlink、子模块提交、分支、标签和工作区状态 |
| `gitmodules_check` | 按开发或交付模式返回本地环境检查结果 |
| `gitmodules_config` | 返回组件来源、自动发现数量、覆盖项和最终组件列表 |
| `gitmodules_start_development` | 获取指定基础版本并建立本地开发分支 |
| `gitmodules_pin_version` | 核对远端后切换子模块并暂存对应 gitlink |
| `gitmodules_resume_branch` | 从固定版本恢复已有本地开发分支 |

写操作不会自动提交产品仓、推送子模块、移动标签或自动选择最新版本。固定版本前会重新核对 `origin`。
