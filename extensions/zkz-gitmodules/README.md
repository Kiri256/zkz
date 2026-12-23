# zkz Gitmodules

zkz 工具族的子模块流程入口，管理产品仓 Gitlink、组件开发分支和版本固定，并与其他 zkz 扩展共用同一份仓库与组件依赖模型。

命令前缀为 `zkz-gitmodules.*`，MCP 服务名为 `zkz-gitmodules`，工具名使用 `zkz_gitmodules_*` 前缀。

## 功能

- **状态视图**：显示组件提交、分支、标签、Gitlink、上游关系和未提交修改。
- **开始开发**：从远端分支或标签建立本地开发分支，不提交或推送。
- **恢复开发**：从固定版本的 detached HEAD 切回已有本地开发分支。
- **固定版本**：把子模块切换到指定标签或提交，只暂存产品仓 Gitlink。
- **环境检查**：支持 `development` 与 `delivery` 模式。
- **打开位置**：打开组件目录、改动差异或终端。

开始开发和固定版本要求子模块工作区干净，不执行 stash、reset 或 clean。

## 组件模型

组件从产品仓根目录的 `.gitmodules` 自动发现。组件名、路径和规则统一使用完整相对路径，例如 `process_screw`、`process_coat` 或 `vendor/third_party`。

- `process_<name>` 默认分支前缀为 `process_<name>`，标签前缀为 `process_<name>-v`。
- 其他子模块默认不限分支和标签。
- 自动发现项默认是可选的；产品清单中的项默认要求存在 Gitlink。

可在产品仓根目录提交 `.zkz-gitmodules.json` 覆盖默认规则、追加组件并声明消费产品组合：

```json
{
  "components": [
    {
      "path": "process_coat",
      "branchPattern": "^process_coat(?:-|$)",
      "tagPattern": "^process_coat-v\\d+"
    },
    {
      "path": "vendor/third_party",
      "branchPattern": "^(main|release/.*)$",
      "tagPattern": "^v\\d+\\."
    }
  ],
  "products": [
    {
      "name": "screw-product",
      "branch": "mls",
      "components": ["platform", "product_common", "process_screw"]
    }
  ]
}
```

组件映射只允许 `path`、`branchPrefix`、`tagPrefix`、`branchPattern`、`tagPattern` 和 `required`，不能记录提交、标签或版本；实际版本始终由产品仓提交中的 Gitlink 决定。

`git_workspace.js` 是四个 zkz 扩展共用的只读事实模型，提供仓库根、组件路径、已提交和暂存 Gitlink、实际提交、分支与脏状态。Gitmodules 扩展负责分支和固定策略，另外三个扩展消费同一事实模型，但不依赖本扩展常驻运行。

## 命令行

```powershell
node .\extensions\zkz-gitmodules\src\cli.js status --repo E:\work\b_01 --json
node .\extensions\zkz-gitmodules\src\cli.js check --repo E:\work\b_01 --mode delivery --json
node .\extensions\zkz-gitmodules\src\cli.js config --repo E:\work\b_01 --json
node .\extensions\zkz-gitmodules\src\cli.js start --repo E:\work\b_01 --component process_screw --base origin/process_screw --branch process_screw-feature-x
node .\extensions\zkz-gitmodules\src\cli.js resume --repo E:\work\b_01 --component process_screw --branch process_screw-feature-x
node .\extensions\zkz-gitmodules\src\cli.js pin --repo E:\work\b_01 --component process_screw --tag process_screw-v1.2.3
node .\extensions\zkz-gitmodules\src\cli.js delivery --repo E:\work\b_01 --base origin/main --fetch --require-build --json
```

`check` 默认使用 `delivery`，要求子模块提交与产品仓固定值一致；`development` 把尚未固定的开发提交降为提示。检查只读取本地 Git 信息，`remoteChecked` 始终为 `false`。

`delivery` 是 CI 统一入口：校对交付环境、产品仓和子模块清洁状态、Gitlink、提交是否属于声明的 origin 分支、产品必需组件和构建矩阵。`--fetch` 会先获取产品仓和各子模块远端；`--require-build` 要求已有 Keil 构建状态对应当前产品提交及完整子模块依赖。

## MCP

| 工具 | 用途 |
| --- | --- |
| `zkz_gitmodules_status` | 返回产品仓 Gitlink、子模块提交、分支、标签和工作区状态 |
| `zkz_gitmodules_check` | 按开发或交付模式检查本地环境 |
| `zkz_gitmodules_config` | 返回自动发现、覆盖项和追加项 |
| `zkz_gitmodules_start_development` | 获取指定基础版本并建立本地开发分支 |
| `zkz_gitmodules_pin_version` | 核对远端后切换子模块并暂存 Gitlink |
| `zkz_gitmodules_resume_branch` | 从固定版本恢复已有本地开发分支 |

写操作不会自动提交产品仓、推送子模块、移动标签或自动选择最新版本。

## 设置

- `zkzGitmodules.productRepository`：多根工作区使用的产品仓根目录。
