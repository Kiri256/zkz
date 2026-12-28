# yt Gitmodules

yt 工具族的子模块流程入口，管理产品仓 Gitlink、组件开发分支和版本固定，并与 `yt-native` 共用仓库与组件依赖模型。

命令前缀为 `yt-gitmodules.*`，MCP 服务名为 `yt-gitmodules`，工具名使用 `yt_gitmodules_*` 前缀。

## 功能

- **状态视图**：显示组件提交、分支、标签、Gitlink、上游关系和未提交修改。
- **开始开发**：从远端分支或标签建立本地开发分支，不提交或推送。
- **恢复开发**：优先切回已有本地开发分支；本地不存在时获取 `origin`，从同名远端分支自动创建本地跟踪分支。
- **固定版本**：把子模块切换到指定标签或提交，只暂存产品仓 Gitlink。
- **环境检查**：支持 `development` 与 `delivery` 模式。
- **打开位置**：打开组件目录、改动差异或终端。
- **源码管理自动刷新**：监听产品仓和已初始化子模块的 `HEAD`、`packed-refs`、`refs`、`.gitmodules` 等 Git 元数据变化，防抖后刷新状态树，并通过 VS Code 内置 Git API 刷新对应仓库的源代码管理页面。`git.autorefresh=false` 时停用自动刷新。
- **信息提示**：分支建立、恢复、固定版本、刷新完成和检查通过等无需用户操作的信息提示会自动消失；错误和警告仍保留。
- **HEAD 自动对账**：监视产品仓 `HEAD`、当前分支 ref 和 `packed-refs`，激活时对齐当前 Gitlink；分支切换后安全清理已移除的干净子模块，并恢复新增或变更的子模块。只有本地分支最新提交或 `origin` 真实分支最新提交与 Gitlink 完全相等时，才自动切换或创建同名本地跟踪分支。不安装 Git hook；VS Code 关闭期间的变化在下次打开或执行“子模块：同步/修复子模块”时补齐。

开始开发和固定版本要求子模块工作区干净，不执行 stash、reset 或 clean。

## 组件模型

组件从产品仓根目录的 `.gitmodules` 自动发现。组件名和路径统一使用完整相对路径，例如 `process_screw`、`process_coat` 或 `vendor/third_party`。`.gitmodules` 声明的 `branch` 会用于推导 `branchPrefix` 和 `<branch>-v` 标签前缀；未声明分支时，`process_*` 路径沿用同名约定。自动发现的组件默认都是必需组件，可在 JSON 中显式设置 `required=false`。

- `process_<name>` 默认分支前缀为 `process_<name>`，标签前缀为 `process_<name>-v`。
- 其他子模块默认不限分支和标签。
- 自动发现项默认是可选的；产品清单中的项默认要求存在 Gitlink。

没有 `.yt-gitmodules.json` 时，会用当前产品分支的 `.gitmodules` 自动生成当前分支的产品组合。可在产品仓根目录提交 `.yt-gitmodules.json` 可选覆盖默认规则、追加组件并声明额外产品组合：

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

`git_workspace.js` 供 `yt-native` 和 `yt-gitmodules` 使用的只读事实模型，提供仓库根、组件路径、已提交和暂存 Gitlink、实际提交、分支与脏状态。`yt-code`、`yt-keil` 的核心 MCP 不以该模型为前提。

## 命令行

```powershell
node .\extensions\yt-gitmodules\src\cli.js status --repo E:\work\b_01 --json
node .\extensions\yt-gitmodules\src\cli.js check --repo E:\work\b_01 --mode delivery --json
node .\extensions\yt-gitmodules\src\cli.js config --repo E:\work\b_01 --json
node .\extensions\yt-gitmodules\src\cli.js start --repo E:\work\b_01 --component process_screw --base origin/process_screw --branch process_screw-feature-x
node .\extensions\yt-gitmodules\src\cli.js resume --repo E:\work\b_01 --component process_screw --branch process_screw-feature-x
node .\extensions\yt-gitmodules\src\cli.js pin --repo E:\work\b_01 --component process_screw --tag process_screw-v1.2.3
node .\extensions\yt-gitmodules\src\cli.js delivery --repo E:\work\b_01 --base origin/main --fetch --require-build --json
```

`check` 默认使用 `delivery`，要求子模块提交与产品仓固定值一致；`development` 把尚未固定的开发提交降为提示。检查只读取本地 Git 信息，`remoteChecked` 始终为 `false`。自动生成的产品组合在开发模式下允许子模块提交暂时不同于 Gitlink，固定值的严格一致性仍由组件自身检查报告。

`resume` 在本地没有对应开发分支时会先获取 `origin`，并仅从符合组件规则的远端分支中选择同名分支创建本地跟踪分支；不会推送，也不会暂存产品仓 Gitlink。

`delivery` 是 CI 统一入口：校对交付环境、产品仓和子模块清洁状态、Gitlink、提交是否属于声明的 origin 分支、产品必需组件和构建矩阵。`--fetch` 会先获取产品仓，并为每个子模块显式抓取 `.gitmodules` 声明的远端分支，不依赖子模块默认跟踪的分支；`--require-build` 要求已有 Keil 构建状态对应当前产品提交及完整子模块依赖。

## MCP

| 工具 | 用途 |
| --- | --- |
| `yt_gitmodules_status` | 默认返回固定值、提交、分支和问题摘要；`detail=full` 返回完整分支、标签和逐文件改动 |
| `yt_gitmodules_check` | 按开发或交付模式检查本地环境 |
| `yt_gitmodules_start_development` | 获取指定基础版本并建立本地开发分支 |
| `yt_gitmodules_pin_version` | 核对远端后切换子模块并暂存 Gitlink |
| `yt_gitmodules_resume_branch` | 恢复本地开发分支；本地不存在时从同名 `origin` 分支自动创建 |

产品仓同时没有 `.gitmodules` 和 `.yt-gitmodules.json` 时，上述 MCP 工具直接返回 `skipped=true`，不读取子模块状态。

写操作不会自动提交产品仓、推送子模块、移动标签或自动选择最新版本。

## 设置

- `ytGitmodules.productRepository`：多根工作区使用的产品仓根目录。

## 共享状态字段

`yt_gitmodules_status` 等只读状态结果统一携带 `workspaceRevision`、`generatedAt`、`cached` 和 `partial`。传 `detail=full` 时增加 `gitRevision`、`encodingRevision`、`codeRevision` 和 `buildRevision`。缓存命中保持首次生成时间；构建、读取或快照不完整时保留原结果并标记 `partial=true`。

状态树和流程命令使用轻量 Git 状态路径，只读取 Gitlink、子模块分支、标签和改动，不构建跨扩展完整快照；Windows 下脏状态检测关闭 `core.fscache`，刷新桥还会为扩展宿主中的内置 Git 子进程注入 `core.fscache=false`，避免刚修改或切换子模块后内置 Git 读到陈旧状态。仓库尚未初始化时刷新桥会自动重试。

HEAD 自动对账不依赖 Git hook。移除旧模块时只处理旧产品树中的 Gitlink，并要求子模块仍停在旧提交、工作区严格干净、没有 ignored/本地文件；清理采用先移入临时目录再删除，始终保留 `.git/modules` 缓存。新增或变更的 Gitlink 通过 `git submodule update --init -- <path>` 恢复。对账只在分支最新提交与 Gitlink 完全相等时自动切换：先查符合组件规则的本地分支；没有时用 `git ls-remote --heads origin` 校验远端真实最新提交，再抓取并创建同名本地跟踪分支。领先、落后、祖先关系、歧义分支、本地同名冲突和远端最新提交不一致都不会触发切换；没有匹配项时保留 Gitlink 对应提交并报告，脏模块、ignored 文件和拉取失败同样保留。
