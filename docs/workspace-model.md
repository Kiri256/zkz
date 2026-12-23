# 工作区模型

## 共享快照与修订

四个扩展统一通过 `extensions/shared/workspace_model.js` 读取工作区事实。快照包含产品仓分支、HEAD 与脏文件，子模块 Gitlink、实际 HEAD、分支、远端和脏状态，以及 native 编码与恢复状态、代码编译数据库与宏来源、Keil Target、构建输入和产物。修订号由这些事实和子模块内容计算，不使用生成时间。

默认结果带 `workspaceRevision`、`generatedAt`、`cached` 和 `partial`；`detail=full` 另外返回 `gitRevision`、`encodingRevision`、`codeRevision` 和 `buildRevision`。一次调用中的入口复用同一份快照，结果缓存按工作区修订命中。命中保留原 `generatedAt`；读取失败或快照不完整时返回原结果并标记 `partial=true`。写操作完成和文件事件会立即失效进程内缓存。当前不启动后台守护进程。

## 只开真源（yt-native）

`yt-native` 用 git clean/smudge 让真源**工作区恒 UTF-8**，仓库 blob 仍按文件保留 GBK/ASCII/UTF-8。

1. 打开真源，命令面板 **yt Native: Enable filter**（工作区须干净）。
2. 用 UTF-8 改 `.c/.h`，自带 Git 暂存/提交即可；clean 会编回原编码。
3. `yt-keil` 先同步 `.yt/keil-native/` 再编 Keil；调试 map 把编烧树 substitute 回真源。
4. 重命名/切分支后若编码表过期，跑 **Refresh encoding table**。

本地 filter 配置在 `.git/info` / `.git/config`，不进仓库。

## 编码规则

| 范围 | 编码 |
| --- | --- |
| 本工具箱文档、脚本 | UTF-8 |
| 真源工作区 `.c/.h`（native 已启用） | UTF-8 |
| 真源仓库 blob / 编烧树 | 按文件：GBK、ASCII、UTF-8 |
| 未启用 native 的真源、库 Junction | 仓库原字节（多为 GBK） |

启用 native 后可直接用编辑器/Agent 改真源 `.c/.h`。未启用时不要当 UTF-8 批量改真源或未转码 Junction。

## 编译与扩展边界

- `yt-code` 打开 `.c/.cpp` 时只应用已有宏表，不会每次重新解析。
- `yt-keil` 在真源+native 下编编烧树，并写 `substitute-path`。
- 「调试」启动前把真源 axf 拷到 `.yt/output.axf`，并写 `substitute-path`。
- 打包脚本自动收集各包 `src/`，并按 `loadShared` 依赖复制共享模块；新增源码文件无需同步维护脚本清单。
